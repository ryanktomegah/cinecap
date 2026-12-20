// OWNER: Vision team. Caption placement: one Region per CaptionGroup.
import { salientBoxes } from './saliency.js';
import { meanBrightness } from './brightness.js';
import { PORTRAIT_BODY_BOTTOM, type Box, type BrightnessMap, type CaptionGroup, type Face, type PositionPreset, type Region, type SafeArea, type SceneAnalysis } from '../core/types.js';
export { PORTRAIT_BODY_BOTTOM } from '../core/types.js';

// ───────────────────────────── Safe areas & presets ─────────────────────────────

interface Safe {
  l: number;
  r: number;
  t: number;
  b: number;
}

/** Portrait: clear of the TikTok/Reels/Shorts UI (bottom ~16 % caption/buttons, right ~12 % action rail, top ~8 % tabs). */
export const PORTRAIT_SAFE: Safe = { l: 0.06, r: 0.88, t: 0.08, b: 0.84 };
/** Landscape: plain 5 % title-safe margins. */
export const LANDSCAPE_SAFE: Safe = { l: 0.05, r: 0.95, t: 0.05, b: 0.95 };

export const isPortrait = (scene: SceneAnalysis) => scene.video.height > scene.video.width;

const r4 = (v: number) => Math.round(v * 10000) / 10000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Margin kept on every side even when a safe area says less (`--safe-area none`): text never
 *  touches the frame edge. The plain 5 % title-safe convention. */
export const MIN_MARGIN = 0.05;

/**
 * The rectangle captions live in. Without a safe area: the placement's own margins. With one
 * (StyleOptions.safeArea, e.g. SOCIAL_SAFE_AREA for 9:16): exactly the frame minus its bands, each
 * at least MIN_MARGIN (and at most 0.45). Every region, auto or preset, stays inside it, so the
 * bands are never covered, like faces and burned-in text.
 */
export function safeRect(portrait: boolean, area?: SafeArea): Safe {
  if (!area) return portrait ? PORTRAIT_SAFE : LANDSCAPE_SAFE;
  const m = (v: number) => clamp(Number.isFinite(v) ? v : 0, MIN_MARGIN, 0.45);
  return { l: m(area.left), r: 1 - m(area.right), t: m(area.top), b: 1 - m(area.bottom) };
}

function region(x: number, y: number, w: number, h: number, align: Region['align'], vAlign: Region['vAlign']): Region {
  return { x: r4(x), y: r4(y), w: r4(w), h: r4(h), align, vAlign };
}

export function presetRegion(preset: Exclude<PositionPreset, 'auto'>, portrait: boolean, area?: SafeArea): Region {
  const s = safeRect(portrait, area);
  const W = s.r - s.l;
  const bandH = Math.min(portrait ? 0.24 : 0.28, s.b - s.t);
  const colW = Math.min(portrait ? 0.62 : 0.45, W);
  const vert = preset.startsWith('top') ? 'top' : preset.startsWith('bottom') ? 'bottom' : 'middle';
  const horiz = preset.endsWith('left') ? 'left' : preset.endsWith('right') ? 'right' : 'center';
  const y = vert === 'top' ? s.t : vert === 'bottom' ? s.b - bandH : (s.t + s.b) / 2 - bandH / 2;
  const x = horiz === 'left' ? s.l : horiz === 'right' ? s.r - colW : s.l;
  const w = horiz === 'center' ? W : colW;
  return region(x, y, w, bandH, horiz, vert);
}

// ───────────────────────────── Face tracks ─────────────────────────────

export interface TrackedFace extends Face {
  tMs: number;
}
export interface FaceTrack {
  faces: TrackedFace[];
  /** Σ area × score over its samples: "largest and most persistent". */
  weight: number;
}

const iou = (a: Box, b: Box) => {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const u = a.w * a.h + b.w * b.h - inter;
  return u > 0 ? inter / u : 0;
};
const centre = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Greedy IoU/centre-distance association of per-sample faces into tracks (one shot at a time). */
export function buildTracks(samples: Array<{ tMs: number; faces: Face[] }>, maxGapMs = 1500): FaceTrack[] {
  const tracks: Array<FaceTrack & { last: TrackedFace }> = [];
  for (const s of samples) {
    const used = new Set<number>();
    const faces = [...s.faces].sort((a, b) => b.w * b.h - a.w * a.h);
    for (const f of faces) {
      let best = -1;
      let bestScore = 0;
      tracks.forEach((t, i) => {
        if (used.has(i) || s.tMs - t.last.tMs > maxGapMs) return;
        const o = iou(t.last, f);
        const c1 = centre(t.last);
        const c2 = centre(f);
        const near = Math.hypot(c1.x - c2.x, c1.y - c2.y) < 0.6 * Math.max(t.last.h, f.h);
        const sc = o > 0.1 ? o + 1 : near ? 0.5 : 0;
        if (sc > bestScore) {
          bestScore = sc;
          best = i;
        }
      });
      const tf: TrackedFace = { ...f, tMs: s.tMs };
      if (best >= 0) {
        const t = tracks[best]!;
        t.faces.push(tf);
        t.last = tf;
        t.weight += f.w * f.h * f.score;
        used.add(best);
      } else {
        tracks.push({ faces: [tf], last: tf, weight: f.w * f.h * f.score });
        used.add(tracks.length - 1);
      }
    }
  }
  return tracks.map(({ faces, weight }) => ({ faces, weight })).sort((a, b) => b.weight - a.weight);
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length === 0 ? 0 : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const i = clamp(Math.round(q * (s.length - 1)), 0, s.length - 1);
  return s[i]!;
};

/** Median box (edge-wise) — robust to single bad detections. */
export function medianBox(boxes: Box[]): Box {
  const x0 = median(boxes.map((b) => b.x));
  const y0 = median(boxes.map((b) => b.y));
  const x1 = median(boxes.map((b) => b.x + b.w));
  const y1 = median(boxes.map((b) => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 10th–90th percentile extent: where the face actually travels during the segment. */
export function extentBox(boxes: Box[]): Box {
  const x0 = quantile(boxes.map((b) => b.x), 0.1);
  const y0 = quantile(boxes.map((b) => b.y), 0.1);
  const x1 = quantile(boxes.map((b) => b.x + b.w), 0.9);
  const y1 = quantile(boxes.map((b) => b.y + b.h), 0.9);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// ───────────────────────────── Segmentation (shots + hysteresis) ─────────────────────────────

export interface Segment {
  startMs: number;
  endMs: number;
  /** Speaker median box, null when no face in the segment. */
  speaker: Box | null;
  /** Speaker 10–90 % extent box (what must not be covered). */
  speakerExtent: Box | null;
  /** Other persistent faces in the segment (extent boxes). */
  others: Box[];
  /** Burned-in text lines overlapping the segment in time (never covered, like other faces). */
  text?: Box[];
  /**
   * Glyph-shaped text (a logo, a mic flag, a single letter: narrow and small, see TEXT_LINE_MIN_ASPECT):
   * avoided only when that keeps most of the region (GLYPH_KEEP), else covered.
   */
  glyphs?: Box[];
  /** Products and props in the shot (phones, bottles, screens): never covered, like text. */
  objects?: Box[];
  /** Eye-catching areas (saliency blobs, people excluded): avoided only when that keeps most of
   *  the region, like glyphs. A soft cost: a caption is never lost over them. */
  salient?: Box[];
  /** How bright the shot is where: light captions prefer its darker parts (dark ones, lighter). */
  bright?: BrightnessMap;
  /** The caption ink is dark (prefer light backgrounds instead). */
  inkDark?: boolean;
}

/** What placement keeps clear of, besides faces (always on). Default: all on. */
export interface AvoidSet {
  text: boolean;
  objects: boolean;
  salient: boolean;
  /** Backgrounds the caption ink cannot stand out on (bright windows behind white text). */
  bright: boolean;
}
export const AVOID_ALL: AvoidSet = { text: true, objects: true, salient: true, bright: true };

/**
 * `--avoid` value → AvoidSet: a comma list of faces, text, objects, salient (any order), "all", or
 * "none" (= faces only: faces are always avoided, so "none" and "faces" mean the same).
 */
export function parseAvoid(v: string): AvoidSet {
  const items = v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (items.length === 0) throw new Error('--avoid needs a value: faces,text,objects,salient,bright, all or none');
  if (items.length === 1 && items[0] === 'all') return { ...AVOID_ALL };
  if (items.length === 1 && items[0] === 'none') return { text: false, objects: false, salient: false, bright: false };
  const known = new Set(['faces', 'text', 'objects', 'salient', 'bright']);
  const bad = items.filter((x) => !known.has(x));
  if (bad.length) throw new Error(`--avoid: unknown "${bad.join('", "')}" (use faces, text, objects, salient, bright, all or none)`);
  return { text: items.includes('text'), objects: items.includes('objects'), salient: items.includes('salient'), bright: items.includes('bright') };
}

/**
 * An object box bigger than this share of the frame (a wall screen filling the shot) is treated
 * like a glyph (avoided only when that keeps most of the region): avoiding it outright would
 * push captions to the frame's edges. The phone on a stand in clip4 is 0.10, the panel's stage
 * screen 0.055.
 */
export const OBJECT_HARD_MAX_AREA = 0.15;

/**
 * A detected text box is a glyph, not text, when it is narrower than this (width / height in
 * pixels) *and* smaller than GLYPH_MAX_AREA of the frame. Measured: burned-in caption lines and
 * blocks 2.3–3.1 on the fixtures; the podcast's mic-flag logo "E" 1.17 and 0.8 % of the frame (it
 * sat on the speaker's chest and pushed every 9:16 caption into the social app's bottom band); the
 * two-people false positive (a moving shop sign) 0.62 and 0.7 %. A tall block of many lines can be
 * narrow too, but it is big, so it stays text.
 */
export const TEXT_LINE_MIN_ASPECT = 1.6;
export const GLYPH_MAX_AREA = 0.02;
/** A glyph is avoided when the region keeps at least this share of its area doing so. Else it may
 *  be covered, and the block is anchored at the region's far end from it. */
export const GLYPH_KEEP = 0.75;

export interface AutoOptions {
  /** Speaker centre must move more than this (normalised) to re-place within a shot. Default 0.12. */
  moveThreshold?: number;
  /** Face height must change by this ratio to re-place within a shot. Default 1.35. */
  scaleThreshold?: number;
  /** …and stay moved this long. Default 750 ms. */
  sustainMs?: number;
  /** Minimum segment length within a shot. Default 1000 ms. */
  minSegmentMs?: number;
  /**
   * A non-speaker face is avoided when its track is present in at least this share of a segment's
   * samples. Default 0.1: handheld footage fragments tracks, and 0.25 left 9 % of the two-people
   * clip's face samples overlapping the caption region (0 % at 0.1).
   */
  otherPresence?: number;
  /** Bands captions must stay out of (StyleOptions.safeArea); unset = the placement's own margins. */
  safeArea?: SafeArea;
  /** In a portrait social layout, allow a lower chest band when the primary region is too small. */
  bodyFallback?: boolean;
  /** What to keep clear of besides faces. Default AVOID_ALL. */
  avoid?: AvoidSet;
}

type AutoParams = Required<Omit<AutoOptions, 'safeArea' | 'bodyFallback' | 'avoid'>>;

const AUTO_DEFAULTS: AutoParams = {
  moveThreshold: 0.12,
  scaleThreshold: 1.35,
  sustainMs: 750,
  minSegmentMs: 1000,
  otherPresence: 0.1,
};

export function computeSegments(scene: SceneAnalysis, options: AutoOptions = {}): Segment[] {
  const o = { ...AUTO_DEFAULTS, ...options };
  const avoid = options.avoid ?? AVOID_ALL;
  const inkDark = hexLuma(scene.baseColor) < 0.45;
  const end = Math.max(scene.video.durationMs, ...scene.faces.map((f) => f.tMs + 1), 1);
  const bounds = [0, ...scene.cuts.filter((c) => c > 0 && c < end).sort((a, b) => a - b), end];
  const segments: Segment[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s0 = bounds[i]!;
    const s1 = bounds[i + 1]!;
    if (s1 <= s0) continue;
    const samples = scene.faces.filter((f) => f.tMs >= s0 && f.tMs < s1);
    for (const seg of segmentShot(samples, s0, s1, o)) {
      const during = <T extends { fromMs: number; toMs: number }>(xs: T[] | undefined) =>
        (xs ?? []).filter((t) => t.fromMs < seg.endMs && t.toMs > seg.startMs);
      const live = avoid.text ? during(scene.textRegions) : [];
      const box = ({ x, y, w, h }: Box): Box => ({ x, y, w, h });
      const isLine = (t: Box) =>
        t.w * scene.video.width >= TEXT_LINE_MIN_ASPECT * t.h * scene.video.height || t.w * t.h >= GLYPH_MAX_AREA;
      const text = live.filter(isLine).map(box);
      const glyphs = live.filter((t) => !isLine(t)).map(box);
      const things = avoid.objects ? during(scene.objects).map(box) : [];
      const objects = things.filter((b) => b.w * b.h <= OBJECT_HARD_MAX_AREA);
      glyphs.push(...things.filter((b) => b.w * b.h > OBJECT_HARD_MAX_AREA));
      // The saliency map of the shot this segment lies in (maps are per shot, segments split shots).
      const map = avoid.salient ? (scene.saliency ?? []).find((m) => m.fromMs <= seg.startMs && m.toMs > seg.startMs) : undefined;
      const salient = map ? salientBoxes(map).filter((b) => !objects.some((ob) => overlapsBox(b, ob))) : [];
      const bright = avoid.bright ? (scene.brightness ?? []).find((m) => m.fromMs <= seg.startMs && m.toMs > seg.startMs) : undefined;
      segments.push({
        ...seg,
        ...(bright ? { bright, inkDark } : {}),
        ...(text.length ? { text } : {}),
        ...(glyphs.length ? { glyphs } : {}),
        ...(objects.length ? { objects } : {}),
        ...(salient.length ? { salient } : {}),
      });
    }
  }
  return segments;
}

function segmentShot(
  samples: Array<{ tMs: number; faces: Face[] }>,
  s0: number,
  s1: number,
  o: AutoParams,
): Segment[] {
  const tracks = buildTracks(samples);
  if (tracks.length === 0) return [{ startMs: s0, endMs: s1, speaker: null, speakerExtent: null, others: [] }];

  // Speaker sequence: at each sample, the face of the heaviest track present. Tracks are ranked
  // over the whole shot, so a briefly missed main speaker does not hand over for long, and a
  // speaker who moves far (track break) is still followed.
  const byTime = new Map<number, { face: TrackedFace; track: number }>();
  tracks.forEach((t, ti) => {
    for (const f of t.faces) if (!byTime.has(f.tMs)) byTime.set(f.tMs, { face: f, track: ti });
  });
  const seq = [...byTime.values()].sort((a, b) => a.face.tMs - b.face.tMs);
  const sp = seq.map((e) => e.face);

  // Smoothed speaker box per sample (median over ±sustain/2) → hysteresis split points.
  const half = o.sustainMs / 2;
  const smooth = sp.map((f) => medianBox(sp.filter((g) => Math.abs(g.tMs - f.tMs) <= half)));
  const splits: number[] = [];
  let anchor = smooth[0]!;
  let segStart = s0;
  let runStart = -1;
  for (let i = 0; i < sp.length; i++) {
    const b = smooth[i]!;
    const t = sp[i]!.tMs;
    const ca = centre(anchor);
    const cb = centre(b);
    const ratio = Math.max(b.h / anchor.h, anchor.h / b.h);
    const moved = Math.hypot(ca.x - cb.x, ca.y - cb.y) > o.moveThreshold || ratio > o.scaleThreshold;
    if (!moved) {
      runStart = -1;
      continue;
    }
    if (runStart < 0) runStart = i;
    const runT = sp[runStart]!.tMs;
    if (t - runT >= o.sustainMs - 1 && runT - segStart >= o.minSegmentMs && s1 - runT >= o.minSegmentMs) {
      splits.push(runT);
      segStart = runT;
      anchor = smooth[i]!;
      runStart = -1;
    }
  }

  const edges = [s0, ...splits, s1];
  const out: Segment[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i]!;
    const b = edges[i + 1]!;
    const inSeg = seq.filter((e) => e.face.tMs >= a && e.face.tMs < b);
    const nSamples = Math.max(1, samples.filter((s) => s.tMs >= a && s.tMs < b).length);
    // Segment speaker = the track that is "speaker" most often here; its own boxes only, so a
    // momentary handover never stretches the extent across two people.
    const votes = new Map<number, number>();
    for (const e of inSeg) votes.set(e.track, (votes.get(e.track) ?? 0) + 1);
    const main = [...votes.entries()].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0]?.[0];
    const mine = main === undefined ? [] : tracks[main]!.faces.filter((f) => f.tMs >= a && f.tMs < b);
    const others = tracks
      .filter((_, ti) => ti !== main)
      .map((t) => t.faces.filter((f) => f.tMs >= a && f.tMs < b))
      .filter((fs) => fs.length > 0 && fs.length / nSamples >= o.otherPresence)
      .map((fs) => extentBox(fs));
    out.push({
      startMs: a,
      endMs: b,
      speaker: mine.length ? medianBox(mine) : null,
      speakerExtent: mine.length ? extentBox(mine) : null,
      others,
    });
  }
  return out;
}

// ───────────────────────────── Geometry per segment ─────────────────────────────

const PAD = 0.02;

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w + PAD && b.x - PAD < a.x + a.w && a.y < b.y + b.h + PAD && b.y - PAD < a.y + a.h;
const overlapsBox = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Trims `r` so it no longer touches any obstacle, keeping the largest remaining piece
 * (above / below / left / right of each obstacle). Returns null if nothing ≥ min size is left.
 */
export function avoidBoxes(r: Region, obstacles: Box[], minW: number, minH: number): Region | null {
  let cur: Region | null = r;
  for (const ob of obstacles) {
    if (!cur || !overlaps(cur, ob)) continue;
    const c: Region = cur;
    const pieces: Region[] = [
      { ...c, h: ob.y - PAD - c.y }, // above
      { ...c, y: ob.y + ob.h + PAD, h: c.y + c.h - (ob.y + ob.h + PAD) }, // below
      { ...c, w: ob.x - PAD - c.x }, // left
      { ...c, x: ob.x + ob.w + PAD, w: c.x + c.w - (ob.x + ob.w + PAD) }, // right
    ].filter((p) => p.w >= minW && p.h >= minH);
    pieces.sort((p, q) => q.w * q.h - p.w * p.h);
    cur = pieces[0] ? region(pieces[0].x, pieces[0].y, pieces[0].w, pieces[0].h, c.align, c.vAlign) : null;
  }
  return cur;
}

export interface Placement {
  region: Region;
  /** Which rule produced it (debug). */
  rule: string;
}

/**
 * Max height of a portrait auto region: keeps the block near its anchor instead of floating in a tall
 * box, yet roomy enough for the editorial looks (base size up to 0.086 × width, 3× key line ≈ 0.15 of
 * the height in 9:16, plus two small lines).
 */
const MAX_H_PORTRAIT = 0.36;
const MIN_H_PORTRAIT = 0.14;
/** Portrait block width: the full safe band (0.06–0.88) so big key words rarely need shrinking. */
const W_PORTRAIT = 0.82;

export function placeSegment(seg: Segment, portrait: boolean, area?: SafeArea): Placement {
  const candidates: Placement[] = [];
  const keepOut = [...seg.others, ...(seg.text ?? [])]; // never covered
  // Objects: cut out of whichever region the rules pick, but they never send the caption to
  // another candidate (the founder rejects placement jumps, and on the panel a jump from the dark
  // backdrop to the light stage floor cost contrast). When no usable piece is left, the block is
  // anchored at the far end from the object instead.
  const objects = seg.objects ?? [];
  const obstacles = [...(seg.speakerExtent ? [seg.speakerExtent] : []), ...keepOut];
  // Glyphs, very big objects and salient areas: avoided only when that keeps most of the region.
  const glyphs = [...(seg.glyphs ?? []), ...(seg.salient ?? [])];

  if (portrait) {
    const s = safeRect(true, area);
    const W = s.r - s.l; // the full safe band (W_PORTRAIT without a safe area)
    const lowerH = Math.min(0.24, s.b - s.t);
    const lower = {
      region: region(s.l, clamp(0.56, s.t, s.b - lowerH), W, lowerH, 'center', 'middle'),
      rule: 'portrait-lower-middle',
    };
    if (seg.speaker && seg.speakerExtent) {
      const f = seg.speaker;
      const ext = seg.speakerExtent;
      const cx = clamp(f.x + f.w / 2, s.l + W / 2, s.r - W / 2);
      const top = ext.y + ext.h + 0.03;
      const belowH = Math.min(s.b - top, MAX_H_PORTRAIT);
      if (belowH >= MIN_H_PORTRAIT) {
        candidates.push({ region: region(cx - W / 2, top, W, belowH, 'center', 'top'), rule: 'portrait-below-chin' });
      }
      const bottom = Math.min(ext.y - 0.03, s.b); // a face low in the frame: still end above the safe bottom
      const aboveTop = Math.max(s.t, bottom - MAX_H_PORTRAIT);
      if (bottom - aboveTop >= MIN_H_PORTRAIT) {
        candidates.push({ region: region(cx - W / 2, aboveTop, W, bottom - aboveTop, 'center', 'bottom'), rule: 'portrait-above-head' });
      }
      candidates.push(lower);
      // Last resort when the face fills the frame: whichever gap is bigger, even if small.
      const gaps: Placement[] = [];
      if (s.b - top > 0.06) gaps.push({ region: region(cx - W / 2, top, W, s.b - top, 'center', 'top'), rule: 'portrait-below-chin-tight' });
      if (bottom - s.t > 0.06) gaps.push({ region: region(cx - W / 2, s.t, W, bottom - s.t, 'center', 'bottom'), rule: 'portrait-above-head-tight' });
      gaps.sort((p, q) => q.region.h - p.region.h);
      candidates.push(...gaps);
    } else {
      candidates.push(lower);
    }
  } else {
    const s = safeRect(false, area);
    if (seg.speaker && seg.speakerExtent) {
      const f = seg.speaker;
      const ext = seg.speakerExtent;
      // Calibrated on the reference reel (16:9): the block starts 0.04–0.08 of width beside the face
      // box (scaled with face size), single lines sit at mouth level and tall headline blocks reach up
      // to about eye level. A region vertically centred on the mouth gives both: layout centres the
      // block (vAlign 'middle'), so a one-liner lands on the mouth line and a 3–4 line block grows
      // symmetrically past the eyes. Lines are flush toward the face (text grows away from it).
      const gap = clamp(0.4 * f.w, 0.04, 0.08);
      const mouthY = f.y + 0.72 * f.h;
      const half = Math.min(0.35, mouthY - s.t, s.b - mouthY);
      let y0 = mouthY - half;
      let H = 2 * half;
      if (H < 0.4) {
        H = Math.min(0.4, s.b - s.t);
        y0 = clamp(mouthY - H / 2, s.t, s.b - H);
      }
      const rightX = ext.x + ext.w + gap;
      const leftX = ext.x - gap;
      const right = { region: region(rightX, y0, s.r - rightX, H, 'left', 'middle'), rule: 'landscape-beside-right' };
      const left = { region: region(s.l, y0, leftX - s.l, H, 'right', 'middle'), rule: 'landscape-beside-left' };
      const sides = s.r - rightX >= leftX - s.l ? [right, left] : [left, right];
      candidates.push(...sides.filter((c) => c.region.w >= 0.25));
    }
    // Lower third: 0.29 tall ending at the safe bottom (0.66–0.95 without a safe area).
    const thirdH = Math.min(0.29, s.b - s.t);
    candidates.push({ region: region(s.l, s.b - thirdH, s.r - s.l, thirdH, 'center', 'bottom'), rule: 'landscape-lower-third' });
    candidates.push({ region: region(s.l, s.t, s.r - s.l, Math.min(0.26, s.b - s.t), 'center', 'top'), rule: 'landscape-top-band' });
  }

  const minW = portrait ? 0.4 : 0.25;
  const minH = portrait ? MIN_H_PORTRAIT : 0.16;
  // Glyphs (logos, mic flags) are avoided when that keeps most of the region, else covered.
  const area2 = (r: Region) => r.w * r.h;
  // Covered: anchor the block at the far end from what it covers, so short blocks clear it (a mic
  // flag just under the chin: one-liners sit on the sweater below it) and only tall ones reach it.
  const farEnd = (base: Region, boxes: Box[]): Region => {
    const mid = base.y + base.h / 2;
    const hit = boxes.filter((g) => g.x < base.x + base.w && base.x < g.x + g.w && g.y < base.y + base.h && base.y < g.y + g.h);
    if (hit.length === 0) return base;
    const above = hit.every((g) => g.y + g.h / 2 < mid);
    const below = hit.every((g) => g.y + g.h / 2 >= mid);
    if (base.vAlign === 'top' && above) return { ...base, vAlign: 'bottom' };
    if (base.vAlign === 'bottom' && below) return { ...base, vAlign: 'top' };
    return base;
  };
  const avoid = (r: Region, hard: Box[], mh: number): Region | null => {
    let base = avoidBoxes(r, hard, minW, mh);
    if (!base) return null;
    if (objects.length) base = avoidBoxes(base, objects, minW, mh) ?? farEnd(base, objects);
    if (glyphs.length === 0) return base;
    const clear = avoidBoxes(base, glyphs, minW, mh);
    if (clear && area2(clear) >= GLYPH_KEEP * area2(base)) return clear;
    return farEnd(base, glyphs);
  };
  const valid: Array<{ p: Placement; rank: number; base: Region }> = [];
  candidates.forEach((c, rank) => {
    const r = avoid(c.region, obstacles, minH);
    if (r) valid.push({ p: { region: r, rule: c.rule }, rank, base: c.region });
  });
  if (valid.length) {
    if (!seg.bright) return valid[0]!.p;
    const s = safeRect(portrait, area);
    // Landscape side columns can also slide up or down beside the speaker (they stay beside it).
    const shift = (base: Region, dy: number) => {
      const y = clamp(base.y + dy, s.t, s.b - base.h);
      return y === base.y ? null : avoid({ ...base, y: r4(y) }, obstacles, minH);
    };
    return darkestPlacement(valid, seg.bright, !!seg.inkDark, (v) =>
      !portrait && v.p.rule.startsWith('landscape-beside')
        ? [-0.15, -0.1, -0.05, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3].map((dy) => shift(v.base, dy)).filter((r): r is Region => !!r)
        : [],
    );
  }
  // Nothing clears every face (crowded frame): accept the first candidate, avoiding only
  // non-speaker faces and burned-in text (the speaker may be overlapped as a last resort).
  for (const c of candidates) {
    const r = avoid(c.region, keepOut, 0.08);
    if (r) return { region: r, rule: c.rule + '+overlap' };
  }
  // Still nothing: any safe-area band that clears faces and text.
  for (const p of ['bottom', 'center', 'top'] as const) {
    const r = avoid(presetRegion(p, portrait, area), keepOut, 0.08);
    if (r) return { region: r, rule: `fallback-${p}` };
  }
  return candidates[0] ?? { region: presetRegion('bottom', portrait, area), rule: 'fallback' };
}

/** Below this (0..1, the cells' p90 luma) the caption ink already stands out: nothing changes.
 *  Calibrated: approved placements over window blinds scored 0.50–0.67; blown-out windows 0.73–0.86. */
export const BRIGHT_OK = 0.7;
/** A darker option must be at least this much darker to be worth a different spot. */
export const BRIGHT_GAIN = 0.12;

/** Rec. 709 luma (0..1, encoded) of a #rrggbb colour; unknown = light. */
function hexLuma(hex: string | undefined): number {
  const m = /^#?([0-9a-f]{6})/i.exec(hex ?? '');
  if (!m) return 1;
  const n = parseInt(m[1]!, 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}

/** The part of a region a block actually covers: it hugs the anchored end, about half the height. */
export function blockZone(r: Region): Box {
  const h = Math.min(r.h, Math.max(0.16, 0.5 * r.h));
  const y = r.vAlign === 'top' ? r.y : r.vAlign === 'bottom' ? r.y + r.h - h : r.y + (r.h - h) / 2;
  return { x: r.x, y, w: r.w, h };
}

/**
 * Space awareness for contrast: the first valid candidate stays unless the caption would sit on a
 * background its ink cannot stand out on (BRIGHT_OK) and a clearly darker option exists
 * (BRIGHT_GAIN): the same region anchored at its darker end, the side column slid beside the
 * speaker, or a later candidate. Earlier candidates win ties (rank penalty), so a caption only
 * moves when the gain is real, and a shot that is bright everywhere keeps its usual spot.
 */
export function darkestPlacement<V extends { p: Placement; rank: number; base: Region }>(
  valid: V[],
  map: BrightnessMap,
  inkDark: boolean,
  extra: (v: V) => Region[] = () => [],
): Placement {
  const score = (r: Region) => {
    const b = meanBrightness(map, blockZone(r));
    return inkDark ? 1 - b : b;
  };
  const first = valid[0]!.p;
  const s0 = score(first.region);
  if (s0 <= BRIGHT_OK) return first;
  let best = first;
  let bestCost = s0;
  for (const v of valid) {
    const options: Region[] = [v.p.region, ...extra(v)];
    for (const r of [...options]) {
      if (r.h >= 0.3) for (const a of ['top', 'bottom', 'middle'] as const) if (a !== r.vAlign) options.push({ ...r, vAlign: a });
    }
    for (const r of options) {
      // Another candidate is a different kind of spot (a lower third over the speaker's body, whose
      // dark clothes are not free space): it must win by a lot. Sliding or re-anchoring the same
      // spot is cheap.
      const cost = score(r) + 0.15 * v.rank + (r === v.p.region ? 0 : 0.02);
      if (cost < bestCost) {
        bestCost = cost;
        best = { region: r, rule: v.p.rule };
      }
    }
  }
  if (best === first || score(best.region) > s0 - BRIGHT_GAIN) return first;
  return { region: best.region, rule: `${best.rule}+darker` };
}

const sameRegion = (a: Region, b: Region, tol = 0.03) =>
  Math.abs(a.x - b.x) < tol && Math.abs(a.y - b.y) < tol && Math.abs(a.w - b.w) < tol && Math.abs(a.h - b.h) < tol &&
  a.align === b.align && a.vAlign === b.vAlign;

/** Segments with their placement; consecutive near-identical regions are snapped to one value. */
export function planAuto(scene: SceneAnalysis, options: AutoOptions = {}): Array<Segment & Placement> {
  const portrait = isPortrait(scene);
  const out: Array<Segment & Placement> = [];
  for (const seg of computeSegments(scene, options)) {
    const p = placeSegment(seg, portrait, options.safeArea);
    const prev = out[out.length - 1];
    if (prev && sameRegion(prev.region, p.region)) p.region = prev.region;
    out.push({ ...seg, ...p });
  }
  return out;
}

/**
 * One Region per group (index-aligned). Fixed presets ignore faces; 'auto' places per segment
 * (shot, split further only on sustained large speaker moves) and assigns each group by its start
 * time, so every group of a segment gets the identical Region — no group-to-group jitter.
 */
export function chooseRegions(
  groups: CaptionGroup[],
  scene: SceneAnalysis,
  preset: PositionPreset,
  options: AutoOptions = {},
): Region[] {
  const portrait = isPortrait(scene);
  if (preset !== 'auto') {
    const r = presetRegion(preset, portrait, options.safeArea);
    return groups.map(() => ({ ...r }));
  }
  const plan = planAuto(scene, options);
  return groups.map((g) => {
    const seg = plan.find((s) => g.startMs >= s.startMs && g.startMs < s.endMs) ?? (g.startMs < 0 ? plan[0] : plan[plan.length - 1]);
    return { ...(seg ? seg.region : placeSegment({ startMs: 0, endMs: 0, speaker: null, speakerExtent: null, others: [] }, portrait, options.safeArea).region) };
  });
}

/** When the primary social area is crowded, the lower chest may still be usable. The same
 * side margins are kept and the bottom controls retain 18% of the frame. */
interface CaptionPlacement {
  group: CaptionGroup;
  region: Region;
  sourceIndex: number;
  faces: Box[];
  bodyRegion?: Region;
}

function portraitBodyRegion(seg: Segment, faces: Box[], safe: Safe): Region | undefined {
  if (!seg.speakerExtent) return undefined;
  const top = Math.max(safe.t, seg.speakerExtent.y + seg.speakerExtent.h + 0.025);
  // A little inset inside the fallback area leaves room for entrance animation and underlines.
  const bottom = PORTRAIT_BODY_BOTTOM - 0.012;
  if (bottom - top < 0.075) return undefined;
  const body = region(safe.l + 0.012, top, safe.r - safe.l - 0.024, bottom - top, 'center', 'top');
  return avoidBoxes(body, [...faces, ...(seg.text ?? []), ...(seg.glyphs ?? []), ...(seg.objects ?? [])], 0.40, 0.075) ?? undefined;
}

/** A spoken caption may occupy more than one shot, but every visual layout belongs to one
 * placement segment. Preserve the original words and animation timing across these slices. */
export function planCaptionPlacement(
  groups: CaptionGroup[],
  scene: SceneAnalysis,
  preset: PositionPreset,
  options: AutoOptions = {},
): CaptionPlacement[] {
  const portrait = isPortrait(scene);
  if (preset !== 'auto') {
    const region = presetRegion(preset, portrait, options.safeArea);
    return groups.map((group, sourceIndex) => ({ group, sourceIndex, region: { ...region }, faces: [] }));
  }
  const plan = planAuto(scene, options);
  let nextId = groups.reduce((max, group) => Math.max(max, group.id), -1) + 1;
  const slices: CaptionPlacement[] = [];
  groups.forEach((group, sourceIndex) => {
    const segments = plan.filter((seg) => seg.startMs < group.endMs && seg.endMs > group.startMs);
    segments.forEach((seg, index) => {
      const startMs = Math.max(group.startMs, seg.startMs);
      const endMs = Math.min(group.endMs, seg.endMs);
      const split = startMs !== group.startMs || endMs !== group.endMs;
      const slice = split ? {
        ...group, id: index === 0 ? group.id : nextId++, startMs, endMs,
        animationStartMs: group.animationStartMs ?? group.startMs,
        animationEndMs: group.animationEndMs ?? group.endMs,
      } : group;
      const samples = scene.faces.filter((sample) => sample.tMs >= Math.max(seg.startMs, startMs - 100) &&
        sample.tMs < Math.min(seg.endMs, endMs + 100));
      // A slice shorter than the sampling interval still uses the faces of its own shot.
      const faces = samples.length ? samples.flatMap((sample) => sample.faces) : [
        ...(seg.speakerExtent ? [seg.speakerExtent] : []), ...seg.others,
      ];
      // Shot-wide percentiles deliberately ignore outliers. A caption that would hit one of the
      // actual detected faces must have its own safer region, even inside a stable shot.
      const guarded = avoidBoxes(seg.region, faces, 0.18, 0.10);
      const fallback = guarded ?? placeSegment({ ...seg, others: [...seg.others, ...faces] }, portrait, options.safeArea).region;
      const safe = safeRect(portrait, options.safeArea);
      const wholeFrame = region(safe.l, safe.t, safe.r - safe.l, safe.b - safe.t, 'center', 'middle');
      const finalRegion = avoidBoxes(fallback, faces, 0.08, 0.06) ??
        avoidBoxes(wholeFrame, [...faces, ...(seg.text ?? []), ...(seg.objects ?? [])], 0.08, 0.06) ?? fallback;
      const bodyRegion = portrait && options.bodyFallback ? portraitBodyRegion(seg, faces, safe) : undefined;
      slices.push({ group: slice, sourceIndex, region: finalRegion, faces, ...(bodyRegion ? { bodyRegion } : {}) });
    });
  });
  return slices;
}
