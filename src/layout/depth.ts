// OWNER: Typography team. Depth: which words may go behind the speaker, and the "tuck" that lets a
// big key word overlap the person a little (the reel cuts the "d" of "death." along the shoulder,
// the "a" of "against" under the arm). Layout has no person matte, only face boxes, so the person
// is estimated from the face box; the renderer applies the real matte and its legibility guard.
import { createCanvas } from '@napi-rs/canvas';
import type { Box, LaidOutWord, MatteSource, SceneAnalysis, StyleOptions } from '../core/types.js';
import { cssFont } from './fonts.js';
import { DECORATION, underlineTop } from './engine.js';

/**
 * Person silhouette estimated from a face box (face width fw, height fh, centre cx):
 * - head: an ellipse from 0.2 fh above the face box (hair / skull; measured on real mattes the
 *   crown sits 0–0.1 fh above a detector's box on close-ups, render measured more on its proof
 *   speaker) down to the chin, half-width
 *   0.55 fw (ears and hair are a little wider than the detector's box);
 * - neck: half-width 0.35 fw at the chin;
 * - shoulders: rounding out from the neck to 1.4 fw either side of the face centre, reached
 *   0.5 fh under the chin, and constant below (the brief's 1.2–1.6 face widths).
 */
export const SILHOUETTE = {
  headTop: 0.2,
  headHalfWidth: 0.55,
  neckHalfWidth: 0.35,
  shoulderHalfWidth: 1.4,
  shoulderDrop: 0.5,
};

/**
 * Tuck targets and limits. Legibility decides the depth of a cut, so it is measured where it
 * matters: beside the person, in the word's leading letter (the one nearest the speaker; the reel
 * cuts ≈ 0.4 of the "d" of "death.", ≈ 6 % of the word); above the head, in the word's ink height.
 */
export const TUCK = {
  /** Side: share of the leading letter's cell behind the person (mean over its rows). */
  side: { low: 0.15, target: 0.3, high: 0.5 },
  /** Above the head: share of the word's ink height under the top of the head. */
  above: { low: 0.15, target: 0.25, high: 0.35 },
  /** The ink area behind the person stays under this × style.depthMaxCover, so the renderer's
   *  legibility guard keeps the word behind. */
  guardShare: 0.8,
  /** The key line may hang out of the block (or pull back) by at most this share of its width. */
  maxHang: 0.25,
  /** Side: the block may slide up or down inside its region by at most this × the key size. */
  maxSlide: 0.75,
  /** Above: the block may move toward the head (or back up, when it starts too deep in the hair) by
   *  at most this × the key word's ink height. Vision's above-head region ends ≈ 0.03 of the frame
   *  height above the face box and on close-ups the crown sits at the box's top, so reaching 15 %
   *  into the crown takes up to ≈ 0.8 ink heights (portrait fixture). */
  maxDrop: 1,
  /** Face clearance: max(this × frame width, faceMarginFw × face width). */
  faceMarginW: 0.01,
  faceMarginFw: 0.08,
  /** Frame edge kept clear (× frame width). */
  frameMargin: 0.015,
  /** Ink only sometimes covered (danger − reliable) may not exceed the reliably covered share,
   *  or this floor; each unit of it costs this much in the score. */
  unstableFloor: 0.04,
  unstableWeight: 4,
  /** The leading letter may be covered at worst this much beyond the band's top in any sample;
   *  above the head, the word's height under the crown at its highest. */
  unstableLetter: 0.25,
  unstableHeight: 0.15,
  /** Exact check of the winner over every sample: worst cover ≤ this × depthMaxCover (render
   *  interpolates between matte samples; keep a margin). Up to this many candidates are checked. */
  exactShare: 0.9,
  exactTries: 12,
  /**
   * Share of the face height, from the face box's top, that a matte-backed key word (with its
   * decoration) may enter. 0 = the face box is a hard no-overlap (current rule). Face detectors
   * put the box top at the crown on close-ups (measured: the real crown is 0–0.09 face heights
   * above it on the portrait fixture), which leaves no room for an above-head tuck; a word that
   * stays behind the person (render's guard, the exact check above) never covers the face, and the
   * box's top band is hair and forehead. Proposed value 0.2; see docs/layout.md.
   */
  behindFaceTop: 0.2, // the face box starts at the crown; only a matte-checked key word, above the head, guarded
};

/** Speaker face for a time span: median box (silhouette estimate) and union box (hard clearance). */
export interface Speaker {
  median: Box;
  union: Box;
}

/**
 * The speaker of a caption: in every face sample of [startMs, endMs] (or the nearest sample within
 * 1 s) the largest face; its median box drives the silhouette, the union of its boxes the hard
 * face clearance (the face moves while the caption is on screen). Null without faces.
 */
export function speakerFor(scene: Pick<SceneAnalysis, 'faces'>, startMs: number, endMs: number): Speaker | null {
  const withFaces = scene.faces.filter((s) => s.faces.length > 0);
  let samples = withFaces.filter((s) => s.tMs >= startMs && s.tMs < endMs);
  if (samples.length === 0) {
    const dist = (t: number) => (t < startMs ? startMs - t : t > endMs ? t - endMs : 0);
    const near = withFaces.filter((s) => dist(s.tMs) <= 1000).sort((a, b) => dist(a.tMs) - dist(b.tMs));
    samples = near.slice(0, 1);
  }
  if (samples.length === 0) return null;
  const faces = samples.map((s) => [...s.faces].sort((a, b) => b.w * b.h - a.w * a.h)[0]!);
  const med = (k: keyof Box) => {
    const v = faces.map((f) => f[k]).sort((a, b) => a - b);
    const m = v.length >> 1;
    return v.length % 2 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
  };
  const x0 = Math.min(...faces.map((f) => f.x));
  const y0 = Math.min(...faces.map((f) => f.y));
  const x1 = Math.max(...faces.map((f) => f.x + f.w));
  const y1 = Math.max(...faces.map((f) => f.y + f.h));
  return { median: { x: med('x'), y: med('y'), w: med('w'), h: med('h') }, union: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
}

/** Face box in px. */
interface PxBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const toPx = (b: Box, W: number, H: number): PxBox => ({ x: b.x * W, y: b.y * H, w: b.w * W, h: b.h * H });

/** The estimated person: centre x and half-width at a given y (px), 0 above the head. */
export function silhouette(face: PxBox): { cx: number; headTop: number; halfWidth: (y: number) => number } {
  const S = SILHOUETTE;
  const cx = face.x + face.w / 2;
  const headTop = face.y - S.headTop * face.h;
  const chin = face.y + face.h;
  const yc = (headTop + chin) / 2;
  const b = (chin - headTop) / 2;
  const a = S.headHalfWidth * face.w;
  const neck = S.neckHalfWidth * face.w;
  const shoulder = S.shoulderHalfWidth * face.w;
  const drop = S.shoulderDrop * face.h;
  const halfWidth = (y: number): number => {
    if (y < headTop) return 0;
    if (y <= chin) {
      const head = a * Math.sqrt(Math.max(0, 1 - ((y - yc) / b) ** 2));
      // Shoulders start just under the chin; above it only the head counts (plus the neck near the chin).
      return y > yc ? Math.max(head, neck) : head;
    }
    if (y >= chin + drop) return shoulder;
    const t = (y - chin) / drop; // 0 at the chin → 1 at the shoulder line
    return neck + (shoulder - neck) * Math.sqrt(1 - (1 - t) ** 2);
  };
  return { cx, headTop, halfWidth };
}

/** Which words may be drawn behind the speaker (the renderer still guards each frame). */
export function depthCandidate(style: Pick<StyleOptions, 'depth'>, tier: LaidOutWord['tier'], relSize: number): boolean {
  if (style.depth === 'always') return true;
  // 1.45: every look's display key qualifies (default key 1.5); ordinary words (1.0) never do.
  if (style.depth === 'auto') return tier === 'key' && relSize >= 1.45 - 1e-9;
  return false;
}

/** A word's glyph ink (px), without decorations. */
export interface WordInk {
  /** Above / below the baseline. */
  asc: number;
  desc: number;
  /** Ink left / right edges from the word's x (italics and side bearings). */
  left: number;
  right: number;
  /** Leading letter from the left: punctuation before it (“, ¿…) and the letter's own width. */
  skipL: number;
  letterL: number;
  /** Leading letter from the right: trailing punctuation (. , ! »…) and the last letter. */
  skipR: number;
  letterR: number;
}

interface PxRect {
  l: number;
  r: number;
  t: number;
  b: number;
}

/** The space a word takes, decorations included (what must clear the face). */
export function clearRect(w: LaidOutWord, ink?: WordInk): PxRect {
  const f = w.fontSizePx;
  let l = w.x;
  let r = w.x + w.width;
  let t = w.y - Math.max(w.ascent, ink?.asc ?? 0);
  let b = w.y + Math.max(w.descent, ink?.desc ?? 0);
  if (w.decoration === 'underline') {
    b = Math.max(b, w.y + underlineTop(w.descent, f) + DECORATION.underlineDepth * f);
  } else if (w.decoration === 'box') {
    l -= DECORATION.boxPadX * f;
    r += DECORATION.boxPadX * f;
    t = Math.min(t, w.y - w.ascent - DECORATION.boxPadY * f);
    b = Math.max(b, w.y + w.descent + DECORATION.boxPadY * f);
  }
  return { l, r, t, b };
}

export interface TuckResult {
  kind: 'side' | 'above' | 'none';
  /** What the person was: vision's mattes over the caption's life, or the face-box estimate. */
  person: PersonField['source'] | null;
  /** Worst-sample share of the key word's ink behind the person (render's guard measure). */
  cover: number;
  /** Side: share of the leading letter's ink reliably behind; above: share of the ink height under
   *  the crown. */
  reach: number;
  /** Px the key line moved toward the speaker (side; negative = away). */
  dx: number;
  /** Px the whole block moved down (negative = up). */
  dy: number;
  /** The key sits in the face box's top band (TUCK.behindFaceTop) where a shared slide put it, and
   *  the guard would not keep it behind (incomplete matte, or a sample over 0.9 × maxCover): the
   *  caller must lay the group out again without the band. */
  unverified?: true;
}

// ───────────────────────────── Person field ─────────────────────────────

/** Long side of the person grid (≈ 4 frame px per cell at 1080p, letters ≥ 25 cells tall). */
export const PERSON_GRID = 480;

/**
 * The person as the tuck sees it, on a grid: `reliable` = covered (≥ 50 %) in every sample of the
 * caption's life, what hides a letter for the whole caption (drives the reach); `danger` = covered
 * in any sample, where a word may be hidden at some moment (drives the guard estimate and the
 * instability rule); `frames` = per-sample coverage 0..255 for the exact guard check.
 */
export interface PersonField {
  source: 'matte' | 'estimate';
  gw: number;
  gh: number;
  /** Grid cells per frame px. */
  sx: number;
  sy: number;
  reliable: Uint8Array;
  danger: Uint8Array;
  frames: Uint8Array[];
  /** Per grid column, the first reliable / danger row from the top (gh = none). */
  crownReliable: Int32Array;
  crownDanger: Int32Array;
  /** Every matte sample was readable. Vision returns null only outside its spans and merges gaps
   *  under 1 s, while samples are ≤ 1 s apart, so the whole life has a matte and render's guard
   *  can keep the word behind (it puts a word in front if any frame lacks one). */
  complete: boolean;
}

function crowns(mask: Uint8Array, gw: number, gh: number): Int32Array {
  const out = new Int32Array(gw).fill(gh);
  for (let x = 0; x < gw; x++) {
    for (let y = 0; y < gh; y++) {
      if (mask[y * gw + x]) {
        out[x] = y;
        break;
      }
    }
  }
  return out;
}

function field(source: PersonField['source'], gw: number, gh: number, sx: number, sy: number, frames: Uint8Array[], complete = false): PersonField {
  const reliable = new Uint8Array(gw * gh);
  const danger = new Uint8Array(gw * gh);
  for (let i = 0; i < reliable.length; i++) {
    let all = 1;
    let any = 0;
    for (const f of frames) {
      if (f[i]! >= 128) any = 1;
      else all = 0;
    }
    reliable[i] = all;
    danger[i] = any;
  }
  const same = reliable.every((v, i) => v === danger[i]);
  const d = same ? reliable : danger;
  const cr = crowns(reliable, gw, gh);
  return { source, gw, gh, sx, sy, reliable, danger: d, frames, crownReliable: cr, crownDanger: same ? cr : crowns(danger, gw, gh), complete };
}

/** The face-box estimate (see `silhouette`) on the person grid: one sample, reliable = danger. */
export function fieldFromEstimate(face: Box, video: { width: number; height: number }): PersonField {
  const W = video.width;
  const H = video.height;
  const k = PERSON_GRID / Math.max(W, H);
  const gw = Math.max(1, Math.round(W * k));
  const gh = Math.max(1, Math.round(H * k));
  const sx = gw / W;
  const sy = gh / H;
  const p = silhouette(toPx(face, W, H));
  const m = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    const hw = p.halfWidth((y + 0.5) / sy);
    if (hw <= 0) continue;
    const x0 = Math.max(0, Math.ceil((p.cx - hw) * sx - 0.5));
    const x1 = Math.min(gw - 1, Math.floor((p.cx + hw) * sx - 0.5));
    for (let x = x0; x <= x1; x++) m[y * gw + x] = 255;
  }
  return field('estimate', gw, gh, sx, sy, [m]);
}

const estimates = new Map<string, PersonField>();
/** fieldFromEstimate, memoised (the same face recurs over a shot and across layout passes). */
function estimateFor(face: Box, video: { width: number; height: number }): PersonField {
  const k = `${video.width}x${video.height}:${face.x},${face.y},${face.w},${face.h}`;
  let pf = estimates.get(k);
  if (!pf) {
    pf = fieldFromEstimate(face, video);
    if (estimates.size >= 32) estimates.delete(estimates.keys().next().value!);
    estimates.set(k, pf);
  }
  return pf;
}

/**
 * The real person over [fromMs, toMs] from vision's mattes: `samples` evenly spaced reads,
 * block-averaged onto the grid. Null when most reads are missing (outside the matte spans).
 */
export function fieldFromMattes(
  mattes: MatteSource,
  fromMs: number,
  toMs: number,
  video: { width: number; height: number },
  samples: number,
): PersonField | null {
  const mw = mattes.width;
  const mh = mattes.height;
  if (!(mw > 0 && mh > 0)) return null;
  const k = Math.max(1, Math.ceil(Math.max(mw, mh) / PERSON_GRID));
  const gw = Math.floor(mw / k);
  const gh = Math.floor(mh / k);
  const n = Math.max(2, samples);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const t = fromMs + ((toMs - fromMs) * i) / (n - 1);
    const m = mattes.at(Math.min(t, toMs - 1));
    if (!m || m.length < mw * mh) continue;
    const g = new Uint8Array(gw * gh);
    const area = k * k;
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        let sum = 0;
        for (let j = 0; j < k; j++) {
          const row = (y * k + j) * mw + x * k;
          for (let q = 0; q < k; q++) sum += m[row + q]!;
        }
        g[y * gw + x] = Math.round(sum / area);
      }
    }
    frames.push(g);
  }
  if (frames.length < Math.max(3, Math.ceil(0.6 * n))) return null;
  // One grid cell = k matte px = k × (W / mw) frame px.
  return field('matte', gw, gh, mw / (k * video.width), mh / (k * video.height), frames, frames.length === n);
}

/** A word's ink on the person grid (alpha weights, inked cells only), drawn like the renderer. */
interface InkMask {
  gx: number;
  gy: number;
  /** Inked cells: row / column offsets from (gx, gy) and alpha weights. */
  row: Int32Array;
  col: Int32Array;
  a: Float32Array;
  total: number;
}

function inkMask(w: LaidOutWord, text: string, x: number, width: number, pf: PersonField): InkMask | null {
  // The renderer's ink box: the advance box ± 0.3 em.
  const f = w.fontSizePx;
  const gx = Math.floor((x - 0.3 * f) * pf.sx);
  const gy = Math.floor((w.y - w.ascent - 0.3 * f) * pf.sy);
  const gx1 = Math.ceil((x + width + 0.3 * f) * pf.sx);
  const gy1 = Math.ceil((w.y + w.descent + 0.3 * f) * pf.sy);
  const cw = Math.max(1, gx1 - gx);
  const ch = Math.max(1, gy1 - gy);
  const c = createCanvas(cw, ch).getContext('2d');
  c.setTransform(pf.sx, 0, 0, pf.sy, -gx, -gy);
  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  c.font = cssFont(w);
  c.letterSpacing = `${w.letterSpacingPx ?? 0}px`;
  c.fillStyle = '#ffffff';
  c.fillText(text, x, w.y);
  const d = c.getImageData(0, 0, cw, ch).data;
  const rows: number[] = [];
  const cols: number[] = [];
  const as: number[] = [];
  let total = 0;
  for (let j = 0; j < ch; j++) {
    for (let i = 0; i < cw; i++) {
      const v = d[(j * cw + i) * 4 + 3]! / 255;
      if (v <= 0) continue;
      rows.push(j);
      cols.push(i);
      as.push(v);
      total += v;
    }
  }
  return total > 1e-3 ? { gx, gy, row: Int32Array.from(rows), col: Int32Array.from(cols), a: Float32Array.from(as), total } : null;
}

/** Ink-weighted mean of a plane (0/1 masks: scale 1; coverage frames: scale 255) under a mask
 *  shifted by (ox, oy) grid cells: render's coverage formula. */
function coverAt(m: InkMask, plane: Uint8Array, scale: number, pf: PersonField, ox: number, oy: number): number {
  let s = 0;
  const y0 = m.gy + oy;
  const x0 = m.gx + ox;
  const { gw, gh } = pf;
  for (let k = 0; k < m.a.length; k++) {
    const row = y0 + m.row[k]!;
    const col = x0 + m.col[k]!;
    if (row < 0 || row >= gh || col < 0 || col >= gw) continue;
    const v = plane[row * gw + col]!;
    if (v) s += m.a[k]! * v;
  }
  return s / scale / m.total;
}

/**
 * Tuck the biggest "behind" word (the key) a little behind the speaker; mutates x / y.
 *
 * - side (block beside the person, key word at the speaker-side end of its line): the key line
 *   may hang toward the speaker (or pull back from it) by ≤ 25 % of its width, and the whole block
 *   may slide up or down inside its region by ≤ 0.75 × the key size, so the leading letter meets
 *   the person's edge (shoulder, head, arm: the reel's "death." and "against").
 * - above (block over the head, key word on the last line and over the head's centre): the block
 *   moves by ≤ half the word's ink height so the bottom 15–35 % of the word goes behind the crown
 *   (magazine cover).
 *
 * Measured on ink, like the renderer's guard: the reach counts only what the person covers in
 * every sample (the cut holds for the caption's whole life); the guard estimate uses what it
 * covers in any sample; ink that is only sometimes covered (an arm moving, a head turning) is
 * penalised and capped at the reliably covered share. The best candidate is then checked against
 * every sample exactly (render's formula) and dropped for the next one if it would trip the
 * guard. Hard limits: no word (decorations included) may touch the face box (union over the
 * caption, + margin), and every word stays inside the frame.
 */
export function tuck(
  words: LaidOutWord[],
  ink: WordInk[],
  speaker: Speaker,
  video: { width: number; height: number },
  region: { x: number; y: number; w: number; h: number },
  maxCover = 0.25,
  slide = true,
  person?: PersonField,
): TuckResult {
  const none: TuckResult = { kind: 'none', person: null, cover: 0, reach: 0, dx: 0, dy: 0 };
  const behind = words.map((_, i) => i).filter((i) => words[i]!.depth === 'behind');
  if (behind.length === 0) return none;
  const W = video.width;
  const H = video.height;
  const face = toPx(speaker.median, W, H);
  const hard = toPx(speaker.union, W, H);
  const margin = Math.max(TUCK.faceMarginW * W, TUCK.faceMarginFw * face.w);
  const cx = face.x + face.w / 2;
  // The key: the biggest behind-word (ties: the lower line).
  const ki = [...behind].sort((a, b) => words[b]!.fontSizePx - words[a]!.fontSizePx || words[b]!.line - words[a]!.line)[0]!;
  const key = words[ki]!;
  const kInk = ink[ki]!;
  const f = key.fontSizePx;
  const clear = words.map((w, i) => clearRect(w, ink[i]!));
  const blk = {
    l: Math.min(...clear.map((c) => c.l)),
    r: Math.max(...clear.map((c) => c.r)),
    t: Math.min(...clear.map((c) => c.t)),
    b: Math.max(...clear.map((c) => c.b)),
  };
  const onLine = words.map((w) => w.line === key.line);
  const lastLine = Math.max(...words.map((w) => w.line));

  let kind: TuckResult['kind'] = 'none';
  let dir = 0; // side: −1 = the speaker is on the left
  if (blk.l >= cx) dir = -1;
  else if (blk.r <= cx) dir = 1;
  if (dir !== 0) {
    // The key word must lead its line on the speaker side, or smaller words would hit the person first.
    const line = words.map((w, i) => ({ w, i })).filter((e) => onLine[e.i]).sort((a, b) => a.w.x - b.w.x);
    const lead = dir < 0 ? line[0]! : line[line.length - 1]!;
    if (lead.i !== ki) return none;
    kind = 'side';
  } else if ((blk.t + blk.b) / 2 < hard.y && key.line === lastLine && key.x < cx && key.x + key.width > cx) {
    // Over the face (clearance itself is checked on every move below).
    kind = 'above';
  } else return none;

  const pf = person ?? estimateFor(speaker.median, video);
  const wordMask = inkMask(key, key.text, key.x, key.width, pf);
  if (!wordMask) return none;
  // The leading letter on the speaker side, drawn alone at its place in the word.
  const g = Array.from(key.text);
  const isLetter = (c: string) => /[\p{L}\p{N}]/u.test(c);
  let li = dir > 0 ? g.length - 1 : 0;
  if (dir > 0) while (li > 0 && !isLetter(g[li]!)) li--;
  else while (li < g.length - 1 && !isLetter(g[li]!)) li++;
  const lx = key.x + (dir > 0 ? key.width - kInk.skipR - kInk.letterR : kInk.skipL);
  const letterMask = kind === 'side' ? inkMask(key, g[li]!, lx, dir > 0 ? kInk.letterR : kInk.letterL, pf) : null;
  if (kind === 'side' && !letterMask) return none;

  const band = kind === 'side' ? TUCK.side : TUCK.above;
  const inkH = Math.max(1, kInk.asc + kInk.desc);
  const grid = (dx: number, dy: number) => [Math.round(dir * dx * pf.sx), Math.round(dy * pf.sy)] as const;
  /** Reliable reach (band units) at a move, and how much of the leading letter is ever covered. */
  const reachAt = (dx: number, dy: number): { r: number; worst: number } => {
    const [ox, oy] = grid(dx, dy);
    if (kind === 'side') {
      const r = coverAt(letterMask!, pf.reliable, 1, pf, ox, oy);
      // The danger reach only matters for candidates in band (estimate: reliable = danger).
      const worst = r < band.low || r > band.high ? r : pf.danger === pf.reliable ? r : coverAt(letterMask!, pf.danger, 1, pf, ox, oy);
      return { r, worst };
    }
    const c0 = Math.max(0, Math.floor((key.x + kInk.left) * pf.sx));
    const c1 = Math.min(pf.gw - 1, Math.ceil((key.x + kInk.right) * pf.sx));
    let apexR = pf.gh;
    let apexD = pf.gh;
    for (let c = c0; c <= c1; c++) {
      apexR = Math.min(apexR, pf.crownReliable[c]!);
      apexD = Math.min(apexD, pf.crownDanger[c]!);
    }
    const bottom = key.y + kInk.desc + dy;
    return { r: Math.max(0, bottom - apexR / pf.sy) / inkH, worst: Math.max(0, bottom - apexD / pf.sy) / inkH };
  };
  const maxArea = TUCK.guardShare * maxCover;
  /** Word-level checks: guard estimate (danger), instability, and the exact worst sample. */
  const wordAt = (dx: number, dy: number) => {
    const [ox, oy] = grid(dx, dy);
    const danger = coverAt(wordMask, pf.danger, 1, pf, ox, oy);
    const reliable = coverAt(wordMask, pf.reliable, 1, pf, ox, oy);
    return { danger, unstable: Math.max(0, danger - reliable), reliable };
  };
  const exact = (dx: number, dy: number) => {
    const [ox, oy] = grid(dx, dy);
    let worst = 0;
    for (const fr of pf.frames) worst = Math.max(worst, coverAt(wordMask, fr, 255, pf, ox, oy));
    return worst;
  };
  // Side: an arm or hand sweeping through the word makes the cut flicker, so the ink covered only
  // sometimes may not exceed what is covered all the time. Above: the occluder is the head, whose
  // crown moves coherently with the speaker; the vertical worst case and the guard bound it.
  const stableEnough = (w: { unstable: number; reliable: number }) => kind === 'above' || w.unstable <= Math.max(TUCK.unstableFloor, w.reliable);
  const worstOk = (worst: number) => worst <= band.high + (kind === 'side' ? TUCK.unstableLetter : TUCK.unstableHeight);

  const r0 = reachAt(0, 0);
  if (r0.r >= band.low && r0.r <= band.high && worstOk(r0.worst)) {
    const w0 = wordAt(0, 0);
    const e0 = exact(0, 0);
    if (w0.danger <= maxArea && stableEnough(w0) && e0 <= TUCK.exactShare * maxCover) {
      return { kind, person: pf.source, cover: round(e0 * 1000) / 1000, reach: r0.r, dx: 0, dy: 0 };
    }
  }

  const fx = { l: hard.x - margin, r: hard.x + hard.w + margin, t: hard.y - margin, b: hard.y + hard.h + margin };
  // A matte-backed key word may enter the top band of the face box (TUCK.behindFaceTop).
  const keyFx = kind === 'above' && pf.source === 'matte' && pf.complete && TUCK.behindFaceTop > 0 ? { ...fx, t: hard.y + TUCK.behindFaceTop * face.h } : fx;
  const edge = TUCK.frameMargin * W;
  const valid = (dx: number, dy: number): boolean =>
    clear.every((c, i) => {
      const sx = onLine[i] ? dir * dx : 0;
      const q = { l: c.l + sx, r: c.r + sx, t: c.t + dy, b: c.b + dy };
      if (q.l < edge || q.r > W - edge || q.t < edge || q.b > H - edge) return false;
      const box = i === ki ? keyFx : fx;
      return q.r <= box.l || q.l >= box.r || q.b <= box.t || q.t >= box.b;
    });

  let dys: number[];
  let dxs: number[];
  if (kind === 'side') {
    const lineRects = clear.filter((_, i) => onLine[i]);
    const lineW = Math.max(...lineRects.map((c) => c.r)) - Math.min(...lineRects.map((c) => c.l));
    const up = Math.max(-TUCK.maxSlide * f, Math.min(0, region.y - blk.t));
    const down = Math.min(TUCK.maxSlide * f, Math.max(0, region.y + region.h - blk.b));
    dys = slide ? steps(up, down, Math.max(0.025 * f, 1 / pf.sy)) : [0];
    dxs = steps(-TUCK.maxHang * lineW, TUCK.maxHang * lineW, Math.max(0.01 * lineW, 1 / pf.sx));
  } else {
    const m = TUCK.maxDrop * inkH;
    dys = slide ? steps(-m, m, Math.max(0.0125 * f, 1 / pf.sy)) : [0];
    dxs = [0];
  }
  // Score: distance from the target (in half-bands) + movement (in key sizes) + unstable ink.
  const half = (band.high - band.low) / 2;
  const ranked: Array<{ dx: number; dy: number; r: number; score: number }> = [];
  for (const dy of dys) {
    for (const dx of dxs) {
      const { r, worst } = reachAt(dx, dy);
      if (r < band.low || r > band.high || !worstOk(worst)) continue;
      ranked.push({ dx, dy, r, score: Math.abs(r - band.target) / half + (Math.abs(dx) + Math.abs(dy)) / f });
    }
  }
  ranked.sort((a, b) => a.score - b.score);
  let tried = 0;
  let best: { dx: number; dy: number; r: number; cover: number } | null = null;
  let bestScore = Infinity;
  for (const c of ranked) {
    if (c.score >= bestScore) break; // the unstable penalty only adds: nothing later can win
    if (!valid(c.dx, c.dy)) continue;
    const w = wordAt(c.dx, c.dy);
    if (w.danger > maxArea || !stableEnough(w)) continue;
    const score = c.score + TUCK.unstableWeight * w.unstable;
    if (score >= bestScore) continue;
    if (++tried > TUCK.exactTries) break;
    const e = exact(c.dx, c.dy);
    if (e > TUCK.exactShare * maxCover) continue;
    best = { dx: c.dx, dy: c.dy, r: c.r, cover: e };
    bestScore = score;
  }
  const e0 = exact(0, 0);
  if (!best) {
    const k = clear[ki]!;
    // Safety, not taste: in the band the key must stay behind for its whole life (complete matte,
    // every sample within the guard). Its reach may be off target, as with any shared slide.
    const inBand = k.r > fx.l && k.l < fx.r && k.b > fx.t && k.t < fx.b;
    const held = kind === 'above' && pf.source === 'matte' && pf.complete && e0 <= TUCK.exactShare * maxCover;
    return { kind, person: pf.source, cover: round(e0 * 1000) / 1000, reach: r0.r, dx: 0, dy: 0, ...(inBand && !held ? { unverified: true as const } : {}) };
  }
  const b = best;
  words.forEach((w, i) => {
    if (onLine[i]) w.x = round(w.x + dir * b.dx);
    w.y = round(w.y + b.dy);
  });
  return { kind, person: pf.source, cover: round(b.cover * 1000) / 1000, reach: b.r, dx: round(b.dx), dy: round(b.dy) };
}

/**
 * Move a whole block vertically by dy (px) — the shared slide of a shot, see layoutGroups — or by
 * the largest of 75 / 50 / 25 % of it that keeps every word clear of the face (+ margin), inside
 * the frame and, when `inRegion`, inside its region. Returns the px applied (0 = none).
 */
export function slideBlock(
  words: LaidOutWord[],
  ink: WordInk[],
  speaker: Speaker,
  video: { width: number; height: number },
  region: { x: number; y: number; w: number; h: number },
  dy: number,
  inRegion: boolean,
  faceBand = false,
): number {
  if (dy === 0 || words.length === 0) return 0;
  const W = video.width;
  const H = video.height;
  const face = toPx(speaker.median, W, H);
  const hard = toPx(speaker.union, W, H);
  const margin = Math.max(TUCK.faceMarginW * W, TUCK.faceMarginFw * face.w);
  const fx = { l: hard.x - margin, r: hard.x + hard.w + margin, t: hard.y - margin, b: hard.y + hard.h + margin };
  const edge = TUCK.frameMargin * W;
  const clear = words.map((w, i) => clearRect(w, ink[i]!));
  // The same face clearance as the tuck: with a complete matte (faceBand) the key word above the
  // face may enter the face box's top band (TUCK.behindFaceTop); the tuck then checks it exactly
  // and flags it `unverified` when it does not hold.
  const behind = words.map((_, i) => i).filter((i) => words[i]!.depth === 'behind');
  const ki = behind.sort((a, b) => words[b]!.fontSizePx - words[a]!.fontSizePx || words[b]!.line - words[a]!.line)[0];
  const above = (Math.min(...clear.map((c) => c.t)) + Math.max(...clear.map((c) => c.b))) / 2 < hard.y;
  const keyFx = ki !== undefined && above && faceBand && TUCK.behindFaceTop > 0 ? { ...fx, t: hard.y + TUCK.behindFaceTop * face.h } : fx;
  const ok = (d: number) =>
    clear.every((c, i) => {
      const q = { l: c.l, r: c.r, t: c.t + d, b: c.b + d };
      if (q.t < edge || q.b > H - edge) return false;
      if (inRegion && (q.t < Math.min(region.y, c.t) - 0.5 || q.b > Math.max(region.y + region.h, c.b) + 0.5)) return false;
      const box = i === ki ? keyFx : fx;
      return q.r <= box.l || q.l >= box.r || q.b <= box.t || q.t >= box.b;
    });
  for (const k of [1, 0.75, 0.5, 0.25]) {
    const d = dy * k;
    if (!ok(d)) continue;
    for (const w of words) w.y = round(w.y + d);
    return round(d);
  }
  return 0;
}

/** lo..hi in steps (always includes 0 when in range, and both ends). */
function steps(lo: number, hi: number, step: number): number[] {
  if (!(hi >= lo) || step <= 0) return [0];
  const out = new Set<number>([lo, hi]);
  if (lo <= 0 && hi >= 0) out.add(0);
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.add(v);
  return [...out].sort((a, b) => Math.abs(a) - Math.abs(b));
}

const round = (v: number) => Math.round(v * 100) / 100;
