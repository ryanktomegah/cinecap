// OWNER: Vision team. analyzeScene: one streamed decode for faces + palette, a parallel low-res
// decode for scene cuts, JSON cache keyed by file content + options.
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { leadKey } from '../core/picture.js';
import type { FaceSample, SceneAnalysis, Swatch } from '../core/types.js';
import { clustersToSwatches, deriveCaptionColors, hexToOklab, kmeansOklab, PixelSampler, statsFromClusters, type Cluster } from './color.js';
import { detectCuts } from './cuts.js';
import { ObjectDetector, obstaclesOf, trackObjects, type ObjectSample } from './objects.js';
import { gridSize, lumaThumb, poolMap, rescaleGrid, SaliencyModel, saliencyPerShot, thumbDiff, U2NET_INPUT, type SaliencySample } from './saliency.js';
import { sampleFrames } from './frames.js';
import { probeVideo } from './probe.js';
import { graphicSample, panelEdges } from './graphics.js';
import { mergeLines, TextDetector, trackTextRegions, type TextSample } from './textdet.js';
import { FaceDetector } from './yunet.js';

/** Bump when any algorithm or threshold changes so stale cache entries are ignored. */
export const CACHE_VERSION = 9;

/** Reason string of the most recent uncached colour derivation (debug tooling only). */
export let lastColorReason = '';

export interface AnalyzeOptions {
  /** Face sampling interval. Default 100 ms. */
  faceEveryMs?: number;
  /** 0..1 progress callback. */
  onProgress?: (pct: number) => void;
  /** Frames to sample for the palette, spread across the video. Default 12. */
  paletteFrames?: number;
  /** Palette size. Default 6. */
  paletteK?: number;
  /** YuNet score threshold. Default 0.6. */
  faceScoreThreshold?: number;
  /** Detect burned-in text (titles, captions) to keep clear of. Default true. */
  detectText?: boolean;
  /** Text detection interval, on the same sampled frames (rounded to a multiple of faceEveryMs). Default 500. */
  textEveryMs?: number;
  /** Detect products and props (phones, bottles, screens) to keep clear of. Default true. */
  detectObjects?: boolean;
  /** Object detection interval, on the same sampled frames. Default 1000. */
  objectEveryMs?: number;
  /** Saliency map per shot (a soft placement cost). Default true. */
  detectSaliency?: boolean;
  /** ffmpeg scene threshold. Default 0.3. */
  sceneThreshold?: number;
  /** Cache directory. Default $CINECAP_CACHE_DIR or ~/.cache/cinecap/scenes. */
  cacheDir?: string;
  /** Skip reading and writing the cache. */
  noCache?: boolean;
}

/** Saliency keyframe: this long after a big picture change (a cut settles, fades end). */
const SAL_SETTLE_MS = 300;
/** …and at least this often within a long shot. */
const SAL_MAX_GAP_MS = 6000;
/** Mean luma change (0..255, 16×9 thumbnail) that counts as a new picture. */
const SAL_SHOT_DIFF = 28;
/** People excluded from saliency (NanoDet "person" at this score). */
const SAL_PERSON_SCORE = 0.45;

export function defaultCacheDir(): string {
  return process.env.CINECAP_CACHE_DIR ?? join(homedir(), '.cache', 'cinecap', 'scenes');
}

const CHUNK = 4 * 1024 * 1024;

/** sha256 over size + first 4 MB + last 4 MB + the options that change the result. */
export async function cacheKey(path: string, keyOpts: Record<string, unknown>): Promise<string> {
  const { size } = await stat(path);
  const h = createHash('sha256');
  h.update(`cinecap-scene-v${CACHE_VERSION}|${size}|${JSON.stringify(keyOpts)}|`);
  const fh = await open(path, 'r');
  try {
    const head = Buffer.alloc(Math.min(CHUNK, size));
    await fh.read(head, 0, head.length, 0);
    h.update(head);
    if (size > CHUNK) {
      const tailLen = Math.min(CHUNK, size - CHUNK);
      const tail = Buffer.alloc(tailLen);
      await fh.read(tail, 0, tailLen, size - tailLen);
      h.update(tail);
    }
  } finally {
    await fh.close();
  }
  return h.digest('hex').slice(0, 32);
}

/** Evenly spread frame indices (deterministic) in [0, n). */
export function spreadIndices(n: number, count: number): Set<number> {
  const out = new Set<number>();
  if (n <= 0) return out;
  if (n <= count) {
    for (let i = 0; i < n; i++) out.add(i);
    return out;
  }
  // Skip the very first/last 3 % (fades, black frames).
  const a = Math.floor(n * 0.03);
  const b = Math.max(a, n - 1 - Math.floor(n * 0.03));
  for (let k = 0; k < count; k++) out.add(Math.round(a + ((b - a) * k) / (count - 1)));
  return out;
}

/** Approximate base/accent from stored swatches only (no pixel histogram): for callers that have a palette but no video. */
export function captionColorsFromSwatches(palette: Swatch[]) {
  const clusters: Cluster[] = palette.map((s) => ({ ...hexToOklab(s.hex), weight: s.weight }));
  return deriveCaptionColors(statsFromClusters(clusters));
}

export async function analyzeScene(path: string, opts: AnalyzeOptions = {}): Promise<SceneAnalysis> {
  const faceEveryMs = Math.max(20, Math.round(opts.faceEveryMs ?? 100));
  const paletteFrames = opts.paletteFrames ?? 12;
  const paletteK = opts.paletteK ?? 6;
  const keyOpts = {
    faceEveryMs,
    paletteFrames,
    paletteK,
    faceScoreThreshold: opts.faceScoreThreshold ?? 0.6,
    sceneThreshold: opts.sceneThreshold ?? 0.3,
    detectText: opts.detectText ?? true,
    textEveryMs: opts.textEveryMs ?? 500,
    detectObjects: opts.detectObjects ?? true,
    objectEveryMs: opts.objectEveryMs ?? 1000,
    detectSaliency: opts.detectSaliency ?? true,
  };
  const progress = opts.onProgress ?? (() => {});
  const cacheDir = opts.cacheDir ?? defaultCacheDir();

  let cacheFile: string | null = null;
  if (!opts.noCache) {
    cacheFile = join(cacheDir, `${await cacheKey(path, { ...keyOpts, ...await leadKey(path, async () => (await probeVideo(path)).fps) })}.json`);
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as SceneAnalysis;
      cached.video.path = path;
      progress(1);
      return cached;
    } catch {
      /* miss */
    }
  }

  const video = await probeVideo(path);
  progress(0);
  const cutsP = detectCuts(path, video.durationMs, { threshold: keyOpts.sceneThreshold, fps: video.fps });
  cutsP.catch(() => {}); // awaited below; avoid an unhandled rejection while frames stream

  const detector = await FaceDetector.create({ scoreThreshold: keyOpts.faceScoreThreshold });
  const textDet = keyOpts.detectText ? await TextDetector.create() : null;
  const textStride = Math.max(1, Math.round(keyOpts.textEveryMs / faceEveryMs));
  const textSamples: TextSample[] = [], edges: TextSample[] = [];
  const graphics: NonNullable<SceneAnalysis['graphics']> = [];
  // Objects and saliency run beside the stream (their own ONNX sessions, one job at a time each),
  // so they overlap with decoding and face detection instead of adding to them.
  const objDet = keyOpts.detectObjects || keyOpts.detectSaliency ? await ObjectDetector.create() : null;
  const salModel = keyOpts.detectSaliency ? await SaliencyModel.create() : null;
  const objStride = Math.max(1, Math.round(keyOpts.objectEveryMs / faceEveryMs));
  const objSamples: ObjectSample[] = [];
  const salSamples: SaliencySample[] = [];
  let objChain: Promise<unknown> = Promise.resolve();
  let salChain: Promise<unknown> = Promise.resolve();
  const grid = gridSize(video.width, video.height);
  // Saliency keyframes: ~300 ms into each shot (the picture changed a lot since the last one), and
  // every SAL_MAX_GAP_MS within a long shot. Cuts are only known at the end; this needs none.
  let salThumb: Float32Array | null = null;
  let salT = -Infinity;
  let changeAt = -1;
  const expected = Math.max(1, Math.floor(video.durationMs / faceEveryMs) + 1);
  const paletteIdx = spreadIndices(expected, paletteFrames);
  const pixels = new PixelSampler();
  const faces: FaceSample[] = [];
  try {
    for await (const f of sampleFrames(video, { intervalMs: faceEveryMs, causal: true })) {
      faces.push({ tMs: f.tMs, faces: await detector.detect(f.data, f.width, f.height) });
      if (textDet && f.index % textStride === 0) {
        const lines = await textDet.lines(f.data, f.width, f.height);
        const sample = graphicSample(f, lines, textStride * faceEveryMs);
        if (sample) graphics.push(sample);
        edges.push({ tMs: f.tMs, blocks: panelEdges(f) });
        textSamples.push({ tMs: f.tMs, blocks: mergeLines(lines) });
      }
      if (paletteIdx.has(f.index)) pixels.add(f.data, f.width, f.height);
      if (objDet && keyOpts.detectObjects && f.index % objStride === 0) {
        const { data, width, height, tMs } = f;
        objChain = objChain.then(async () => objSamples.push({ tMs, objects: obstaclesOf(await objDet.detect(data, width, height)) }));
      }
      if (salModel && objDet) {
        const thumb = lumaThumb(f.data, f.width, f.height);
        if (salThumb && changeAt < 0 && thumbDiff(thumb, salThumb) > SAL_SHOT_DIFF) changeAt = f.tMs;
        const due = salThumb === null ? f.tMs >= SAL_SETTLE_MS : (changeAt >= 0 && f.tMs - changeAt >= SAL_SETTLE_MS) || f.tMs - salT >= SAL_MAX_GAP_MS;
        if (due) {
          salThumb = thumb;
          salT = f.tMs;
          changeAt = -1;
          const { data, width, height, tMs } = f;
          const faceBoxes = faces[faces.length - 1]?.faces ?? [];
          salChain = salChain.then(async () => {
            const [map, dets] = await Promise.all([salModel.run(data, width, height), objDet.detect(data, width, height)]);
            const people = dets.filter((d) => d.label === 'person' && d.score >= SAL_PERSON_SCORE);
            salSamples.push({ tMs, ...grid, data: rescaleGrid(poolMap(map, U2NET_INPUT, grid.cols, grid.rows, [...people, ...faceBoxes])) });
          });
        }
      }
      progress(Math.min(0.95, (0.95 * (f.index + 1)) / expected));
    }
    await Promise.all([objChain, salChain]);
  } finally {
    await Promise.allSettled([objChain, salChain]);
    await detector.dispose();
    await textDet?.dispose();
    await objDet?.dispose();
    await salModel?.dispose();
  }
  const cuts = await cutsP;

  const clusters = kmeansOklab(pixels.toArrays(), paletteK);
  const palette = clustersToSwatches(clusters);
  const colors = deriveCaptionColors(pixels.stats);
  lastColorReason = colors.reason;
  const { baseColor, accentColor } = colors;

  const result: SceneAnalysis = { video, faces, cuts, palette, baseColor, accentColor };
  if (graphics.length) result.graphics = graphics;
  if (textDet) {
    const intervalMs = textStride * faceEveryMs;
    result.textRegions = trackTextRegions(textSamples, { intervalMs, singleScore: .95 });
    const dividers = trackTextRegions(edges, { intervalMs, maxGapMs: 0 });
    if (dividers.length) result.dividers = dividers;
  }
  if (keyOpts.detectObjects) result.objects = trackObjects(objSamples.sort((a, b) => a.tMs - b.tMs), cuts, video.durationMs);
  if (salModel) result.saliency = saliencyPerShot(salSamples, cuts, video.durationMs);
  if (cacheFile) {
    try {
      await mkdir(cacheDir, { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(result));
      await rename(tmp, cacheFile);
    } catch {
      /* cache is best-effort */
    }
  }
  progress(1);
  return result;
}
