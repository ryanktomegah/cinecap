// OWNER: Vision team. analyzeScene: one streamed decode for faces + palette, a parallel low-res
// decode for scene cuts, JSON cache keyed by file content + options.
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FaceSample, SceneAnalysis, Swatch } from '../core/types.js';
import { clustersToSwatches, deriveCaptionColors, hexToOklab, kmeansOklab, PixelSampler, statsFromClusters, type Cluster } from './color.js';
import { detectCuts } from './cuts.js';
import { sampleFrames } from './frames.js';
import { probeVideo } from './probe.js';
import { TextDetector, trackTextRegions, type TextSample } from './textdet.js';
import { FaceDetector } from './yunet.js';

/** Bump when any algorithm or threshold changes so stale cache entries are ignored. */
export const CACHE_VERSION = 7;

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
  /** ffmpeg scene threshold. Default 0.3. */
  sceneThreshold?: number;
  /** Cache directory. Default $CINECAP_CACHE_DIR or ~/.cache/cinecap/scenes. */
  cacheDir?: string;
  /** Skip reading and writing the cache. */
  noCache?: boolean;
}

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
  };
  const progress = opts.onProgress ?? (() => {});
  const cacheDir = opts.cacheDir ?? defaultCacheDir();

  let cacheFile: string | null = null;
  if (!opts.noCache) {
    cacheFile = join(cacheDir, `${await cacheKey(path, keyOpts)}.json`);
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
  const cutsP = detectCuts(path, video.durationMs, { threshold: keyOpts.sceneThreshold });
  cutsP.catch(() => {}); // awaited below; avoid an unhandled rejection while frames stream

  const detector = await FaceDetector.create({ scoreThreshold: keyOpts.faceScoreThreshold });
  const textDet = keyOpts.detectText ? await TextDetector.create() : null;
  const textStride = Math.max(1, Math.round(keyOpts.textEveryMs / faceEveryMs));
  const textSamples: TextSample[] = [];
  const expected = Math.max(1, Math.floor(video.durationMs / faceEveryMs) + 1);
  const paletteIdx = spreadIndices(expected, paletteFrames);
  const pixels = new PixelSampler();
  const faces: FaceSample[] = [];
  try {
    for await (const f of sampleFrames(video, { intervalMs: faceEveryMs, causal: true })) {
      faces.push({ tMs: f.tMs, faces: await detector.detect(f.data, f.width, f.height) });
      if (textDet && f.index % textStride === 0) {
        textSamples.push({ tMs: f.tMs, blocks: await textDet.detect(f.data, f.width, f.height) });
      }
      if (paletteIdx.has(f.index)) pixels.add(f.data, f.width, f.height);
      progress(Math.min(0.95, (0.95 * (f.index + 1)) / expected));
    }
  } finally {
    await detector.dispose();
    await textDet?.dispose();
  }
  const cuts = await cutsP;

  const clusters = kmeansOklab(pixels.toArrays(), paletteK);
  const palette = clustersToSwatches(clusters);
  const colors = deriveCaptionColors(pixels.stats);
  lastColorReason = colors.reason;
  const { baseColor, accentColor } = colors;

  const result: SceneAnalysis = { video, faces, cuts, palette, baseColor, accentColor };
  if (textDet) result.textRegions = trackTextRegions(textSamples, { intervalMs: textStride * faceEveryMs });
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
