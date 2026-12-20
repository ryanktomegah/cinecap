// OWNER: Vision team. Objects captions must not cover (a phone on a stand, a branded mic, a bottle,
// a screen), detected with NanoDet-Plus-m 416 (object_detection_nanodet_2022nov.onnx, opencv_zoo,
// Apache-2.0) on onnxruntime-node. Pre/post-processing written from opencv_zoo's
// models/object_detection_nanodet/nanodet.py: BGR minus mean / std, per-stride class
// probabilities and a 4 × 8-bin distribution per side (softmax, expectation, × stride) around
// each cell centre, then NMS. The opencv_zoo export has 3 strides (8, 16, 32), class heads first.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ort from 'onnxruntime-node';
import type { Box, ObjectRegion } from '../core/types.js';

export const NANODET_INPUT = 416;
export const NANODET_STRIDES = [8, 16, 32] as const;
/** Bins per box side minus one (the distribution has REG_MAX + 1 bins). */
export const NANODET_REG_MAX = 7;
const MEAN_BGR = [103.53, 116.28, 123.675] as const;
const STD_BGR = [57.375, 57.12, 58.395] as const;

export const COCO_LABELS = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard',
  'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
  'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
  'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard',
  'cell phone', 'microwave', 'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase',
  'scissors', 'teddy bear', 'hair drier', 'toothbrush',
] as const;

/**
 * Classes that are never caption obstacles: people (faces and mattes handle them), furniture and
 * fixtures that are the room itself (a caption over a sofa or a table is fine), vehicles and
 * animals (scenery in a talking-head video, and the face pass covers pets' owners anyway).
 * A chair is kept only when small (a prop, not a seat): CHAIR_MAX_AREA. The podcast speaker's own
 * armchair arm, 0.028 of the frame at 0.46, would otherwise have been a hard obstacle.
 */
export const IGNORED_CLASSES: ReadonlySet<string> = new Set([
  'person', 'couch', 'bed', 'dining table', 'toilet', 'sink', 'refrigerator', 'oven', 'bench', 'potted plant',
  'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light', 'fire hydrant',
  'stop sign', 'parking meter', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra',
  'giraffe', 'tie',
]);
export const CHAIR_MAX_AREA = 0.01;

export interface Detection extends Box {
  /** COCO class index. */
  cls: number;
  label: string;
  score: number;
}

export function defaultObjectModelPath(): string {
  return process.env.CINECAP_NANODET_MODEL
    ?? fileURLToPath(new URL('../../assets/models/object_detection_nanodet_2022nov.onnx', import.meta.url));
}

/**
 * Letterbox an RGB frame into the 416×416 normalised BGR planar tensor (long side 416, padded
 * bottom/right with the mean, i.e. 0 after normalisation). Returns the scale to map boxes back.
 */
export function nanodetInput(rgb: Uint8Array, width: number, height: number, size = NANODET_INPUT): { tensor: Float32Array; scale: number } {
  const scale = size / Math.max(width, height);
  const outW = Math.min(size, Math.round(width * scale));
  const outH = Math.min(size, Math.round(height * scale));
  const plane = size * size;
  const t = new Float32Array(3 * plane);
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(height - 1, Math.max(0, (y + 0.5) / scale - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(width - 1, Math.max(0, (x + 0.5) / scale - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      const i00 = (y0 * width + x0) * 3;
      const i01 = (y0 * width + x1) * 3;
      const i10 = (y1 * width + x0) * 3;
      const i11 = (y1 * width + x1) * 3;
      const o = y * size + x;
      for (let c = 0; c < 3; c++) {
        const v = (rgb[i00 + c]! * (1 - fx) + rgb[i01 + c]! * fx) * (1 - fy) + (rgb[i10 + c]! * (1 - fx) + rgb[i11 + c]! * fx) * fy;
        const b = 2 - c; // RGB channel c → BGR plane
        t[b * plane + o] = (v - MEAN_BGR[b]!) / STD_BGR[b]!;
      }
    }
  }
  return { tensor: t, scale };
}

/**
 * Decode the heads: `cls[i]` is [cells × classes] probabilities and `reg[i]` [cells × 4·(REG_MAX+1)]
 * logits for stride NANODET_STRIDES[i], cells row-major over a (size / stride)² grid. Returns boxes
 * in input pixels (x1, y1, x2, y2 as x, y, w, h) above `threshold`, before NMS.
 */
export function decodeNanodet(
  cls: Float32Array[],
  reg: Float32Array[],
  numClasses: number,
  threshold: number,
  size = NANODET_INPUT,
  strides: readonly number[] = NANODET_STRIDES,
): Detection[] {
  const bins = NANODET_REG_MAX + 1;
  const out: Detection[] = [];
  const dist = new Float32Array(4);
  strides.forEach((stride, li) => {
    const c = cls[li]!;
    const r = reg[li]!;
    const n = Math.floor(size / stride);
    for (let cell = 0; cell < n * n; cell++) {
      let best = 0;
      let bi = -1;
      for (let k = 0; k < numClasses; k++) {
        const p = c[cell * numClasses + k]!;
        if (p > best) (best = p), (bi = k);
      }
      if (best < threshold || bi < 0) continue;
      for (let s = 0; s < 4; s++) {
        const o = cell * 4 * bins + s * bins;
        let mx = -Infinity;
        for (let j = 0; j < bins; j++) mx = Math.max(mx, r[o + j]!);
        let sum = 0;
        let acc = 0;
        for (let j = 0; j < bins; j++) {
          const e = Math.exp(r[o + j]! - mx);
          sum += e;
          acc += e * j;
        }
        dist[s] = (acc / sum) * stride;
      }
      const cx = (cell % n) * stride + 0.5 * (stride - 1);
      const cy = Math.floor(cell / n) * stride + 0.5 * (stride - 1);
      const x1 = Math.max(0, cx - dist[0]!);
      const y1 = Math.max(0, cy - dist[1]!);
      const x2 = Math.min(size, cx + dist[2]!);
      const y2 = Math.min(size, cy + dist[3]!);
      if (x2 <= x1 || y2 <= y1) continue;
      out.push({ x: x1, y: y1, w: x2 - x1, h: y2 - y1, cls: bi, label: COCO_LABELS[bi] ?? String(bi), score: best });
    }
  });
  return out;
}

export const boxIou = (a: Box, b: Box): number => {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const u = a.w * a.h + b.w * b.h - inter;
  return u > 0 ? inter / u : 0;
};

/** Greedy NMS, class-agnostic like the reference (one physical thing, one box). */
export function nms<T extends Box & { score: number }>(dets: T[], iouThreshold: number): T[] {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const keep: T[] = [];
  for (const d of sorted) if (keep.every((k) => boxIou(k, d) <= iouThreshold)) keep.push(d);
  return keep;
}

/** Does this detection count as a caption obstacle? (normalised box) */
export function isObstacle(d: Detection): boolean {
  if (IGNORED_CLASSES.has(d.label)) return false;
  if (d.label === 'chair' && d.w * d.h > CHAIR_MAX_AREA) return false;
  return true;
}

/** The obstacles among one keyframe's detections (the shelf rule needs the whole frame). */
export function obstaclesOf(dets: Detection[]): Detection[] {
  const shelf = dets.filter((d) => d.label === 'book').length >= SHELF_BOOKS;
  return dets.filter((d) => isObstacle(d) && !(shelf && d.label === 'book'));
}

export interface ObjectDetectorOptions {
  modelPath?: string;
  /** Class probability threshold. Default OBJECT_SCORE. */
  scoreThreshold?: number;
  nmsIou?: number;
}

/**
 * Per-keyframe score threshold, and the peak a tracked object must reach in its shot. Measured on
 * three clips (1 s keyframes): the phone on a stand (read as "tv") scores 0.31–0.53, the panel's
 * stage screens 0.4–0.52 and a wall clock 0.53, while persistent background guesses stay lower
 * (a weight plate as "tv" ≤ 0.39, shelf items as "cup" ≤ 0.35, a coat as "chair" ≤ 0.39). A low
 * keyframe threshold keeps a real object's track unbroken; the peak rule drops the guesses.
 */
export const OBJECT_SCORE = 0.3;
export const OBJECT_TRACK_PEAK = 0.4;
/** A bookshelf is the room, not a prop: with this many books in one keyframe, books are ignored. */
export const SHELF_BOOKS = 3;

export class ObjectDetector {
  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly threshold: number,
    private readonly nmsIou: number,
  ) {}

  static async create(opts: ObjectDetectorOptions = {}): Promise<ObjectDetector> {
    const modelPath = opts.modelPath ?? defaultObjectModelPath();
    if (!existsSync(modelPath)) throw new Error(`NanoDet model not found at ${modelPath}`);
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 2,
      logSeverityLevel: 3,
    });
    return new ObjectDetector(session, opts.scoreThreshold ?? OBJECT_SCORE, opts.nmsIou ?? 0.6);
  }

  /** All detections (people included), normalised to the frame. */
  async detect(rgb: Uint8Array, width: number, height: number): Promise<Detection[]> {
    const { tensor, scale } = nanodetInput(rgb, width, height);
    const res = await this.session.run({ [this.session.inputNames[0]!]: new ort.Tensor('float32', tensor, [1, 3, NANODET_INPUT, NANODET_INPUT]) });
    // Heads by shape: [1, cells, 80] class probabilities, [1, cells, 32] distributions.
    const heads = this.session.outputNames.map((n) => res[n]!);
    const byCells = (lastDim: number) =>
      NANODET_STRIDES.map((s) => {
        const cells = (NANODET_INPUT / s) ** 2;
        const h = heads.find((t) => t.dims[1] === cells && t.dims[2] === lastDim);
        if (!h) throw new Error(`NanoDet: no output with shape [1, ${cells}, ${lastDim}]`);
        return h.data as Float32Array;
      });
    const raw = decodeNanodet(byCells(COCO_LABELS.length), byCells(4 * (NANODET_REG_MAX + 1)), COCO_LABELS.length, this.threshold);
    return nms(raw, this.nmsIou).map((d) => ({
      ...d,
      x: d.x / scale / width,
      y: d.y / scale / height,
      w: Math.min(d.w / scale / width, 1),
      h: Math.min(d.h / scale / height, 1),
    }));
  }

  async dispose(): Promise<void> {
    await this.session.release();
  }
}

export interface ObjectSample {
  tMs: number;
  /** Obstacle detections only (isObstacle), normalised. */
  objects: Detection[];
}

/**
 * Per shot: detections of the same class that overlap (IoU ≥ 0.2 with the track's union) across
 * keyframes are one object; it is kept when seen in at least `minPresence` of the shot's keyframes
 * (at least once) and scoring `minPeak` at least once, and its region is the union of its boxes over the whole shot, so a caption does
 * not move when the object wobbles between keyframes.
 */
export function trackObjects(samples: ObjectSample[], cuts: number[], durationMs: number, minPresence = 0.34, minPeak = OBJECT_TRACK_PEAK): ObjectRegion[] {
  const bounds = [0, ...cuts.filter((c) => c > 0 && c < durationMs).sort((a, b) => a - b), durationMs];
  const out: ObjectRegion[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s0 = bounds[i]!;
    const s1 = bounds[i + 1]!;
    const inShot = samples.filter((s) => s.tMs >= s0 && s.tMs < s1);
    if (!inShot.length) continue;
    const tracks: Array<{ box: Box; label: string; hits: number; score: number }> = [];
    for (const s of inShot) {
      const used = new Set<number>();
      for (const d of [...s.objects].sort((a, b) => b.score - a.score)) {
        let best = -1;
        let bestIou = 0.2;
        tracks.forEach((t, ti) => {
          if (used.has(ti) || t.label !== d.label) return;
          const o = boxIou(t.box, d);
          if (o >= bestIou) (bestIou = o), (best = ti);
        });
        if (best < 0) {
          tracks.push({ box: { x: d.x, y: d.y, w: d.w, h: d.h }, label: d.label, hits: 1, score: d.score });
          used.add(tracks.length - 1);
          continue;
        }
        const t = tracks[best]!;
        const x0 = Math.min(t.box.x, d.x);
        const y0 = Math.min(t.box.y, d.y);
        t.box = { x: x0, y: y0, w: Math.max(t.box.x + t.box.w, d.x + d.w) - x0, h: Math.max(t.box.y + t.box.h, d.y + d.h) - y0 };
        t.hits++;
        t.score = Math.max(t.score, d.score);
        used.add(best);
      }
    }
    const need = Math.max(1, Math.ceil(minPresence * inShot.length - 1e-9));
    for (const t of tracks) {
      if (t.hits < need || t.score < minPeak) continue;
      const r4 = (v: number) => Math.round(v * 10000) / 10000;
      out.push({ x: r4(t.box.x), y: r4(t.box.y), w: r4(t.box.w), h: r4(t.box.h), fromMs: s0, toMs: s1, score: r4(t.score), label: t.label });
    }
  }
  return out;
}
