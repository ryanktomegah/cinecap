import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import type { LaidOutGroup, MatteSource, Timeline } from '../core/types.js';
import { decideDepth, DEPTH_CROSSFADE_MS, depthKey, depthStrength, matteMasks, planDepth, type DepthPlan } from './depth.js';
import { wordAppearMs } from './animate.js';
import { captionBounds, drawFrame } from './draw.js';
import { matteFingerprint } from './frames.js';
import { PORTRAIT, sampleTimeline } from '../../test/render/fixtures.js';
import { mockMatte } from '../../test/render/mock-matte.js';

const W = PORTRAIT.width;
const H = PORTRAIT.height;
const frames = (from: number, to: number, step = 1000 / 30) => {
  const t: number[] = [];
  for (let x = from; x < to; x += step) t.push(x);
  return t;
};

describe('decideDepth (legibility guard)', () => {
  const t = frames(0, 2000);
  it('never over the limit → behind for the whole life', () => {
    const d = decideDepth(t, t.map(() => 0.1), 0.25);
    expect(d.decision).toBe('behind');
    expect(d.keys).toEqual([[0, 1]]);
  });
  it('over for most of the life → front for the whole life', () => {
    expect(decideDepth(t, t.map((x) => (x > 500 ? 0.6 : 0)), 0.25).decision).toBe('front');
  });
  it('speaker arrives late → one switch to front, finished before the crossing (look-ahead)', () => {
    const cover = t.map((x) => (x >= 1500 ? 0.5 : 0.05));
    const d = decideDepth(t, cover, 0.25);
    expect(d.decision).toBe('behind→front');
    const cross = t.find((x) => x >= 1500)!;
    const plan: DepthPlan = { version: 1, words: { '0:0': { ...d, maxCover: 0.5, p95Cover: 0.5 } } };
    const g = { id: 0 } as LaidOutGroup;
    const w = { index: 0 } as LaidOutGroup['words'][number];
    expect(depthStrength(plan, g, w, cross - DEPTH_CROSSFADE_MS - 5)).toBe(1);
    expect(depthStrength(plan, g, w, cross)).toBe(0); // already front when the speaker covers it
    const mid = depthStrength(plan, g, w, cross - 1 - DEPTH_CROSSFADE_MS / 2);
    expect(mid).toBeGreaterThan(0.4);
    expect(mid).toBeLessThan(0.6);
  });
  it('a crossing too early (short behind stretch) → front for the whole life', () => {
    expect(decideDepth(t, t.map((x) => (x >= 300 && x < 700 ? 0.5 : 0)), 0.25).decision).toBe('front');
  });
  it('covered at first, then clear for good → one switch to behind, after hysteresis', () => {
    // 0.2 is under the limit (0.25) but over 0.6 × limit: not clear enough to go behind yet.
    const cover = t.map((x) => (x < 400 ? 0.5 : x < 800 ? 0.2 : 0.05));
    const d = decideDepth(t, cover, 0.25);
    expect(d.decision).toBe('front→behind');
    expect(d.keys[0]![0]).toBeGreaterThanOrEqual(800);
  });
  it('deterministic', () => {
    const cover = t.map((x) => Math.abs(Math.sin(x / 300)) * 0.4);
    expect(decideDepth(t, cover, 0.25)).toEqual(decideDepth(t, cover, 0.25));
  });
});

/** Every word may go behind (as layout would mark it with style.depth 'always'). */
function behindTimeline(): Timeline {
  const tl = sampleTimeline(PORTRAIT, 'fade');
  return { ...tl, style: { ...tl.style, depth: 'always' }, groups: tl.groups.map((g) => ({ ...g, words: g.words.map((w) => ({ ...w, depth: 'behind' as const })) })) };
}

describe('planDepth', () => {
  it('measures coverage on the mock silhouette: clear words behind, covered words in front', () => {
    const tl = behindTimeline();
    const g = tl.groups[1]!;
    // Silhouette parked far left: its body edge reaches only the left of the block.
    const m = mockMatte({ videoWidth: W, videoHeight: H, x: () => W * 0.05, shoulderY: H * 0.7 });
    const plan = planDepth(tl, m, { createCanvas: (w, h) => createCanvas(w, h) });
    const ds = g.words.map((w) => plan.words[depthKey(g, w)]!);
    expect(ds.length).toBe(g.words.length);
    for (const d of ds) {
      if (d.p95Cover <= 0.25 && d.maxCover <= 0.25) expect(d.decision).toBe('behind');
      if (d.maxCover > 0.5) expect(d.decision).toBe('front');
    }
    expect(new Set(ds.map((d) => d.decision)).size).toBeGreaterThan(1); // the scene mixes both
    // Deterministic.
    const again = planDepth(tl, mockMatte({ videoWidth: W, videoHeight: H, x: () => W * 0.05, shoulderY: H * 0.7 }), { createCanvas: (w, h) => createCanvas(w, h) });
    expect(again).toEqual(plan);
  });
  it('a word whose life is not fully covered by mattes stays in front', () => {
    const tl = behindTimeline();
    const m = mockMatte({ videoWidth: W, videoHeight: H, x: () => -W, spans: [{ fromMs: 0, toMs: 2500 }] });
    const plan = planDepth(tl, m, { createCanvas: (w, h) => createCanvas(w, h) });
    const g = tl.groups[1]!; // 1900–3600: past the span end
    expect(plan.words[depthKey(g, g.words[0]!)]!.decision).toBe('front (no matte)');
  });
  it('counts cover only while the word is drawn: a hand gone before it appears changes nothing', () => {
    const tl = behindTimeline(); // 'fade': a word is hidden until it is spoken
    const g = tl.groups[1]!;
    const w = g.words.find((x) => wordAppearMs(x, g) > g.startMs + 200)!;
    const appear = wordAppearMs(w, g);
    // The speaker covers the whole frame until just before the word appears, then is gone.
    const m = mockMatte({ videoWidth: W, videoHeight: H, x: (t) => (t < appear - 40 ? w.x + w.width / 2 : -10 * W), shoulderY: 0, headR: W });
    const plan = planDepth(tl, m, { createCanvas: (cw, ch) => createCanvas(cw, ch) });
    const d = plan.words[depthKey(g, w)]!;
    expect(d.maxCover).toBe(0);
    expect(d.decision).toBe('behind');
    // Behind from its first drawn frame: no crossfade during its entrance.
    expect(depthStrength(plan, g, w, appear)).toBe(1);
  });
  it('only samples frames that exist: a group running past the video end keeps its depth', () => {
    const tl = behindTimeline();
    const last = tl.groups[tl.groups.length - 1]!;
    const end = last.endMs - 150; // the video ends inside the last group's life
    const m = mockMatte({ videoWidth: W, videoHeight: H, x: () => -W, spans: [{ fromMs: 0, toMs: end }] });
    const plan = planDepth({ ...tl, video: { ...tl.video, durationMs: end } }, m, { createCanvas: (w, h) => createCanvas(w, h) });
    expect(plan.words[depthKey(last, last.words[0]!)]!.decision).toBe('behind');
  });

  it('style.depth off and text backgrounds keep words in front; a highlight pill goes along', () => {
    const tl = behindTimeline();
    const m = () => mockMatte({ videoWidth: W, videoHeight: H, x: () => -W });
    const cc = { createCanvas: (w: number, h: number) => createCanvas(w, h) };
    expect(Object.keys(planDepth({ ...tl, style: { ...tl.style, depth: 'off' } }, m(), cc).words)).toHaveLength(0);
    expect(Object.keys(planDepth({ ...tl, style: { ...tl.style, textBg: { ...tl.style.textBg, enabled: true } } }, m(), cc).words)).toHaveLength(0);
    // Karaoke: the pill is drawn on its word's layer, so the word may go behind with it.
    expect(Object.keys(planDepth({ ...tl, style: { ...tl.style, animation: 'highlight' } }, m(), cc).words).length).toBeGreaterThan(0);
  });
});

/** Matte: everything left of `edgeX` (video px) is the person, 1 px anti-aliased ramp. */
function edgeMatte(edgeX: number, scale = 4): MatteSource {
  const mw = Math.round(W / scale);
  const mh = Math.round(H / scale);
  const buf = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++)
    for (let x = 0; x < mw; x++) buf[y * mw + x] = Math.round(255 * Math.min(1, Math.max(0, edgeX / scale - x)));
  return { width: mw, height: mh, at: () => buf, close() {} };
}

function alphaAt(c: Canvas, x: number, y: number): number {
  return c.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data[3]!;
}

describe('depth compositing (drawFrame)', () => {
  const tl = behindTimeline();
  const g = tl.groups[1]!;
  const key = g.words.find((w) => w.tier === 'key')!;
  const edgeX = key.x + key.width / 2; // the speaker covers the left half of the key word
  const T = 3300; // everything at rest
  const planAll = (s: number): DepthPlan => ({
    version: 1,
    words: Object.fromEntries(g.words.map((w) => [depthKey(g, w), { keys: [[0, s]] as Array<[number, number]>, maxCover: 0, p95Cover: 0, decision: 'behind' as const }])),
  });
  const render = (plan: DepthPlan | null, t = T, matte = edgeMatte(edgeX)) => {
    const c = createCanvas(W, H);
    drawFrame(c.getContext('2d'), tl, t, {
      createLayer: (w, h) => createCanvas(w, h),
      ...(plan ? { depth: { plan, mask: matteMasks(matte, (w, h) => createCanvas(w, h)) } } : {}),
    });
    return c;
  };

  it('behind ink under the matte is cut out; ink away from the speaker is unchanged', () => {
    const front = render(null);
    const behind = render(planAll(1));
    const y = key.y - key.ascent * 0.35;
    // Scan the key word's row: left of the edge (minus the 1 px matte ramp, ×4) nothing remains.
    let leftInk = 0;
    let leftCut = 0;
    let rightSame = 0;
    let rightInk = 0;
    for (let x = Math.ceil(key.x); x < key.x + key.width; x++) {
      const a0 = alphaAt(front, x, y);
      const a1 = alphaAt(behind, x, y);
      if (x < edgeX - 8 && a0 > 200) {
        leftInk++;
        if (a1 < 8) leftCut++;
      }
      if (x > edgeX + 8 && a0 > 200) {
        rightInk++;
        if (Math.abs(a1 - a0) <= 2) rightSame++;
      }
    }
    expect(leftInk).toBeGreaterThan(5);
    expect(leftCut).toBe(leftInk);
    expect(rightInk).toBeGreaterThan(5);
    expect(rightSame).toBe(rightInk);
  });

  it('shadows of behind words are occluded too (no ghost shadow over the speaker)', () => {
    const front = render(null);
    const behind = render(planAll(1));
    // Shadow-only pixels: inked with the shadow on, empty with it off.
    const bare = createCanvas(W, H);
    drawFrame(bare.getContext('2d'), { ...tl, style: { ...tl.style, shadow: { ...tl.style.shadow, enabled: false } } }, T, {
      createLayer: (w, h) => createCanvas(w, h),
    });
    const x0 = Math.floor(key.x - 0.2 * key.fontSizePx);
    const y0 = Math.floor(key.y - key.ascent - 0.2 * key.fontSizePx);
    const x1 = Math.floor(edgeX - 8);
    const y1 = Math.ceil(key.y + key.descent + 0.3 * key.fontSizePx);
    const F = front.getContext('2d').getImageData(x0, y0, x1 - x0, y1 - y0).data;
    const B = behind.getContext('2d').getImageData(x0, y0, x1 - x0, y1 - y0).data;
    const N = bare.getContext('2d').getImageData(x0, y0, x1 - x0, y1 - y0).data;
    let shadowPx = 0;
    let leaked = 0;
    for (let i = 3; i < F.length; i += 4) {
      if (F[i]! > 10 && N[i]! === 0) {
        shadowPx++;
        if (B[i]! > 2) leaked++;
      }
    }
    expect(shadowPx).toBeGreaterThan(50);
    expect(leaked).toBe(0);
  });

  it('a mask refilled only under a region draws the same pixels inside that region', () => {
    // The encoder refills only the matte under its caption rectangle: a smaller canvas translated
    // to that rectangle, exactly as renderVideo draws it.
    const box = captionBounds(tl)!;
    const draw = (region: boolean) => {
      const c = createCanvas(box.w, box.h);
      const ctx = c.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, -box.x, -box.y);
      const matte = edgeMatte(edgeX);
      const r = region ? { ...box, videoW: W, videoH: H } : undefined;
      drawFrame(ctx, tl, T, { createLayer: (w, h) => createCanvas(w, h), depth: { plan: planAll(1), mask: matteMasks(matte, (w, h) => createCanvas(w, h), r) } });
      return ctx.getImageData(0, 0, box.w, box.h).data;
    };
    const [full, part] = [draw(false), draw(true)];
    let ink = 0;
    for (let i = 3; i < full.length; i += 4) if (full[i]! > 0) ink++;
    expect(ink).toBeGreaterThan(500);
    expect(box.w * box.h).toBeLessThan(W * H * 0.8); // the region really is a part of the frame
    expect(Buffer.from(part).equals(Buffer.from(full))).toBe(true);
    // ...and the cut is really there: without depth the same rectangle has more ink.
    const flat = createCanvas(box.w, box.h).getContext('2d');
    flat.setTransform(1, 0, 0, 1, -box.x, -box.y);
    drawFrame(flat, tl, T, { createLayer: (w, h) => createCanvas(w, h) });
    let lost = 0;
    const f = flat.getImageData(0, 0, box.w, box.h).data;
    for (let i = 3; i < f.length; i += 4) if (f[i]! - part[i]! > 128) lost++;
    expect(lost).toBeGreaterThan(200);
  });

  it('front words are drawn exactly as without depth', () => {
    const plan = planAll(1);
    delete plan.words[depthKey(g, key)];
    const a = render(null);
    const b = render(plan);
    const y = key.y - key.ascent * 0.35;
    for (let x = Math.ceil(key.x); x < key.x + key.width; x += 2) expect(alphaAt(b, x, y)).toBe(alphaAt(a, x, y));
  });

  it('a crossfade moves covered ink monotonically, with no single-frame jump', () => {
    // behind → front over 120 ms around t = 3200.
    const plan: DepthPlan = {
      version: 1,
      words: { [depthKey(g, key)]: { keys: [[3200, 1], [3200 + DEPTH_CROSSFADE_MS, 0]], maxCover: 0.5, p95Cover: 0.5, decision: 'behind→front' } },
    };
    const y = key.y - key.ascent * 0.35;
    // An ink pixel well inside the covered half.
    const front = render(null);
    let px = Math.ceil(key.x);
    while (px < edgeX - 8 && alphaAt(front, px, y) < 250) px++;
    const seq: number[] = [];
    for (let t = 3200 - 34; t <= 3200 + DEPTH_CROSSFADE_MS + 34; t += 1000 / 30) seq.push(alphaAt(render(plan, t), px, y));
    expect(seq[0]).toBeLessThan(8);
    expect(seq[seq.length - 1]).toBeGreaterThan(245);
    for (let i = 1; i < seq.length; i++) {
      expect(seq[i]!).toBeGreaterThanOrEqual(seq[i - 1]! - 1);
      expect(seq[i]! - seq[i - 1]!).toBeLessThanOrEqual(80); // ≤ 1/3 of the range per 30 fps frame
    }
  });
});

describe('matteFingerprint (may draw workers stand in for passed-in mattes?)', () => {
  const spans = [{ fromMs: 0, toMs: 2000 }, { fromMs: 2500, toMs: 4000 }];
  it('equal for the same mattes, different for other mattes', () => {
    const a = mockMatte({ videoWidth: W, videoHeight: H });
    const b = mockMatte({ videoWidth: W, videoHeight: H });
    expect(matteFingerprint(a, spans)).toBe(matteFingerprint(b, spans));
    const other: MatteSource = { ...a, at: (t) => a.at(t)?.map((v) => 255 - v) ?? null };
    expect(matteFingerprint(other, spans)).not.toBe(matteFingerprint(a, spans));
    const sized: MatteSource = { ...a, width: a.width + 1 };
    expect(matteFingerprint(sized, spans)).not.toBe(matteFingerprint(a, spans));
  });
});
