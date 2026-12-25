// OWNER: Vision team. Burned-in text detection: PP-OCRv3 DB text detector (opencv_zoo
// text_detection_en_ppocrv3_2023may.onnx, Apache-2.0) on onnxruntime-node, own pre/post-processing.
// Pre-processing mirrors PaddleOCR/OpenCV TextDetectionModel_DB: BGR, (v − mean) / std with the
// ImageNet constants (PaddleOCR reads images with cv2, so channel order is BGR), H/W multiples of 32.
// Post-processing is the DB recipe: binarize 0.3 → connected components → mean-prob box score
// ≥ 0.5 → unclip (d = area × 2.0 / perimeter). Axis-aligned boxes are enough for avoidance.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ort from 'onnxruntime-node';
import type { Box, TextRegion } from '../core/types.js';

export function defaultTextModelPath(): string {
  return process.env.CINECAP_TEXTDET_MODEL
    ?? fileURLToPath(new URL('../../assets/models/text_detection_ppocrv3_2023may.onnx', import.meta.url));
}

const MEAN = [123.675, 116.28, 103.53];
const STD = [58.395, 57.12, 57.375];

/** RGB frame → BGR-normalised NCHW tensor padded (bottom/right, value 0 after normalisation) to ×32. */
export function textDetInput(rgb: Uint8Array, width: number, height: number): { tensor: Float32Array; W: number; H: number } {
  const W = Math.ceil(width / 32) * 32;
  const H = Math.ceil(height / 32) * 32;
  const plane = W * H;
  const t = new Float32Array(3 * plane);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const o = y * W + x;
      for (let c = 0; c < 3; c++) t[c * plane + o] = (rgb[i + 2 - c]! - MEAN[c]!) / STD[c]!;
    }
  }
  return { tensor: t, W, H };
}

export interface PixelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  score: number;
}

export interface DbOptions {
  binaryThreshold?: number; // 0.3
  boxThreshold?: number; // 0.5
  unclipRatio?: number; // 2.0
  minSide?: number; // 3 px (model resolution)
}

/** DB post-processing on a probability map (map width W, valid content width × height). */
export function dbBoxes(prob: Float32Array, W: number, width: number, height: number, opts: DbOptions = {}): PixelBox[] {
  const thr = opts.binaryThreshold ?? 0.3;
  const boxThr = opts.boxThreshold ?? 0.5;
  const unclip = opts.unclipRatio ?? 2.0;
  const minSide = opts.minSide ?? 3;
  const label = new Int32Array(width * height);
  const boxes: PixelBox[] = [];
  const stack: number[] = [];
  let next = 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (label[i] !== 0 || prob[y * W + x]! <= thr) continue;
      // Flood fill (4-connected).
      let x0 = x, x1 = x, y0 = y, y1 = y, n = 0, sum = 0;
      label[i] = next;
      stack.push(i);
      while (stack.length) {
        const j = stack.pop()!;
        const jx = j % width;
        const jy = (j - jx) / width;
        n++;
        sum += prob[jy * W + jx]!;
        if (jx < x0) x0 = jx;
        if (jx > x1) x1 = jx;
        if (jy < y0) y0 = jy;
        if (jy > y1) y1 = jy;
        const nb = [jx > 0 ? j - 1 : -1, jx < width - 1 ? j + 1 : -1, jy > 0 ? j - width : -1, jy < height - 1 ? j + width : -1];
        for (const k of nb) {
          if (k < 0 || label[k] !== 0) continue;
          const kx = k % width;
          const ky = (k - kx) / width;
          if (prob[ky * W + kx]! > thr) {
            label[k] = next;
            stack.push(k);
          }
        }
      }
      next++;
      const w = x1 - x0 + 1;
      const h = y1 - y0 + 1;
      if (Math.min(w, h) < minSide) continue;
      const score = sum / n;
      if (score < boxThr) continue;
      const d = (w * h * unclip) / (2 * (w + h));
      boxes.push({
        x0: Math.max(0, x0 - d),
        y0: Math.max(0, y0 - d),
        x1: Math.min(width, x1 + 1 + d),
        y1: Math.min(height, y1 + 1 + d),
        score,
      });
    }
  }
  return boxes;
}

export interface NormBox extends Box {
  score: number;
}

const overlapsPadded = (a: NormBox, b: NormBox, px: number, py: number) =>
  a.x - px < b.x + b.w && b.x - px < a.x + a.w && a.y - py < b.y + b.h && b.y - py < a.y + a.h;

/**
 * Merge text lines into blocks: boxes whose gap is under ~0.6 line height vertically (or ~1 line
 * height horizontally) are joined, repeatedly, so a 3-line burned caption becomes one block.
 */
export function mergeLines(boxes: NormBox[]): NormBox[] {
  let cur = boxes.map((b) => ({ ...b }));
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < cur.length; i++) {
      for (let j = i + 1; j < cur.length; j++) {
        const a = cur[i]!;
        const b = cur[j]!;
        const lh = Math.min(a.h, b.h);
        if (!overlapsPadded(a, b, lh, lh * 0.6)) continue;
        const x0 = Math.min(a.x, b.x);
        const y0 = Math.min(a.y, b.y);
        const x1 = Math.max(a.x + a.w, b.x + b.w);
        const y1 = Math.max(a.y + a.h, b.y + b.h);
        const wa = a.w * a.h;
        const wb = b.w * b.h;
        // Staggered chart labels can chain together into one huge rectangle.
        // Only combine neighbours when the result is mostly occupied by ink.
        if (wa + wb < .64 * (x1 - x0) * (y1 - y0)) continue;
        cur[i] = { x: x0, y: y0, w: x1 - x0, h: y1 - y0, score: (a.score * wa + b.score * wb) / (wa + wb) };
        cur.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return cur;
}

export interface TextSample {
  tMs: number;
  blocks: NormBox[];
}

export interface TrackOptions {
  /** Sampling interval of the text detector (ms). */
  intervalMs: number;
  /** A block must be seen in at least this many samples. Default 2. */
  minSamples?: number;
  /** Keep brief but confident overlays even between adjacent shots. */
  singleScore?: number;
  /** Gaps up to this long are bridged inside one region. Default 1000 ms. */
  maxGapMs?: number;
  /**
   * Overlay text stays put in the frame; scene text (signs) moves with a handheld camera. Tracks
   * whose centre wanders more than this (normalised) are dropped. Default 0.06.
   */
  maxDrift?: number;
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;

/** Link per-sample blocks over time into TextRegions (union box over the track's lifetime). */
export function trackTextRegions(samples: TextSample[], opts: TrackOptions): TextRegion[] {
  const minSamples = opts.minSamples ?? 2;
  const maxGap = opts.maxGapMs ?? 1000;
  const maxDrift = opts.maxDrift ?? 0.06;
  interface Track {
    boxes: Array<NormBox & { tMs: number }>;
    last: NormBox & { tMs: number };
  }
  const tracks: Track[] = [];
  for (const s of [...samples].sort((a, b) => a.tMs - b.tMs)) {
    for (const b of s.blocks) {
      const live = tracks.filter((t) => s.tMs - t.last.tMs <= maxGap + opts.intervalMs);
      // Same place: overlapping boxes (any intersection with the last box of the track).
      const hit = live.find((t) => t.last.tMs < s.tMs && overlapsPadded(t.last, b, 0, 0));
      const tb = { ...b, tMs: s.tMs };
      if (hit) {
        hit.boxes.push(tb);
        hit.last = tb;
      } else tracks.push({ boxes: [tb], last: tb });
    }
  }
  const out: TextRegion[] = [];
  for (const t of tracks) {
    const brief = t.boxes.length === 1 && t.last.score >= (opts.singleScore ?? Infinity);
    if (!brief && t.boxes.length < minSamples) continue;
    const cx = t.boxes.map((b) => b.x + b.w / 2);
    const cy = t.boxes.map((b) => b.y + b.h / 2);
    const drift = Math.max(Math.max(...cx) - Math.min(...cx), Math.max(...cy) - Math.min(...cy));
    // Multi-line captions change line count/width; measure drift on the top-left corner too and
    // accept the track if either reference point is stable.
    const lx = t.boxes.map((b) => b.x);
    const ty = t.boxes.map((b) => b.y);
    const driftTL = Math.max(Math.max(...lx) - Math.min(...lx), Math.max(...ty) - Math.min(...ty));
    if (Math.min(drift, driftTL) > maxDrift) continue;
    const x0 = Math.min(...t.boxes.map((b) => b.x));
    const y0 = Math.min(...t.boxes.map((b) => b.y));
    const x1 = Math.max(...t.boxes.map((b) => b.x + b.w));
    const y1 = Math.max(...t.boxes.map((b) => b.y + b.h));
    const half = opts.intervalMs / 2;
    out.push({
      x: r4(x0),
      y: r4(y0),
      w: r4(x1 - x0),
      h: r4(y1 - y0),
      fromMs: Math.max(0, Math.round(t.boxes[0]!.tMs - half)),
      toMs: Math.round(t.last.tMs + half),
      score: r4(t.boxes.reduce((a, b) => a + b.score, 0) / t.boxes.length),
    });
  }
  return out.sort((a, b) => a.fromMs - b.fromMs || a.y - b.y);
}

export interface TextDetectorOptions extends DbOptions {
  modelPath?: string;
  /** Blocks shorter than this fraction of frame height are noise. Default 0.012. */
  minBlockHeight?: number;
}

export class TextDetector {
  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly opts: TextDetectorOptions,
  ) {}

  static async create(opts: TextDetectorOptions = {}): Promise<TextDetector> {
    const modelPath = opts.modelPath ?? defaultTextModelPath();
    if (!existsSync(modelPath)) throw new Error(`Text detection model not found at ${modelPath}`);
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 2,
    });
    return new TextDetector(session, opts);
  }

  /** Raw probability map (for debugging) plus its padded width. */
  async probMap(rgb: Uint8Array, width: number, height: number): Promise<{ prob: Float32Array; W: number; H: number }> {
    const { tensor, W, H } = textDetInput(rgb, width, height);
    const res = await this.session.run({ [this.session.inputNames[0]!]: new ort.Tensor('float32', tensor, [1, 3, H, W]) });
    return { prob: res[this.session.outputNames[0]!]!.data as Float32Array, W, H };
  }

  /** Text blocks (lines merged) in normalised coordinates. */
  async detect(rgb: Uint8Array, width: number, height: number): Promise<NormBox[]> {
    return mergeLines(await this.lines(rgb, width, height));
  }

  async lines(rgb: Uint8Array, width: number, height: number): Promise<NormBox[]> {
    const { prob, W } = await this.probMap(rgb, width, height);
    const lines = dbBoxes(prob, W, width, height, this.opts).map((b) => ({
      x: b.x0 / width,
      y: b.y0 / height,
      w: (b.x1 - b.x0) / width,
      h: (b.y1 - b.y0) / height,
      score: b.score,
    }));
    const minH = this.opts.minBlockHeight ?? 0.012;
    return lines.filter((l) => l.h >= minH);
  }

  async dispose(): Promise<void> {
    await this.session.release();
  }
}
