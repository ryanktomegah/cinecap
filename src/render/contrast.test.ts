import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import type { LaidOutGroup, LaidOutWord, Timeline } from '../core/types.js';
import { buildTimeline, LANDSCAPE } from '../../test/render/fixtures.js';
import { wordAppearMs } from './animate.js';
import { readableInk, wordInk } from './ink.js';
import { sampleBackdrop } from './backdrop.js';
import {
  GHOST_MAX_OPACITY,
  GHOST_MIN_CONTRAST,
  GHOST_TARGET_CONTRAST,
  ghostContrast,
  ghostKey,
  measureGhostWord,
  planGhostContrast,
  type Backdrop,
  type GhostPlan,
} from './contrast.js';
import { drawFrame } from './draw.js';

const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** The minimal look's dim words: white, regular weight, soft shadow, ghost words on. */
function ghostTimeline(): Timeline {
  return buildTimeline(
    [
      {
        startMs: 0,
        endMs: 3000,
        words: [
          ['spoken', 'normal', 0, 400, 0],
          ['waiting', 'normal', 1500, 2000, 0],
          ['words', 'normal', 2000, 2600, 1],
        ],
      },
    ],
    {
      video: { ...LANDSCAPE, width: 960, height: 540 },
      basePx: 40,
      family: 'Helvetica',
      style: { animation: 'float', upcoming: 'ghost', shadow: { enabled: true, color: '#000000', blur: 18, opacity: 0.35 } },
    },
  );
}

/** Flat backdrop of sRGB gray `v` for every word. */
function flat(tl: Timeline, v: number): Backdrop {
  const b: Backdrop = {};
  for (const g of tl.groups) for (const w of g.words) b[ghostKey(g, w)] = { ring: lin(v), fill: lin(v) };
  return b;
}

/**
 * Glyph-edge contrast of word `w` as drawn over flat gray `v`: median luminance of its fill
 * against the p95 of the ring 1–3 px around it (the gate docs/render.md describes).
 */
function drawnContrast(tl: Timeline, g: LaidOutGroup, w: LaidOutWord, t: number, v: number, ghost?: GhostPlan): number {
  const { width: W, height: H } = tl.video;
  const draw = (timeline: Timeline, plan?: GhostPlan) => {
    const c = createCanvas(W, H);
    drawFrame(c.getContext('2d'), timeline, t, { createLayer: (a, b) => createCanvas(a, b), ...(plan ? { ghost: plan } : {}) });
    return c.getContext('2d').getImageData(0, 0, W, H).data;
  };
  const solo: Timeline = { ...tl, style: { ...tl.style, shadow: { ...tl.style.shadow, enabled: false } }, groups: [{ ...g, words: [w] }] };
  const m = draw(solo);
  const cap = draw(tl, ghost);
  const em = w.fontSizePx;
  const x0 = Math.max(4, Math.floor(w.x - em));
  const x1 = Math.min(W - 5, Math.ceil(w.x + w.width + em));
  const y0 = Math.max(4, Math.floor(w.y - w.ascent - em));
  const y1 = Math.min(H - 5, Math.ceil(w.y + w.descent + em));
  let mx = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) mx = Math.max(mx, m[(y * W + x) * 4 + 3]!);
  const lum = (i: number) => {
    const a = cap[i + 3]! / 255;
    const ch = (k: number) => lin((cap[i + k]! / 255) * a + v * (1 - a));
    return 0.2126 * ch(0) + 0.7152 * ch(1) + 0.0722 * ch(2);
  };
  const inner: number[] = [];
  const ring: number[] = [];
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const a = m[(y * W + x) * 4 + 3]!;
      if (a >= 0.9 * mx) inner.push(lum((y * W + x) * 4));
      else if (a <= 0.02 * mx) {
        let near = false;
        for (let dy = -3; dy <= 3 && !near; dy++) for (let dx = -3; dx <= 3; dx++) if (m[((y + dy) * W + x + dx) * 4 + 3]! > 0.5 * mx) near = true;
        if (near) ring.push(lum((y * W + x) * 4));
      }
    }
  inner.sort((a, b) => a - b);
  ring.sort((a, b) => a - b);
  const lf = inner[inner.length >> 1]!;
  const lr = ring[Math.floor(0.95 * (ring.length - 1))]!;
  return (lf + 0.05) / (lr + 0.05);
}

const cc = (w: number, h: number) => createCanvas(w, h);
const word = (tl: Timeline, i: number) => {
  const g = tl.groups[0]!;
  return { g, w: g.words[i]! };
};
const one = (g: LaidOutGroup, w: LaidOutWord, opacity: number, halo: number): GhostPlan => ({
  version: 1,
  groups: { [String(g.id)]: { words: { [String(w.index)]: { opacity, halo, before: 0, after: 0 } } } },
});

describe('ghost readability floor (plan)', () => {
  it('more opacity never lowers contrast over a bright background', () => {
    const bg = { ring: lin(0.8), fill: lin(0.8) };
    expect(ghostContrast(bg, 1, 0.5, 0.35)).toBeGreaterThan(ghostContrast(bg, 1, 0.35, 0.35));
  });

  it('least intervention: nothing over dark, opacity alone over mid, halo only past the cap', () => {
    const tl = ghostTimeline();
    expect(planGhostContrast(tl, flat(tl, 0.15), { createCanvas: cc }).groups).toEqual({});
    // A gray where the dim word fails at 0.35 but passes by 0.5: opacity alone, no halo.
    let v = 0.2;
    const m = (gray: number, a: number) => ghostContrast({ ring: lin(gray), fill: lin(gray) }, 1, a, 0.35);
    while (!(m(v, 0.35) < GHOST_TARGET_CONTRAST && m(v, GHOST_MAX_OPACITY) >= GHOST_TARGET_CONTRAST)) v += 0.01;
    const mid = planGhostContrast(tl, flat(tl, v), { createCanvas: cc });
    const midWords = Object.values(mid.groups[String(tl.groups[0]!.id)]?.words ?? {});
    expect(midWords.length).toBeGreaterThan(0);
    for (const w of midWords) {
      expect(w.halo).toBe(0);
      expect(w.opacity).toBeLessThanOrEqual(GHOST_MAX_OPACITY);
      expect(w.after).toBeGreaterThanOrEqual(GHOST_TARGET_CONTRAST);
    }
    // Bright wall: opacity at the cap, then a halo sized to reach the target.
    const bright = planGhostContrast(tl, flat(tl, 0.85), { createCanvas: cc });
    const gp = bright.groups[String(tl.groups[0]!.id)]!;
    const g = tl.groups[0]!;
    expect(Object.keys(gp.words).length).toBe(g.words.filter((w) => wordAppearMs(w, g) > g.startMs).length); // only dim words
    for (const w of Object.values(gp.words)) {
      expect(w.before).toBeLessThan(GHOST_MIN_CONTRAST);
      expect(w.opacity).toBe(GHOST_MAX_OPACITY);
      expect(w.halo).toBeGreaterThan(0);
      expect(w.halo).toBeLessThan(1); // proportional to the shortfall, not maxed
      expect(w.after).toBeGreaterThanOrEqual(GHOST_TARGET_CONTRAST);
    }
  }, 60000);
});

describe('ghost readability floor (drawn)', () => {
  const tl = ghostTimeline();
  const { g, w } = word(tl, 1); // "waiting": dim from 0 to ~1460 ms
  const t = 800;

  it('the model (no halo) matches drawn words within 8 %, on the low side, over flat grays', () => {
    for (const v of [0.6, 0.75, 0.9]) {
      for (const a of [0.35, 0.5]) {
        const drawn = drawnContrast(tl, g, w, t, v, one(g, w, a, 0));
        const model = ghostContrast({ ring: lin(v), fill: lin(v) }, 1, a, 0.35);
        expect(model).toBeLessThanOrEqual(drawn * 1.02);
        expect(model).toBeGreaterThan(drawn * 0.92);
        // The planner's own drawn measure agrees with this test's full-frame one.
        expect(measureGhostWord(tl, g, w, t, { ring: lin(v), fill: lin(v) }, one(g, w, a, 0), cc)).toBeCloseTo(drawn, 1);
      }
    }
  }, 60000);

  it('a dim word over a bright wall goes from under 3:1 to over 3:1, still well under spoken', () => {
    const v = 0.85;
    const before = drawnContrast(tl, g, w, t, v);
    const plan = planGhostContrast(tl, flat(tl, v), { createCanvas: cc });
    const after = drawnContrast(tl, g, w, t, v, plan);
    expect(before).toBeLessThan(GHOST_MIN_CONTRAST);
    expect(after).toBeGreaterThanOrEqual(GHOST_MIN_CONTRAST);
    const spoken = drawnContrast(tl, g, w, wordAppearMs(w, g) + 400, v, plan);
    expect(spoken).toBeGreaterThan(after * 1.3); // same halo (held), full fill
  }, 60000);

  it('the halo hugs the letters: no darkening beyond 0.5 em of the ink, other words untouched', () => {
    const plan = one(g, w, GHOST_MAX_OPACITY, 1);
    const W = tl.video.width;
    const H = tl.video.height;
    const px = (p?: GhostPlan) => {
      const c = createCanvas(W, H);
      drawFrame(c.getContext('2d'), tl, t, { createLayer: cc, ...(p ? { ghost: p } : {}) });
      return c.getContext('2d').getImageData(0, 0, W, H).data;
    };
    const a = px();
    const b = px(plan);
    const em = w.fontSizePx;
    let changed = 0;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (a[i + 3] === b[i + 3] && a[i] === b[i]) continue;
        changed++;
        const inside = x >= w.x - 0.5 * em && x <= w.x + w.width + 0.5 * em && y >= w.y - w.ascent - 0.5 * em && y <= w.y + w.descent + 0.5 * em;
        if (!inside) throw new Error(`halo/opacity change at ${x},${y}, outside the word`);
      }
    expect(changed).toBeGreaterThan(100);
  });

  it('without a ghost look the plan draws nothing different', () => {
    const plain: Timeline = { ...tl, style: { ...tl.style, upcoming: 'hidden' } };
    const plan = planGhostContrast(tl, flat(tl, 0.85), { createCanvas: cc });
    const a = createCanvas(960, 540);
    const b = createCanvas(960, 540);
    drawFrame(a.getContext('2d'), plain, 1700);
    drawFrame(b.getContext('2d'), plain, 1700, { ghost: plan });
    expect(Buffer.compare(a.data(), b.data())).toBe(0);
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
describe.skipIf(!hasFfmpeg)('sampleBackdrop', () => {
  it('reads the luminance under each dim word (left half white, right half black)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinecap-backdrop-'));
    try {
      const src = join(dir, 'half.mp4');
      execFileSync('ffmpeg', [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=white:size=960x540:rate=25:duration=3',
        '-vf', 'drawbox=x=480:y=0:w=480:h=540:color=black:t=fill',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src,
      ]);
      const tl = ghostTimeline();
      tl.video.path = src;
      const g = tl.groups[0]!;
      // Move the two dim words: one over the white half, one over the black half.
      const [, a, b] = g.words;
      Object.assign(a!, { x: 100 });
      Object.assign(b!, { x: 700 });
      const bd = await sampleBackdrop('ffmpeg', src, tl, { inMatrix: 'bt709' });
      expect(bd[ghostKey(g, a!)]!.ring).toBeGreaterThan(0.9);
      expect(bd[ghostKey(g, b!)]!.ring).toBeLessThan(0.01);
      const ink = await sampleBackdrop('ffmpeg', src, tl, { ink: true, fps: 6 });
      expect(ink[ghostKey(g, a!)]!.low).toBeGreaterThan(.9);
      expect(ink[ghostKey(g, b!)]!.high).toBeLessThan(.01);
      expect(Object.keys(ink)).toHaveLength(g.words.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('automatic word colour', () => {
  const wall = { low: .262, high: .639, fill: .512, ring: .662 };
  const dark = { low: .01, high: .05, fill: .03, ring: .07 };

  it('darkens the gold on a bright wall while preserving the word on the dark half of the same line', () => {
    const tl = ghostTimeline(), group = tl.groups[0]!;
    const [left, right] = group.words;
    right!.tier = 'key';
    right!.color = '#FDC67B';
    const samples = { [ghostKey(group, left!)]: dark, [ghostKey(group, right!)]: wall };
    const out = wordInk(group, samples, tl.style);
    expect(out.words[0]).toBe(left);
    const ink = out.words[1]!;
    const [r, g, b] = [1,3,5].map(i => parseInt(ink.color.slice(i,i+2),16));
    expect(r!).toBeGreaterThan(g!);
    expect(g!).toBeGreaterThan(b!);
    const y = .2126 * lin(r! / 255) + .7152 * lin(g! / 255) + .0722 * lin(b! / 255);
    expect((wall.fill + .05) / (y + .05)).toBeGreaterThanOrEqual(4.5);
    expect(out.words[1]).toEqual({ ...right, color: ink.color });
    expect(wordInk(group, samples, tl.style, { accentOverride: '#FDC67B' })).toBe(group);
    expect(wordInk(group, samples, tl.style, { colorOverride: '#FFFFFF' })).toBe(group);
  });

  it('lifts dark ink, preserves a passing accent and separates mixed backgrounds', () => {
    expect(readableInk('#121212', dark).color).not.toBe('#121212');
    expect(readableInk('#FDC67B', dark)).toEqual({ color: '#FDC67B' });
    expect(readableInk('#FFFFFF', { ...dark, high: .9 }).inkEdge).toBeDefined();
  });

  it('respects boxed words and missing samples', () => {
    const tl = ghostTimeline(), group = tl.groups[0]!;
    const first = group.words[0]!;
    first.decoration = 'box';
    expect(wordInk(group, { [ghostKey(group, first)]: wall }, tl.style)).toBe(group);
  });
});
