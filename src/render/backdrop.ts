/**
 * Background under each word while it waits dim (input to planGhostContrast, contrast.ts): one
 * low-resolution ffmpeg pass. Node only (the preview page gets the finished plan).
 */
import { groupStyle, showsWholeGroup, wordAppearMs } from './animate.js';
import { spawn } from 'node:child_process';
import { readPicture } from '../core/picture.js';
import type { Timeline } from '../core/types.js';
import { dimWindow, ghostKey, wordBox, type Backdrop } from './contrast.js';

const LIN = new Float32Array(256).map((_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

export interface SampleBackdropOptions {
  /** Frames per second sampled (default 5). */
  fps?: number;
  /** Inspect the spoken part of each word for the visual director. */
  spoken?: boolean;
  /** Check the full visible word, including holds after speech and shot splits. */
  ink?: boolean;
  /** Matrix to read the source with ('auto' = what it is tagged; renderVideo passes its own). */
  inMatrix?: string;
  fromMs?: number;
  toMs?: number;
  signal?: AbortSignal;
}

/**
 * Measure the background under every word while it waits dim (all words, whatever the look, so a
 * preview can switch ghost words on). One ffmpeg pass over the span that holds such windows, at a
 * half the video size and a few frames per second. The ring stands in as the box p97 (bright
 * stripes such as book spines survive the downscale; p95 at a quarter size read "so" at 3.4:1
 * where the drawn word measured 2.9:1).
 */
export async function sampleBackdrop(
  ffmpeg: string,
  input: string,
  timeline: Timeline,
  opts: SampleBackdropOptions = {},
): Promise<Backdrop> {
  const { width: W, height: H, durationMs } = timeline.video;
  const fps = opts.fps ?? 5;
  const from = Math.max(0, opts.fromMs ?? 0);
  const until = Math.min(durationMs, opts.toMs ?? durationMs);
  interface Job {
    key: string;
    from: number;
    to: number;
    box: { x0: number; y0: number; x1: number; y1: number };
    lum: number[];
  }
  const stepMs = 1000 / fps;
  const jobs: Job[] = [];
  for (const g of timeline.groups) {
    const whole = opts.ink && showsWholeGroup(groupStyle(timeline.style, g));
    for (const w of g.words) {
      const start = whole ? g.startMs : Math.max(g.startMs, wordAppearMs(w, g));
      const win: [number, number] | null = opts.ink
        ? [Math.min(start, Math.max(g.startMs, g.endMs - stepMs)), g.endMs] : opts.spoken
        ? [start, Math.min(g.endMs, start + 750)] : dimWindow(g, w);
      if (win && win[1] <= win[0]) continue;
      if (!win || win[1] <= from || win[0] >= until) continue;
      jobs.push({ key: ghostKey(g, w), from: Math.max(from, win[0]), to: Math.min(until, win[1]), box: opts.ink
        ? { x0: w.x, y0: w.y - w.ascent, x1: w.x + w.width, y1: w.y + w.descent }
        : wordBox(w), lum: [] });
    }
  }
  const out: Backdrop = {};
  if (jobs.length === 0) return out;
  const lo = Math.min(...jobs.map((j) => j.from));
  const hi = Math.max(...jobs.map((j) => j.to));
  const scale = opts.spoken || opts.ink ? Math.min(0.5, 480 / Math.max(W, H)) : 0.5;
  const sw = Math.max(16, Math.round(W * scale / 2) * 2);
  const sh = Math.max(16, Math.round(H * scale / 2) * 2);
  const step = stepMs;
  // Sample k is at lo + k·step. A window shorter than a step still gets its nearest sample.
  const nearest = (t: number) => Math.max(0, Math.round((t - lo) / step));
  const use = new Map<number, Job[]>();
  for (const j of jobs) {
    let k0 = Math.ceil((j.from - lo) / step);
    let k1 = Math.floor((j.to - 1 - lo) / step);
    if (k1 < k0) k0 = k1 = nearest((j.from + j.to) / 2);
    for (let k = k0; k <= k1; k++) {
      let l = use.get(k);
      if (!l) use.set(k, (l = []));
      l.push(j);
    }
  }
  const lastK = Math.max(...use.keys());
  const sx = sw / W;
  const sy = sh / H;
  const frameBytes = sw * sh * 3;
  const read = await readPicture(input, timeline.video.fps || 30, lo / 1000, { ffmpeg });
  const args = [
    '-v', 'error', '-nostdin',
    '-ss', read.seekS.toFixed(3), '-t', ((lastK + 1) * step / 1000 + 0.5 + lo / 1000 - read.seekS).toFixed(3),
    '-i', input,
    '-an', '-sn',
    '-vf', `${read.filters}fps=${fps}:start_time=0,scale=${sw}:${sh}:flags=area:in_color_matrix=${opts.inMatrix ?? 'auto'}:in_range=auto:out_range=pc,format=rgb24`,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ];
  await new Promise<void>((resolve, reject) => {
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let buf: Buffer = Buffer.alloc(0);
    let k = 0;
    const onAbort = () => p.kill('SIGKILL');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.stdout.on('data', (d: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= frameBytes) {
        const f = buf.subarray(0, frameBytes);
        for (const j of use.get(k) ?? []) {
          const x0 = Math.max(0, Math.floor(j.box.x0 * sx));
          const x1 = Math.min(sw, Math.ceil(j.box.x1 * sx));
          const y0 = Math.max(0, Math.floor(j.box.y0 * sy));
          const y1 = Math.min(sh, Math.ceil(j.box.y1 * sy));
          const stride = opts.spoken || opts.ink ? Math.max(1, Math.ceil(Math.sqrt((x1 - x0) * (y1 - y0) / 200))) : 1;
          for (let y = y0; y < y1; y += stride) {
            for (let x = x0; x < x1; x += stride) {
              const i = (y * sw + x) * 3;
              j.lum.push(0.2126 * LIN[f[i]!]! + 0.7152 * LIN[f[i + 1]!]! + 0.0722 * LIN[f[i + 2]!]!);
            }
          }
        }
        buf = buf.subarray(frameBytes);
        k++;
        if (k > lastK) p.stdout.destroy(); // every sample read
      }
    });
    p.on('error', (e) => reject(new Error(`Could not start ffmpeg ("${ffmpeg}"): ${e.message}`)));
    p.on('close', (code, sig) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.signal?.aborted) reject(new Error('Render aborted'));
      else if (k > lastK || code === 0) resolve();
      else reject(new Error(`ffmpeg failed sampling the background (${code ?? sig}): ${err.trim().slice(-300)}`));
    });
  });
  for (const j of jobs) {
    if (j.lum.length === 0) continue;
    j.lum.sort((a, b) => a - b);
    const last = j.lum.length - 1;
    out[j.key] = {
      ring: j.lum[Math.floor(.97 * last)]!,
      fill: j.lum[Math.floor(.5 * last)]!,
      ...(opts.ink ? { low: j.lum[Math.floor(.1 * last)]!, high: j.lum[Math.ceil(.9 * last)]! } : {}),
    };
  }
  return out;
}
