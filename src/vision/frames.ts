// OWNER: Vision team. Streamed frame sampling: ffmpeg → rgb24 pipe, one frame in memory at a time.
import { execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { heldPicture, pictureLead, readPicture } from '../core/picture.js';
import type { VideoInfo } from '../core/types.js';

export interface RgbFrame {
  /** Sample time in ms (index × interval). */
  tMs: number;
  index: number;
  width: number;
  height: number;
  /** Packed RGB, width × height × 3 bytes. Owned by the consumer. */
  data: Uint8Array;
}

/** Even pixel size with the long side ≤ maxSide (never upscales). */
export function sampleSize(width: number, height: number, maxSide = 640): { width: number; height: number } {
  const s = Math.min(1, maxSide / Math.max(width, height));
  const even = (n: number) => Math.max(2, 2 * Math.round((n * s) / 2));
  return { width: even(width), height: even(height) };
}

export interface SampleOptions {
  intervalMs: number;
  maxSide?: number;
  /** Do not assign a later source frame to an earlier sample time (shot-aware detection). */
  causal?: boolean;
}

/**
 * Yields frames every `intervalMs`, downscaled to ≤ maxSide px long side. Shot analysis uses
 * causal sampling so a frame after a hard cut is never labeled with a time before it.
 * ffmpeg auto-rotates, so the frame matches VideoInfo's display size. Backpressure comes from the
 * async iterator over stdout: ffmpeg blocks while we process a frame.
 */
export async function* sampleFrames(video: VideoInfo, opts: SampleOptions): AsyncGenerator<RgbFrame> {
  const { width, height } = sampleSize(video.width, video.height, opts.maxSide ?? 640);
  const frameBytes = width * height * 3;
  const rate = video.fps || 30;
  const leadS = await pictureLead(video.path, rate);
  const proc = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-i', video.path,
      '-an', '-sn', '-dn',
      '-vf', `${leadS ? heldPicture(leadS, rate) + ',' : ''}fps=1000/${Math.round(opts.intervalMs)}${opts.causal ? ":round=up" : ""},scale=${width}:${height}:flags=area`,
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (d: Buffer) => {
    if (stderr.length < 8000) stderr += d.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => resolve(code));
  });

  let buf = new Uint8Array(frameBytes);
  let filled = 0;
  let index = 0;
  let finished = false;
  try {
    for await (const chunk of proc.stdout as AsyncIterable<Buffer>) {
      let off = 0;
      while (off < chunk.length) {
        const n = Math.min(frameBytes - filled, chunk.length - off);
        buf.set(chunk.subarray(off, off + n), filled);
        filled += n;
        off += n;
        if (filled === frameBytes) {
          const frame: RgbFrame = { tMs: Math.round(index * opts.intervalMs), index, width, height, data: buf };
          index++;
          buf = new Uint8Array(frameBytes);
          filled = 0;
          yield frame;
        }
      }
    }
    finished = true;
  } finally {
    if (!finished) proc.kill('SIGKILL');
  }
  const code = await exited;
  if (code !== 0) throw new Error(`ffmpeg frame sampling failed (${code}): ${stderr.trim()}`);
}

export interface SpanSampleOptions {
  fromMs: number;
  toMs: number;
  fps: number;
  width: number;
  height: number;
}

const rateCache = new Map<string, boolean>();

/**
 * Whether the video stream is constant-rate (r_frame_rate = avg_frame_rate). Counting frames
 * gives the right times only then: a phone's VFR file drifted by up to 0.6 s over 10 s.
 * Cached per path + size + mtime.
 */
export async function isConstantRate(path: string): Promise<boolean> {
  let key = path;
  try {
    const st = statSync(path);
    key = `${path}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return false;
  }
  const hit = rateCache.get(key);
  if (hit !== undefined) return hit;
  const out = await new Promise<string>((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate,avg_frame_rate', '-of', 'csv=p=0', path],
      (err, stdout) => resolve(err ? '' : String(stdout)),
    );
  });
  const rate = (r: string | undefined) => {
    const [n, d] = (r ?? '').split('/').map(Number);
    return n && d ? n / d : NaN;
  };
  const [r, avg] = out.trim().split(/\r?\n/)[0]!.split(',').map(rate);
  const cfr = Number.isFinite(r) && Number.isFinite(avg) && Math.abs(r! - avg!) / r! < 1e-3;
  rateCache.set(key, cfr);
  return cfr;
}

/**
 * Frames at `fps` covering [fromMs, toMs), resized to exactly width × height; frame i is stamped
 * fromMs + i × 1000 / fps and shows the source frame nearest to that time (exactly every
 * stride-th source frame when `fps` divides a constant-rate video's rate). Input seeking (`-ss`
 * before `-i`) is frame-accurate in ffmpeg ≥ 2.1: it decodes from the keyframe and drops frames
 * before the seek point. We seek half a source frame early so the first frame kept is the
 * *nearest* one. Seeking to fromMs itself would skip a frame whenever "x.xxx" s rounds up past
 * a frame time (1066.67 ms → "1.067").
 */
export async function* sampleSpan(video: VideoInfo, o: SpanSampleOptions): AsyncGenerator<RgbFrame> {
  const frameBytes = o.width * o.height * 3;
  const seekMs = Math.max(0, o.fromMs - 500 / (video.fps || 30));
  const durS = Math.max(0, (o.toMs - seekMs) / 1000);
  const read = await readPicture(video.path, video.fps || 30, seekMs / 1000);
  // A whole stride of the source rate (60 → 15: every 4th frame): keep every stride-th decoded
  // frame from the seek point, which is the frame nearest fromMs. The fps filter would instead
  // keep the *last* frame of each output slot, one source frame late at 4:1.
  const ratio = (video.fps || 0) / o.fps;
  const stride = Math.round(ratio);
  // Only on a constant-rate stream: on VFR video the n-th frame is not at n / fps.
  const exact = video.fps > 0 && stride >= 1 && Math.abs(ratio - stride) < 1e-3 && (await isConstantRate(video.path));
  const pick = exact ? [`select='not(mod(n\\,${stride}))'`, '-fps_mode', 'passthrough'] : [`fps=${o.fps}`];
  const proc = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-ss', read.seekS.toFixed(4), '-i', video.path, '-t', (durS + seekMs / 1000 - read.seekS).toFixed(4),
      '-an', '-sn', '-dn',
      '-vf', `${read.filters}${pick[0]},scale=${o.width}:${o.height}:flags=area`,
      ...pick.slice(1),
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (d: Buffer) => {
    if (stderr.length < 8000) stderr += d.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => resolve(code));
  });
  let buf = new Uint8Array(frameBytes);
  let filled = 0;
  let index = 0;
  let finished = false;
  try {
    for await (const chunk of proc.stdout as AsyncIterable<Buffer>) {
      let off = 0;
      while (off < chunk.length) {
        const n = Math.min(frameBytes - filled, chunk.length - off);
        buf.set(chunk.subarray(off, off + n), filled);
        filled += n;
        off += n;
        if (filled === frameBytes) {
          const tMs = Math.round(o.fromMs + (index * 1000) / o.fps);
          const frame: RgbFrame = { tMs, index, width: o.width, height: o.height, data: buf };
          index++;
          buf = new Uint8Array(frameBytes);
          filled = 0;
          if (tMs < o.toMs) yield frame;
        }
      }
    }
    finished = true;
  } finally {
    if (!finished) proc.kill('SIGKILL');
  }
  const code = await exited;
  if (code !== 0) throw new Error(`ffmpeg span sampling failed (${code}): ${stderr.trim()}`);
}
