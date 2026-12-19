// OWNER: Vision team. OpenCV YuNet (face_detection_yunet_2023mar.onnx, MIT) on onnxruntime-node.
// Pre/post-processing re-implemented from OpenCV's FaceDetectorYN (modules/objdetect/src/face_detect.cpp):
// BGR 0..255 NCHW input, no mean/std; priors-free decoding of per-stride cls/obj/bbox/kps heads.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ort from 'onnxruntime-node';
import type { Face } from '../core/types.js';

export const YUNET_INPUT = 640; // the opencv_zoo export has a fixed 1×3×640×640 input
export const YUNET_STRIDES = [8, 16, 32] as const;

export interface RawDetection {
  /** Box in model-input pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
  /** 5 landmarks (right eye, left eye, nose tip, right mouth corner, left mouth corner), input pixels. */
  kps: Array<[number, number]>;
}

export function defaultModelPath(): string {
  return process.env.CINECAP_YUNET_MODEL
    ?? fileURLToPath(new URL('../../assets/models/face_detection_yunet_2023mar.onnx', import.meta.url));
}

/**
 * Letterbox an RGB frame into the 640×640 BGR float planar tensor: scale so the long side is 640
 * (frames are already ≤ 640, so usually scale = 640/long side), pad bottom/right with 0.
 * Returns the scale so detections map back with a plain division.
 */
export function letterboxBgr(
  rgb: Uint8Array,
  width: number,
  height: number,
  size = YUNET_INPUT,
): { tensor: Float32Array; scale: number } {
  const scale = size / Math.max(width, height);
  const outW = Math.min(size, Math.round(width * scale));
  const outH = Math.min(size, Math.round(height * scale));
  const plane = size * size;
  const t = new Float32Array(3 * plane);
  // Bilinear resample (handles both up- and down-scaling).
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
        const v =
          (rgb[i00 + c]! * (1 - fx) + rgb[i01 + c]! * fx) * (1 - fy) +
          (rgb[i10 + c]! * (1 - fx) + rgb[i11 + c]! * fx) * fy;
        // RGB channel c → BGR plane 2 - c
        t[(2 - c) * plane + o] = v;
      }
    }
  }
  return { tensor: t, scale };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Decode the 12 YuNet output heads into detections above `scoreThreshold` (before NMS). */
export function decodeYunet(
  outputs: Record<string, Float32Array>,
  scoreThreshold: number,
  size = YUNET_INPUT,
): RawDetection[] {
  const dets: RawDetection[] = [];
  for (const s of YUNET_STRIDES) {
    const cls = outputs[`cls_${s}`];
    const obj = outputs[`obj_${s}`];
    const bbox = outputs[`bbox_${s}`];
    const kps = outputs[`kps_${s}`];
    if (!cls || !obj || !bbox || !kps) throw new Error(`YuNet output for stride ${s} missing`);
    const cols = Math.floor(size / s);
    const rows = Math.floor(size / s);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const score = Math.sqrt(clamp01(cls[idx]!) * clamp01(obj[idx]!));
        if (score < scoreThreshold) continue;
        const cx = (c + bbox[idx * 4]!) * s;
        const cy = (r + bbox[idx * 4 + 1]!) * s;
        const w = Math.exp(bbox[idx * 4 + 2]!) * s;
        const h = Math.exp(bbox[idx * 4 + 3]!) * s;
        const points: Array<[number, number]> = [];
        for (let n = 0; n < 5; n++) {
          points.push([(kps[idx * 10 + 2 * n]! + c) * s, (kps[idx * 10 + 2 * n + 1]! + r) * s]);
        }
        dets.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, kps: points });
      }
    }
  }
  return dets;
}

export function iou(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** Greedy NMS, highest score first. */
export function nms<T extends { x: number; y: number; w: number; h: number; score: number }>(
  dets: T[],
  iouThreshold: number,
  topK = 50,
): T[] {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const keep: T[] = [];
  for (const d of sorted) {
    if (keep.length >= topK) break;
    if (keep.every((k) => iou(k, d) <= iouThreshold)) keep.push(d);
  }
  return keep;
}

export interface FaceDetectorOptions {
  modelPath?: string;
  /** Default 0.6 — YuNet's own demo uses 0.9 for precision; 0.6 keeps profile/low-light speakers. */
  scoreThreshold?: number;
  /** Default 0.3, as in OpenCV's FaceDetectorYN. */
  nmsThreshold?: number;
  /** Faces smaller than this fraction of frame height are dropped (background people). Default 0.03. */
  minFaceHeight?: number;
}

export class FaceDetector {
  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly opts: Required<Omit<FaceDetectorOptions, 'modelPath'>>,
  ) {}

  static async create(opts: FaceDetectorOptions = {}): Promise<FaceDetector> {
    const modelPath = opts.modelPath ?? defaultModelPath();
    if (!existsSync(modelPath)) throw new Error(`YuNet model not found at ${modelPath}`);
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 2,
    });
    return new FaceDetector(session, {
      scoreThreshold: opts.scoreThreshold ?? 0.6,
      nmsThreshold: opts.nmsThreshold ?? 0.3,
      minFaceHeight: opts.minFaceHeight ?? 0.03,
    });
  }

  /** Raw detections in source-frame pixels, plus landmarks (for debugging). */
  async detectRaw(rgb: Uint8Array, width: number, height: number): Promise<RawDetection[]> {
    const { tensor, scale } = letterboxBgr(rgb, width, height);
    const input = new ort.Tensor('float32', tensor, [1, 3, YUNET_INPUT, YUNET_INPUT]);
    const res = await this.session.run({ [this.session.inputNames[0]!]: input });
    const outs: Record<string, Float32Array> = {};
    for (const [k, v] of Object.entries(res)) outs[k] = v.data as Float32Array;
    const kept = nms(decodeYunet(outs, this.opts.scoreThreshold), this.opts.nmsThreshold);
    return kept.map((d) => ({
      x: d.x / scale,
      y: d.y / scale,
      w: d.w / scale,
      h: d.h / scale,
      score: d.score,
      kps: d.kps.map(([px, py]) => [px / scale, py / scale] as [number, number]),
    }));
  }

  /** Faces in normalised frame coordinates, clipped to the frame, small faces removed. */
  async detect(rgb: Uint8Array, width: number, height: number): Promise<Face[]> {
    const raw = await this.detectRaw(rgb, width, height);
    const faces: Face[] = [];
    for (const d of raw) {
      const x0 = Math.max(0, d.x / width);
      const y0 = Math.max(0, d.y / height);
      const x1 = Math.min(1, (d.x + d.w) / width);
      const y1 = Math.min(1, (d.y + d.h) / height);
      if (x1 <= x0 || y1 <= y0) continue;
      if (y1 - y0 < this.opts.minFaceHeight) continue;
      faces.push({ x: round4(x0), y: round4(y0), w: round4(x1 - x0), h: round4(y1 - y0), score: round4(d.score) });
    }
    return faces;
  }

  async dispose(): Promise<void> {
    await this.session.release();
  }
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;
