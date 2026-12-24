import { describe, expect, it } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { DEFAULT_STYLE, type CaptionGroup, type Face, type LaidOutGroup, type MatteSource, type Region, type SceneAnalysis, type StyleOptions, type Tier } from '../core/types.js';
// Render's guard, as the independent judge of what layout plans (test-only import).
import { planDepth } from '../render/depth.js';
import { DECORATION, layoutGroups, silhouette, SILHOUETTE, speakerFor, TUCK, underlineTop } from './index.js';

const T: Record<string, Tier> = { m: 'minor', n: 'normal', k: 'key' };

function g(spec: string, id = 0, treatment?: CaptionGroup['treatment']): CaptionGroup {
  const words = spec.split(/\s+/).map((part, i) => {
    const m = /^(.*):([mnk])$/.exec(part)!;
    return { text: m[1]!, tier: T[m[2]!]!, startMs: i * 300, endMs: i * 300 + 250, confidence: null };
  });
  return { id, startMs: 0, endMs: 2000, words, ...(treatment ? { treatment } : {}) };
}

function scene(width: number, height: number, face?: Omit<Face, 'score'>): SceneAnalysis {
  return {
    video: { path: 'v.mp4', width, height, fps: 30, durationMs: 5000, hasAudio: true },
    faces: face ? [0, 1000, 2000].map((tMs) => ({ tMs, faces: [{ ...face, score: 0.9 }] })) : [],
    cuts: [],
    palette: [],
    baseColor: '#FFFFFF',
    accentColor: null,
  };
}

const tscale = (n: [number, number], k: [number, number]): StyleOptions['typeScale'] => ({
  minor: { size: n[0], weight: n[1] },
  normal: { size: n[0], weight: n[1] },
  key: { size: k[0], weight: k[1] },
});
/** The float look (reel-measured): Inter, key 2.6× base. */
const FLOAT: StyleOptions = { ...DEFAULT_STYLE, font1: 'Inter', font2: null, accentKeyWords: false, colorOverride: '#FFFFFF', baseSize: 0.036, typeScale: tscale([1, 500], [2.6, 800]), keyOwnLine: true };
const BAND: Region = { x: 0.08, y: 0.6, w: 0.84, h: 0.24, align: 'center', vAlign: 'middle' };

// 16:9, speaker left of centre; the region vision builds beside it (src/vision/regions.ts:
// 0.4 face widths right of the face, centred on the mouth, flush toward the face).
const SIDE_FACE = { x: 0.36, y: 0.24, w: 0.12, h: 0.24 };
const SIDE_REGION: Region = { x: 0.528, y: 0.063, w: 0.42, h: 0.7, align: 'left', vAlign: 'middle' };
// 9:16, speaker low; vision's above-head region: bottom-aligned 0.03 of the height above the face
// box.
const LOW_FACE = { x: 0.33, y: 0.6, w: 0.34, h: 0.19 };
const ABOVE_REGION: Region = { x: 0.09, y: 0.26, w: 0.82, h: 0.31, align: 'center', vAlign: 'bottom' };

function lay(spec: string, sc: SceneAnalysis, region: Region, style: Partial<StyleOptions>): LaidOutGroup {
  return layoutGroups([g(spec)], [region], sc, { ...FLOAT, ...style }, { language: 'en' }).groups[0]!;
}

/** Everything a word paints (decorations included), px. */
function paint(w: LaidOutGroup['words'][number]) {
  let b = w.y + w.descent;
  if (w.decoration === 'underline') b = Math.max(b, w.y + underlineTop(w.descent, w.fontSizePx) + DECORATION.underlineDepth * w.fontSizePx);
  return { l: w.x, r: w.x + w.width, t: w.y - w.ascent, b };
}

function touchesFace(grp: LaidOutGroup, face: { x: number; y: number; w: number; h: number }, W: number, H: number): boolean {
  const f = { l: face.x * W, r: (face.x + face.w) * W, t: face.y * H, b: (face.y + face.h) * H };
  return grp.words.some((w) => {
    const p = paint(w);
    return p.r > f.l && p.l < f.r && p.b > f.t && p.t < f.b;
  });
}

describe('depth candidates (style.depth)', () => {
  const spec = 'Success:n or:m death.:k';
  it("'off' or unset marks nothing", () => {
    for (const depth of [undefined, 'off'] as const) {
      const grp = lay(spec, scene(1920, 1080), SIDE_REGION, { depth });
      expect(grp.words.every((w) => w.depth === undefined)).toBe(true);
    }
  });

  it("'auto' marks key words at ≥ 1.45× base only", () => {
    const big = lay(spec, scene(1920, 1080), SIDE_REGION, { depth: 'auto' });
    expect(big.words.map((w) => w.depth ?? '-')).toEqual(['-', '-', 'behind']);
    // The default key (1.5×) qualifies, so every look's display key can go behind.
    const def = lay(spec, scene(1920, 1080), SIDE_REGION, { depth: 'auto', typeScale: tscale([1, 500], [1.5, 800]) });
    expect(def.words.map((w) => w.depth ?? '-')).toEqual(['-', '-', 'behind']);
    // A key barely bigger than the rest stays in front (small words never go behind).
    const small = lay(spec, scene(1920, 1080), SIDE_REGION, { depth: 'auto', typeScale: tscale([1, 500], [1.3, 800]) });
    expect(small.words.every((w) => w.depth === undefined)).toBe(true);
  });

  it("'always' marks every word", () => {
    const grp = lay(spec, scene(1920, 1080), SIDE_REGION, { depth: 'always' });
    expect(grp.words.every((w) => w.depth === 'behind')).toBe(true);
  });

  it('marks without moving anything when there is no face', () => {
    const off = lay(spec, scene(1920, 1080), SIDE_REGION, { depth: 'off' });
    const auto = lay(spec, scene(1920, 1080), SIDE_REGION, { depth: 'auto' });
    expect(auto.words.map((w) => [w.x, w.y])).toEqual(off.words.map((w) => [w.x, w.y]));
    expect(auto.bbox).toEqual(off.bbox);
  });
});

describe('silhouette estimate', () => {
  it('head top 0.2 face heights above the box, shoulders 1.4 face widths out below the chin', () => {
    const face = { x: 100, y: 200, w: 100, h: 120 };
    const p = silhouette(face);
    expect(p.cx).toBe(150);
    expect(p.headTop).toBeCloseTo(200 - SILHOUETTE.headTop * 120);
    expect(p.halfWidth(p.headTop - 1)).toBe(0);
    expect(p.halfWidth(320 + SILHOUETTE.shoulderDrop * 120 + 5)).toBeCloseTo(140);
    // Beside the eyes only the head is there (a little wider than the face box).
    expect(p.halfWidth(260)).toBeGreaterThan(50);
    expect(p.halfWidth(260)).toBeLessThan(60);
  });

  it('speakerFor: largest face over the caption, nearest sample within 1 s, else null', () => {
    const sc = scene(1920, 1080);
    sc.faces = [
      { tMs: 0, faces: [{ x: 0.1, y: 0.1, w: 0.05, h: 0.1, score: 0.9 }, { x: 0.4, y: 0.2, w: 0.2, h: 0.3, score: 0.9 }] },
      { tMs: 500, faces: [{ x: 0.42, y: 0.2, w: 0.2, h: 0.3, score: 0.9 }] },
    ];
    const s = speakerFor(sc, 0, 600)!;
    expect(s.median.w).toBeCloseTo(0.2);
    expect(s.union.x).toBeCloseTo(0.4);
    expect(s.union.w).toBeCloseTo(0.22);
    expect(speakerFor(sc, 1200, 1400)!.median.x).toBeCloseTo(0.42);
    expect(speakerFor(sc, 3000, 4000)).toBeNull();
  });
});

describe('tuck behind the speaker', () => {
  it('beside the face: the key line reaches the shoulder, the face stays clear', () => {
    const sc = scene(1920, 1080, SIDE_FACE);
    const off = lay('Success:n or:m death.:k', sc, SIDE_REGION, { depth: 'off' });
    const auto = lay('Success:n or:m death.:k', sc, SIDE_REGION, { depth: 'auto' });
    const key = auto.words.find((w) => w.text === 'death.')!;
    const p = silhouette({ x: SIDE_FACE.x * 1920, y: SIDE_FACE.y * 1080, w: SIDE_FACE.w * 1920, h: SIDE_FACE.h * 1080 });
    // Off: clear of the person. Auto: the leading letter's bottom row is inside the shoulder.
    const offKey = off.words.find((w) => w.text === 'death.')!;
    expect(offKey.x).toBeGreaterThan(p.cx + p.halfWidth(offKey.y));
    expect(key.x).toBeLessThan(p.cx + p.halfWidth(key.y));
    // …within the brief's 10–25 % of the word's width at the deepest (baseline) row; higher rows,
    // where the shoulder rounds off, are cut less (the reel's "d" keeps its stem).
    expect(p.cx + p.halfWidth(key.y) - key.x).toBeLessThan(0.25 * key.width);
    expect(p.cx + p.halfWidth(key.y) - key.x).toBeGreaterThan(0.1 * key.width);
    expect(p.cx + p.halfWidth(key.y - 0.6 * key.ascent) - key.x).toBeLessThan(0.12 * key.width);
    expect(touchesFace(auto, SIDE_FACE, 1920, 1080)).toBe(false);
    // The block box follows the words.
    expect(auto.bbox.x).toBeLessThanOrEqual(Math.min(...auto.words.map((w) => w.x)) + 0.01);
  });

  it('above the head: the bottom of the key word tucks behind the top of the head (magazine cover)', () => {
    const sc = scene(1080, 1920, LOW_FACE);
    const off = lay('Success:n or:m death.:k', sc, ABOVE_REGION, { depth: 'off' });
    const auto = lay('Success:n or:m death.:k', sc, ABOVE_REGION, { depth: 'auto' });
    const headTop = (LOW_FACE.y - SILHOUETTE.headTop * LOW_FACE.h) * 1920;
    const k0 = off.words.find((w) => w.text === 'death.')!;
    const k1 = auto.words.find((w) => w.text === 'death.')!;
    const inkH = k1.ascent; // no descender in "death."
    // Off: not tucked (vision's region); auto: the bottom 15–35 % of the word is under the crown.
    expect((k0.y - headTop) / inkH < 0.15 || (k0.y - headTop) / inkH > 0.35).toBe(true);
    expect((k1.y - headTop) / inkH).toBeGreaterThanOrEqual(0.14);
    expect((k1.y - headTop) / inkH).toBeLessThanOrEqual(0.36);
    expect(auto.words.every((w, i) => w.x === off.words[i]!.x)).toBe(true);
    expect(touchesFace(auto, LOW_FACE, 1080, 1920)).toBe(false);
  });

  it('never lets any word touch the face box, wherever the face is', () => {
    const specs = ['Success:n or:m death.:k', 'humans:k telling:n AI:n to:m turn:n against:k', 'but:m to:m you:m it:m feels:n like:m PLAY.:k'];
    let n = 0;
    for (const spec of specs) {
      for (let fx = 0.2; fx <= 0.6; fx += 0.08) {
        for (let fy = 0.12; fy <= 0.5; fy += 0.09) {
          const face = { x: fx, y: fy, w: 0.12, h: 0.22 };
          const region: Region = { x: fx + 0.12 + 0.05, y: 0.2, w: Math.max(0.25, 0.95 - (fx + 0.17)), h: 0.55, align: 'left', vAlign: 'middle' };
          for (const depth of ['auto', 'always'] as const) {
            const grp = lay(spec, scene(1920, 1080, face), region, { depth, keyDecoration: spec.includes('humans') ? 'underline' : 'none' });
            expect(touchesFace(grp, face, 1920, 1080)).toBe(false);
            n += 1;
          }
        }
      }
    }
    expect(n).toBeGreaterThan(100);
  });

  it('captions of one shot share one slide: the block anchor does not jump between them', () => {
    const sc = scene(1920, 1080, SIDE_FACE);
    sc.faces = Array.from({ length: 10 }, (_, i) => ({ tMs: i * 1000, faces: [{ ...SIDE_FACE, score: 0.9 }] }));
    const groups = ['Success:n or:m death.:k', 'and:m that:n is:m the:m whole:n point:n', 'you:m never:n control:n anything.:k'].map((spec, i) => ({
      ...g(spec, i),
      startMs: i * 3000,
      endMs: i * 3000 + 2500,
    }));
    const run = (depth: 'off' | 'auto') => layoutGroups(groups, [SIDE_REGION], sc, { ...FLOAT, depth }, { language: 'en' }).groups;
    const off = run('off');
    const auto = run('auto');
    const slides = auto.map((grp, i) => grp.words[0]!.y - off[i]!.words[0]!.y);
    expect(slides[0]).not.toBe(0);
    expect(new Set(slides.map((d) => d.toFixed(1))).size).toBe(1); // a caption without a big key moves too
    for (const grp of auto) expect(touchesFace(grp, SIDE_FACE, 1920, 1080)).toBe(false);
  });

  it('does not move words in looks the renderer keeps in front (text background)', () => {
    const sc = scene(1920, 1080, SIDE_FACE);
    const textBg = { ...DEFAULT_STYLE.textBg, enabled: true };
    const off = lay('Success:n or:m death.:k', sc, SIDE_REGION, { depth: 'off', textBg });
    const auto = lay('Success:n or:m death.:k', sc, SIDE_REGION, { depth: 'auto', textBg });
    expect(auto.words.map((w) => [w.x, w.y])).toEqual(off.words.map((w) => [w.x, w.y]));
    expect(auto.words.find((w) => w.tier === 'key')!.depth).toBe('behind'); // still marked; render decides
  });

  it('does not tuck a key word that small words stand between it and the speaker', () => {
    const sc = scene(1920, 1080, SIDE_FACE);
    // One line, key last, speaker on the left: the minor word would hit the person first.
    const style: Partial<StyleOptions> = { depth: 'always', keyOwnLine: false, typeScale: undefined, baseSize: undefined };
    const off = lay('so:m death.:k', sc, SIDE_REGION, { ...style, depth: 'off' });
    const auto = lay('so:m death.:k', sc, SIDE_REGION, style);
    expect(new Set(auto.words.map((w) => w.line)).size).toBe(1);
    expect(auto.words.map((w) => [w.x, w.y])).toEqual(off.words.map((w) => [w.x, w.y]));
  });
});

describe('per-group style (options.groupStyles)', () => {
  it('lays out each group with the merged style and carries the override and treatment', () => {
    const groups = [g('Success:n or:m death.:k', 0, 'punch'), g('Success:n or:m death.:k', 1)];
    const style = { ...FLOAT };
    const tl = layoutGroups(groups, [BAND, BAND], scene(1080, 1920), style, {
      language: 'en',
      groupStyles: [{ typeScale: { key: { size: 3.2, weight: 900 } }, keyUppercase: true }, undefined],
    });
    const [a, b] = tl.groups as [LaidOutGroup, LaidOutGroup];
    const ka = a.words.find((w) => w.tier === 'key')!;
    const kb = b.words.find((w) => w.tier === 'key')!;
    expect(ka.text).toBe('DEATH.');
    expect(kb.text).toBe('death.');
    expect(ka.fontWeight).toBe(900);
    expect(kb.fontWeight).toBe(800);
    // Typescale merges per tier: the override's key only; normal words keep the timeline's size.
    expect(a.words[0]!.fontSizePx).toBe(b.words[0]!.fontSizePx);
    expect(a.style).toEqual({ typeScale: { key: { size: 3.2, weight: 900 } }, keyUppercase: true });
    expect(a.treatment).toBe('punch');
    expect(b.style).toBeUndefined();
    expect(b.treatment).toBeUndefined();
    expect(tl.style).toBe(style);
  });

  it('line height stays local and depth defaults to always on both groups', () => {
    const groups = [g('humans:k telling:n AI:n', 0), g('humans:k telling:n AI:n', 1)];
    const tl = layoutGroups(groups, [BAND, BAND], scene(1080, 1920), FLOAT, {
      language: 'en',
      groupStyles: [{ depth: 'always', lineHeight: 1.3 }, undefined],
    });
    const [a, b] = tl.groups as [LaidOutGroup, LaidOutGroup];
    expect(a.words.every((w) => w.depth === 'behind')).toBe(true);
    expect(b.words.every((w) => w.depth === 'behind')).toBe(true);
    const gap = (grp: LaidOutGroup) => grp.words.find((w) => w.line === 1)!.y - grp.words.find((w) => w.line === 0)!.y;
    expect(gap(a)).toBeGreaterThan(gap(b));
  });
});

// ───────────────────────────── Real mattes (options.mattes) ─────────────────────────────

/** A synthetic person matte at 1/4 of 1920×1080: head ellipse + shoulders, optional moving arm. */
function personMatte(opts: {
  face: { x: number; y: number; w: number; h: number };
  shoulder: number; // half-width, × face width
  arm?: (tMs: number) => { x: number; y: number; w: number; h: number } | null; // normalised
  nullAt?: (tMs: number) => boolean;
}): MatteSource {
  const W = 480;
  const H = 270;
  const f = { x: opts.face.x * W, y: opts.face.y * H, w: opts.face.w * W, h: opts.face.h * H };
  const cx = f.x + f.w / 2;
  const top = f.y - 0.25 * f.h; // the real crown sits lower than the estimate's 0.35
  const chin = f.y + f.h;
  const base = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const head = ((x - cx) / (0.5 * f.w)) ** 2 + ((y - (top + chin) / 2) / ((chin - top) / 2)) ** 2 <= 1;
      const body = y >= chin + 0.2 * f.h && Math.abs(x - cx) <= opts.shoulder * f.w;
      if (head || body) base[y * W + x] = 255;
    }
  }
  return {
    width: W,
    height: H,
    at(tMs: number) {
      if (opts.nullAt?.(tMs)) return null;
      const m = base.slice();
      const a = opts.arm?.(tMs);
      if (a) {
        for (let y = Math.floor(a.y * H); y < (a.y + a.h) * H; y++) {
          for (let x = Math.floor(a.x * W); x < (a.x + a.w) * W; x++) if (x >= 0 && x < W && y >= 0 && y < H) m[y * W + x] = 255;
        }
      }
      return m;
    },
    close() {},
  };
}

describe('tuck against real mattes', () => {
  const groups = [{ ...g('Success:n or:m death.:k', 0), startMs: 0, endMs: 2500 }];
  const sc = () => {
    const s = scene(1920, 1080, SIDE_FACE);
    s.faces = Array.from({ length: 4 }, (_, i) => ({ tMs: i * 1000, faces: [{ ...SIDE_FACE, score: 0.9 }] }));
    return s;
  };
  const style = { ...FLOAT, depth: 'auto' as const };
  const plan = (tl: ReturnType<typeof layoutGroups>, m: MatteSource) => planDepth(tl, m, { createCanvas: (w, h) => createCanvas(w, h), stepMs: 1000 / 30 });

  it('reaches the real shoulder (narrower than the estimate) and stays behind for its whole life', () => {
    const m = personMatte({ face: SIDE_FACE, shoulder: 1.0 });
    const est = layoutGroups(groups, [SIDE_REGION], sc(), style, { language: 'en' });
    const real = layoutGroups(groups, [SIDE_REGION], sc(), style, { language: 'en', mattes: m });
    const kE = est.groups[0]!.words.find((w) => w.tier === 'key')!;
    const kR = real.groups[0]!.words.find((w) => w.tier === 'key')!;
    // Planned against the estimate (shoulders 1.4 fw), the word barely touches the real person…
    expect(plan(est, m).words[`0:${kE.index}`]!.maxCover).toBeLessThan(0.01);
    // …against the matte it is really cut, within the guard, behind for its whole life.
    const p = plan(real, m).words[`0:${kR.index}`]!;
    expect(p.maxCover).toBeGreaterThan(0.01);
    expect(p.maxCover).toBeLessThanOrEqual(0.25);
    expect(p.decision).toBe('behind');
    expect(touchesFace(real.groups[0]!, SIDE_FACE, 1920, 1080)).toBe(false);
  });

  it('keeps the key word out of where an arm moves (unstable matte)', () => {
    // An arm sweeping up and down beside the shoulder, across the rows the tuck would use.
    const arm = (t: number) => ({ x: 0.5, y: 0.3 + 0.25 * Math.abs(Math.sin(t / 400)), w: 0.06, h: 0.07 });
    const m = personMatte({ face: SIDE_FACE, shoulder: 1.0, arm });
    const real = layoutGroups(groups, [SIDE_REGION], sc(), style, { language: 'en', mattes: m });
    const key = real.groups[0]!.words.find((w) => w.tier === 'key')!;
    const p = plan(real, m).words[`0:${key.index}`]!;
    expect(p.maxCover).toBeLessThanOrEqual(0.25);
    expect(p.decision).toBe('behind');
    // Cover over the life varies little: the arm does not sweep through the word.
    expect(p.maxCover - p.p95Cover).toBeLessThan(0.05);
  });

  it('falls back to the face-box estimate when the matte is missing', () => {
    const m = personMatte({ face: SIDE_FACE, shoulder: 1.0, nullAt: () => true });
    const est = layoutGroups(groups, [SIDE_REGION], sc(), style, { language: 'en' });
    const real = layoutGroups(groups, [SIDE_REGION], sc(), style, { language: 'en', mattes: m });
    expect(real.groups[0]!.words.map((w) => [w.x, w.y])).toEqual(est.groups[0]!.words.map((w) => [w.x, w.y]));
  });

  it('above the head: tucks under the real crown, not the estimated one', () => {
    const s = scene(1080, 1920, LOW_FACE);
    s.faces = Array.from({ length: 4 }, (_, i) => ({ tMs: i * 1000, faces: [{ ...LOW_FACE, score: 0.9 }] }));
    const W = 270;
    const H = 480;
    const f = { x: LOW_FACE.x * W, y: LOW_FACE.y * H, w: LOW_FACE.w * W, h: LOW_FACE.h * H };
    const crown = f.y - 0.2 * f.h; // lower than the estimate (0.35 fh)
    const base = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const cy = (crown + f.y + f.h) / 2;
        if (((x - (f.x + f.w / 2)) / (0.5 * f.w)) ** 2 + ((y - cy) / ((f.y + f.h - crown) / 2)) ** 2 <= 1 || y > f.y + 1.2 * f.h) base[y * W + x] = 255;
      }
    }
    const m: MatteSource = { width: W, height: H, at: () => base.slice(), close() {} };
    const tl = layoutGroups(groups, [ABOVE_REGION], s, style, { language: 'en', mattes: m });
    const key = tl.groups[0]!.words.find((w) => w.tier === 'key')!;
    const crownPx = (crown / H) * 1920;
    expect((key.y - crownPx) / key.ascent).toBeGreaterThanOrEqual(0.14);
    expect((key.y - crownPx) / key.ascent).toBeLessThanOrEqual(0.36);
    const p = planDepth(tl, m, { createCanvas: (w, h) => createCanvas(w, h), stepMs: 100 }).words[`0:${key.index}`]!;
    expect(p.decision).toBe('behind');
    expect(touchesFace(tl.groups[0]!, LOW_FACE, 1080, 1920)).toBe(false);
  });

  it('keeps one slide per shot with mattes', () => {
    const m = personMatte({ face: SIDE_FACE, shoulder: 1.0 });
    const s = sc();
    s.faces = Array.from({ length: 10 }, (_, i) => ({ tMs: i * 1000, faces: [{ ...SIDE_FACE, score: 0.9 }] }));
    const gs = ['Success:n or:m death.:k', 'and:m that:n is:m the:m whole:n point:n', 'you:m never:n control:n anything.:k'].map((spec, i) => ({
      ...g(spec, i),
      startMs: i * 3000,
      endMs: i * 3000 + 2500,
    }));
    const off = layoutGroups(gs, [SIDE_REGION], s, { ...FLOAT, depth: 'off' }, { language: 'en' }).groups;
    const on = layoutGroups(gs, [SIDE_REGION], s, style, { language: 'en', mattes: m }).groups;
    const slides = on.map((grp, i) => (grp.words[0]!.y - off[i]!.words[0]!.y).toFixed(1));
    expect(new Set(slides).size).toBe(1);
  });
});

describe('face-top band (TUCK.behindFaceTop, off by default)', () => {
  // A close-up whose crown sits at the face box's top (as face detectors place it): no room above.
  const s = scene(1080, 1920, LOW_FACE);
  s.faces = Array.from({ length: 4 }, (_, i) => ({ tMs: i * 1000, faces: [{ ...LOW_FACE, score: 0.9 }] }));
  const W = 270;
  const H = 480;
  const f = { x: LOW_FACE.x * W, y: LOW_FACE.y * H, w: LOW_FACE.w * W, h: LOW_FACE.h * H };
  const base = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const cy = f.y + f.h / 2;
      if (((x - (f.x + f.w / 2)) / (0.5 * f.w)) ** 2 + ((y - cy) / (f.h / 2)) ** 2 <= 1 || y > f.y + 1.2 * f.h) base[y * W + x] = 255;
    }
  }
  const m: MatteSource = { width: W, height: H, at: () => base.slice(), close() {} };
  const groups = [{ ...g('Success:n or:m death.:k', 0), startMs: 0, endMs: 2500 }];
  // A big key (as in the stack look), so the drop to the crown is within one ink height.
  const style: StyleOptions = { ...FLOAT, depth: 'auto', typeScale: tscale([1, 500], [3.6, 800]) };
  // Region bottom 0.015 of the height above the face box.
  const REGION: Region = { ...ABOVE_REGION, y: LOW_FACE.y - 0.015 - ABOVE_REGION.h };
  const run = () => layoutGroups(groups, [REGION], s, style, { language: 'en', mattes: m }).groups[0]!;

  it('off: the face box stays a hard no-overlap, so nothing tucks', () => {
    // Default is now 0.2 (enabled); force the band off to check the hard no-overlap path.
    const saved = TUCK.behindFaceTop;
    (TUCK as { behindFaceTop: number }).behindFaceTop = 0;
    try {
      const grp = run();
      expect(touchesFace(grp, LOW_FACE, 1080, 1920)).toBe(false);
      const key = grp.words.find((w) => w.tier === 'key')!;
      expect(key.y).toBeLessThanOrEqual(LOW_FACE.y * 1920);
    } finally {
      (TUCK as { behindFaceTop: number }).behindFaceTop = saved;
    }
  });

  it('0.2: a matte-backed key may tuck into the top fifth of the face box, never deeper; the rest stays clear', () => {
    TUCK.behindFaceTop = 0.2;
    try {
      const grp = run();
      const key = grp.words.find((w) => w.tier === 'key')!;
      const top = LOW_FACE.y * 1920;
      expect(key.y).toBeGreaterThan(top); // the bottom of the word is under the crown
      expect(paint(key).b).toBeLessThanOrEqual(top + 0.2 * LOW_FACE.h * 1920 + 0.5);
      const rest = { ...grp, words: grp.words.filter((w) => w !== key) };
      expect(touchesFace(rest, LOW_FACE, 1080, 1920)).toBe(false);
      const p = planDepth(layoutGroups(groups, [REGION], s, style, { language: 'en', mattes: m }), m, { createCanvas: (w, h) => createCanvas(w, h), stepMs: 100 }).words[`0:${key.index}`]!;
      expect(p.decision).toBe('behind');
      expect(p.maxCover).toBeGreaterThan(0.01);
    } finally {
      TUCK.behindFaceTop = 0;
    }
  });

  it('0.2 with one unreadable sample: render would draw the key in front, so the face box stays clear', () => {
    TUCK.behindFaceTop = 0.2;
    try {
      let calls = 0;
      const gappy: MatteSource = { ...m, at: () => (calls++ === 2 ? null : base.slice()) };
      const grp = layoutGroups(groups, [REGION], s, style, { language: 'en', mattes: gappy }).groups[0]!;
      expect(calls).toBeGreaterThan(3);
      expect(touchesFace(grp, LOW_FACE, 1080, 1920)).toBe(false);
    } finally {
      TUCK.behindFaceTop = 0;
    }
  });
});
