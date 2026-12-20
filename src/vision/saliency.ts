// OWNER: Vision team. Where the eye goes in a shot, people excluded: U²-Net-p
// (saliency_u2netp.onnx, Apache-2.0) on onnxruntime-node, pooled into a coarse grid per shot.
// Placement treats it as a soft cost only (prefer calm areas, never lose a caption over it).
// Pre/post-processing as in the U²-Net reference: RGB resized to 320×320, scaled to 0..1, ImageNet
// mean/std; first output (the fused map, already a sigmoid), min-max normalised.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ort from 'onnxruntime-node';
import type { Box, SaliencyMap } from '../core/types.js';

export const U2NET_INPUT = 320;
const MEAN = [0.485, 0.456, 0.406] as const;
const STD = [0.229, 0.224, 0.225] as const;
/** Cells along the frame's long side. */
export const SALIENCY_GRID = 32;

export function defaultSaliencyModelPath(): string {
  return process.env.CINECAP_U2NET_MODEL ?? fileURLToPath(new URL('../../assets/models/saliency_u2netp.onnx', import.meta.url));
}

/** RGB frame → 1×3×320×320 normalised RGB planar tensor (stretched, as the model was trained). */
export function u2netInput(rgb: Uint8Array, width: number, height: number, size = U2NET_INPUT): Float32Array {
  const plane = size * size;
  const t = new Float32Array(3 * plane);
  const sx = width / size;
  const sy = height / size;
  for (let y = 0; y < size; y++) {
    const fy = Math.min(height - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < size; x++) {
      const fx = Math.min(width - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = fx - x0;
      for (let c = 0; c < 3; c++) {
        const v =
          (rgb[(y0 * width + x0) * 3 + c]! * (1 - wx) + rgb[(y0 * width + x1) * 3 + c]! * wx) * (1 - wy) +
          (rgb[(y1 * width + x0) * 3 + c]! * (1 - wx) + rgb[(y1 * width + x1) * 3 + c]! * wx) * wy;
        t[c * plane + y * size + x] = (v / 255 - MEAN[c]!) / STD[c]!;
      }
    }
  }
  return t;
}

/** Min-max normalise in place (a flat map stays 0). */
export function normalizeMap(m: Float32Array): Float32Array {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of m) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
  const d = hi - lo;
  for (let i = 0; i < m.length; i++) m[i] = d > 1e-6 ? (m[i]! - lo) / d : 0;
  return m;
}

/** Grid size for a frame: SALIENCY_GRID cells on the long side. */
export function gridSize(width: number, height: number): { cols: number; rows: number } {
  const long = Math.max(width, height);
  const c = Math.max(1, Math.round((SALIENCY_GRID * width) / long));
  const r = Math.max(1, Math.round((SALIENCY_GRID * height) / long));
  return { cols: c, rows: r };
}

/**
 * Pool a size×size map (0..1) into cols × rows cell means (0..255), with cells mostly inside an
 * `exclude` box (people, faces) set to 0: the speaker is always the most salient thing, and is
 * handled by the face and matte rules, not by this cost.
 */
export function poolMap(map: Float32Array, size: number, cols: number, rows: number, exclude: Box[] = []): number[] {
  const out: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cx = (c + 0.5) / cols;
      const cy = (r + 0.5) / rows;
      if (exclude.some((b) => cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h)) {
        out.push(0);
        continue;
      }
      const x0 = Math.floor((c * size) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((c + 1) * size) / cols));
      const y0 = Math.floor((r * size) / rows);
      const y1 = Math.max(y0 + 1, Math.floor(((r + 1) * size) / rows));
      let s = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) s += map[y * size + x]!;
      out.push(Math.round((255 * s) / ((x1 - x0) * (y1 - y0))));
    }
  }
  return out;
}

/**
 * Once people are cut out, the rest of a U²-Net map is faint (it is trained to find *the* salient
 * object, and that is the speaker): the phone on a stand peaks at 0.16 on clip4. So the grid is
 * rescaled to its own maximum, the most eye-catching non-person thing = 255, unless that maximum is
 * under `floor` (0..1): then nothing besides the people stands out and the grid is all 0.
 */
export function rescaleGrid(data: number[], floor = SALIENT_FLOOR): number[] {
  const mx = Math.max(0, ...data);
  if (mx < floor * 255) return data.map(() => 0);
  return data.map((v) => Math.round((255 * v) / mx));
}
export const SALIENT_FLOOR = 0.1;

export interface SaliencySample {
  tMs: number;
  cols: number;
  rows: number;
  data: number[];
}

/** One map per shot: the mean of its keyframes' grids. Shots with no keyframe get none. */
export function saliencyPerShot(samples: SaliencySample[], cuts: number[], durationMs: number): SaliencyMap[] {
  const bounds = [0, ...cuts.filter((c) => c > 0 && c < durationMs).sort((a, b) => a - b), durationMs];
  const out: SaliencyMap[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s0 = bounds[i]!;
    const s1 = bounds[i + 1]!;
    const inShot = samples.filter((s) => s.tMs >= s0 && s.tMs < s1);
    if (!inShot.length) continue;
    const { cols, rows } = inShot[0]!;
    const data = new Array<number>(cols * rows).fill(0);
    for (const s of inShot) for (let k = 0; k < data.length; k++) data[k]! += s.data[k] ?? 0;
    out.push({ fromMs: s0, toMs: s1, cols, rows, data: data.map((v) => Math.round(v / inShot.length)) });
  }
  return out;
}

/** Mean saliency (0..1) of the map under a normalised box. */
export function meanSaliency(map: SaliencyMap, b: Box): number {
  const c0 = Math.max(0, Math.floor(b.x * map.cols));
  const c1 = Math.min(map.cols, Math.ceil((b.x + b.w) * map.cols));
  const r0 = Math.max(0, Math.floor(b.y * map.rows));
  const r1 = Math.min(map.rows, Math.ceil((b.y + b.h) * map.rows));
  let s = 0;
  let n = 0;
  for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) (s += map.data[r * map.cols + c]!), n++;
  return n ? s / n / 255 : 0;
}

/**
 * Salient blobs as boxes: 4-connected cells ≥ `threshold` (0..1), each at least `minArea` of the
 * frame. Placement avoids them like glyphs (only when that keeps most of the region).
 */
export function salientBoxes(map: SaliencyMap, threshold = 0.5, minArea = 0.004): Box[] {
  const { cols, rows, data } = map;
  const on = data.map((v) => v >= threshold * 255);
  const seen = new Uint8Array(cols * rows);
  const out: Box[] = [];
  for (let i = 0; i < on.length; i++) {
    if (!on[i] || seen[i]) continue;
    let x0 = cols, x1 = -1, y0 = rows, y1 = -1, n = 0;
    const stack = [i];
    seen[i] = 1;
    while (stack.length) {
      const j = stack.pop()!;
      const x = j % cols;
      const y = (j - x) / cols;
      n++;
      x0 = Math.min(x0, x), x1 = Math.max(x1, x), y0 = Math.min(y0, y), y1 = Math.max(y1, y);
      for (const k of [x > 0 ? j - 1 : -1, x < cols - 1 ? j + 1 : -1, y > 0 ? j - cols : -1, y < rows - 1 ? j + cols : -1]) {
        if (k >= 0 && on[k] && !seen[k]) (seen[k] = 1), stack.push(k);
      }
    }
    if (n / (cols * rows) < minArea) continue;
    out.push({ x: x0 / cols, y: y0 / rows, w: (x1 - x0 + 1) / cols, h: (y1 - y0 + 1) / rows });
  }
  return out;
}

export class SaliencyModel {
  private constructor(private readonly session: ort.InferenceSession) {}

  static async create(modelPath = defaultSaliencyModelPath()): Promise<SaliencyModel> {
    if (!existsSync(modelPath)) throw new Error(`U²-Net-p model not found at ${modelPath}`);
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 4,
      logSeverityLevel: 3,
    });
    return new SaliencyModel(session);
  }

  /** Saliency map, U2NET_INPUT² values in 0..1 (min-max normalised). */
  async run(rgb: Uint8Array, width: number, height: number): Promise<Float32Array> {
    const input = u2netInput(rgb, width, height);
    const res = await this.session.run({ [this.session.inputNames[0]!]: new ort.Tensor('float32', input, [1, 3, U2NET_INPUT, U2NET_INPUT]) });
    return normalizeMap(Float32Array.from(res[this.session.outputNames[0]!]!.data as Float32Array));
  }

  async dispose(): Promise<void> {
    await this.session.release();
  }
}

/** 16×9-ish luma thumbnail for "did the picture change a lot" (new shot) checks. */
export function lumaThumb(rgb: Uint8Array, width: number, height: number, cols = 16, rows = 9): Float32Array {
  const t = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = Math.floor(((c + 0.5) * width) / cols);
      const y = Math.floor(((r + 0.5) * height) / rows);
      const i = (y * width + x) * 3;
      t[r * cols + c] = 0.299 * rgb[i]! + 0.587 * rgb[i + 1]! + 0.114 * rgb[i + 2]!;
    }
  }
  return t;
}

export const thumbDiff = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / a.length;
};
