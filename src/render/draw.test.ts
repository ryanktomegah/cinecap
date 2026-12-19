import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { ANIMATION_STYLES } from './animate.js';
import { captionBounds, drawFrame, groupBounds, isFrameEmpty, luminance, visibleGroups, withAlpha } from './draw.js';
import { LANDSCAPE, PORTRAIT, sampleTimeline } from '../../test/render/fixtures.js';
import { GHOST_MAX_OPACITY, type GhostPlan } from './contrast.js';

function alphaSum(c: Canvas, x = 0, y = 0, w = c.width, h = c.height): number {
  const d = c.getContext('2d').getImageData(x, y, w, h).data;
  let s = 0;
  for (let i = 3; i < d.length; i += 4) s += d[i]!;
  return s;
}

describe('drawFrame', () => {
  it('draws nothing when no caption is visible', () => {
    const tl = sampleTimeline(PORTRAIT, 'pop');
    const c = createCanvas(PORTRAIT.width, PORTRAIT.height);
    expect(isFrameEmpty(tl, 100)).toBe(true);
    drawFrame(c.getContext('2d'), tl, 100);
    expect(alphaSum(c)).toBe(0);
  });

  for (const a of ANIMATION_STYLES) {
    it(`${a}: draws inside the group's area at rest`, () => {
      const tl = sampleTimeline(PORTRAIT, a, { style: { shadow: { enabled: false, color: '#000', blur: 0, opacity: 0 } } });
      const g = tl.groups[1]!;
      const c = createCanvas(PORTRAIT.width, PORTRAIT.height);
      drawFrame(c.getContext('2d'), tl, 3300);
      const pad = 60;
      const inside = alphaSum(c, Math.floor(g.bbox.x - pad), Math.floor(g.bbox.y - pad), Math.ceil(g.bbox.w + 2 * pad), Math.ceil(g.bbox.h + 2 * pad));
      expect(inside).toBeGreaterThan(0);
      expect(alphaSum(c)).toBe(inside); // nothing drawn outside the block
    });
  }

  it('is deterministic (same pixels for the same time)', () => {
    for (const a of ['cinematic', 'highlight', 'wave'] as const) {
      const tl = sampleTimeline(LANDSCAPE, a);
      const c1 = createCanvas(LANDSCAPE.width, LANDSCAPE.height);
      const c2 = createCanvas(LANDSCAPE.width, LANDSCAPE.height);
      drawFrame(c1.getContext('2d'), tl, 2200);
      drawFrame(c2.getContext('2d'), tl, 2200);
      expect(Buffer.compare(c1.data(), c2.data())).toBe(0);
    }
  });

  it('text background, stroke and the style override all render', () => {
    const tl = sampleTimeline(PORTRAIT, 'fade', {
      style: { textBg: { enabled: true, color: '#000000', opacity: 0.6, radius: 12 }, stroke: { enabled: true, color: '#000000', width: 3 } },
    });
    const c = createCanvas(PORTRAIT.width, PORTRAIT.height);
    drawFrame(c.getContext('2d'), tl, 3000, { animation: 'slide' });
    expect(alphaSum(c)).toBeGreaterThan(0);
    // Background box corner pixel (inside the padded bbox, outside the glyphs) is semi-opaque.
    const g = tl.groups[1]!;
    const px = c.getContext('2d').getImageData(Math.round(g.bbox.x - 5), Math.round(g.bbox.y + g.bbox.h / 2), 1, 1).data;
    expect(px[3]).toBeGreaterThan(100);
    expect(px[3]).toBeLessThan(200);
  });
});

describe('colour helpers', () => {
  it('withAlpha', () => {
    expect(withAlpha('#ff8000', 0.5)).toBe('rgba(255,128,0,0.500)');
    expect(withAlpha('#fff', 1)).toBe('rgba(255,255,255,1.000)');
    expect(withAlpha('red', 0.3)).toBe('red');
  });
  it('luminance', () => {
    expect(luminance('#000000')).toBe(0);
    expect(luminance('#ffffff')).toBeCloseTo(1, 5);
    expect(luminance('#FFD43B')).toBeGreaterThan(0.6);
  });
});

describe('key decorations (geometry)', () => {
  // Real metrics: the bundled Montserrat variable font, measured by canvas (like layout does).
  const setup = async () => {
    const { registerTestFonts, canvasMeasure } = await import('../../test/render/canvas-env.js');
    const family = registerTestFonts();
    return { family, measure: canvasMeasure() };
  };
  const noShadow = { shadow: { enabled: false, color: '#000', blur: 0, opacity: 0 } };
  const rows = (c: Canvas, x: number, w: number) => {
    const d = c.getContext('2d').getImageData(x, 0, w, c.height).data;
    const out: boolean[] = [];
    for (let y = 0; y < c.height; y++) {
      let any = false;
      for (let i = 0; i < w && !any; i++) any = d[(y * w + i) * 4 + 3]! > 40;
      out.push(any);
    }
    return out;
  };

  it('underline never cuts descenders: the stroke starts below the word ink', async () => {
    const { family, measure } = await setup();
    for (const text of ['gypsy', 'HUMANS']) {
      const groups = [{ startMs: 0, endMs: 3000, words: [[text, 'key', 0, 800, 0, 'underline']] }] as never;
      const { buildTimeline } = await import('../../test/render/fixtures.js');
      const tl = buildTimeline(groups, { video: PORTRAIT, family, measure, style: { animation: 'fade', ...noShadow } });
      const w = tl.groups[0]!.words[0]!;
      const bare = createCanvas(PORTRAIT.width, PORTRAIT.height);
      drawFrame(bare.getContext('2d'), { ...tl, groups: [{ ...tl.groups[0]!, words: [{ ...w, decoration: undefined }] }] }, 2000);
      const deco = createCanvas(PORTRAIT.width, PORTRAIT.height);
      drawFrame(deco.getContext('2d'), tl, 2000);
      const x = Math.floor(w.x);
      const wd = Math.ceil(w.width);
      const a = rows(bare, x, wd);
      const b = rows(deco, x, wd);
      const inkBottom = a.lastIndexOf(true);
      // First row below the baseline where the decorated frame has ink the bare one lacks (pixel by
      // pixel, so a stroke crossing a tail still counts on that row).
      const da = bare.getContext('2d').getImageData(x, 0, wd, bare.height).data;
      const db = deco.getContext('2d').getImageData(x, 0, wd, deco.height).data;
      let strokeTop = -1;
      for (let y = Math.ceil(w.y) + 1; y < deco.height && strokeTop < 0; y++)
        for (let i = 0; i < wd; i++) if (db[(y * wd + i) * 4 + 3]! - da[(y * wd + i) * 4 + 3]! > 40) { strokeTop = y; break; }
      expect(strokeTop).toBeGreaterThan(inkBottom); // a clear gap between the tails and the stroke
      // ≤ 0.11 em reserved by layout under the stroke top.
      expect(b.lastIndexOf(true) - strokeTop).toBeLessThanOrEqual(Math.ceil(0.11 * w.fontSizePx) + 2);
    }
  });

  it('box hugs the ink: tight, near-square, even left/right padding', async () => {
    const { family, measure } = await setup();
    const { buildTimeline } = await import('../../test/render/fixtures.js');
    const groups = [{ startMs: 0, endMs: 3000, words: [['anything.', 'key', 0, 800, 0, 'box']] }] as never;
    const tl = buildTimeline(groups, { video: LANDSCAPE, family, measure, style: { animation: 'fade', ...noShadow } });
    const w = tl.groups[0]!.words[0]!;
    const c = createCanvas(LANDSCAPE.width, LANDSCAPE.height);
    const ctx = c.getContext('2d');
    drawFrame(ctx, tl, 2000);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const lit = (x: number, y: number) => d[(y * c.width + x) * 4 + 3]! > 200 && d[(y * c.width + x) * 4]! > 200;
    const dark = (x: number, y: number) => d[(y * c.width + x) * 4]! < 80 && d[(y * c.width + x) * 4 + 3]! > 200;
    let x0 = c.width, x1 = 0, y0 = c.height, y1 = 0, ix0 = c.width, ix1 = 0;
    for (let y = 0; y < c.height; y++)
      for (let x = 0; x < c.width; x++) {
        if (lit(x, y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
        if (dark(x, y)) { ix0 = Math.min(ix0, x); ix1 = Math.max(ix1, x); }
      }
    const em = w.fontSizePx;
    expect(Math.abs(ix0 - x0 - (x1 - ix1))).toBeLessThanOrEqual(Math.ceil(0.04 * em)); // even sides
    expect(ix0 - x0).toBeLessThanOrEqual(Math.ceil(0.24 * em));
    expect(y1 - y0).toBeLessThan(1.25 * em); // ascender..descender + ~0.03 em each side
    // Near-square corner: the box's top-left pixel row starts within 0.05 em of its left edge.
    let first = x0;
    while (first < x1 && !lit(first, y0 + 1)) first++;
    expect(first - x0).toBeLessThanOrEqual(Math.ceil(0.05 * em));
  }, 30000); // 0.8 s alone; over the 5 s default under full-suite load (5.4 s seen)
});

describe('per-group style in drawFrame', () => {
  it('a group drawn with its own animation differs from the timeline style', () => {
    const tl = sampleTimeline(PORTRAIT, 'pop');
    const g = tl.groups[1]!;
    const key = g.words.find((w) => w.tier === 'key')!;
    const t = Math.max(g.startMs, key.startMs - 40) + 30; // mid-entrance of the key word
    const own = { ...tl, groups: tl.groups.map((x) => (x === g ? { ...x, style: { animation: 'slide' as const } } : x)) };
    expect(visibleGroups(own, t).find((v) => v.g.id === g.id)!.style.animation).toBe('slide');
    const a = createCanvas(PORTRAIT.width, PORTRAIT.height);
    const b = createCanvas(PORTRAIT.width, PORTRAIT.height);
    drawFrame(a.getContext('2d'), tl, t);
    drawFrame(b.getContext('2d'), own, t);
    expect(Buffer.compare(a.data(), b.data())).not.toBe(0);
    // The preview switcher still wins over the group's own animation.
    const c = createCanvas(PORTRAIT.width, PORTRAIT.height);
    drawFrame(c.getContext('2d'), own, t, { animation: 'pop' });
    expect(Buffer.compare(a.data(), c.data())).toBe(0);
  });
});

describe('caption bounds (the encoder draws and composites only there)', () => {
  // Every style plus the decorations, ghost words, text background and the widest motion, drawn
  // full-frame at 15 fps: no ink may land outside the visible groups' bounds.
  const looks: Array<[string, ReturnType<typeof sampleTimeline>, GhostPlan?]> = [];
  for (const a of ANIMATION_STYLES) looks.push([a, sampleTimeline(LANDSCAPE, a)]);
  const deco = (k: 'underline' | 'box') => sampleTimeline(PORTRAIT, 'slam', { style: { keyDecoration: k, keyUppercase: true } } as never);
  looks.push(['slam+underline', deco('underline')], ['slam+box', deco('box')]);
  const bg = sampleTimeline(PORTRAIT, 'pop');
  looks.push(['pop+textBg', { ...bg, style: { ...bg.style, textBg: { ...bg.style.textBg, enabled: true, opacity: 0.8 } } }]);
  const gh = sampleTimeline(PORTRAIT, 'float');
  looks.push(['float+ghost', { ...gh, style: { ...gh.style, upcoming: 'ghost' } }]);
  // The dim-word halo at full strength on every word (and the opacity cap).
  const haloed: GhostPlan = {
    version: 1,
    groups: Object.fromEntries(
      gh.groups.map((g) => [String(g.id), { words: Object.fromEntries(g.words.map((w) => [String(w.index), { opacity: GHOST_MAX_OPACITY, halo: 1, before: 0, after: 0 }])) }]),
    ),
  };
  looks.push(['float+ghost+halo', { ...gh, style: { ...gh.style, upcoming: 'ghost' } }, haloed]);
  for (const [name, tl, ghost] of looks) {
    it(`${name}: no ink outside groupBounds`, () => {
      const { width: W, height: H } = tl.video;
      const c = createCanvas(W, H);
      const ctx = c.getContext('2d');
      const end = Math.max(...tl.groups.map((g) => g.endMs));
      let inked = 0;
      for (let t = 0; t < end; t += 1000 / 15) {
        ctx.clearRect(0, 0, W, H);
        drawFrame(ctx, tl, t, { createLayer: (w, h) => createCanvas(w, h), ...(ghost ? { ghost } : {}) });
        const rs = visibleGroups(tl, t).map((v) => groupBounds(tl, v.g)!);
        const d = ctx.getImageData(0, 0, W, H).data;
        for (let y = 0; y < H; y++)
          for (let x = 0; x < W; x++) {
            if (d[(y * W + x) * 4 + 3] === 0) continue;
            inked++;
            const inside = rs.some((r) => x >= r.x - 1 && x <= r.x + r.w && y >= r.y - 1 && y <= r.y + r.h);
            if (!inside) throw new Error(`${name} @ ${Math.round(t)} ms: ink at ${x},${y} outside the group bounds`);
          }
      }
      expect(inked).toBeGreaterThan(1000);
      const box = captionBounds(tl)!;
      expect(box.x % 2 + box.y % 2 + box.w % 16 + box.h % 2).toBe(0); // width: swscale precision
      expect(box.x + box.w).toBeLessThanOrEqual(tl.video.width);
    }, 60000);
  }
});
