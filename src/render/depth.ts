// OWNER: Motion & Render team. Depth: words that tuck behind the speaker (a person matte), with a
// legibility guard. No Node imports: the plan is computed where mattes can be read (renderVideo,
// writePreview) and shipped as plain data; drawing only composites (draw.ts).
//
// Plan: for every word layout marked depth 'behind', the share of its ink the matte covers is
// measured at every video frame of its on-screen life (at its rest position, so entrance motion
// can't trip the guard). One decision per word whenever possible:
//   never over style.depthMaxCover          → behind for its whole life
//   over for most of its life / mid-life    → front for its whole life
//   over only from some point on            → behind, then ONE switch to front
//   over only until some point              → front, then ONE switch to behind (after coverage
//                                             falls under 0.6 × the limit: hysteresis)
// A switch is a 120 ms crossfade of the occlusion strength s (word ink × (1 − s · matte)). The plan
// looks ahead, so a switch to front *finishes* before the speaker crosses the limit.

import type { LaidOutGroup, LaidOutWord, MatteSource, StyleOptions, Timeline } from '../core/types.js';
import { groupStyle, groupVisibleFrom, wordAppearMs, wordState } from './animate.js';

/** Default largest share of a word's ink the speaker may cover. */
export const DEPTH_MAX_COVER = 0.25;
/** Coverage must fall under this share of the limit before a word goes back behind. */
export const DEPTH_HYSTERESIS = 0.6;
/** Crossfade of a front/behind switch. */
export const DEPTH_CROSSFADE_MS = 120;
/** A word stays at least this long on each side of a switch; shorter stretches go front. */
export const DEPTH_MIN_DWELL_MS = 400;

/** Occlusion strength keyframes [tMs, s] (s: 1 = fully behind, 0 = front), linear between. */
export type DepthKeys = Array<[number, number]>;

export interface DepthWordPlan {
  keys: DepthKeys;
  /** Diagnostics: max and 95th-percentile coverage over the word's life, and the decision. */
  maxCover: number;
  p95Cover: number;
  decision: 'behind' | 'front' | 'behind→front' | 'front→behind' | 'front (no matte)';
}

/** Serialisable depth plan: words absent from `words` are drawn in front. */
export interface DepthPlan {
  version: 1;
  /** Key: `${group.id}:${word.index}`. */
  words: Record<string, DepthWordPlan>;
}

export const depthKey = (g: LaidOutGroup, w: LaidOutWord): string => `${g.id}:${w.index}`;

/** Occlusion strength of a word at tMs (0 when the word is not planned behind). */
export function depthStrength(plan: DepthPlan | undefined, g: LaidOutGroup, w: LaidOutWord, tMs: number): number {
  const p = plan?.words[depthKey(g, w)];
  if (!p || p.keys.length === 0) return 0;
  const k = p.keys;
  const first = k[0]!;
  if (tMs <= first[0]) return first[1];
  for (let i = 1; i < k.length; i++) {
    const b = k[i]!;
    if (tMs <= b[0]) {
      const a = k[i - 1]!;
      return b[0] === a[0] ? b[1] : a[1] + ((b[1] - a[1]) * (tMs - a[0])) / (b[0] - a[0]);
    }
  }
  return k[k.length - 1]![1];
}

/** Why a word can't go behind, whatever the matte says (null = it may). */
export function depthBlocked(style: StyleOptions, w: LaidOutWord): string | null {
  if (w.depth !== 'behind') return 'layout keeps it in front';
  if (style.depth === 'always') return null;
  if (style.depth === 'off') return "style.depth is 'off'";
  // A background box in front of a word that sits behind the speaker reads as broken layering:
  // that look stays in front. (A highlight pill is drawn on its word's layer, so it goes along.)
  if (style.textBg.enabled) return 'text background';
  return null;
}

/** Decide one word from its coverage series (pure; exported for tests). */
export function decideDepth(
  times: number[],
  cover: number[],
  maxCover: number,
): Pick<DepthWordPlan, 'keys' | 'decision'> {
  const n = times.length;
  if (n === 0) return { keys: [], decision: 'front' };
  const t0 = times[0]!;
  const t1 = times[n - 1]!;
  const over = cover.map((c) => c > maxCover);
  const nOver = over.filter(Boolean).length;
  if (nOver === 0) return { keys: [[t0, 1]], decision: 'behind' };
  if (nOver > n / 2) return { keys: [], decision: 'front' };

  const firstOver = over.indexOf(true);
  const lastOver = over.lastIndexOf(true);
  const back = maxCover * DEPTH_HYSTERESIS;

  // Behind, then the speaker arrives: one switch to front, finished before the first crossing.
  // Once in front a word stays there (one decision; later clearings don't flip it back).
  if (firstOver > 0) {
    const end = times[firstOver]! - 1; // fully front by the frame that would cross the limit
    const start = end - DEPTH_CROSSFADE_MS;
    if (start - t0 >= DEPTH_MIN_DWELL_MS) return { keys: [[start, 1], [end, 0]], decision: 'behind→front' };
    return { keys: [], decision: 'front' };
  }

  // Front at first, then the speaker leaves for good: one switch to behind once coverage is
  // under the hysteresis threshold and stays under the limit for the rest of the life.
  if (firstOver === 0) {
    let j = lastOver + 1;
    while (j < n && cover[j]! >= back) j++;
    if (j < n) {
      const start = times[j]!;
      if (t1 - start >= DEPTH_MIN_DWELL_MS) {
        return { keys: [[start, 0], [start + DEPTH_CROSSFADE_MS, 1]], decision: 'front→behind' };
      }
    }
  }
  return { keys: [], decision: 'front' };
}

interface CanvasLike {
  width: number;
  height: number;
  getContext(id: '2d'): unknown;
}

interface InkCtx {
  font: string;
  letterSpacing?: string;
  fillStyle: unknown;
  textBaseline: string;
  textAlign: string;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray | Uint8Array };
}

/** A word's ink at matte resolution: weights (0..1) over its bounding box. */
interface InkMask {
  x: number;
  y: number;
  w: number;
  h: number;
  weight: Float32Array;
  total: number;
}

function inkMask(ctx: InkCtx, mw: number, mh: number, W: number, H: number, w: LaidOutWord): InkMask | null {
  const sx = mw / W;
  const sy = mh / H;
  const x0 = Math.max(0, Math.floor((w.x - 0.3 * w.fontSizePx) * sx));
  const y0 = Math.max(0, Math.floor((w.y - w.ascent - 0.3 * w.fontSizePx) * sy));
  const x1 = Math.min(mw, Math.ceil((w.x + w.width + 0.3 * w.fontSizePx) * sx));
  const y1 = Math.min(mh, Math.ceil((w.y + w.descent + 0.3 * w.fontSizePx) * sy));
  if (x1 <= x0 || y1 <= y0) return null;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, mw, mh);
  ctx.setTransform(sx, 0, 0, sy, 0, 0);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.font = `${w.fontStyle === 'italic' ? 'italic ' : ''}${w.fontWeight} ${w.fontSizePx}px "${w.fontFamily}"`;
  if (typeof ctx.letterSpacing === 'string') ctx.letterSpacing = `${Number(w.letterSpacingPx) || 0}px`;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(w.text, w.x, w.y);
  const d = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  const weight = new Float32Array((x1 - x0) * (y1 - y0));
  let total = 0;
  for (let i = 0; i < weight.length; i++) {
    const a = d[i * 4 + 3]! / 255;
    weight[i] = a;
    total += a;
  }
  if (total < 1e-3) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, weight, total };
}

function coverage(mask: InkMask, matte: Uint8Array, mw: number): number {
  let s = 0;
  for (let y = 0; y < mask.h; y++) {
    const row = (mask.y + y) * mw + mask.x;
    const wr = y * mask.w;
    for (let x = 0; x < mask.w; x++) s += mask.weight[wr + x]! * matte[row + x]!;
  }
  return s / 255 / mask.total;
}

function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]!;
}

export interface PlanDepthOptions {
  /** Canvas factory (Node: @napi-rs/canvas createCanvas; browser: OffscreenCanvas). */
  createCanvas: (w: number, h: number) => CanvasLike;
  /** Sample spacing (ms). Default: one video frame. */
  stepMs?: number;
}

/**
 * Measure and decide every depth word of the timeline against the mattes. Pure for given inputs
 * (deterministic). Words that can't go behind (see depthBlocked) are left out (= front).
 */
export function planDepth(timeline: Timeline, mattes: MatteSource, opts: PlanDepthOptions): DepthPlan {
  const plan: DepthPlan = { version: 1, words: {} };
  const { width: W, height: H, fps } = timeline.video;
  const step = opts.stepMs ?? 1000 / fps;
  const mw = mattes.width;
  const mh = mattes.height;
  const canvas = opts.createCanvas(mw, mh);
  const ctx = canvas.getContext('2d') as InkCtx;

  interface Job {
    key: string;
    g: LaidOutGroup;
    w: LaidOutWord;
    style: StyleOptions;
    mask: InkMask;
    from: number;
    to: number;
    maxCover: number;
    times: number[];
    cover: number[];
    missing: boolean;
  }
  const jobs: Job[] = [];
  for (const g of timeline.groups) {
    const style = groupStyle(timeline.style, g);
    for (const w of g.words) {
      if (depthBlocked(style, w)) continue;
      const mask = inkMask(ctx, mw, mh, W, H, w);
      if (!mask) continue;
      const from = Math.max(g.startMs, Math.min(groupVisibleFrom(g, style), wordAppearMs(w, g)));
      jobs.push({ key: depthKey(g, w), g, w, style, mask, from, to: g.endMs, maxCover: style.depthMaxCover ?? DEPTH_MAX_COVER, times: [], cover: [], missing: false });
    }
  }
  if (jobs.length === 0) return plan;

  // Walk video frames once; each matte is read once for every word alive at that time.
  const lo = Math.min(...jobs.map((j) => j.from));
  // Frames past the end of the video are never drawn (a group may end after it).
  const hi = Math.min(timeline.video.durationMs, Math.max(...jobs.map((j) => j.to)));
  const k0 = Math.floor(lo / step);
  for (let k = k0; k * step < hi; k++) {
    const t = k * step;
    const alive = jobs.filter((j) => Math.round(t) >= j.from - step && Math.round(t) < j.to);
    if (alive.length === 0) continue;
    // Only frames where the word is drawn count: before it appears (or once it is gone) a hand or
    // the speaker crossing its box hides nothing. (Counting them flipped "WORLD." in front with
    // 37.6 % cover from a hand that left before the word appeared; on drawn frames it was ~10 %.)
    const drawn = alive.filter((j) => {
      const st = wordState(j.style, j.w, j.g, t);
      return st.visible && st.opacity > 0;
    });
    if (drawn.length === 0) continue;
    const m = mattes.at(t);
    for (const j of drawn) {
      j.times.push(t);
      if (!m) {
        j.missing = true;
        j.cover.push(0);
      } else j.cover.push(coverage(j.mask, m, mw));
    }
  }

  for (const j of jobs) {
    const maxC = j.cover.length ? Math.max(...j.cover) : 0;
    const p95 = percentile(j.cover, 0.95);
    if (timeline.style.depth === 'always') {
      if (j.missing) throw new Error('Missing speaker matte for caption ' + j.g.id);
      plan.words[j.key] = { keys: [[j.from, 1]], maxCover: round3(maxC), p95Cover: round3(p95), decision: 'behind' };
      continue;
    }
    if (j.missing) {
      // Unknown coverage somewhere in the word's life: the cut would pop in at a span edge.
      plan.words[j.key] = { keys: [], maxCover: maxC, p95Cover: p95, decision: 'front (no matte)' };
      continue;
    }
    const d = decideDepth(j.times, j.cover, j.maxCover);
    plan.words[j.key] = { ...d, maxCover: round3(maxC), p95Cover: round3(p95) };
  }
  return plan;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** True when any word of the plan is (partly) behind at tMs. */
export function anyBehind(plan: DepthPlan | undefined, timeline: Timeline, tMs: number): boolean {
  if (!plan) return false;
  const frameTime = Math.round(tMs);
  for (const g of timeline.groups) {
    if (frameTime < g.startMs || frameTime >= g.endMs) continue;
    for (const w of g.words) if (depthStrength(plan, g, w, tMs) > 0) return true;
  }
  return false;
}

interface PutCtx {
  createImageData(w: number, h: number): { data: Uint8ClampedArray };
  putImageData(d: unknown, x: number, y: number, dx?: number, dy?: number, dw?: number, dh?: number): void;
}

/**
 * Mask frames for drawFrame's `depth.mask`: the matte at tMs as a canvas whose alpha is the
 * coverage (RGB white). One reusable canvas, refilled per call (only when tMs changes).
 *
 * `region` (video px, with the video size) limits the refill to the matte pixels under it, plus a
 * 2-pixel margin for bilinear sampling at its edge: the encoder passes its caption rectangle, so
 * pixels nothing is drawn over are never touched (40 % of the matte on a 1080p landscape clip).
 */
export function matteMasks(
  mattes: MatteSource,
  createCanvas: (w: number, h: number) => CanvasLike,
  region?: { x: number; y: number; w: number; h: number; videoW: number; videoH: number },
): (tMs: number) => { image: unknown; sx: number; sy: number; sw: number; sh: number } | null {
  const { width: mw, height: mh } = mattes;
  const sx = region ? mw / region.videoW : 1;
  const sy = region ? mh / region.videoH : 1;
  const rx0 = region ? Math.max(0, Math.floor(region.x * sx) - 2) : 0;
  const ry0 = region ? Math.max(0, Math.floor(region.y * sy) - 2) : 0;
  const rx1 = region ? Math.min(mw, Math.ceil((region.x + region.w) * sx) + 2) : mw;
  const ry1 = region ? Math.min(mh, Math.ceil((region.y + region.h) * sy) + 2) : mh;
  const canvas = createCanvas(mw, mh);
  const ctx = canvas.getContext('2d') as PutCtx;
  const img = ctx.createImageData(mw, mh);
  const px = img.data;
  for (let i = 0; i < px.length; i += 4) {
    px[i] = 255;
    px[i + 1] = 255;
    px[i + 2] = 255;
  }
  let lastT = Number.NaN;
  let lastOk = false;
  return (tMs) => {
    if (tMs !== lastT) {
      lastT = tMs;
      const m = mattes.at(tMs);
      lastOk = m !== null;
      if (m) {
        for (let y = ry0; y < ry1; y++) for (let x = rx0, i = y * mw + x; x < rx1; x++, i++) px[i * 4 + 3] = m[i]!;
        ctx.putImageData(img, 0, 0, rx0, ry0, rx1 - rx0, ry1 - ry0);
      }
    }
    return lastOk ? { image: canvas, sx: 0, sy: 0, sw: mw, sh: mh } : null;
  };
}
