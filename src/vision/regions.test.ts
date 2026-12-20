import { describe, expect, it } from 'vitest';
import { SOCIAL_SAFE_AREA, type Box, type CaptionGroup, type Face, type PositionPreset, type Region, type SceneAnalysis } from '../core/types.js';
import { AVOID_ALL, avoidBoxes, blockZone, BRIGHT_OK, buildTracks, chooseRegions, LANDSCAPE_SAFE, parseAvoid, planAuto, planCaptionPlacement, PORTRAIT_BODY_BOTTOM, PORTRAIT_SAFE, presetRegion, safeRect } from './regions.js';

const PORTRAIT = { w: 1080, h: 1920 };
const LANDSCAPE = { w: 1920, h: 1080 };

function scene(size: { w: number; h: number }, durationMs: number, faceAt: (t: number) => Face[], cuts: number[] = []): SceneAnalysis {
  const faces = [];
  for (let t = 0; t < durationMs; t += 250) faces.push({ tMs: t, faces: faceAt(t) });
  return {
    video: { path: 'x.mp4', width: size.w, height: size.h, fps: 30, durationMs, hasAudio: true },
    faces,
    cuts,
    palette: [],
    baseColor: '#f5f5f5',
    accentColor: null,
  };
}
const face = (x: number, y: number, w: number, h: number, score = 0.9): Face => ({ x, y, w, h, score });
const groups = (durationMs: number, every = 1200): CaptionGroup[] =>
  Array.from({ length: Math.ceil(durationMs / every) }, (_, i) => ({ id: i, startMs: i * every, endMs: (i + 1) * every, words: [] }));

const intersects = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (r: Region, s: { l: number; r: number; t: number; b: number }) =>
  r.x >= s.l - 1e-9 && r.x + r.w <= s.r + 1e-9 && r.y >= s.t - 1e-9 && r.y + r.h <= s.b + 1e-9;

describe('presets', () => {
  const presets: PositionPreset[] = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'];
  it('portrait presets stay inside the TikTok/Reels safe area', () => {
    for (const p of presets) expect(inside(presetRegion(p as Exclude<PositionPreset, 'auto'>, true), PORTRAIT_SAFE)).toBe(true);
    expect(presetRegion('bottom', true).y + presetRegion('bottom', true).h).toBeLessThanOrEqual(0.84);
    expect(presetRegion('top-right', true).x + presetRegion('top-right', true).w).toBeLessThanOrEqual(0.88);
  });
  it('landscape presets keep 5 % margins and map align/vAlign', () => {
    for (const p of presets) expect(inside(presetRegion(p as Exclude<PositionPreset, 'auto'>, false), LANDSCAPE_SAFE)).toBe(true);
    expect(presetRegion('top-left', false)).toMatchObject({ align: 'left', vAlign: 'top' });
    expect(presetRegion('bottom-right', false)).toMatchObject({ align: 'right', vAlign: 'bottom' });
  });
  it('chooseRegions returns one region per group, ignoring faces for fixed presets', () => {
    const sc = scene(PORTRAIT, 5000, () => [face(0.3, 0.6, 0.4, 0.2)]);
    const rs = chooseRegions(groups(5000), sc, 'top');
    expect(rs).toHaveLength(groups(5000).length);
    expect(new Set(rs.map((r) => JSON.stringify(r))).size).toBe(1);
  });
});

describe('auto — portrait', () => {
  it('places the block below the chin, on the chest, centred on the face', () => {
    const f = face(0.35, 0.18, 0.3, 0.2); // face bottom 0.38
    const rs = chooseRegions(groups(6000), scene(PORTRAIT, 6000, () => [f]), 'auto');
    const r = rs[0]!;
    expect(r.y).toBeCloseTo(0.41, 2);
    expect(r.y + r.h).toBeLessThanOrEqual(0.84);
    expect(r.h).toBeGreaterThanOrEqual(0.3); // roomy for 0.086 × width text
    expect(r.w).toBeCloseTo(0.82, 5);
    expect(r.x).toBeCloseTo(0.06, 5); // full safe band 0.06–0.88
    expect(r.align).toBe('center');
    expect(r.vAlign).toBe('top');
    expect(intersects(r, f)).toBe(false);
  });

  it('goes above the head when the face is low (chin near the UI zone)', () => {
    const f = face(0.36, 0.5, 0.36, 0.27); // bottom 0.77 → only 0.04 below
    const r = chooseRegions(groups(4000), scene(PORTRAIT, 4000, () => [f]), 'auto')[0]!;
    expect(r.y + r.h).toBeLessThanOrEqual(0.47 + 1e-9);
    expect(r.y).toBeGreaterThanOrEqual(PORTRAIT_SAFE.t);
    expect(r.vAlign).toBe('bottom');
    expect(intersects(r, f)).toBe(false);
  });

  it('no face → lower middle (0.56–0.80)', () => {
    const r = chooseRegions(groups(3000), scene(PORTRAIT, 3000, () => []), 'auto')[0]!;
    expect(r.y).toBeCloseTo(0.56, 5);
    expect(r.y + r.h).toBeCloseTo(0.8, 5);
  });

  it('empty face samples (no analysis) still yields a region per group', () => {
    const sc = scene(PORTRAIT, 3000, () => []);
    sc.faces = [];
    expect(chooseRegions(groups(3000), sc, 'auto')).toHaveLength(3);
  });

  it('uses the biggest face as speaker and does not cover a second persistent face', () => {
    const speaker = face(0.1, 0.15, 0.34, 0.2);
    const other = face(0.55, 0.5, 0.2, 0.12); // sits where a below-chin block would go
    const sc = scene(PORTRAIT, 5000, () => [other, speaker]);
    const r = chooseRegions(groups(5000), sc, 'auto')[0]!;
    expect(intersects(r, speaker)).toBe(false);
    expect(intersects(r, other)).toBe(false);
    expect(r.h).toBeGreaterThanOrEqual(0.14);
  });
});

describe('auto — landscape', () => {
  it('puts the block just right of the face, flush-left, centred on mouth level', () => {
    const f = face(0.2, 0.3, 0.15, 0.3);
    const r = chooseRegions(groups(4000), scene(LANDSCAPE, 4000, () => [f]), 'auto')[0]!;
    expect(r.x).toBeCloseTo(0.41, 2); // face right 0.35 + gap 0.4 × 0.15
    expect(r.x + r.w).toBeCloseTo(0.95, 5);
    const mouth = f.y + 0.72 * f.h;
    expect(r.y + r.h / 2).toBeCloseTo(mouth, 2);
    expect(r.y).toBeLessThan(f.y + 0.35 * f.h); // tall blocks can reach eye level
    expect(r).toMatchObject({ align: 'left', vAlign: 'middle' });
  });

  it('keeps the face gap within 0.04–0.08 of width', () => {
    const small = chooseRegions(groups(2000), scene(LANDSCAPE, 2000, () => [face(0.2, 0.3, 0.05, 0.1)]), 'auto')[0]!;
    const big = chooseRegions(groups(2000), scene(LANDSCAPE, 2000, () => [face(0.1, 0.2, 0.3, 0.5)]), 'auto')[0]!;
    expect(small.x - 0.25).toBeCloseTo(0.04, 5);
    expect(big.x - 0.4).toBeCloseTo(0.08, 5);
  });

  it('mirrors to the left side, flush-right, when the speaker is on the right', () => {
    const f = face(0.65, 0.3, 0.15, 0.3);
    const r = chooseRegions(groups(4000), scene(LANDSCAPE, 4000, () => [f]), 'auto')[0]!;
    expect(r.x).toBeCloseTo(0.05, 5);
    expect(r.x + r.w).toBeCloseTo(0.59, 2);
    expect(r.align).toBe('right');
  });

  it('a face near the top still gets a roomy (≥ 0.4) region', () => {
    const r = chooseRegions(groups(2000), scene(LANDSCAPE, 2000, () => [face(0.2, 0.02, 0.12, 0.15)]), 'auto')[0]!;
    expect(r.h).toBeGreaterThanOrEqual(0.4 - 1e-9);
    expect(r.y).toBeGreaterThanOrEqual(0.05);
  });

  it('centred face with no room on either side → lower third clear of the face', () => {
    const f = face(0.3, 0.1, 0.4, 0.5);
    const r = chooseRegions(groups(4000), scene(LANDSCAPE, 4000, () => [f]), 'auto')[0]!;
    expect(r.y).toBeGreaterThanOrEqual(0.62);
    expect(r.y + r.h).toBeLessThanOrEqual(0.95);
    expect(intersects(r, f)).toBe(false);
  });

  it('no face → lower third', () => {
    const r = chooseRegions(groups(3000), scene(LANDSCAPE, 3000, () => []), 'auto')[0]!;
    expect(r.y).toBeCloseTo(0.66, 5);
  });
});

describe('auto — stability', () => {
  it('small face jitter never changes the region from group to group', () => {
    let k = 0;
    const jitter = () => {
      k++;
      const d = ((k * 7919) % 11) / 1000 - 0.005; // ±0.005 deterministic noise
      return [face(0.35 + d, 0.18 - d, 0.3 + d, 0.2)];
    };
    const rs = chooseRegions(groups(20000, 900), scene(PORTRAIT, 20000, jitter), 'auto');
    expect(new Set(rs.map((r) => JSON.stringify(r))).size).toBe(1);
  });

  it('a single-frame detection glitch does not move the block', () => {
    const f = face(0.35, 0.18, 0.3, 0.2);
    const sc = scene(PORTRAIT, 8000, (t) => (t === 4000 ? [face(0.05, 0.6, 0.3, 0.2)] : [f]));
    const rs = chooseRegions(groups(8000, 800), sc, 'auto');
    expect(new Set(rs.map((r) => JSON.stringify(r))).size).toBe(1);
  });

  it('re-places at a scene cut', () => {
    const sc = scene(PORTRAIT, 8000, (t) => (t < 4000 ? [face(0.35, 0.18, 0.3, 0.2)] : [face(0.36, 0.5, 0.36, 0.27)]), [4000]);
    const gs = groups(8000, 1000);
    const rs = chooseRegions(gs, sc, 'auto');
    expect(rs[0]!.vAlign).toBe('top'); // below chin
    expect(rs[5]!.vAlign).toBe('bottom'); // above head
    expect(JSON.stringify(rs[0])).toBe(JSON.stringify(rs[3]));
    expect(JSON.stringify(rs[4])).toBe(JSON.stringify(rs[7]));
  });

  it('within a shot only moves after a large, sustained move (hysteresis)', () => {
    const sc = scene(PORTRAIT, 10000, (t) => (t < 5000 ? [face(0.35, 0.18, 0.3, 0.2)] : [face(0.36, 0.5, 0.36, 0.27)]));
    const plan = planAuto(sc);
    expect(plan).toHaveLength(2);
    expect(plan[1]!.startMs).toBe(5000);
  });

  it('a large but brief move (< sustain) does not split the shot', () => {
    const sc = scene(PORTRAIT, 10000, (t) => (t >= 5000 && t < 5500 ? [face(0.36, 0.5, 0.36, 0.27)] : [face(0.35, 0.18, 0.3, 0.2)]));
    expect(planAuto(sc)).toHaveLength(1);
  });
});

describe('helpers', () => {
  it('buildTracks links the same face across samples and ranks by area × persistence', () => {
    const big = face(0.1, 0.1, 0.3, 0.3);
    const small = face(0.7, 0.1, 0.1, 0.1);
    const tracks = buildTracks([
      { tMs: 0, faces: [small, big] },
      { tMs: 250, faces: [face(0.11, 0.1, 0.3, 0.3)] },
      { tMs: 500, faces: [small, face(0.12, 0.1, 0.3, 0.3)] },
    ]);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]!.faces).toHaveLength(3);
    expect(tracks[1]!.faces).toHaveLength(2);
  });

  it('avoidBoxes keeps the largest piece or gives up', () => {
    const r: Region = { x: 0.1, y: 0.1, w: 0.8, h: 0.8, align: 'center', vAlign: 'middle' };
    const out = avoidBoxes(r, [{ x: 0.1, y: 0.1, w: 0.8, h: 0.3 }], 0.2, 0.1)!;
    expect(out.y).toBeCloseTo(0.42, 5);
    expect(avoidBoxes(r, [{ x: 0, y: 0, w: 1, h: 1 }], 0.2, 0.1)).toBeNull();
  });
});

describe('auto — burned-in text', () => {
  const withText = (sc: SceneAnalysis, t: { x: number; y: number; w: number; h: number; fromMs: number; toMs: number }) => {
    sc.textRegions = [{ ...t, score: 0.99 }];
    return sc;
  };

  it('trims the above-head region to below a burned caption band at the top', () => {
    const f = face(0.36, 0.5, 0.36, 0.27); // low face → above head
    const sc = withText(scene(PORTRAIT, 6000, () => [f]), { x: 0.08, y: 0.11, w: 0.8, h: 0.15, fromMs: 0, toMs: 6000 });
    const r = chooseRegions(groups(6000), sc, 'auto')[0]!;
    expect(r.y).toBeGreaterThanOrEqual(0.26);
    expect(intersects(r, sc.textRegions![0]!)).toBe(false);
    expect(intersects(r, f)).toBe(false);
    expect(r.vAlign).toBe('bottom');
  });

  it('only avoids text while it is on screen', () => {
    const f = face(0.36, 0.5, 0.36, 0.27);
    const sc = withText(scene(PORTRAIT, 8000, () => [f], [4000]), { x: 0.08, y: 0.11, w: 0.8, h: 0.15, fromMs: 0, toMs: 3500 });
    const rs = chooseRegions(groups(8000, 1000), sc, 'auto');
    expect(rs[0]!.y).toBeGreaterThanOrEqual(0.26);
    expect(rs[5]!.y).toBeLessThan(0.26); // after the cut the caption is gone
  });

  it('never covers text even when nothing clears the speaker (fallback)', () => {
    // Face fills the frame; text band across the middle.
    const f = face(0.05, 0.1, 0.9, 0.75);
    const sc = withText(scene(PORTRAIT, 3000, () => [f]), { x: 0.0, y: 0.45, w: 1, h: 0.1, fromMs: 0, toMs: 3000 });
    const r = chooseRegions(groups(3000), sc, 'auto')[0]!;
    expect(intersects(r, sc.textRegions![0]!)).toBe(false);
  });

  it('landscape: text beside the face pushes the block to the other side or below', () => {
    const f = face(0.2, 0.3, 0.15, 0.3);
    const sc = withText(scene(LANDSCAPE, 4000, () => [f]), { x: 0.45, y: 0.1, w: 0.5, h: 0.8, fromMs: 0, toMs: 4000 });
    const r = chooseRegions(groups(4000), sc, 'auto')[0]!;
    expect(intersects(r, sc.textRegions![0]!)).toBe(false);
    expect(intersects(r, f)).toBe(false);
  });
});

describe('safe area (StyleOptions.safeArea → AutoOptions.safeArea)', () => {
  const social = { safeArea: SOCIAL_SAFE_AREA };
  const A = SOCIAL_SAFE_AREA;
  const S = { l: A.left, r: 1 - A.right, t: A.top, b: 1 - A.bottom }; // SOCIAL_SAFE_AREA as a rectangle
  const presets: Exclude<PositionPreset, 'auto'>[] = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'];
  const withText = (sc: SceneAnalysis, ...t: Array<{ x: number; y: number; w: number; h: number; fromMs: number; toMs: number }>) => ({
    ...sc,
    textRegions: t.map((b) => ({ ...b, score: 0.95 })),
  });

  it('is the frame minus its bands, with a 5 % floor; unset keeps the placement margins', () => {
    const r = safeRect(true, SOCIAL_SAFE_AREA);
    for (const k of ['l', 'r', 't', 'b'] as const) expect(r[k]).toBeCloseTo(S[k], 9);
    expect(safeRect(true, { top: 0, right: 0, bottom: 0, left: 0 })).toEqual({ l: 0.05, r: 0.95, t: 0.05, b: 0.95 });
    expect(safeRect(true)).toBe(PORTRAIT_SAFE);
    expect(safeRect(false)).toBe(LANDSCAPE_SAFE);
  });

  it('fixed presets stay inside it (portrait and landscape)', () => {
    for (const p of presets) {
      expect(inside(presetRegion(p, true, SOCIAL_SAFE_AREA), S), p).toBe(true);
      expect(inside(presetRegion(p, false, SOCIAL_SAFE_AREA), S), p).toBe(true);
      const rs = chooseRegions(groups(3000), scene(PORTRAIT, 3000, () => []), p, social);
      for (const r of rs) expect(inside(r, S), p).toBe(true);
    }
  });

  it('auto regions stay inside it whatever the face does (sweep)', () => {
    for (const portrait of [true, false]) {
      for (let y = 0.05; y < 0.8; y += 0.07) {
        for (const h of [0.12, 0.25, 0.4]) {
          for (const x of [0.05, 0.3, 0.55]) {
            const f = face(x, y, h * (portrait ? 0.56 : 1.78) * 0.8, h);
            const sc = scene(portrait ? PORTRAIT : LANDSCAPE, 3000, () => [f]);
            for (const r of chooseRegions(groups(3000), sc, 'auto', social)) expect(inside(r, S), `${portrait} ${x} ${y} ${h} ${JSON.stringify(r)}`).toBe(true);
          }
        }
      }
    }
  });

  it('portrait: when the chin band no longer fits above the bottom band, the block moves above the head', () => {
    const f = face(0.36, 0.38, 0.36, 0.27); // chin 0.65: 0.16 left before 0.84, 0.10 before 0.78
    const before = chooseRegions(groups(4000), scene(PORTRAIT, 4000, () => [f]), 'auto')[0]!;
    expect(before.y).toBeGreaterThan(f.y + f.h); // without a safe area: below the chin, into 0.78–0.84
    expect(before.y + before.h).toBeGreaterThan(0.78);
    const r = chooseRegions(groups(4000), scene(PORTRAIT, 4000, () => [f]), 'auto', social)[0]!;
    expect(r.y + r.h).toBeLessThanOrEqual(f.y);
    expect(r.y).toBeGreaterThanOrEqual(0.1 - 1e-9);
    expect(r.vAlign).toBe('bottom');
  });

  it('portrait: no room above or below → the region shrinks, still inside the bands', () => {
    const f = face(0.3, 0.2, 0.42, 0.5); // fills 0.20–0.70: 0.07 above (after 0.03 gap), 0.05 below
    const r = chooseRegions(groups(3000), scene(PORTRAIT, 3000, () => [f]), 'auto', social)[0]!;
    expect(inside(r, S)).toBe(true);
  });

  it('a glyph (logo, mic flag) is covered when avoiding it would gut the region; a text line never is', () => {
    const f = face(0.27, 0.15, 0.48, 0.38); // chin 0.53, like the podcast close-up
    const logo = { x: 0.48, y: 0.57, w: 0.13, h: 0.065, fromMs: 0, toMs: 4000 }; // 140 × 125 px "E" on the mic
    const r = chooseRegions(groups(4000), withText(scene(PORTRAIT, 4000, () => [f]), logo), 'auto', social)[0]!;
    expect(r.y).toBeCloseTo(0.56, 2); // right under the chin, over the logo…
    expect(r.y + r.h).toBeCloseTo(1 - SOCIAL_SAFE_AREA.bottom, 5);
    expect(r.w).toBeCloseTo(1 - SOCIAL_SAFE_AREA.left - SOCIAL_SAFE_AREA.right, 5);
    expect(r.vAlign).toBe('bottom'); // …but the block sits at its bottom: short blocks clear the logo
    expect(chooseRegions(groups(4000), scene(PORTRAIT, 4000, () => [f]), 'auto', social)[0]!.vAlign).toBe('top'); // no logo: hug the chin
    // The same box as a line of burned-in text (wide): never covered.
    const line = { ...logo, x: 0.2, w: 0.6 };
    const r2 = chooseRegions(groups(4000), withText(scene(PORTRAIT, 4000, () => [f]), line), 'auto', social)[0]!;
    expect(intersects(r2, line)).toBe(false);
    expect(inside(r2, S)).toBe(true);
    // A glyph near the region's edge is avoided when that costs little.
    const corner = { x: 0.78, y: 0.72, w: 0.06, h: 0.03, fromMs: 0, toMs: 4000 };
    const r3 = chooseRegions(groups(4000), withText(scene(PORTRAIT, 4000, () => [f]), corner), 'auto', social)[0]!;
    expect(intersects(r3, corner)).toBe(false);
  });
});


describe('caption placement across a cut', () => {
  it('re-lays a single cue on both sides of a rapid cut, avoiding the new face', () => {
    const left = face(0.15, 0.2, 0.2, 0.4);
    const right = face(0.65, 0.2, 0.2, 0.4);
    const sc = scene(LANDSCAPE, 2000, (t) => t < 1000 ? [left] : [right], [1000]);
    const cue: CaptionGroup = {
      id: 7, startMs: 950, endMs: 1800,
      words: [{ text: 'meaning', startMs: 980, endMs: 1400, confidence: null, tier: 'key' }],
    };
    const slices = planCaptionPlacement([cue], sc, 'auto');
    expect(slices.map(({ group }) => [group.startMs, group.endMs])).toEqual([[950, 1000], [1000, 1800]]);
    expect(slices.map(({ group }) => [group.animationStartMs, group.animationEndMs])).toEqual([[950, 1800], [950, 1800]]);
    expect(slices.every(({ group }) => group.words === cue.words)).toBe(true);
    expect(new Set(slices.map(({ group }) => group.id)).size).toBe(2);
    expect(slices[0]!.region.align).toBe('left');
    expect(slices[1]!.region.align).toBe('right');
    expect(intersects(slices[0]!.region, left)).toBe(false);
    expect(intersects(slices[1]!.region, right)).toBe(false);
  });
});


describe('portrait chest fallback', () => {
  it('offers a broad region below the chin without entering the right rail or bottom controls', () => {
    const speaker = face(0.14, 0.13, 0.72, 0.47);
    const sc = scene(PORTRAIT, 2000, () => [speaker]);
    const [placement] = planCaptionPlacement(groups(2000, 2000), sc, 'auto', { safeArea: SOCIAL_SAFE_AREA, bodyFallback: true });
    const body = placement!.bodyRegion!;
    expect(body.y).toBeGreaterThan(speaker.y + speaker.h);
    expect(intersects(body, speaker)).toBe(false);
    expect(body.w).toBeGreaterThan(0.6);
    expect(body.x + body.w).toBeLessThanOrEqual(1 - SOCIAL_SAFE_AREA.right);
    expect(body.y + body.h).toBeLessThanOrEqual(PORTRAIT_BODY_BOTTOM);
    expect(planCaptionPlacement(groups(2000, 2000), sc, 'auto', { safeArea: SOCIAL_SAFE_AREA })[0]!.bodyRegion).toBeUndefined();
  });

  it('does not offer the chest band when another face occupies it', () => {
    const sc = scene(PORTRAIT, 2000, () => [face(0.14, 0.13, 0.72, 0.47), face(0.08, 0.59, 0.84, 0.23)]);
    const [placement] = planCaptionPlacement(groups(2000, 2000), sc, 'auto', { safeArea: SOCIAL_SAFE_AREA, bodyFallback: true });
    expect(placement!.bodyRegion).toBeUndefined();
  });
});

describe('auto — objects and saliency (--avoid)', () => {
  // Landscape, speaker on the left: the default block sits right of the face.
  const f = face(0.2, 0.25, 0.14, 0.25);
  const base = () => scene(LANDSCAPE, 6000, () => [f]);
  const obj = (x: number, y: number, w: number, h: number) => ({ x, y, w, h, fromMs: 0, toMs: 6000, score: 0.5, label: 'cell phone' });

  it('never covers a detected object (hard, like text), and stays clear of the face', () => {
    const before = chooseRegions(groups(6000), base(), 'auto')[0]!;
    const phone = obj(0.62, 0.3, 0.12, 0.3); // inside the default right-of-face region
    expect(intersects(before, phone)).toBe(true);
    const sc = { ...base(), objects: [phone] };
    for (const r of chooseRegions(groups(6000), sc, 'auto')) {
      expect(intersects(r, phone)).toBe(false);
      expect(intersects(r, f)).toBe(false);
    }
    // Switched off: placed as before.
    const off = chooseRegions(groups(6000), sc, 'auto', { avoid: { text: true, objects: false, salient: true, bright: true } })[0]!;
    expect(off).toEqual(before);
  });

  it('only avoids an object in its own shot', () => {
    const phone = { ...obj(0.62, 0.3, 0.12, 0.3), fromMs: 3000, toMs: 6000 };
    const sc = { ...base(), cuts: [3000], objects: [phone] };
    const rs = chooseRegions(groups(6000, 1000), sc, 'auto');
    expect(intersects(rs[0]!, phone)).toBe(true); // 0–3 s: no phone yet
    expect(intersects(rs[4]!, phone)).toBe(false);
  });

  it('saliency moves a caption when there is room, but never loses it on a busy frame', () => {
    const before = chooseRegions(groups(6000), base(), 'auto')[0]!;
    // A salient blob in the top part of the right-of-face region: trimming it keeps most of it.
    const cols = 32, rows = 18;
    const data = new Array<number>(cols * rows).fill(0);
    for (let r = 2; r < 4; r++) for (let c = 22; c < 28; c++) data[r * cols + c] = 255;
    const sc = { ...base(), saliency: [{ fromMs: 0, toMs: 6000, cols, rows, data }] };
    const moved = chooseRegions(groups(6000), sc, 'auto')[0]!;
    const blob = { x: 22 / cols, y: 2 / rows, w: 6 / cols, h: 2 / rows };
    expect(intersects(before, blob)).toBe(true);
    expect(intersects(moved, blob)).toBe(false);
    // Everything salient: the caption is still placed, where it would have been.
    const busy = { ...base(), saliency: [{ fromMs: 0, toMs: 6000, cols, rows, data: new Array<number>(cols * rows).fill(255) }] };
    const kept = chooseRegions(groups(6000), busy, 'auto');
    expect(kept).toHaveLength(groups(6000).length);
    expect(kept[0]!.w * kept[0]!.h).toBeGreaterThan(0.1);
    expect(intersects(kept[0]!, f)).toBe(false);
  });

  it('a screen filling much of the frame is avoided only when that keeps most of the region', () => {
    const wall = obj(0.4, 0.0, 0.6, 0.5); // 0.30 of the frame
    const rs = chooseRegions(groups(6000), { ...base(), objects: [wall] }, 'auto');
    expect(rs[0]!.w * rs[0]!.h).toBeGreaterThan(0.1); // not squeezed into a sliver
  });

  it('keeps 9:16 captions inside the social safe area with objects around', () => {
    const pf = face(0.35, 0.2, 0.3, 0.17);
    const sc = { ...scene(PORTRAIT, 6000, () => [pf]), objects: [obj(0.1, 0.45, 0.2, 0.15)] };
    const s = safeRect(true, SOCIAL_SAFE_AREA);
    for (const r of chooseRegions(groups(6000), sc, 'auto', { safeArea: SOCIAL_SAFE_AREA })) {
      expect(inside(r, s)).toBe(true);
      expect(intersects(r, pf)).toBe(false);
    }
  });
});

describe('parseAvoid', () => {
  it('reads lists, all and none; faces are always on', () => {
    expect(parseAvoid('faces,text,objects,salient,bright')).toEqual(AVOID_ALL);
    expect(parseAvoid('all')).toEqual(AVOID_ALL);
    expect(parseAvoid('none')).toEqual({ text: false, objects: false, salient: false, bright: false });
    expect(parseAvoid('faces')).toEqual({ text: false, objects: false, salient: false, bright: false });
    expect(parseAvoid(' Objects , text')).toEqual({ text: true, objects: true, salient: false, bright: false });
  });
  it('rejects unknown names and empty values', () => {
    expect(() => parseAvoid('faces,logos')).toThrow(/unknown "logos"/);
    expect(() => parseAvoid('')).toThrow(/needs a value/);
  });
});

describe('auto — space awareness for contrast (bright backgrounds)', () => {
  // Jensen-like: speaker on the right, bright windows across the top, dark room below.
  const f = face(0.58, 0.12, 0.14, 0.26);
  const map = (cell: (row: number, col: number) => number) => {
    const cols = 32;
    const rows = 18;
    const data: number[] = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) data.push(cell(r, c));
    return { fromMs: 0, toMs: 4000, cols, rows, data };
  };
  const meanOf = (m: ReturnType<typeof map>, b: Box) => {
    let s = 0;
    let n = 0;
    for (let r = 0; r < m.rows; r++)
      for (let c = 0; c < m.cols; c++) {
        const cy = (r + 0.5) / m.rows;
        const cx = (c + 0.5) / m.cols;
        if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) (s += m.data[r * m.cols + c]!), n++;
      }
    return s / n / 255;
  };
  const withMap = (m: ReturnType<typeof map>, baseColor = '#f5f5f5') => ({ ...scene(LANDSCAPE, 4000, () => [f]), baseColor, brightness: [m] });

  it('moves white captions off bright windows to the darker part beside the speaker', () => {
    const m = map((r) => (r < 9 ? 245 : 50));
    const plain = chooseRegions(groups(4000), scene(LANDSCAPE, 4000, () => [f]), 'auto')[0]!;
    const r = chooseRegions(groups(4000), withMap(m), 'auto')[0]!;
    expect(meanOf(m, blockZone(plain))).toBeGreaterThan(BRIGHT_OK);
    expect(meanOf(m, blockZone(r))).toBeLessThan(meanOf(m, blockZone(plain)) - 0.12);
    expect(r.x + r.w).toBeLessThanOrEqual(f.x); // still beside the speaker, never on the face
    const seg = planAuto(withMap(m))[0]!;
    expect(seg.rule).toMatch(/\+darker$/);
  });

  it('keeps the usual spot when the background is already dark, or bright everywhere', () => {
    const plain = chooseRegions(groups(4000), scene(LANDSCAPE, 4000, () => [f]), 'auto')[0]!;
    expect(chooseRegions(groups(4000), withMap(map(() => 40)), 'auto')[0]).toEqual(plain);
    expect(chooseRegions(groups(4000), withMap(map(() => 235)), 'auto')[0]).toEqual(plain);
  });

  it('dark ink prefers the light part; --avoid without bright ignores brightness', () => {
    const m = map((r) => (r < 9 ? 30 : 230)); // dark top, light bottom
    const dark = chooseRegions(groups(4000), withMap(m, '#151515'), 'auto')[0]!;
    const plain = chooseRegions(groups(4000), scene(LANDSCAPE, 4000, () => [f]), 'auto')[0]!;
    expect(meanOf(m, blockZone(dark))).toBeGreaterThan(meanOf(m, blockZone(plain)) + 0.12);
    const flipped = map((r) => (r < 9 ? 240 : 50));
    const off = chooseRegions(groups(4000), withMap(flipped), 'auto', { avoid: { ...AVOID_ALL, bright: false } })[0]!;
    expect(off).toEqual(plain);
  });
});
