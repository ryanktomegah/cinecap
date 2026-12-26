// OWNER: Vision team. Person mattes for "text behind the speaker" (depth).
//
//   computeMattes(video, spans) ─► MODNet (Apache-2.0) at short side 384, only inside the spans,
//     at the video fps (≤ 30) ─► bilinear up to the matte size (long side ≤ 960) ─► colour-gated temporal
//     median (±0.14 s of samples, offline look-ahead) ─► drop specks, fill small holes ─► edge curve +
//     1 px feather ─► one .mattes file (deflated frames + footer index) in ~/.cache/cinecap/mattes
//   openMattes(ref) ─► MatteSource: sync random access, linear interpolation between samples.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { leadKey } from '../core/picture.js';
import type { Box, MatteRef, MatteSource, SceneAnalysis } from '../core/types.js';
import { analyzeScene, cacheKey } from './analyze.js';
import { isConstantRate, sampleSpan } from './frames.js';
import { probeVideo } from './probe.js';
import { computeSegments } from './regions.js';

/** Bump when processing changes so cached matte files are recomputed. */
export const MATTE_VERSION = 10;
/** Default sampling target: every 4th frame at 60 fps, every 2nd at 30 (see docs/vision.md, speed). */
export const DEFAULT_MATTE_FPS = 15;
/** Between two samples, a pixel whose coverage changes by more than this (of 255) takes the max. */
const COVER_FLIP = 96;
/** between(): summed |ΔRGB| (0..765) below which a pixel's picture says nothing about who is there. */
const TWEEN_MIN_EVIDENCE = 36;
/** between(): edge curve for decided pixels, a little toward the person (letters over a hand read worse than letters cut a frame early). */
const TW_LO = 0.1;
/** refineEdges fits its coefficients at 1/REFINE_SUB resolution. */
const REFINE_SUB = 3;
const TW_HI = 0.7;
/** Default MODNet input short side. */
export const DEFAULT_MODEL_SHORT_SIDE = 288;
/** Consecutive samples whose blurred pictures differ by more than this (mean |Δ| per channel, 0..1) are a cut: never interpolated across. */
const CUT_DIFF = 0.1;
const MAGIC_HEAD = 'CCMATTE1';
const MAGIC_TAIL = 'CCMATEND';

export interface Span {
  fromMs: number;
  toMs: number;
}

export interface MatteOptions {
  /**
   * Target sampling rate, met with a whole stride of the video's frames (60 fps → every 4th frame
   * for 15). Default DEFAULT_MATTE_FPS; `at()` interpolates between samples, except across cuts.
   */
  fps?: number;
  /** MODNet input short side (rounded to ×32). Default DEFAULT_MODEL_SHORT_SIDE. */
  modelShortSide?: number;
  /** Matte long side. Default 960 (half of 1080×1920; the renderer upsamples). */
  maxSide?: number;
  /** Spans closer than this are merged into one decode. Default 1000 ms. */
  mergeGapMs?: number;
  /** Cache directory. Default $CINECAP_MATTE_CACHE_DIR or ~/.cache/cinecap/mattes. */
  cacheDir?: string;
  /** Recompute even if a cached file exists. */
  noCache?: boolean;
  modelPath?: string;
  onProgress?: (pct: number) => void;
  /** Temporal median radius in samples (window = 2r + 1). Default round(0.14 s × fps), ≥ 1. */
  temporalRadius?: number;
  /** Motion gate: neighbours join where every blurred RGB channel (0..1) changed less than this. Default 0.04. */
  temporalTau?: number;
  /** Proof/debug only: skip the temporal median (raw per-frame MODNet). Default true. */
  temporal?: boolean;
  /** Proof/debug only: skip speck removal / hole filling. Default true. */
  clean?: boolean;
  /** Tests: replaces MODNet (and its model file) — input NCHW at width × height, output alpha. */
  infer?: MatteModel;
  /**
   * Faces for "speaker only" (keep the matte pieces that touch the speaker's face, drop chairs,
   * stands and other people). Default: `analyzeScene(video)` (cached; the pipeline has already run
   * it) unless `infer` is injected; `false` keeps every piece.
   */
  scene?: SceneAnalysis | false;
  /** Edge refinement against the frame's colours (halo removal). Default true. */
  refine?: boolean;
  /** Mattes for the source frames between samples, decided by the picture. Default true. */
  tween?: boolean;
}

export function defaultMatteModelPath(): string {
  return process.env.CINECAP_MODNET_MODEL
    ?? fileURLToPath(new URL('../../assets/models/modnet_photographic_portrait_matting.onnx', import.meta.url));
}

export function defaultMatteCacheDir(): string {
  return process.env.CINECAP_MATTE_CACHE_DIR ?? join(homedir(), '.cache', 'cinecap', 'mattes');
}

// ───────────────────────────── Spans & sizes ─────────────────────────────

/** Clamp to [0, duration], sort, merge overlapping or near (< gapMs) spans. */
export function mergeSpans(spans: Span[], durationMs: number, gapMs = 1000): Span[] {
  const s = spans
    .map((x) => ({ fromMs: Math.max(0, Math.round(x.fromMs)), toMs: Math.min(durationMs, Math.round(x.toMs)) }))
    .filter((x) => x.toMs > x.fromMs)
    .sort((a, b) => a.fromMs - b.fromMs);
  const out: Span[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.fromMs - last.toMs < gapMs) last.toMs = Math.max(last.toMs, x.toMs);
    else out.push({ ...x });
  }
  return out;
}

export function matteSize(width: number, height: number, maxSide = 960): { width: number; height: number } {
  const s = Math.min(1, maxSide / Math.max(width, height));
  const even = (n: number) => Math.max(2, 2 * Math.round((n * s) / 2));
  return { width: even(width), height: even(height) };
}

export function modelSize(width: number, height: number, shortSide = 384): { width: number; height: number } {
  const r32 = (n: number) => Math.max(32, Math.round(n / 32) * 32);
  return width <= height
    ? { width: r32(shortSide), height: r32((shortSide * height) / width) }
    : { width: r32((shortSide * width) / height), height: r32(shortSide) };
}

// ───────────────────────────── Pure processing steps ─────────────────────────────

/** Bilinear RGB resize straight into MODNet's NCHW tensor, (v − 127.5) / 127.5. */
export function modnetInput(rgb: Uint8Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const plane = dw * dh;
  const t = new Float32Array(3 * plane);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const syf = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(syf);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = syf - y0;
    for (let x = 0; x < dw; x++) {
      const sxf = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sxf);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sxf - x0;
      const a = (y0 * sw + x0) * 3;
      const b = (y0 * sw + x1) * 3;
      const c = (y1 * sw + x0) * 3;
      const d = (y1 * sw + x1) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const v = (rgb[a + ch]! * (1 - wx) + rgb[b + ch]! * wx) * (1 - wy) + (rgb[c + ch]! * (1 - wx) + rgb[d + ch]! * wx) * wy;
        t[ch * plane + y * dw + x] = (v - 127.5) / 127.5;
      }
    }
  }
  return t;
}

/** Bilinear float resize (alpha up-sampling). */
export function resizeFloat(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const out = new Float32Array(dw * dh);
  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const syf = Math.min(sh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(syf);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = syf - y0;
    for (let x = 0; x < dw; x++) {
      const sxf = Math.min(sw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sxf);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = sxf - x0;
      out[y * dw + x] =
        (src[y0 * sw + x0]! * (1 - wx) + src[y0 * sw + x1]! * wx) * (1 - wy) +
        (src[y1 * sw + x0]! * (1 - wx) + src[y1 * sw + x1]! * wx) * wy;
    }
  }
  return out;
}

/** 3×3 box blur (separable), in place-safe (returns a new array). */
export function boxBlur3(src: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const l = src[y * w + Math.max(0, x - 1)]!;
      const r = src[y * w + Math.min(w - 1, x + 1)]!;
      tmp[y * w + x] = (l + src[y * w + x]! + r) / 3;
    }
  }
  for (let y = 0; y < h; y++) {
    const u = Math.max(0, y - 1) * w;
    const d = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) out[y * w + x] = (tmp[u + x]! + tmp[y * w + x]! + tmp[d + x]!) / 3;
  }
  return out;
}

/**
 * Motion-gate guide: R, G, B planes 0..1, each 3×3-blurred so sensor noise does not read as
 * motion. Colour, not luma: a brown hand moving over a beige wall can keep the same luma, and a
 * luma-only gate let the median pull the wall's alpha onto the hand (letters showed through it).
 */
export function guideOf(rgb: Uint8Array, w: number, h: number): Float32Array {
  const n = w * h;
  const out = new Float32Array(3 * n);
  const plane = new Float32Array(n);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < n; i++) plane[i] = rgb[i * 3 + c]! / 255;
    out.set(boxBlur3(plane, w, h), c * n);
  }
  return out;
}

/**
 * Motion-gated temporal median. For each pixel, neighbour samples join the median only where the
 * *picture* barely changed (every blurred RGB channel within tau): a still shoulder gets a full
 * median (the model's frame-to-frame edge jitter — "crawl" — disappears), a moving hand keeps its
 * current alpha (no ghost). On steady motion the median of a monotonic run is the centre value.
 * A neighbour that would flip the pixel (|Δα| > 0.5) must match twice as closely: the leading edge
 * of a motion-blurred hand changes colour only a little, and letting the wall's alpha win there
 * drew the letters over the hand for a frame. Static-edge crawl changes colour far less.
 * `guides` are guideOf() planes (3 × alpha length).
 */
export function temporalMedian(alphas: Float32Array[], guides: Float32Array[], centre: number, tau = 0.04): Float32Array {
  const a0 = alphas[centre]!;
  const g0 = guides[centre]!;
  const n = a0.length;
  const out = new Float32Array(n);
  const vals = new Float32Array(alphas.length);
  const flipTau = tau / 2;
  for (let i = 0; i < n; i++) {
    let k = 0;
    const r = g0[i]!;
    const g = g0[n + i]!;
    const b = g0[2 * n + i]!;
    const ac = a0[i]!;
    for (let j = 0; j < alphas.length; j++) {
      if (j !== centre) {
        const gj = guides[j]!;
        const t = Math.abs(alphas[j]![i]! - ac) > 0.5 ? flipTau : tau;
        if (Math.abs(gj[i]! - r) >= t || Math.abs(gj[n + i]! - g) >= t || Math.abs(gj[2 * n + i]! - b) >= t) continue;
      }
      // insertion sort into vals[0..k]
      const v = alphas[j]![i]!;
      let p = k++;
      while (p > 0 && vals[p - 1]! > v) {
        vals[p] = vals[p - 1]!;
        p--;
      }
      vals[p] = v;
    }
    out[i] = k % 2 ? vals[k >> 1]! : (vals[(k >> 1) - 1]! + vals[k >> 1]!) / 2;
  }
  return out;
}

/** 4-connected components of (alpha ≥ 0.5) === fg; returns label image and component sizes/border flags. */
function components(alpha: Float32Array, w: number, h: number, fg: boolean) {
  const label = new Int32Array(w * h).fill(-1);
  const sizes: number[] = [];
  const border: boolean[] = [];
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== -1 || alpha[i]! >= 0.5 !== fg) continue;
    const id = sizes.length;
    let size = 0;
    let touches = false;
    label[i] = id;
    stack.push(i);
    while (stack.length) {
      const j = stack.pop()!;
      size++;
      const x = j % w;
      const y = (j - x) / w;
      // The torso always runs off the bottom of the frame, so bottom-edge contact does not make
      // a background gap "open": only left/top/right contact does.
      if (x === 0 || y === 0 || x === w - 1) touches = true;
      if (x > 0 && label[j - 1] === -1 && alpha[j - 1]! >= 0.5 === fg) (label[j - 1] = id), stack.push(j - 1);
      if (x < w - 1 && label[j + 1] === -1 && alpha[j + 1]! >= 0.5 === fg) (label[j + 1] = id), stack.push(j + 1);
      if (y > 0 && label[j - w] === -1 && alpha[j - w]! >= 0.5 === fg) (label[j - w] = id), stack.push(j - w);
      if (y < h - 1 && label[j + w] === -1 && alpha[j + w]! >= 0.5 === fg) (label[j + w] = id), stack.push(j + w);
    }
    sizes.push(size);
    border.push(touches);
  }
  return { label, sizes, border };
}

export interface CleanOptions {
  /** Foreground specks smaller than this share of the frame are removed. Default 0.004. */
  minIsland?: number;
  /** Enclosed background holes smaller than this share of the person area are filled. Default 0.008. */
  maxHole?: number;
}

/**
 * Remove small foreground specks (a lit glass, a bright pizza edge) and fill small enclosed holes
 * in the torso. Larger enclosed gaps (between an arm resting on the hip and the body) stay: they
 * are real background and text may show through them.
 */
export function cleanMatte(alpha: Float32Array, w: number, h: number, opts: CleanOptions = {}): Float32Array {
  const minIsland = (opts.minIsland ?? 0.004) * w * h;
  const out = Float32Array.from(alpha);
  const fgc = components(out, w, h, true);
  const biggest = Math.max(0, ...fgc.sizes);
  for (let i = 0; i < w * h; i++) {
    const id = fgc.label[i]!;
    if (id >= 0 && fgc.sizes[id]! < minIsland && fgc.sizes[id]! < biggest) out[i] = 0;
  }
  let person = 0;
  for (let i = 0; i < w * h; i++) if (out[i]! >= 0.5) person++;
  const maxHole = (opts.maxHole ?? 0.008) * person;
  const bgc = components(out, w, h, false);
  for (let i = 0; i < w * h; i++) {
    const id = bgc.label[i]!;
    if (id >= 0 && !bgc.border[id] && bgc.sizes[id]! <= maxHole) out[i] = 1;
  }
  return out;
}

/** Edge curve (smoothstep 0.2..0.8: crisper edges, sub-pixel position kept) then 1 px feather → Uint8. */
export function finishMatte(alpha: Float32Array, w: number, h: number): Uint8Array {
  const s = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const t = Math.min(1, Math.max(0, (alpha[i]! - 0.2) / 0.6));
    s[i] = t * t * (3 - 2 * t);
  }
  const f = boxBlur3(s, w, h);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = Math.round(f[i]! * 255);
  return out;
}

/** Sums over the (2r+1)² window around each pixel, the window clipped at the frame edges. */
function boxSum(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) acc += src[row + x]!;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc;
      const add = x + r + 1;
      const sub = x - r;
      if (add < w) acc += src[row + add]!;
      if (sub >= 0) acc -= src[row + sub]!;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = 0; y <= Math.min(r, h - 1); y++) acc += tmp[y * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc;
      const add = y + r + 1;
      const sub = y - r;
      if (add < h) acc += tmp[add * w + x]!;
      if (sub >= 0) acc -= tmp[sub * w + x]!;
    }
  }
  return out;
}

export interface RefineOptions {
  /** Window radius as a share of the long side. Default 0.006 (≈ 6 px at 960). */
  radius?: number;
  /** Guided-filter regulariser (colour variance, RGB 0..1). Default 0.004. */
  eps?: number;
}

/**
 * Pull the matte edge back onto the picture's edge. MODNet's edge sits a few pixels out into the
 * background around sleeves and fingertips (a halo of shelf colour under a tucked word): at 960 px
 * the picture's own edges sit at alpha ≈ 0.6–0.7 of MODNet's ramp, not 0.5. A colour guided
 * filter (He et al. 2010: alpha as a local linear function of the frame's RGB) snaps the ramp to
 * the colour edge. It runs only near the edge, and only ever *lowers* alpha, so it cannot add a
 * blob in the background; it is weighted by the window's colour contrast, so where person and
 * background colours match (the filter would only blur) MODNet's own edge stays.
 */
export function refineEdges(alpha: Float32Array, rgb: Uint8Array, w: number, h: number, o: RefineOptions = {}): Float32Array {
  // "Fast guided filter" (He & Sun 2015): the linear coefficients are smooth, so they are fitted
  // at 1/S resolution and upsampled; only the final a·I + b is evaluated at full resolution.
  const S = REFINE_SUB;
  const n = w * h;
  const lw = Math.max(1, Math.floor(w / S));
  const lh = Math.max(1, Math.floor(h / S));
  const ln = lw * lh;
  const r = Math.max(1, Math.round(((o.radius ?? 0.006) * Math.max(w, h)) / S));
  const eps = o.eps ?? 0.004;
  // Half-resolution guide (2×2 means) and alpha.
  const I: Float32Array[] = [new Float32Array(ln), new Float32Array(ln), new Float32Array(ln)];
  const P = new Float32Array(ln);
  const soft = new Float32Array(ln);
  for (let y = 0; y < lh; y++) {
    for (let x = 0; x < lw; x++) {
      const j = y * lw + x;
      let pa = 0;
      let s0 = 0, s1 = 0, s2 = 0, cnt = 0;
      for (let dy = 0; dy < S; dy++) {
        for (let dx = 0; dx < S; dx++) {
          const xx = Math.min(w - 1, S * x + dx);
          const yy = Math.min(h - 1, S * y + dy);
          const i = yy * w + xx;
          pa += alpha[i]!;
          s0 += rgb[i * 3]!;
          s1 += rgb[i * 3 + 1]!;
          s2 += rgb[i * 3 + 2]!;
          cnt++;
        }
      }
      P[j] = pa / cnt;
      I[0]![j] = s0 / cnt / 255;
      I[1]![j] = s1 / cnt / 255;
      I[2]![j] = s2 / cnt / 255;
      soft[j] = P[j]! > 0.02 && P[j]! < 0.98 ? 1 : 0;
    }
  }
  const N = boxSum(new Float32Array(ln).fill(1), lw, lh, r);
  const nSoft = boxSum(soft, lw, lh, r);
  const mean = (src: Float32Array) => {
    const m = boxSum(src, lw, lh, r);
    for (let i = 0; i < ln; i++) m[i] = m[i]! / N[i]!;
    return m;
  };
  const prod = (x: Float32Array, y: Float32Array) => {
    const p = new Float32Array(ln);
    for (let i = 0; i < ln; i++) p[i] = x[i]! * y[i]!;
    return p;
  };
  const mI = I.map(mean);
  const mP = mean(P);
  const mIp = I.map((c) => mean(prod(c, P)));
  const vv = [[0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [2, 2]].map(([x, y]) => mean(prod(I[x!]!, I[y!]!)));
  const A0 = new Float32Array(ln), A1 = new Float32Array(ln), A2 = new Float32Array(ln), B = new Float32Array(ln);
  const C = new Float32Array(ln); // confidence: colour contrast of the window
  for (let i = 0; i < ln; i++) {
    if (nSoft[i]! === 0) {
      B[i] = mP[i]!;
      continue;
    }
    const m0 = mI[0]![i]!, m1 = mI[1]![i]!, m2 = mI[2]![i]!;
    const a = vv[0]![i]! - m0 * m0 + eps, b = vv[1]![i]! - m0 * m1, c = vv[2]![i]! - m0 * m2;
    const d = vv[3]![i]! - m1 * m1 + eps, e = vv[4]![i]! - m1 * m2, f = vv[5]![i]! - m2 * m2 + eps;
    const c0 = mIp[0]![i]! - m0 * mP[i]!, c1 = mIp[1]![i]! - m1 * mP[i]!, c2 = mIp[2]![i]! - m2 * mP[i]!;
    // Inverse of the symmetric 3×3 [[a b c] [b d e] [c e f]] times (c0 c1 c2).
    const i00 = d * f - e * e, i01 = c * e - b * f, i02 = b * e - c * d;
    const i11 = a * f - c * c, i12 = b * c - a * e, i22 = a * d - b * b;
    const det = a * i00 + b * i01 + c * i02;
    const x0 = (i00 * c0 + i01 * c1 + i02 * c2) / det;
    const x1 = (i01 * c0 + i11 * c1 + i12 * c2) / det;
    const x2 = (i02 * c0 + i12 * c1 + i22 * c2) / det;
    A0[i] = x0;
    A1[i] = x1;
    A2[i] = x2;
    B[i] = mP[i]! - x0 * m0 - x1 * m1 - x2 * m2;
    const v = a + d + f - 3 * eps;
    C[i] = v / (v + 3 * eps);
  }
  const planes = [A0, A1, A2, B, C].map(mean);
  const near = boxSum(nSoft, lw, lh, 1); // cells whose neighbourhood touches the edge band
  const out = Float32Array.from(alpha);
  const fx = lw / w;
  const fy = lh / h;
  const v = [0, 0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    const syf = Math.min(lh - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(syf);
    const y1 = Math.min(lh - 1, y0 + 1);
    const wy = syf - y0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const al = alpha[i]!;
      if (al <= 0.02) continue;
      const sxf = Math.min(lw - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sxf);
      if (near[y0 * lw + x0]! === 0) continue;
      const x1 = Math.min(lw - 1, x0 + 1);
      const wx = sxf - x0;
      const j00 = y0 * lw + x0, j01 = y0 * lw + x1, j10 = y1 * lw + x0, j11 = y1 * lw + x1;
      for (let p = 0; p < 5; p++) {
        const pl = planes[p]!;
        v[p] = (pl[j00]! * (1 - wx) + pl[j01]! * wx) * (1 - wy) + (pl[j10]! * (1 - wx) + pl[j11]! * wx) * wy;
      }
      if (v[4]! <= 0) continue;
      const q = (v[0]! * rgb[i * 3]! + v[1]! * rgb[i * 3 + 1]! + v[2]! * rgb[i * 3 + 2]!) / 255 + v[3]!;
      // Trust the filter only as far as the window has colour contrast: with none, its output is a
      // plain local mean (a blur), so MODNet's own edge is kept there.
      if (q < al) out[i] = al - v[4]! * (al - Math.max(0, q));
    }
  }
  return out;
}

/**
 * Keep only the matte pieces of the speaker: the 4-connected pieces (alpha ≥ 0.5) that overlap
 * the speaker's face box, plus a 2 px rim so the soft edge stays. Chairs, stands, a microphone in
 * front of the person and other people are separate pieces and go. If no piece touches the face
 * (MODNet missed the head) the matte is returned unchanged.
 */
export function keepSpeaker(alpha: Float32Array, w: number, h: number, face: Box): Float32Array {
  const { label, sizes } = components(alpha, w, h, true);
  const keep = new Uint8Array(sizes.length);
  const x0 = Math.max(0, Math.floor(face.x * w));
  const x1 = Math.min(w - 1, Math.ceil((face.x + face.w) * w));
  const y0 = Math.max(0, Math.floor(face.y * h));
  const y1 = Math.min(h - 1, Math.ceil((face.y + face.h) * h));
  let any = false;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const id = label[y * w + x]!;
      if (id >= 0 && !keep[id]) (keep[id] = 1), (any = true);
    }
  }
  if (!any || keep.every((k) => k === 1)) return alpha;
  const core = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const id = label[i]!;
    core[i] = id >= 0 && keep[id] ? 1 : 0;
  }
  const near = boxSum(core, w, h, 2);
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = near[i]! > 0 ? alpha[i]! : 0;
  return out;
}

// ───────────────────────────── Thin-structure removal (read time) ─────────────────────────────
// MODNet keeps whatever touches the person: a microphone boom arm, cables, a mic stand. A word
// tucked "behind" the speaker then gets sliced by a 10 px bar, which reads as a glitch. A
// morphological opening with a (2r+1)² square removes every structure thinner than that and keeps
// anything thicker. It runs on a half-resolution binary mask (coverage ≥ 64) packed 32 pixels
// per word, so the whole opening is tens of thousands of word operations (≈ 0.7 ms at 960×540).
// Pieces the opening cut off from the speaker (a stand clamp) are dropped, and the spur a boom
// leaves at its mount goes through a wider opening seeded from the boom's end (removeStubs). The
// soft coverage is then kept, unchanged, wherever the result (grown by 2 px, so the feathered rim
// stays) is.

/** Reusable buffers for openThin (one set per MatteSource; grown on demand). */
export interface ThinScratch {
  a?: Uint32Array;
  b?: Uint32Array;
  g?: Uint32Array;
  h?: Uint32Array;
  t?: Uint32Array;
  u?: Uint32Array;
  grid?: Int32Array;
  grid0?: Int32Array;
  stack?: Int32Array;
  row?: Uint32Array;
  dist?: Int16Array;
  o?: Uint32Array;
  c?: Uint32Array;
  d?: Uint32Array;
  v?: Uint32Array;
  q?: Int32Array;
}

/**
 * dst = src shifted so that bit b reads bit b + d of the *whole* packed buffer (0 < |d| < 32 is
 * not required; fill beyond the buffer). Rows are padded by more than any window radius, so bits
 * that cross into a neighbouring row only ever land in padding, which is reset between passes.
 */
function shiftFlat(src: Uint32Array, dst: Uint32Array, n: number, d: number, fill: number): void {
  const q = Math.floor(d / 32);
  const s = d - q * 32; // 0..31
  if (s === 0) {
    for (let i = 0; i < n; i++) {
      const j = i + q;
      dst[i] = j >= 0 && j < n ? src[j]! : fill;
    }
    return;
  }
  const t = 32 - s;
  // Interior without bounds checks, edges with.
  const lo = Math.max(0, -q);
  const hi = Math.min(n, n - q - 1);
  for (let i = 0; i < lo && i < n; i++) {
    const j = i + q;
    const a = j >= 0 && j < n ? src[j]! : fill;
    const b = j + 1 >= 0 && j + 1 < n ? src[j + 1]! : fill;
    dst[i] = (a >>> s) | (b << t);
  }
  for (let i = lo; i < hi; i++) dst[i] = (src[i + q]! >>> s) | (src[i + q + 1]! << t);
  for (let i = Math.max(lo, hi); i < n; i++) {
    const j = i + q;
    const a = j >= 0 && j < n ? src[j]! : fill;
    const b = j + 1 >= 0 && j + 1 < n ? src[j + 1]! : fill;
    dst[i] = (a >>> s) | (b << t);
  }
}

/** Sets the padding bits of every row (bits < r and ≥ r + w) to the fill value. */
function padRows(a: Uint32Array, h: number, pw: number, r: number, w: number, fill: boolean): void {
  for (let y = 0; y < h; y++) {
    const o = y * pw;
    for (let b = 0; b < pw * 32; b++) {
      if (b === r) b = r + w; // skip the image bits
      if (b >= pw * 32) break;
      const j = o + (b >>> 5);
      a[j] = fill ? a[j]! | (1 << (b & 31)) : a[j]! & ~(1 << (b & 31));
    }
  }
}

/**
 * Horizontal AND (erode) or OR (dilate) over windows of 2·rad + 1 pixels, on the whole packed
 * buffer at once (window doubling: O(log rad) shifted passes). Padding bits must hold the neutral
 * value and be at least rad wide on both sides of every row.
 */
function hPass(src: Uint32Array, dst: Uint32Array, n: number, rad: number, and: boolean, sc: ThinScratch): void {
  if (!sc.t || sc.t.length < n) sc.t = new Uint32Array(n);
  if (!sc.u || sc.u.length < n) sc.u = new Uint32Array(n);
  const t = sc.t;
  const u = sc.u;
  const k = 2 * rad + 1;
  const fill = and ? 0xffffffff : 0;
  for (let i = 0; i < n; i++) t[i] = src[i]!;
  // t[b] = op(src[b .. b + span − 1]), doubling the span.
  let span = 1;
  const step = (d: number) => {
    shiftFlat(t, u, n, d, fill);
    if (and) for (let i = 0; i < n; i++) t[i] = t[i]! & u[i]!;
    else for (let i = 0; i < n; i++) t[i] = t[i]! | u[i]!;
  };
  while (span * 2 <= k) {
    step(span);
    span *= 2;
  }
  if (span < k) step(k - span);
  // Centre: dst[b] = op(src[b − rad .. b + rad]) = t[b − rad].
  shiftFlat(t, dst, n, -rad, fill);
}

/**
 * Vertical AND/OR over windows of 2·rad + 1 rows, clipped at the top and bottom of the frame
 * (neutral rows outside). van Herk / Gil-Werman on whole word rows: 3 operations per word
 * whatever the radius.
 */
function vPass(src: Uint32Array, dst: Uint32Array, h: number, pw: number, rad: number, and: boolean, sc: ThinScratch): void {
  const k = 2 * rad + 1;
  const P = h + 2 * rad;
  if (!sc.g || sc.g.length < P * pw) sc.g = new Uint32Array(P * pw);
  if (!sc.h || sc.h.length < P * pw) sc.h = new Uint32Array(P * pw);
  const g = sc.g;
  const hh = sc.h;
  const neutral = and ? 0xffffffff : 0;
  for (let y = 0; y < P; y++) {
    const sy = y - rad;
    const o = y * pw;
    const inside = sy >= 0 && sy < h;
    const so = sy * pw;
    if (y % k === 0) {
      if (inside) for (let i = 0; i < pw; i++) g[o + i] = src[so + i]!;
      else g.fill(neutral, o, o + pw);
    } else if (!inside) g.copyWithin(o, o - pw, o);
    else if (and) for (let i = 0; i < pw; i++) g[o + i] = g[o - pw + i]! & src[so + i]!;
    else for (let i = 0; i < pw; i++) g[o + i] = g[o - pw + i]! | src[so + i]!;
  }
  for (let y = P - 1; y >= 0; y--) {
    const sy = y - rad;
    const o = y * pw;
    const inside = sy >= 0 && sy < h;
    const so = sy * pw;
    if (y === P - 1 || y % k === k - 1) {
      if (inside) for (let i = 0; i < pw; i++) hh[o + i] = src[so + i]!;
      else hh.fill(neutral, o, o + pw);
    } else if (!inside) hh.copyWithin(o, o + pw, o + 2 * pw);
    else if (and) for (let i = 0; i < pw; i++) hh[o + i] = hh[o + pw + i]! & src[so + i]!;
    else for (let i = 0; i < pw; i++) hh[o + i] = hh[o + pw + i]! | src[so + i]!;
  }
  // Padded window [y, y + 2·rad] = image rows [y − rad, y + rad].
  for (let y = 0; y < h; y++) {
    const o = y * pw;
    const go = (y + 2 * rad) * pw;
    if (and) for (let i = 0; i < pw; i++) dst[o + i] = hh[o + i]! & g[go + i]!;
    else for (let i = 0; i < pw; i++) dst[o + i] = hh[o + i]! | g[go + i]!;
  }
}

/**
 * Label the 8-connected pieces of the mask on a grid of 4 × 4-pixel cells (a cell is set if any of
 * its pixels is): grid[c] = piece id (1, 2, …) or 0. Returns the size of each piece in cells
 * (index 0 unused). Padding bits must be 0 (pad a multiple of 4, so nibbles are cells).
 */
function labelCells(a: Uint32Array, h: number, pw: number, pad: number, w: number, grid: Int32Array, sc: ThinScratch): number[] {
  const gw = (w + 3) >>> 2;
  const gh = (h + 3) >>> 2;
  const cells = gw * gh;
  if (!sc.stack || sc.stack.length < cells) sc.stack = new Int32Array(cells);
  if (!sc.row || sc.row.length < pw) sc.row = new Uint32Array(pw);
  grid.fill(0, 0, cells); // 0 = empty, -1 = set but unlabelled, > 0 = piece id
  const orRow = sc.row;
  const c0 = pad >>> 2;
  for (let cy = 0; cy < gh; cy++) {
    orRow.fill(0, 0, pw);
    let nz = false;
    for (let y = cy * 4; y < cy * 4 + 4 && y < h; y++) {
      const o = y * pw;
      for (let i = 0; i < pw; i++) {
        const v = a[o + i]!;
        if (v !== 0) {
          orRow[i] = orRow[i]! | v;
          nz = true;
        }
      }
    }
    if (!nz) continue;
    const gy = cy * gw;
    for (let cx = 0; cx < gw; cx++) {
      const nib = c0 + cx;
      if ((orRow[nib >>> 3]! >>> ((nib & 7) * 4)) & 0xf) grid[gy + cx] = -1;
    }
  }
  const sizes: number[] = [0];
  const stack = sc.stack;
  for (let c = 0; c < cells; c++) {
    if (grid[c] !== -1) continue;
    const id = sizes.length;
    let n = 0;
    let sp = 0;
    stack[sp++] = c;
    grid[c] = id;
    while (sp > 0) {
      const q = stack[--sp]!;
      n++;
      const qx = q % gw;
      const qy = (q - qx) / gw;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = qy + dy;
        if (yy < 0 || yy >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = qx + dx;
          if (xx < 0 || xx >= gw) continue;
          const nq = yy * gw + xx;
          if (grid[nq] === -1) {
            grid[nq] = id;
            stack[sp++] = nq;
          }
        }
      }
    }
    sizes.push(n);
  }
  return sizes;
}

/**
 * Drop the pieces that the opening cut off from the main piece: after the opening, a piece goes
 * if it belonged to the same piece as the largest one *before* the opening (it hung on it by
 * something thin, now removed), lies farther than `nearCells` cells from it, does not reach the
 * frame edge, and is smaller than `minPx` pixels and than a quarter of the largest piece. That is
 * the clamp of a mic stand left floating at the end of its removed boom (≈ 1 % of the frame,
 * ≈ 250 px from a ≈ 30 % speaker at 960×540). A second person or a bystander was never attached;
 * a hand cut off at a thin wrist is near; a body part running off the frame touches the edge: all
 * of those stay. `before` holds labelCells of the mask before the opening.
 */
function dropIslands(
  a: Uint32Array,
  h: number,
  pw: number,
  pad: number,
  w: number,
  minPx: number,
  nearCells: number,
  before: Int32Array,
  sc: ThinScratch,
): void {
  const gw = (w + 3) >>> 2;
  const gh = (h + 3) >>> 2;
  const cells = gw * gh;
  if (!sc.grid || sc.grid.length < cells) sc.grid = new Int32Array(cells);
  const grid = sc.grid;
  const sizes = labelCells(a, h, pw, pad, w, grid, sc);
  if (sizes.length <= 2) return; // zero or one piece
  // The opened mask lies inside the original one, so each new piece sits inside one old piece:
  // read it at any of its cells.
  const origin = new Int32Array(sizes.length);
  for (let c = 0; c < cells; c++) {
    const id = grid[c]!;
    if (id > 0 && origin[id] === 0) origin[id] = before[c]!;
  }
  // A piece that reaches the frame edge is part of a body running off the frame (a shirt MODNet
  // half-missed at the bottom corner), not a prop hanging in the air: it stays.
  const edge = new Uint8Array(sizes.length);
  for (let cx = 0; cx < gw; cx++) {
    edge[grid[cx]!] = 1;
    edge[grid[(gh - 1) * gw + cx]!] = 1;
  }
  for (let cy = 0; cy < gh; cy++) {
    edge[grid[cy * gw]!] = 1;
    edge[grid[cy * gw + gw - 1]!] = 1;
  }
  let biggest = 1;
  for (let i = 2; i < sizes.length; i++) if (sizes[i]! > sizes[biggest]!) biggest = i;
  // Pieces within `nearCells` of the main piece stay: a hand cut off at a thin wrist, a shirt
  // fragment MODNet half-missed. A stand clamp sits at the far end of its boom.
  const near = new Uint8Array(sizes.length);
  if (!sc.dist || sc.dist.length < cells) sc.dist = new Int16Array(cells);
  const dist = sc.dist;
  dist.fill(-1, 0, cells);
  const queue = sc.stack!; // labelCells made it ≥ cells long
  let qh = 0;
  let qt = 0;
  for (let c = 0; c < cells; c++)
    if (grid[c] === biggest) {
      dist[c] = 0;
      queue[qt++] = c;
    }
  while (qh < qt) {
    const q = queue[qh++]!;
    const d = dist[q]!;
    near[grid[q]!] = 1;
    if (d >= nearCells) continue;
    const qx = q % gw;
    const qy = (q - qx) / gw;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = qy + dy;
      if (yy < 0 || yy >= gh) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = qx + dx;
        if (xx < 0 || xx >= gw) continue;
        const nq = yy * gw + xx;
        if (dist[nq] === -1) {
          dist[nq] = d + 1;
          queue[qt++] = nq;
        }
      }
    }
  }
  const minCells = minPx / 16;
  const rel = 0.25 * sizes[biggest]!;
  const drop = sizes.map(
    (sz, i) => i !== 0 && i !== biggest && !edge[i] && !near[i] && origin[i] === origin[biggest] && sz < minCells && sz < rel,
  );
  if (!drop.some(Boolean)) return;
  const c0 = pad >>> 2;
  for (let y = 0; y < h; y++) {
    const o = y * pw;
    const gy = (y >>> 2) * gw;
    for (let cx = 0; cx < gw; cx++) {
      if (!drop[grid[gy + cx]!]) continue;
      const nib = c0 + cx;
      const j = o + (nib >>> 3);
      a[j] = a[j]! & ~(0xf << ((nib & 7) * 4));
    }
  }
}

/**
 * Stubs: the opening removes a boom where it is thin, but its last stretch before the shock mount
 * widens past the opening's square and stays as a short, square-ended spur on the mic. A second
 * opening with radius r2 (> rr) would take it, but run everywhere it would also take fingers, a
 * nose or a chin in profile. So it is applied geodesically: only pixels that the r2 opening removes
 * *and* that connect (8-connected, through such pixels, at most `maxDepth` half-pixels) to the end
 * of a long removed thin structure go. "Long thin structure" = a piece of what the first opening
 * removed, eroded by one half-pixel (so 1–2 px fringes along hair or a soft edge never count),
 * spanning ≥ `minLen` half-pixels. Seeds are the r2-removable pixels within 3 half-pixels of it.
 * `a` (opened mask) is edited in place; `orig` is the mask before the opening; padding bits 0.
 */
function removeStubs(
  a: Uint32Array,
  orig: Uint32Array,
  h: number,
  pw: number,
  pad: number,
  w: number,
  r2: number,
  minLen: number,
  edgeGap: number,
  maxDepth: number,
  sc: ThinScratch,
): void {
  const n = h * pw;
  if (!sc.c || sc.c.length < n) sc.c = new Uint32Array(n);
  if (!sc.d || sc.d.length < n) sc.d = new Uint32Array(n);
  if (!sc.v || sc.v.length < n) sc.v = new Uint32Array(n);
  const c = sc.c.subarray(0, n);
  const d = sc.d.subarray(0, n);
  const v = sc.v.subarray(0, n);
  // Core of what the opening removed.
  for (let i = 0; i < n; i++) c[i] = orig[i]! & ~a[i]!;
  padRows(c, h, pw, pad, w, true);
  hPass(c, d, n, 1, true, sc);
  vPass(d, c, h, pw, 1, true, sc);
  padRows(c, h, pw, pad, w, false);
  if (!sc.q || sc.q.length < w * h) sc.q = new Int32Array(w * h);
  const q = sc.q;
  // Keep the long core pieces that come in from the frame edge: exact 8-connected pieces (a coarser
  // grid would chain a stand pole to the fingers of a hand raised next to it), bounding-box
  // diagonal ≥ minLen, bounding box within `edgeGap` of a frame edge (MODNet often fades a boom
  // out over its last ≈ 15 px before the edge). A boom comes in from outside the frame; a forearm
  // the opening removed (thin under motion blur) hangs between the body and the hand inside it,
  // and that hand must not count as a stub. d = kept cores.
  v.fill(0);
  d.fill(0);
  let anyLong = false;
  for (let i = 0; i < n; i++) {
    let s = c[i]! & ~v[i]!;
    while (s !== 0) {
      const b = 31 - Math.clz32(s & -s);
      s &= s - 1;
      if (v[i]! & (1 << b)) continue;
      const y0 = (i / pw) | 0;
      let qt = 0;
      q[qt++] = y0 * w + (i - y0 * pw) * 32 + b - pad;
      v[i] = v[i]! | (1 << b);
      let x0 = w;
      let x1 = -1;
      let ya = h;
      let yb = -1;
      for (let qh = 0; qh < qt; qh++) {
        const p = q[qh]!;
        const x = p % w;
        const y = (p - x) / w;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < ya) ya = y;
        if (y > yb) yb = y;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const bit = xx + pad;
            const j = yy * pw + (bit >>> 5);
            const m = 1 << (bit & 31);
            if (c[j]! & m && !(v[j]! & m)) {
              v[j] = v[j]! | m;
              q[qt++] = yy * w + xx;
            }
          }
        }
      }
      if (x0 > edgeGap && ya > edgeGap && x1 < w - 1 - edgeGap && yb < h - 1 - edgeGap) continue;
      if (Math.hypot(x1 - x0 + 1, yb - ya + 1) < minLen) continue;
      anyLong = true;
      for (let k = 0; k < qt; k++) {
        const p = q[k]!;
        const x = p % w;
        const bit = x + pad;
        const j = ((p - x) / w) * pw + (bit >>> 5);
        d[j] = d[j]! | (1 << (bit & 31));
      }
    }
  }
  if (!anyLong) return;
  c.set(d);
  // Seed zone: 3 half-pixels around it.
  hPass(c, d, n, 3, false, sc);
  vPass(d, c, h, pw, 3, false, sc);
  padRows(c, h, pw, pad, w, false);
  // d = a minus its opening with radius r2 (what a wider opening would remove).
  for (let i = 0; i < n; i++) d[i] = a[i]!;
  padRows(d, h, pw, pad, w, true);
  hPass(d, v, n, r2, true, sc);
  vPass(v, d, h, pw, r2, true, sc);
  padRows(d, h, pw, pad, w, false);
  hPass(d, v, n, r2, false, sc);
  vPass(v, d, h, pw, r2, false, sc);
  for (let i = 0; i < n; i++) d[i] = a[i]! & ~d[i]!;
  padRows(d, h, pw, pad, w, false);
  // Breadth-first from the seeds through d, maxDepth steps; v = visited.
  v.fill(0);
  let qt = 0;
  for (let i = 0; i < n; i++) {
    let s = d[i]! & c[i]!;
    if (s === 0) continue;
    v[i] = s;
    const y = (i / pw) | 0;
    const base = (i - y * pw) * 32 - pad;
    while (s !== 0) {
      const b = 31 - Math.clz32(s & -s);
      s &= s - 1;
      q[qt++] = y * w + base + b;
    }
  }
  if (qt === 0) return;
  let qh = 0;
  for (let depth = 0; depth < maxDepth && qh < qt; depth++) {
    const end = qt;
    for (; qh < end; qh++) {
      const p = q[qh]!;
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const bit = xx + pad;
          const j = yy * pw + (bit >>> 5);
          const m = 1 << (bit & 31);
          if (d[j]! & m && !(v[j]! & m)) {
            v[j] = v[j]! | m;
            q[qt++] = yy * w + xx;
          }
        }
      }
    }
  }
  for (let i = 0; i < n; i++) a[i] = a[i]! & ~v[i]!;
}

export interface ThinOptions {
  /** Mask threshold on coverage (0..255). Default 64: thick but faint regions are kept. */
  threshold?: number;
  /**
   * Pieces the opening cut off from the main piece go when they are far from it (> 8 % of the
   * short side), do not reach the frame edge and are smaller than this share of the frame and
   * than ¼ of the main piece; pieces that were never attached stay. Default 0.03; 0 = off.
   */
  minIsland?: number;
  /**
   * Radius of the stub opening as a multiple of the first one (see removeStubs): what a boom
   * leaves at its shock mount goes up to ≈ this × the thin width. Default 2; 0 = off.
   */
  stub?: number;
}

/**
 * Remove structures thinner than ≈ 2r + 2 px from a coverage matte (a diagonal bar up to ≈ 1.4×
 * that) and pieces left floating. The mask (coverage ≥ threshold) is built at half resolution
 * (a half-res pixel is set if any of its 2 × 2 pixels is), opened with a square of radius
 * round(r / 2) half-pixels, frame edges neutral (a body running off the frame is not eroded from
 * that edge), cleared of small floating pieces, and grown by one half-pixel. Every full-res pixel
 * under the result keeps its original coverage, so thick shapes, their edges and feather come back
 * exactly; everything else becomes 0. Half resolution is enough: what goes is ≥ 10 px wide, and
 * it cuts the cost to ≈ 1–1.5 ms at 960×540. Returns a new array.
 */
export function openThin(m: Uint8Array, w: number, h: number, r: number, sc: ThinScratch = {}, o: ThinOptions = {}): Uint8Array {
  const out = new Uint8Array(m.length);
  if (r <= 0) {
    out.set(m);
    return out;
  }
  const thr = o.threshold ?? 64;
  const hw = (w + 1) >>> 1;
  const hh = (h + 1) >>> 1;
  const rr = Math.max(1, Math.round(r / 2));
  const r2 = Math.round(rr * (o.stub ?? 2));
  // Padding ≥ max(rr, r2) + 2 bits, a multiple of 16 so that 16 half-pixels starting at a multiple of 32
  // pixels always sit inside one word (unpack) and grid nibbles align (dropIslands).
  const pad = Math.ceil((Math.max(rr, r2) + 2) / 16) * 16;
  const pw = (hw + 2 * pad + 31) >>> 5;
  const n = hh * pw;
  if (!sc.a || sc.a.length < n) sc.a = new Uint32Array(n);
  if (!sc.b || sc.b.length < n) sc.b = new Uint32Array(n);
  const a = sc.a.subarray(0, n);
  const b = sc.b.subarray(0, n);
  a.fill(0);
  let any = false;
  // Pack: with 4-byte aligned rows, 4 pixels (= 2 half-pixels) per step through a Uint32 view,
  // skipping background words at once.
  const m32 = (m.byteOffset & 3) === 0 && (w & 3) === 0 ? new Uint32Array(m.buffer, m.byteOffset, m.length >>> 2) : null;
  const w4 = w >>> 2;
  for (let y = 0; y < h; y++) {
    const oo = (y >>> 1) * pw;
    if (m32) {
      const r4 = y * w4;
      for (let q = 0; q < w4; q++) {
        const v = m32[r4 + q]!;
        if (v === 0) continue;
        // Little-endian: byte i is pixel 4q + i → half-pixel 2q + (i >> 1).
        const two = ((v & 0xff) >= thr || ((v >>> 8) & 0xff) >= thr ? 1 : 0) | (((v >>> 16) & 0xff) >= thr || v >>> 24 >= thr ? 2 : 0);
        if (two === 0) continue;
        any = true;
        const bit = 2 * q + pad; // even, so the pair never straddles two words
        const j = oo + (bit >>> 5);
        a[j] = a[j]! | (two << (bit & 31));
      }
      continue;
    }
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (m[row + x]! >= thr) {
        const bit = (x >>> 1) + pad;
        const j = oo + (bit >>> 5);
        a[j] = a[j]! | (1 << (bit & 31));
        any = true;
      }
    }
  }
  if (!any) return out; // nothing above the threshold: nothing survives, rim included
  const minIsland = ((o.minIsland ?? 0.03) * w * h) / 4; // in half-res pixels
  let before: Int32Array | null = null;
  if (minIsland > 0) {
    const cells = ((hw + 3) >>> 2) * ((hh + 3) >>> 2);
    if (!sc.grid0 || sc.grid0.length < cells) sc.grid0 = new Int32Array(cells);
    before = sc.grid0;
    labelCells(a, hh, pw, pad, hw, before, sc); // padding is still 0 here
  }
  let orig: Uint32Array | null = null;
  if (r2 > rr) {
    if (!sc.o || sc.o.length < n) sc.o = new Uint32Array(n);
    orig = sc.o.subarray(0, n);
    orig.set(a);
  }
  padRows(a, hh, pw, pad, hw, true);
  hPass(a, b, n, rr, true, sc); // erode
  vPass(b, a, hh, pw, rr, true, sc);
  padRows(a, hh, pw, pad, hw, false);
  hPass(a, b, n, rr, false, sc); // dilate
  vPass(b, a, hh, pw, rr, false, sc);
  padRows(a, hh, pw, pad, hw, false);
  // "Near" = within 8 % of the short side (≈ 43 px at 960×540), in 4 × 4 half-res cells.
  if (before) dropIslands(a, hh, pw, pad, hw, minIsland, Math.max(2, Math.round((0.08 * Math.min(w, h)) / 8)), before, sc);
  // Boom stubs: a wider opening from the end of removed structures ≥ 25 % of the short side long
  // that come in from within 5 % of it from the frame edge, ≤ 12 % of it into the kept matte.
  if (orig) {
    const half = Math.min(w, h) / 2;
    removeStubs(a, orig, hh, pw, pad, hw, r2, 0.25 * half, Math.round(0.05 * half), Math.round(0.12 * half), sc);
  }
  hPass(a, b, n, 1, false, sc); // keep the soft rim: grow by one half-pixel (2 px)
  vPass(b, a, hh, pw, 1, false, sc);
  // Unpack 32 pixels (16 half-pixels) at a time: none kept → stays 0, all kept → copy.
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const oo = (y >>> 1) * pw;
    for (let x = 0; x < w; x += 32) {
      const bit = (x >>> 1) + pad; // ≡ 0 (mod 16): the 16 bits sit inside one word
      let v = (a[oo + (bit >>> 5)]! >>> (bit & 31)) & 0xffff;
      const nx = w - x < 32 ? w - x : 32;
      if (nx < 32) v &= (1 << ((nx + 1) >>> 1)) - 1;
      if (v === 0) continue;
      if (v === 0xffff) {
        out.set(m.subarray(row + x, row + x + 32), row + x);
        continue;
      }
      for (let i = 0; i < nx; i++) if (v & (1 << (i >>> 1))) out[row + x + i] = m[row + x + i]!;
    }
  }
  return out;
}

// ───────────────────────────── File format ─────────────────────────────
// [ "CCMATTE1" ][ deflate-raw frame ]…[ index JSON ][ u32 LE json length ][ "CCMATEND" ]
// index: { version, width, height, fps, spans, served?, frames: [[tMs, offset, length], …] } (frames by tMs)
// `spans` are the requested (merged) spans; `served` the padded ranges actually computed, which
// at() answers for, so a renderer that looks one frame before a word still gets a matte.

interface MatteIndex {
  version: number;
  width: number;
  height: number;
  fps: number;
  spans: Span[];
  served?: Span[];
  /** Per-frame store (v5): at() answers within `pad` ms of the requested spans. */
  pad?: number;
  /** Per-frame store (v5): time of the first source frame of each new shot (never interpolated across). */
  cuts?: number[];
  frames: Array<[number, number, number]>;
}

export class MatteWriter {
  private fd: number;
  private offset = 0;
  private frames: Array<[number, number, number]> = [];
  constructor(
    private readonly tmpPath: string,
    private readonly finalPath: string,
    private readonly meta: Omit<MatteIndex, 'frames' | 'version'>,
  ) {
    this.fd = openSync(tmpPath, 'w');
    this.write(Buffer.from(MAGIC_HEAD, 'ascii'));
  }
  private write(b: Uint8Array) {
    writeSync(this.fd, b, 0, b.length, this.offset);
    this.offset += b.length;
  }
  add(tMs: number, matte: Uint8Array): void {
    const z = deflateRawSync(matte, { level: 6 });
    this.frames.push([tMs, this.offset, z.length]);
    this.write(z);
  }
  finish(): void {
    this.frames.sort((a, b) => a[0] - b[0]);
    const json = Buffer.from(JSON.stringify({ version: MATTE_VERSION, ...this.meta, frames: this.frames } satisfies MatteIndex));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(json.length);
    this.write(json);
    this.write(len);
    this.write(Buffer.from(MAGIC_TAIL, 'ascii'));
    closeSync(this.fd);
    renameSync(this.tmpPath, this.finalPath);
  }
  abort(): void {
    try {
      closeSync(this.fd);
    } catch {
      /* already closed */
    }
    try {
      unlinkSync(this.tmpPath);
    } catch {
      /* never created or already gone */
    }
  }
}

export interface OpenMattesOptions {
  /**
   * Remove structures thinner than about 2 × this × the matte's short side (mic booms, cables,
   * stands, loose strands, fingers) before serving: an opening with radius
   * round(thin × short side). Default 0.018 (r = 10 at 960×540: bars under ≈ 22 px across go,
   * diagonal ones up to ≈ 30 px; arms, ≈ 45 px at this size, stay). 0 serves the stored matte
   * unchanged. Applied at read time, so cached files stay valid.
   */
  thin?: number;
  /**
   * After thin removal, pieces it cut off from the main piece (they hung on it by something
   * thin) go when they lie more than 8 % of the short side away from it, do not reach the frame
   * edge, and are smaller than this share of the frame and than a quarter of the main piece: the
   * clamp of a mic stand at the end of a removed boom. A second person or a bystander (never
   * attached), a hand cut off at a thin wrist (near) and a body part running off the frame stay.
   * Default 0.03; 0 keeps every piece.
   */
  minIsland?: number;
  /**
   * What a boom leaves at its shock mount (its last stretch widens past the thin width and stays
   * as a short spur on the mic): a second opening, this × wider, applied only where it connects to
   * the end of a long removed structure, at most 12 % of the short side into the kept matte.
   * Default 2; 0 = off.
   */
  stub?: number;
}

/** Open a matte file: sync random access, linear interpolation between neighbouring samples. */
export function openMattes(ref: MatteRef, opts: OpenMattesOptions = {}): MatteSource {
  const fd = openSync(ref.path, 'r');
  const size = fstatSync(fd).size;
  const read = (pos: number, len: number) => {
    const b = Buffer.alloc(len);
    readSync(fd, b, 0, len, pos);
    return b;
  };
  if (size < 28 || read(0, 8).toString('ascii') !== MAGIC_HEAD || read(size - 8, 8).toString('ascii') !== MAGIC_TAIL) {
    closeSync(fd);
    throw new Error(`Not a cinecap matte file: ${ref.path}`);
  }
  const jsonLen = read(size - 12, 4).readUInt32LE(0);
  const idx = JSON.parse(read(size - 12 - jsonLen, jsonLen).toString('utf8')) as MatteIndex;
  const times = idx.frames.map((f) => f[0]);
  const step = 1000 / idx.fps;
  const thinR = Math.max(0, Math.round((opts.thin ?? 0.018) * Math.min(idx.width, idx.height)));
  const scratch: ThinScratch = {};
  const cache = new Map<number, Uint8Array>();
  // Samples are cached *after* thin removal: at the video fps each at() costs one inflate + one
  // opening (≈ 2 ms at 960×540); between samples both neighbours are usually cached.
  const frame = (k: number): Uint8Array => {
    const hit = cache.get(k);
    if (hit) return hit;
    const [, off, len] = idx.frames[k]!;
    const raw = new Uint8Array(inflateRawSync(read(off, len)));
    const data = thinR > 0 ? openThin(raw, idx.width, idx.height, thinR, scratch, { minIsland: opts.minIsland ?? 0.03, stub: opts.stub ?? 2 }) : raw;
    cache.set(k, data);
    if (cache.size > 4) cache.delete(cache.keys().next().value!);
    return data;
  };
  const live = idx.pad !== undefined
    ? ref.spans.map((sp) => ({ fromMs: sp.fromMs - idx.pad!, toMs: sp.toMs + idx.pad! }))
    : idx.served ?? idx.spans;
  const cuts = idx.cuts ?? [];
  const inSpan = (t: number) => live.some((s) => t >= s.fromMs && t < s.toMs);
  let closed = false;
  return {
    width: idx.width,
    height: idx.height,
    at(tMs: number): Uint8Array | null {
      if (closed || times.length === 0 || !inSpan(tMs)) return null;
      // Largest k with times[k] ≤ tMs.
      let lo = 0;
      let hi = times.length - 1;
      if (tMs < times[0]!) return frame(0).slice();
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (times[mid]! <= tMs) lo = mid;
        else hi = mid - 1;
      }
      const k = lo;
      const a = frame(k);
      const t0 = times[k]!;
      const t1 = times[k + 1];
      if (t1 === undefined || t1 - t0 > 1.5 * step || tMs === t0) return a.slice();
      const f = (tMs - t0) / (t1 - t0);
      // Across a cut the two samples show different shots: each side of it gets its own, never a blend.
      const cut = cuts.find((c) => c > t0 && c <= t1);
      if (cut !== undefined) return (tMs < cut ? a : frame(k + 1)).slice();
      const b = frame(k + 1);
      const out = new Uint8Array(a.length);
      // Lerp where the samples roughly agree (edge drift); where they flip (a hand moved through
      // this pixel between samples) take the person. A lerp there leaves letters at half opacity
      // *over* the moving hand, the visible artefact; "cover" can only hide a few letter pixels
      // behind where the hand was or will be, for under one sample.
      for (let i = 0; i < a.length; i++) {
        const x = a[i]!;
        const y = b[i]!;
        out[i] = x - y > COVER_FLIP || y - x > COVER_FLIP ? (x > y ? x : y) : Math.round(x + (y - x) * f);
      }
      return out;
    },
    close() {
      if (!closed) closeSync(fd);
      closed = true;
      cache.clear();
    },
  };
}

// ───────────────────────────── computeMattes ─────────────────────────────

/**
 * Sampling on the source frame grid: every `stride`-th frame from t = 0, the stride that brings the
 * video's rate closest to `target` (60 fps → 15: every 4th frame; 29.97 → 14.985). Every request
 * samples the same instants, so mattes are cached per frame and any regrouping reuses them.
 */
export function sampleGrid(videoFps: number, target: number): { stride: number; fps: number; step: number } {
  const vf = videoFps > 0 ? videoFps : 30;
  const stride = Math.max(1, Math.round(vf / Math.min(Math.max(1, target), vf)));
  const fps = vf / stride;
  return { stride, fps, step: 1000 / fps };
}

/**
 * Grid samples [lo, hi] (inclusive, by index k: t = k × step) a request needs: every sample within
 * `padMs` of a span, plus one beyond each end so `at()` interpolates right up to it. Runs separated
 * by fewer than `joinGap` samples are joined (one decode, no repeated filter margins).
 */
export function neededRuns(spans: Span[], step: number, padMs: number, maxK: number, joinGap = 0): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const s of spans) {
    const lo = Math.max(0, Math.floor((s.fromMs - padMs) / step) - 1);
    const hi = Math.min(maxK, Math.ceil((s.toMs + padMs) / step) + 1);
    if (hi < lo) continue;
    const last = runs[runs.length - 1];
    if (last && lo - last[1] <= joinGap + 1) last[1] = Math.max(last[1], hi);
    else runs.push([lo, hi]);
  }
  return runs;
}

/** MODNet as a function, so tests can count and fake inference. Input NCHW, output alpha (h × w). */
export type MatteModel = (input: Float32Array, width: number, height: number) => Promise<Float32Array>;

/** Box-blurred RGB guide planes (0..1) straight from the normalised model input. */
function guideFromInput(t: Float32Array, w: number, h: number): Float32Array {
  const n = w * h;
  const out = new Float32Array(3 * n);
  const plane = new Float32Array(n);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < n; i++) plane[i] = (t[c * n + i]! + 1) / 2;
    out.set(boxBlur3(plane, w, h), c * n);
  }
  return out;
}

/**
 * The first source frame of the new shot between two samples on either side of a cut: the first
 * in-between frame that looks more like the later sample than the earlier one. Returns its time
 * on the sample grid's clock (a sample's own time when the cut falls on it).
 */
async function cutFrame(video: Awaited<ReturnType<typeof probeVideo>>, t0: number, t1: number): Promise<number> {
  const vstep = 1000 / (video.fps || 30);
  const frames: Array<{ t: number; px: Float32Array }> = [];
  // Decoded with a frame of margin (a tight `-t` can drop the last frame); the two samples are
  // frames 0 and n of it.
  const n = Math.round((t1 - t0) / vstep);
  for await (const f of sampleSpan(video, { fromMs: t0, toMs: t1 + 1.5 * vstep, fps: video.fps || 30, width: 32, height: 18 })) {
    frames.push({ t: t0 + f.index * vstep, px: Float32Array.from(f.data, (v) => v / 255) });
  }
  if (n < 2 || frames.length <= n) return Math.round(t1);
  const first = frames[0]!.px;
  const last = frames[n]!.px;
  for (let i = 1; i < n; i++) {
    if (meanAbsDiff(frames[i]!.px, last) < meanAbsDiff(frames[i]!.px, first)) return Math.round(frames[i]!.t);
  }
  return Math.round(t1);
}

/** Sample indices k whose pair (k, k + 1) holds a stored cut. */
function cutKeys(cuts: Set<number>, step: number): number[] {
  return [...cuts].map((c) => Math.ceil(c / step - 1e-6) - 1);
}

function meanAbsDiffU8(a: Uint8Array, b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 7) s += Math.abs(a[i]! - b[i]!);
  return s / Math.ceil(a.length / 7);
}

/**
 * The matte of a source frame between two samples (fraction f from A to B). Where the samples
 * agree it is their blend. Where they disagree (the person moved through the pixel), the frame
 * itself decides: a pixel that still looks like it did in A, when A had the person there (or the
 * background), takes A's coverage, one that looks like B takes B's, in proportion. Only where the
 * picture gives no evidence (A and B look alike at that pixel) does it fall back to "cover", the
 * person, as at() does between samples.
 */
export function between(a: Uint8Array, b: Uint8Array, ra: Uint8Array, rb: Uint8Array, rm: Uint8Array, f: number, w = 0, h = 0): Uint8Array {
  const n = a.length;
  const out = new Uint8Array(n);
  if (!(w > 0 && h > 0 && w * h === n)) (w = n), (h = 1);
  // Pass 1: blend where the samples agree; note the flipping pixels' bounding box.
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i++) {
      const p = a[i]!;
      const q = b[i]!;
      if (p - q <= COVER_FLIP && q - p <= COVER_FLIP) {
        out[i] = Math.round(p + (q - p) * f);
        continue;
      }
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return out;
  // Pass 2, inside the box (grown by the smoothing radius): weight of A per flipping pixel from
  // the picture, smoothed over 5×5 so single noisy pixels do not speckle the edge.
  x0 = Math.max(0, x0 - 2), x1 = Math.min(w - 1, x1 + 2), y0 = Math.max(0, y0 - 2), y1 = Math.min(h - 1, y1 + 2);
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const wA = new Float32Array(cw * ch);
  const has = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const i = (y0 + y) * w + x0 + x;
      const p = a[i]!;
      const q = b[i]!;
      if (p - q <= COVER_FLIP && q - p <= COVER_FLIP) continue;
      const j = i * 3;
      const dA = Math.abs(rm[j]! - ra[j]!) + Math.abs(rm[j + 1]! - ra[j + 1]!) + Math.abs(rm[j + 2]! - ra[j + 2]!);
      const dB = Math.abs(rm[j]! - rb[j]!) + Math.abs(rm[j + 1]! - rb[j + 1]!) + Math.abs(rm[j + 2]! - rb[j + 2]!);
      if (dA + dB < TWEEN_MIN_EVIDENCE) continue;
      wA[y * cw + x] = dB / (dA + dB);
      has[y * cw + x] = 1;
    }
  }
  const sw = boxSum(wA, cw, ch, 2);
  const sh = boxSum(has, cw, ch, 2);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const i = (y0 + y) * w + x0 + x;
      const p = a[i]!;
      const q = b[i]!;
      if (p - q <= COVER_FLIP && q - p <= COVER_FLIP) continue;
      const c = y * cw + x;
      if (sh[c]! < 0.5) {
        out[i] = p > q ? p : q; // no evidence in the picture: cover, as at() does
        continue;
      }
      // An edge curve like the samples' (finishMatte), so the in-between edge is as crisp.
      const k = sw[c]! / sh[c]!;
      const t = Math.min(1, Math.max(0, ((k * p + (1 - k) * q) / 255 - TW_LO) / (TW_HI - TW_LO)));
      out[i] = Math.round(255 * t * t * (3 - 2 * t));
    }
  }
  return out;
}

function meanAbsDiff(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i]! - b[i]!);
  return d / a.length;
}

// onnxruntime-node runs a session on the calling thread, so MODNet lives in a worker: sample k is
// inferred there while this thread decodes, filters and stores its neighbours.
const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const ort = require(workerData.ort);
ort.InferenceSession.create(workerData.model, { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: workerData.threads })
  .then((s) => {
    parentPort.on('message', ({ id, input, w, h }) => {
      s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, h, w]) })
        .then((r) => { const out = Float32Array.from(r[s.outputNames[0]].data); parentPort.postMessage({ id, out }, [out.buffer]); })
        .catch((e) => parentPort.postMessage({ id, error: String(e && e.message || e) }));
    });
    parentPort.postMessage({ ready: true });
  })
  .catch((e) => parentPort.postMessage({ fatal: String(e && e.message || e) }));
`;

/** MODNet in a worker thread; close() ends it. */
async function modnetWorker(modelPath: string): Promise<{ infer: MatteModel; close: () => Promise<void> }> {
  const ortPath = createRequire(import.meta.url).resolve('onnxruntime-node');
  const worker = new Worker(WORKER_SRC, { eval: true, workerData: { ort: ortPath, model: modelPath, threads: 4 } });
  const waiting = new Map<number, { resolve: (a: Float32Array) => void; reject: (e: Error) => void }>();
  let nextId = 0;
  let failed: Error | null = null;
  const failAll = (e: Error) => {
    failed = e;
    for (const w of waiting.values()) w.reject(e);
    waiting.clear();
  };
  await new Promise<void>((resolve, reject) => {
    worker.on('message', (m: { ready?: true; fatal?: string; id?: number; out?: Float32Array; error?: string }) => {
      if (m.ready) return resolve();
      if (m.fatal) {
        const e = new Error(`MODNet failed to load: ${m.fatal}`);
        failAll(e);
        return reject(e);
      }
      const w = waiting.get(m.id!);
      waiting.delete(m.id!);
      if (m.error) w?.reject(new Error(m.error));
      else w?.resolve(m.out!);
    });
    worker.on('error', (e: unknown) => {
      const err = e instanceof Error ? e : new Error(String(e));
      failAll(err);
      reject(err);
    });
    worker.on('exit', (code) => {
      if (waiting.size || code !== 0) failAll(new Error(`MODNet worker exited (${code})`));
    });
  });
  return {
    infer: (input, w, h) =>
      new Promise((resolve, reject) => {
        if (failed) return reject(failed);
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        worker.postMessage({ id, input, w, h }, [input.buffer as ArrayBuffer]);
      }),
    close: async () => {
      await worker.terminate();
    },
  };
}

interface StoreFile {
  fd: number;
  /** Frames already stored, by grid index. */
  have: Map<number, [number, number, number]>;
  /** End of the file as found (where appends start); a failed run truncates back to it. */
  end: number;
  /** Times of the first sample after each cut found so far. */
  cuts: Set<number>;
}

/** Open (or start) a per-frame matte store; null index when the file is missing or damaged. */
function openStore(path: string, meta: { width: number; height: number; fps: number }, step: number): StoreFile {
  if (existsSync(path)) {
    const fd = openSync(path, 'r+');
    try {
      const idx = readIndex(fd);
      if (idx && idx.version === MATTE_VERSION && idx.width === meta.width && idx.height === meta.height && Math.abs(idx.fps - meta.fps) < 1e-9) {
        const have = new Map<number, [number, number, number]>();
        for (const f of idx.frames) have.set(Math.round(f[0] / step), f);
        return { fd, have, end: fstatSync(fd).size, cuts: new Set(idx.cuts ?? []) };
      }
    } catch {
      /* damaged: start again */
    }
    closeSync(fd);
    unlinkSync(path);
  }
  const fd = openSync(path, 'w+');
  const head = Buffer.from(MAGIC_HEAD, 'ascii');
  writeSync(fd, head, 0, head.length, 0);
  return { fd, have: new Map(), end: head.length, cuts: new Set() };
}

/** The footer index of an open matte file, or null if it is not one. */
function readIndex(fd: number): MatteIndex | null {
  const size = fstatSync(fd).size;
  const read = (pos: number, len: number) => {
    const b = Buffer.alloc(len);
    readSync(fd, b, 0, len, pos);
    return b;
  };
  if (size < 28 || read(0, 8).toString('ascii') !== MAGIC_HEAD || read(size - 8, 8).toString('ascii') !== MAGIC_TAIL) return null;
  const jsonLen = read(size - 12, 4).readUInt32LE(0);
  return JSON.parse(read(size - 12 - jsonLen, jsonLen).toString('utf8')) as MatteIndex;
}

/** One process at a time per store: a lock directory next to it (stale after 30 min). */
async function lockStore(path: string): Promise<() => void> {
  const lock = `${path}.lock`;
  for (;;) {
    try {
      mkdirSync(lock);
      return () => {
        try {
          rmdirSync(lock);
        } catch {
          /* already gone */
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30 * 60 * 1000) rmdirSync(lock);
      } catch {
        /* raced */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/**
 * Person mattes for `spans`, served from a per-frame cache: one store per video + model + options
 * (not per span list), holding finished mattes by source-frame time. Only grid samples not yet
 * stored are computed, each with its full temporal window (`temporalRadius` samples each side
 * decoded and inferred, not stored), so a re-render after regrouping costs nothing where the
 * frames already exist. `at()` answers within `temporalRadius` samples of each span.
 */
export async function computeMattes(videoPath: string, spans: Span[], opts: MatteOptions = {}): Promise<MatteRef> {
  const video = await probeVideo(videoPath);
  const { fps, step, stride } = sampleGrid(video.fps || 30, opts.fps ?? DEFAULT_MATTE_FPS);
  // Constant-rate video with stride > 1: every source frame between two samples is decoded too
  // and gets its own matte, decided by the picture (see between()). VFR: samples only.
  const tween = stride > 1 && opts.tween !== false && (await isConstantRate(videoPath));
  const vstep = step / stride;
  const radius = Math.max(0, Math.round(opts.temporalRadius ?? Math.max(1, Math.round(0.14 * fps))));
  const { width: mw, height: mh } = matteSize(video.width, video.height, opts.maxSide ?? 960);
  const { width: iw, height: ih } = modelSize(mw, mh, opts.modelShortSide ?? DEFAULT_MODEL_SHORT_SIDE);
  const merged = mergeSpans(spans, video.durationMs, opts.mergeGapMs ?? 1000);
  const modelPath = opts.modelPath ?? defaultMatteModelPath();
  const tau = opts.temporalTau ?? 0.04;
  const refine = opts.refine !== false;
  // The speaker's face box per shot segment (as placement sees it), for "speaker only".
  const scene = opts.scene === false ? null : opts.scene ?? (opts.infer ? null : await analyzeScene(videoPath));
  const speakerBoxes = scene
    ? computeSegments(scene).flatMap((sg) => (sg.speakerExtent ? [{ fromMs: sg.startMs, toMs: sg.endMs, box: sg.speakerExtent }] : []))
    : [];
  const speakerAt = (tMs: number) => speakerBoxes.find((sb) => tMs >= sb.fromMs && tMs < sb.toMs)?.box ?? null;
  const late = await leadKey(videoPath, () => video.fps);
  const key = createHash('sha256')
    .update(await cacheKey(videoPath, {
      ...late,
      matte: MATTE_VERSION, fps, mw, mh, iw, ih,
      model: opts.infer ? 'injected' : `${modelPath.split('/').pop()}:${existsSync(modelPath) ? statSync(modelPath).size : 0}`,
      temporal: opts.temporal !== false, clean: opts.clean !== false, radius, tau, refine, tween,
      speaker: createHash('sha256').update(JSON.stringify(speakerBoxes)).digest('hex').slice(0, 16),
    }))
    .digest('hex')
    .slice(0, 32);
  const dir = opts.cacheDir ?? defaultMatteCacheDir();
  const path = join(dir, `${key}.mattes`);
  const ref: MatteRef = { path, width: mw, height: mh, fps, spans: merged, ...(late.picture ? { leadMs: late.picture } : {}) };
  const progress = opts.onProgress ?? (() => {});
  const padMs = radius * step;
  const maxK = Math.max(0, Math.ceil(video.durationMs / step) - 1);
  mkdirSync(dir, { recursive: true });
  const unlock = await lockStore(path);
  let store: StoreFile | null = null;
  let model: { close: () => Promise<void> } | null = null;
  try {
    if (opts.noCache && existsSync(path)) unlinkSync(path);
    store = openStore(path, { width: mw, height: mh, fps }, vstep);
    const have = store.have;
    // Missing samples, as runs; each run is decoded with `radius` extra samples each side.
    const missing: Array<[number, number]> = [];
    for (const [lo, hi] of neededRuns(merged, step, padMs, maxK)) {
      for (let k = lo; k <= hi; k++) {
        if (have.has(k * stride)) continue;
        const last = missing[missing.length - 1];
        // Re-decoding the 2·radius samples between two gaps costs more than decoding through them.
        if (last && k - last[1] <= 2 * radius + 1) last[1] = k;
        else missing.push([k, k]);
      }
    }
    const total = missing.reduce((a, [lo, hi]) => a + hi - lo + 1, 0);
    if (total === 0) {
      progress(1);
      return ref;
    }
    let infer = opts.infer;
    if (!infer) {
      if (!existsSync(modelPath)) throw new Error(`MODNet model not found at ${modelPath}`);
      const m = await modnetWorker(modelPath);
      model = m;
      infer = m.infer;
    }
    const fd = store.fd;
    let offset = store.end;
    const added: Array<[number, number, number]> = [];
    // n = source frame index (a sample k is frame k · stride).
    const put = (n: number, matte: Uint8Array, level = 6) => {
      const z = deflateRawSync(matte, { level });
      writeSync(fd, z, 0, z.length, offset);
      added.push([Math.round(n * vstep), offset, z.length]);
      have.set(n, added[added.length - 1]!);
      offset += z.length;
    };
    const stored = (n: number): Uint8Array | null => {
      const e = have.get(n);
      if (!e) return null;
      const buf = Buffer.alloc(e[2]);
      readSync(fd, buf, 0, e[2], e[1]);
      return new Uint8Array(inflateRawSync(buf));
    };
    const cutSet = new Set(cutKeys(store.cuts, step));
    let done = 0;
    const cutPairs: Array<[number, number]> = [];
    for (const [a, b] of missing) {
      const lo = Math.max(0, a - radius);
      const hi = Math.min(maxK, b + radius);
      // Window of model-resolution alphas and guides; the temporal filter and cleanup run at the
      // model's own resolution (the alpha is no sharper than that), then the result goes up to the
      // matte size for the edge curve and feather.
      const win: Array<{ k: number; alpha: Float32Array; guide: Float32Array; rgb: Uint8Array }> = [];
      // Finished sample mattes with their pictures, and the in-between pictures after each sample.
      const fin = new Map<number, { m: Uint8Array; rgb: Uint8Array }>();
      const mids = new Map<number, Uint8Array[]>();
      const pair = (k: number) => {
        const A = fin.get(k);
        const B = fin.get(k + 1);
        const ms = mids.get(k);
        if (!A || !B || !ms || ms.length !== stride - 1) return;
        mids.delete(k);
        fin.delete(k - 1);
        if (have.has(k * stride + 1)) return;
        const cut = cutSet.has(k);
        let cutAt = -1;
        ms.forEach((rgb, j) => {
          const n = k * stride + j + 1;
          if (cut) {
            // Across a cut each in-between frame is one shot or the other: take that shot's matte.
            const toB = meanAbsDiffU8(rgb, B.rgb) < meanAbsDiffU8(rgb, A.rgb);
            if (toB && cutAt < 0) cutAt = Math.round(n * vstep);
            put(n, (toB ? B.m : A.m).slice());
          } else put(n, between(A.m, B.m, A.rgb, B.rgb, rgb, (j + 1) / stride, mw, mh), 1);
        });
        if (cut) {
          for (const c of [...store!.cuts]) if (c > k * step && c <= (k + 1) * step) store!.cuts.delete(c);
          store!.cuts.add(cutAt >= 0 ? cutAt : Math.round((k + 1) * step));
        }
      };
      const settle = (k: number, m: Uint8Array, rgb: Uint8Array) => {
        if (!tween) return;
        fin.set(k, { m, rgb });
        pair(k - 1);
        pair(k);
      };
      const finish = (i: number) => {
        const c = win[i]!;
        if (c.k < a || c.k > b) {
          // A neighbour stored by an earlier run: its matte still bounds this run's in-betweens.
          const old = tween && (c.k === a - 1 || c.k === b + 1) ? stored(c.k * stride) : null;
          if (old) settle(c.k, old, c.rgb);
          return;
        }
        const from = Math.max(0, i - radius);
        const to = Math.min(win.length - 1, i + radius);
        const slice = win.slice(from, to + 1);
        const filtered = opts.temporal === false ? c.alpha : temporalMedian(slice.map((x) => x.alpha), slice.map((x) => x.guide), i - from, tau);
        const cleaned = opts.clean === false ? filtered : cleanMatte(filtered, iw, ih);
        const face = speakerAt(c.k * step);
        const own = face ? keepSpeaker(cleaned, iw, ih, face) : cleaned;
        const up = resizeFloat(own, iw, ih, mw, mh);
        const m = finishMatte(refine ? refineEdges(up, c.rgb, mw, mh) : up, mw, mh);
        put(c.k * stride, m);
        settle(c.k, m, c.rgb);
        done++;
        progress(Math.min(0.99, done / total));
      };
      let next = 0; // index in win of the next sample to finish
      const consume = (s: { k: number; alpha: Float32Array; guide: Float32Array; rgb: Uint8Array }) => {
        const before = win[win.length - 1];
        if (before && before.k === s.k - 1 && meanAbsDiff(before.guide, s.guide) > CUT_DIFF) {
          cutPairs.push([before.k, s.k]);
          cutSet.add(before.k);
        }
        win.push(s);
        while (next + radius < win.length) finish(next++);
        const drop = next - radius;
        if (drop > 0) {
          win.splice(0, drop);
          next -= drop;
        }
      };
      // Inference of sample k runs (onnxruntime's own threads) while sample k − 1 is filtered and
      // stored on this one.
      let inflight: Promise<{ k: number; alpha: Float32Array; guide: Float32Array; rgb: Uint8Array }> | null = null;
      const every = tween ? stride : 1;
      for await (const f of sampleSpan(video, { fromMs: lo * step, toMs: (hi + 0.5) * step, fps: fps * every, width: mw, height: mh })) {
        if (f.index % every !== 0) {
          const kp = lo + Math.floor(f.index / every);
          if (kp >= hi) break;
          const list = mids.get(kp) ?? [];
          list.push(f.data);
          mids.set(kp, list);
          continue;
        }
        const k = lo + f.index / every;
        if (k > hi) break;
        const input = modnetInput(f.data, mw, mh, iw, ih);
        const guide = guideFromInput(input, iw, ih);
        const prev = inflight ? await inflight : null;
        const rgb = f.data;
        inflight = infer(input, iw, ih).then((alpha) => ({ k, alpha, guide, rgb }));
        // Awaited on the next frame; until then a rejection must not count as unhandled (it would
        // crash the process, or be reported apart from the error this run then throws).
        inflight.catch(() => {});
        if (prev) consume(prev);
      }
      if (inflight) consume(await inflight);
      while (next < win.length) finish(next++);
    }
    // Each cut lies between two samples: find its source frame (decode only, thumbnails) so at()
    // switches shots on the right frame, not up to stride − 1 frames early or late.
    // (With in-betweens the cut frame was already found by pair().)
    if (!tween) for (const [k0, k1] of cutPairs) store.cuts.add(await cutFrame(video, k0 * step, k1 * step));
    // Footer: every frame, old and new, by time.
    const frames = [...have.values()].sort((x, y) => x[0] - y[0]);
    const json = Buffer.from(JSON.stringify({ version: MATTE_VERSION, width: mw, height: mh, fps, spans: [], pad: padMs, cuts: [...store.cuts].sort((x, y) => x - y), frames } satisfies MatteIndex));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(json.length);
    const tail = Buffer.concat([json, len, Buffer.from(MAGIC_TAIL, 'ascii')]);
    writeSync(fd, tail, 0, tail.length, offset);
    ftruncateSync(fd, offset + tail.length);
    store.end = offset + tail.length;
  } catch (err) {
    // Back to the file as it was: appended frames sit after its footer, which is still intact.
    if (store) {
      try {
        ftruncateSync(store.fd, store.end);
      } catch {
        /* nothing to undo */
      }
    }
    throw err;
  } finally {
    if (store) closeSync(store.fd);
    unlock();
    await model?.close();
  }
  progress(1);
  return ref;
}
