import { foregroundSpans, foregroundTimeline, fitForeground } from './foreground.js';
// OWNER: Motion & Render team. Node-only: renders caption frames with @napi-rs/canvas and streams
// raw RGBA to ffmpeg over stdin (with backpressure).
//
// burn    : source video + captions composited in planar RGB (straight-alpha "over"), then one
//           controlled conversion to H.264 yuv420p BT.709 limited range, CRF 18, +faststart; audio
//           copied when the codec fits MP4 and no trim is asked, else AAC 192k.
// overlay : captions only, straight alpha. .mov → ProRes 4444 (yuva444p10le), .webm → VP9 yuva420p.
//
// Frames with nothing on screen reuse one zeroed buffer; frames whose word states did not change
// since the last drawn frame reuse that frame's pixels (holds are most of a caption's life).

import { createCanvas } from '@napi-rs/canvas';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import type { MatteRef, MatteSource, Timeline } from '../core/types.js';
import { anyBehind, planDepth, type DepthPlan } from './depth.js';
import { wordAppearMs, wordState } from './animate.js';
import { captionBounds, visibleGroups, type PxRect } from './draw.js';
import { frameDrawer, matteFingerprint } from './frames.js';
import { sampleBackdrop } from './backdrop.js';
import { planGhostContrast, wantsGhost, type GhostPlan } from './contrast.js';
import { hasFx, barSpan, glitchFrame } from './fx.js';
import { heldPicture, leadKey, pictureLead } from '../core/picture.js';
import { prepareSound, sfxMix } from './sfx.js';
import { groupStyle } from './animate.js';

export interface EncodeOptions {
  output: string;
  mode: 'burn' | 'overlay';
  /**
   * libx264 quality for burn mode (lower = better). Default 15, paired with preset "veryfast".
   * The pair matches the former medium/18 (49.7 vs 50.0 dB against the source, SSIM 0.9962 vs
   * 0.9965 on 1080p60) for 41 % of the CPU, with files about 30 % larger. For the old encode, pass
   * `preset: 'medium', crf: 18`; a CRF alone means less under veryfast than under medium.
   */
  crf?: number;
  fromMs?: number;
  toMs?: number;
  /** Called with 0..1 as frames are produced (1 once ffmpeg has finished). */
  onProgress?: (pct: number) => void;
  /** ffmpeg binary. Default: $CINECAP_FFMPEG, $FFMPEG_PATH or "ffmpeg" on PATH. */
  ffmpegPath?: string;
  /** ffprobe binary (used to pick the audio path). Default: next to ffmpeg / "ffprobe". */
  ffprobePath?: string;
  /** libx264 preset for burn mode. Default "veryfast" (see crf). */
  preset?: string;
  /**
   * "auto" (default): .mov overlays use Apple's hardware ProRes 4444 encoder when this ffmpeg has
   * a working one (checked once per binary). It measured 72 dB against prores_ks on the caption
   * area, alpha within 1 level, same file size, 4× faster. "software": always prores_ks. Burn mode
   * is always libx264 (VideoToolbox H.264 lost 5 dB at the same bitrate).
   */
  encoder?: 'auto' | 'software';
  /**
   * Draw workers (worker threads). Default: 2 when words go behind the speaker (each such frame is
   * drawn anew: about 3× the drawing of a plain frame), else 0 (drawing then stays well under the
   * encoder's time on the main thread). Workers open timeline.mattes for depth. When `mattes` is
   * passed in too (the pipeline opens it from that same reference), workers are used only if
   * their mattes fingerprint the same (matteFingerprint); otherwise drawing stays on the main
   * thread, as it does with no timeline.mattes.
   */
  drawThreads?: number;
  /** Abort the render (ffmpeg is killed, the promise rejects). */
  signal?: AbortSignal;
  /** Receives timing numbers when the render ends. */
  onStats?: (s: RenderStats) => void;
  /**
   * Person mattes for depth (words layout marked 'behind' tuck behind the speaker). When absent
   * and the timeline carries `mattes`, they are opened with vision's openMattes. Sources passed
   * here are not closed by the renderer.
   */
  mattes?: MatteSource;
  /** Receives the depth plan (per word: decision, coverage) before the frames are drawn. */
  onDepthPlan?: (plan: DepthPlan) => void;
  /**
   * Readability floor for dim (ghost) words (contrast.ts): the source under each word is sampled
   * (one low-resolution ffmpeg pass); a dim word that would fall under 3:1 gets a higher dim
   * opacity and, only if still short, a glyph-hugging soft shadow. Default false (founder: the
   * dark glow it draws reads as ugly; dim words stay faint instead).
   */
  ghostFloor?: boolean;
  /** Receives the ghost readability plan (groups it changes) before the frames are drawn. */
  onGhostPlan?: (plan: GhostPlan) => void;
}

export interface RenderStats {
  frames: number;
  drawnFrames: number;
  reusedFrames: number;
  emptyFrames: number;
  /** Time spent drawing caption frames in this process (ms). */
  drawMs: number;
  /** Time spent deciding whether a frame changed (ms). */
  keyMs: number;
  /** Time spent waiting for ffmpeg to take frames (ms): the encoder is the bottleneck when high. */
  waitMs: number;
  /** Wall-clock time of the whole render (ms). */
  wallMs: number;
  /** Video encoder used (e.g. "libx264", "prores_videotoolbox"). */
  encoder: string;
  /** Draw workers used (0: frames were drawn on the main thread). drawMs sums all threads. */
  drawThreads: number;
  /** Video seconds rendered per wall-clock second. */
  realtime: number;
}

/**
 * ffmpeg runs under a small worker thread that only writes frames to its stdin. Node moves pipe
 * data only while its event loop is free and a macOS pipe holds 64 KB, so writes from the drawing
 * thread stall during every synchronous draw. (With one frame in flight, wall time was draw +
 * encode; queueing frames ahead fixed most of that, this thread the rest of the stalls.) Plain JS
 * (eval) so it runs the same from src and dist.
 */
const FEEDER = `
const { parentPort, workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const { ffmpeg, args, frameBytes } = workerData;
const proc = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
const err = [];
parentPort.postMessage({ type: 'pid', pid: proc.pid });
proc.stderr.setEncoding('utf8');
proc.stderr.on('data', (d) => { err.push(d); if (err.length > 200) err.splice(0, err.length - 200); });
proc.on('error', (e) => parentPort.postMessage({ type: 'error', message: e.message }));
proc.on('close', (code) => parentPort.postMessage({ type: 'exit', code, stderr: err.join('') }));
proc.stdin.on('error', () => {}); // EPIPE: ffmpeg died; the exit message explains why
const empty = Buffer.alloc(frameBytes);
let last = empty;
const done = () => parentPort.postMessage({ type: 'done' });
// One slot per frame, in order. A drawn frame's pixels come with its slot (main thread) or later
// from a draw worker's port, tagged with the slot number; slots are written strictly in order.
const slots = [];
const arrived = new Map();
let seq = 0;
let ending = false;
let ended = false;
const pump = () => {
  while (slots.length) {
    const s = slots[0];
    let buf = empty;
    if (s.kind === 'draw') {
      buf = s.buf || arrived.get(s.seq);
      if (!buf) return;
      arrived.delete(s.seq);
      last = buf;
    } else if (s.kind === 'repeat') buf = last;
    slots.shift();
    proc.stdin.write(buf, done);
  }
  if (ending && !ended) { ended = true; proc.stdin.end(); }
};
const fromWorker = (m) => { arrived.set(m.seq, Buffer.from(m.buf)); pump(); };
parentPort.on('message', (m) => {
  if (m.type === 'slot') { slots.push({ seq: seq++, kind: m.kind, buf: m.buf ? Buffer.from(m.buf) : null }); pump(); }
  else if (m.type === 'port') m.port.on('message', fromWorker);
  else if (m.type === 'end') { ending = true; pump(); }
});
`;

/**
 * Where the draw worker lives: next to this module. From source (tsx, vitest) it is the .ts file
 * and needs tsx in the worker; the build has the .js.
 */
function drawWorkerEntry(): { url: URL; execArgv: string[] } {
  const here = import.meta.url;
  if (!here.endsWith('.ts')) return { url: new URL('./draw-worker.js', here), execArgv: process.execArgv };
  // tsx's own loader (`--import tsx` or its dist files), not any path that merely contains "tsx".
  const hasTsx = process.execArgv.some((a) => a === 'tsx' || /[\\/]tsx[\\/]dist[\\/]/.test(a));
  return { url: new URL('./draw-worker.ts', here), execArgv: hasTsx ? process.execArgv : [...process.execArgv, '--import', 'tsx'] };
}

interface DrawPool {
  workers: Worker[];
  close: () => Promise<void>;
}

/**
 * Start `n` draw workers, each wired to the feeder by its own channel. Resolves null (draw on the
 * main thread instead) if any of them fails to start.
 */
async function startDrawPool(
  n: number,
  feeder: Worker,
  init: { timeline: Timeline; box: PxRect; plan: DepthPlan | null; mattesRef: MatteRef | null; ghost: GhostPlan | null; invert: boolean },
  onDrawn: (ms: number) => void,
  onError: (e: Error) => void,
  fingerprint: string | null,
): Promise<DrawPool | null> {
  const { url, execArgv } = drawWorkerEntry();
  const workers: Worker[] = [];
  const ready: Promise<boolean>[] = [];
  for (let k = 0; k < n; k++) {
    const { port1, port2 } = new MessageChannel();
    const w = new Worker(url, { execArgv, workerData: { ...init, port: port2 }, transferList: [port2] });
    workers.push(w);
    ready.push(
      new Promise<boolean>((resolve) => {
        let up = false;
        w.on('message', (m: { type: string; ms?: number; fingerprint?: string | null }) => {
          if (m.type === 'ready') {
            // Mattes the caller passed in must be the ones the worker opened from timeline.mattes.
            if (fingerprint !== null && m.fingerprint !== fingerprint) return resolve(false);
            up = true;
            feeder.postMessage({ type: 'port', port: port1 }, [port1]);
            resolve(true);
          } else if (m.type === 'drawn') onDrawn(m.ms ?? 0);
        });
        w.on('error', (e: unknown) => {
          if (up) onError(e instanceof Error ? e : new Error(String(e)));
          else resolve(false);
        });
        w.on('exit', () => resolve(false));
      }),
    );
  }
  const close = async () => {
    await Promise.all(
      workers.map(
        (w) =>
          new Promise<void>((resolve) => {
            w.once('exit', () => resolve());
            w.postMessage({ type: 'close' });
            setTimeout(() => void w.terminate(), 2000).unref();
          }),
      ),
    );
  };
  if ((await Promise.all(ready)).every(Boolean)) return { workers, close };
  await Promise.all(workers.map((w) => w.terminate()));
  return null;
}

const hwProRes = new Map<string, Promise<boolean>>();

/**
 * Does this ffmpeg encode ProRes 4444 with alpha in hardware, with the right colours at this frame
 * size? Checked once per binary and size: one frame of 50 % orange is encoded and read back.
 * (macOS's encoder converts with the SD matrix below 720 px of height whatever the tags say:
 * 255,128,0 came back as 244,124,7. Those sizes keep prores_ks.)
 */
export function hasHardwareProRes(ffmpeg: string, width = 1920, height = 1080): Promise<boolean> {
  const key = `${ffmpeg}|${width}x${height}`;
  let hit = hwProRes.get(key);
  if (!hit) {
    hit = (async () => {
      const dir = await mkdtemp(join(tmpdir(), 'cinecap-prores-'));
      const file = join(dir, 'probe.mov');
      const run = (args: string[]) =>
        new Promise<Buffer | null>((resolve) =>
          execFile(ffmpeg, args, { timeout: 20000, encoding: 'buffer', maxBuffer: 1 << 20 }, (err, out) => resolve(err ? null : out)),
        );
      try {
        const made = await run([
          '-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0xFF8000@0.5:s=${width}x${height}:d=0.05,format=rgba`,
          '-frames:v', '1', '-c:v', 'prores_videotoolbox', '-profile:v', '4444', '-pix_fmt', 'bgra',
          '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', file,
        ]);
        if (!made) return false;
        const px = await run(['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'format=rgba,crop=1:1:0:0', '-f', 'rawvideo', '-']);
        if (!px || px.length < 4) return false;
        const [r, g, b, a] = [px[0]!, px[1]!, px[2]!, px[3]!];
        return Math.abs(r - 255) <= 2 && Math.abs(g - 128) <= 2 && b <= 2 && Math.abs(a - 128) <= 2;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    })().catch(() => false);
    hwProRes.set(key, hit);
  }
  return hit;
}

/** Default libx264 settings for burn mode: quality-matched to the former medium/18 (see crf). */
export const DEFAULT_PRESET = 'veryfast';
export const DEFAULT_CRF = 15;

/** Frames queued ahead of ffmpeg (memory: QUEUE_FRAMES × caption-rectangle RGBA). */
const QUEUE_FRAMES = 6;
/**
 * Piped frames are straight (un-premultiplied) RGBA: getImageData un-premultiplies natively for
 * the same cost as canvas.data(), which saved ffmpeg's unpremultiply filter (2.9 s of filter time
 * per 27 s of 1080p60). The tag keeps ffmpeg from guessing. (Premultiplied input would need
 * `setparams=alpha_mode=premultiplied` before `unpremultiply`: ffmpeg 8.1 skips it untagged.)
 */
const STRAIGHT = 'setparams=alpha_mode=straight';

/** Audio codecs MP4 can carry as-is. */
const MP4_AUDIO_COPY = new Set(['aac', 'mp3', 'alac', 'ac3', 'eac3', 'opus', 'flac']);

/** "29.97" → "30000/1001" so ffmpeg timestamps stay exact for NTSC rates. */
export function fpsRational(fps: number): string {
  for (const base of [24, 30, 60, 120]) {
    if (Math.abs(fps - (base * 1000) / 1001) < 0.005) return `${base * 1000}/1001`;
  }
  return Number.isInteger(fps) ? String(fps) : String(Math.round(fps * 1000) / 1000);
}

export function defaultFfmpeg(): string {
  return process.env.CINECAP_FFMPEG ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
}

/** Run ffmpeg to completion; rejects with its stderr on failure. */
function runFfmpeg(ffmpeg: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, args, { maxBuffer: 1 << 22 }, (err, _out, stderr) =>
      err ? reject(new Error(`ffmpeg failed: ${String(stderr).trim().split('\n').slice(-8).join('\n')}`)) : resolve(),
    );
  });
}

function probeJson(ffprobe: string, file: string): Promise<{ audio?: string; matrix?: string }> {
  return new Promise((resolve) => {
    execFile(
      ffprobe,
      ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,color_space', '-of', 'json', file],
      (err, stdout) => {
        if (err) return resolve({});
        try {
          const j = JSON.parse(stdout) as { streams?: { codec_type?: string; codec_name?: string; color_space?: string }[] };
          const s = j.streams ?? [];
          resolve({
            audio: s.find((x) => x.codec_type === 'audio')?.codec_name,
            matrix: s.find((x) => x.codec_type === 'video')?.color_space,
          });
        } catch {
          resolve({});
        }
      },
    );
  });
}

/** Build the ffmpeg argument list (exported for tests and docs). */
export function ffmpegArgs(
  timeline: Timeline,
  o: {
    output: string;
    mode: 'burn' | 'overlay';
    crf: number;
    preset: string;
    fromMs: number;
    durMs: number;
    audio: 'copy' | 'aac' | 'none';
    matrix: string;
    /**
     * How to read the source's YUV (default "auto": its tag). Untagged sources must be read with
     * the same matrix the output is tagged with: "auto" means BT.601 to swscale when there is no
     * tag, while players (and the output tag) treat untagged HD as BT.709.
     */
    inMatrix?: string;
    /** The caption rectangle the piped RGBA frames cover (default: the whole frame). */
    box?: PxRect;
    /** .mov overlays: encode with prores_videotoolbox instead of prores_ks. */
    proresHw?: boolean;
    /** Burn: frames carry an invert mask under the caption rectangle (double height). */
    invert?: boolean;
    /** Burn: seconds the picture's first frame is held before its time comes (core/picture.ts). */
    leadS?: number;
    /** Burn: key-word sounds to mix under the voice (sfxMix, firstInput 2). */
    sfx?: { inputs: string[]; graph: string };
  },
): string[] {
  const { width: W, height: H } = timeline.video;
  const box = o.box ?? { x: 0, y: 0, w: W, h: H };
  const full = box.x === 0 && box.y === 0 && box.w === W && box.h === H;
  const rate = fpsRational(timeline.video.fps);
  const inv = o.mode === 'burn' && o.invert === true;
  const raw = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${box.w}x${inv ? box.h * 2 : box.h}`, '-framerate', rate, '-i', 'pipe:0'];
  const dur = ['-t', (o.durMs / 1000).toFixed(3)];
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];

  if (o.mode === 'overlay') {
    const ext = extname(o.output).toLowerCase();
    // Straight alpha, as editors expect.
    // Only the caption rectangle is piped; pad it back to the full frame with transparent pixels.
    const pad = full ? '' : `,pad=${W}:${H}:${box.x}:${box.y}:color=black@0`;
    const vf = ['-vf', `${STRAIGHT}${pad}`];
    if (ext === '.webm') {
      return [
        ...args, ...raw, ...dur, ...vf,
        '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', String(Math.max(o.crf, 24)), '-b:v', '0',
        '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-auto-alt-ref', '0',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
        '-an', o.output,
      ];
    }
    if (ext !== '.mov') throw new Error(`Overlay output must be .mov (ProRes 4444) or .webm (VP9 alpha), got "${ext || o.output}".`);
    const codec = o.proresHw
      ? ['-c:v', 'prores_videotoolbox', '-profile:v', '4444', '-pix_fmt', 'bgra']
      : ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16'];
    return [
      ...args, ...raw, ...dur, ...vf,
      ...codec, '-vendor', 'apl0',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-an', o.output,
    ];
  }

  const m = o.matrix;
  const seek = o.fromMs > 0 ? ['-ss', (o.fromMs / 1000).toFixed(3)] : [];
  // Ranges and matrices are explicit so full-range phone footage (yuvj420p) and limited-range sources
  // all land on standard limited-range output with matrix m. Only the caption rectangle goes through
  // RGB: it is cropped, converted to planar RGB (full-resolution chroma for text edges), composited and pasted back over the untouched YUV frame. Converting and
  // compositing the whole frame cost 2.4x more for pixels no caption can reach.
  // overlay's alpha=premultiplied path in gbrp darkens the base (~-16 levels even at alpha 0, ffmpeg
  // 8.1), so straight pixels are piped and composited with the straight "over".
  const toRgb = `scale=in_color_matrix=${m}:in_range=tv:out_range=pc,format=gbrp`;
  const toYuv = `scale=in_range=pc:out_color_matrix=${m}:out_range=tv,format=yuv420p`;
  // Invert: the bottom half of each piped frame is a mask; the video's negative shows through it.
  const capIn = inv
    ? `[1:v]split[c1][c2];[c1]crop=${box.w}:${box.h}:0:0,${STRAIGHT}[cap];[c2]crop=${box.w}:${box.h}:0:${box.h},alphaextract[mk];` +
      `[base0]split[b1][b2];[b2]negate,format=gbrp[ng];[ng][mk]alphamerge[na];[b1][na]overlay=0:0:format=gbrp[base];`
    : `[1:v]${STRAIGHT}[cap];`;
  const baseOut = inv ? '[base0];' : '[base];';
  const graph =
    `[0:v]scale=in_color_matrix=${o.inMatrix ?? 'auto'}:in_range=auto:out_color_matrix=${m}:out_range=tv,format=yuv420p,${heldPicture(o.leadS ?? 0, timeline.video.fps)}` +
    (full ? `,${toRgb}${baseOut}` : `,split[full][src];[src]crop=${box.w}:${box.h}:${box.x}:${box.y},${toRgb}${baseOut}`) +
    capIn +
    `[base][cap]overlay=0:0:format=gbrp:eof_action=pass:shortest=0,${toYuv}` +
    (full ? '[v]' : `[patch];[full][patch]overlay=${box.x}:${box.y}:format=yuv420:eof_action=pass[v]`);
  const audio = o.sfx
    ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k']
    : o.audio === 'none'
      ? ['-an']
      : ['-map', '0:a:0?', ...(o.audio === 'copy' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'])];
  return [
    ...args,
    ...seek, '-i', timeline.video.path,
    ...raw,
    ...(o.sfx?.inputs ?? []),
    '-filter_complex', o.sfx ? `${graph};${o.sfx.graph}` : graph,
    '-map', '[v]', ...audio, ...dur,
    // Phone footage can be variable-rate. Preserve the source filter timestamps instead of
    // inferring a constant output rate from its nominal frame rate and dropping source frames.
    '-fps_mode', 'vfr', '-enc_time_base', 'filter',
    '-c:v', 'libx264', '-preset', o.preset, '-crf', String(o.crf), '-pix_fmt', 'yuv420p',
    '-colorspace', m, '-color_primaries', m === 'bt709' ? 'bt709' : 'smpte170m',
    '-color_trc', m === 'bt709' ? 'bt709' : 'smpte170m', '-color_range', 'tv',
    '-movflags', '+faststart',
    o.output,
  ];
}

/** Signature of everything drawFrame depends on at tMs (to detect unchanged frames). */
function stateKey(timeline: Timeline, tMs: number): string {
  let key = timeline.sideLight ?? '';
  for (const { g, style } of visibleGroups(timeline, tMs)) {
    key += `|${g.id}:`;
    if (style.textBg.enabled) key += 'bg';
    for (const w of g.words) {
      if (hasFx(style, w, 'bar')) key += `b${(barSpan(w, g, tMs, style) ?? []).map((v) => Math.round(v * 512)).join('/')}`;
      if (hasFx(style, w, 'glitch')) {
        const gl = glitchFrame(w, g, tMs);
        key += gl ? `g${gl.face?.family ?? ''}${gl.slices.map((v) => Math.round(v * 512)).join('/')}` : '';
      }
      const s = wordState(style, w, g, tMs);
      if (!s.visible) {
        key += '-';
        continue;
      }
      // Quantised below anything visible at 8-bit (opacity 1/512, motion 1/64 px).
      key +=
        `${Math.round(s.opacity * 512)},${Math.round(s.scale * 4096)},${Math.round(s.dx * 64)},${Math.round(s.dy * 64)},` +
        `${Math.round(s.blur * 32)},${Number.isFinite(s.chars) ? Math.round(s.chars * 64) : 'i'},` +
        `${Math.round(s.highlight * 1024)},${Math.round(s.tracking * 64)},` +
        `${Math.round((s.underline ?? 0) * 1024)},${Math.round((s.box ?? 0) * 1024)};`;
      // The text background keeps growing for 220 ms after a word appears (draw.ts drawTextBg).
      if (style.textBg.enabled) key += `${Math.round(Math.min(1, Math.max(0, (tMs - wordAppearMs(w, g)) / 220)) * 256)};`;
    }
  }
  return key;
}

/** Open the timeline's matte file with the vision stage (lazily: keeps vision out of the render graph). */
export async function openTimelineMattes(ref: MatteRef): Promise<MatteSource> {
  const vision = (await import('../vision/index.js')) as unknown as Record<string, unknown>;
  const open = vision.openMattes;
  if (typeof open !== 'function') {
    throw new Error(
      `This timeline has person mattes (${ref.path}) for text behind the speaker, but this build cannot read them ` +
        '(vision openMattes is missing). Rebuild Cinecap or supply person mattes.',
    );
  }
  return await (open as (r: MatteRef) => MatteSource | Promise<MatteSource>)(ref);
}

/** True when any word of the timeline may be drawn behind the speaker. */
/** Does any key word use the 'invert' effect? */
export function wantsInvert(timeline: Timeline): boolean {
  return timeline.groups.some((g) => {
    const s = groupStyle(timeline.style, g);
    return g.words.some((w) => hasFx(s, w, 'invert'));
  });
}

export function wantsDepth(timeline: Timeline): boolean {
  return timeline.groups.some(g => g.words.length > 0 && g.endMs > g.startMs);
}

export async function renderVideo(timeline: Timeline, opts: EncodeOptions): Promise<void> {
  const t0 = performance.now();
  let mattes = opts.mattes ?? null;
  let ownMattes = false;
  timeline = foregroundTimeline(timeline);
  let fit = false;
  if (!mattes && wantsDepth(timeline)) {
    const spans = foregroundSpans(timeline.groups);
    const ref = timeline.mattes;
    // Mattes saved before a late picture was held in its place are timed from its first frame.
    const { picture } = await leadKey(timeline.video.path, () => timeline.video.fps);
    if (!ref || ref.leadMs !== picture || spans.some(s => !ref.spans.some(r => r.fromMs <= s.fromMs && r.toMs >= Math.min(s.toMs, timeline.video.durationMs)))) {
      const { computeMattes } = await import('../vision/index.js');
      timeline.mattes = await computeMattes(timeline.video.path, spans);
      fit = true;
    }
    mattes = await openTimelineMattes(timeline.mattes!);
    ownMattes = true;
  }
  try {
    if (fit && mattes) {
      const source = mattes;
      timeline.groups = timeline.groups.map(g => fitForeground(g, timeline.video, source, [], false, true, timeline));
    }
    await renderFrames(timeline, opts, mattes, ownMattes ? timeline.mattes! : null, t0);
  } finally {
    if (ownMattes) mattes?.close();
  }
}

async function renderFrames(
  timeline: Timeline,
  opts: EncodeOptions,
  mattes: MatteSource | null,
  mattesRef: MatteRef | null,
  t0: number,
): Promise<void> {
  const { width: W, height: H, fps, durationMs } = timeline.video;
  if (!(W > 0 && H > 0 && fps > 0)) throw new Error(`Invalid video size/fps in timeline: ${W}x${H} @ ${fps}`);
  const fromMs = Math.max(0, opts.fromMs ?? 0);
  const toMs = Math.min(durationMs, opts.toMs ?? durationMs);
  if (!(toMs > fromMs)) throw new Error(`Empty render range: fromMs=${fromMs} toMs=${toMs}`);
  const frameMs = 1000 / fps;
  const frames = Math.max(1, Math.round((toMs - fromMs) / frameMs));
  const ffmpeg = opts.ffmpegPath ?? defaultFfmpeg();
  const ffprobe = opts.ffprobePath ?? (ffmpeg.endsWith('ffmpeg') ? ffmpeg.slice(0, -6) + 'ffprobe' : 'ffprobe');

  let audio: 'copy' | 'aac' | 'none' = 'none';
  let matrix = 'bt709';
  let inMatrix = 'auto';
  if (opts.mode === 'burn') {
    const p = await probeJson(ffprobe, timeline.video.path);
    if (p.audio) audio = MP4_AUDIO_COPY.has(p.audio) && fromMs === 0 && toMs >= durationMs ? 'copy' : 'aac';
    else if (timeline.video.hasAudio) audio = 'aac';
    if (p.matrix === 'smpte170m' || p.matrix === 'bt470bg') matrix = 'smpte170m';
    else if (p.matrix === 'bt709') matrix = 'bt709';
    else matrix = Math.min(W, H) >= 720 ? 'bt709' : 'smpte170m';
    // Untagged (phone and web exports often are): read it as what we tag it, not swscale's 601
    // default. Before this, untagged HD burned ~2 levels darker and redder (mean Y 53.1 → 51.3,
    // V 119.0 → 121.2 on a 1080p clip, against the source).
    if (!p.matrix || p.matrix === 'unknown' || p.matrix === 'reserved') inMatrix = matrix;
  }

  const proresHw =
    opts.mode === 'overlay' && extname(opts.output).toLowerCase() === '.mov' && opts.encoder !== 'software'
      ? await hasHardwareProRes(ffmpeg, W, H)
      : false;

  let ghost: GhostPlan | null = null;
  if (opts.ghostFloor === true && wantsGhost(timeline)) {
    // Read the source as the burn does (overlays are not probed above: probe for this only).
    let sampleMatrix = inMatrix;
    if (opts.mode !== 'burn') {
      const p = await probeJson(ffprobe, timeline.video.path).catch(() => ({}) as { matrix?: string });
      if (!p.matrix || p.matrix === 'unknown' || p.matrix === 'reserved') sampleMatrix = Math.min(W, H) >= 720 ? 'bt709' : 'smpte170m';
    }
    const backdrop = await sampleBackdrop(ffmpeg, timeline.video.path, timeline, { inMatrix: sampleMatrix, fromMs, toMs, signal: opts.signal });
    ghost = planGhostContrast(timeline, backdrop, { createCanvas });
    opts.onGhostPlan?.(ghost);
  }

  // Draw and pipe only where captions can be (see captionBounds); 2x2 when there are none.
  const box = captionBounds(timeline) ?? { x: 0, y: 0, w: 2, h: 2 };
  // The invert effect needs the video's own pixels: burn only.
  const invert = opts.mode === 'burn' && wantsInvert(timeline);
  const durMs = frames * frameMs;
  // Key-word sounds: mixed under the voice in burn (inputs 0 = video, 1 = frames, 2+ = sounds).
  const hasSource = opts.mode === 'burn' ? audio !== 'none'
    : !!timeline.style.sfx && !!(await probeJson(ffprobe, timeline.video.path)).audio;
  const { files, cues, ...balance } = await prepareSound(ffmpeg, timeline, hasSource);
  const mixing = cues.length > 0;
  const mixOptions = { fromMs, durMs, ...balance };
  const sfx = opts.mode === 'burn' && mixing
    ? sfxMix(cues, files, { ...mixOptions, firstInput: 2, voice: hasSource ? '0:a:0' : null })
    : null;
  const leadS = opts.mode === 'burn' && hasSource ? await pictureLead(timeline.video.path, fps, fromMs / 1000, { ffmpeg, ffprobe }) : 0;
  const args = ffmpegArgs(timeline, {
    ...(leadS ? { leadS } : {}),
    box,
    invert,
    ...(sfx ? { sfx } : {}),
    output: opts.output,
    mode: opts.mode,
    crf: opts.crf ?? DEFAULT_CRF,
    preset: opts.preset ?? DEFAULT_PRESET,
    fromMs,
    durMs,
    audio,
    matrix,
    inMatrix,
    proresHw,
  });

  const frameBytes = box.w * box.h * 4 * (invert ? 2 : 1);
  const feeder = new Worker(FEEDER, { eval: true, workerData: { ffmpeg, args, frameBytes } });
  let stderrText = '';
  let inFlight = 0;
  let wake: (() => void) | null = null;
  let finished = false;
  let pid: number | undefined;
  const exited = new Promise<number | null>((resolve, reject) => {
    feeder.on('message', (m: { type: string; code?: number | null; stderr?: string; message?: string; pid?: number }) => {
      if (m.type === 'done') inFlight--;
      else if (m.type === 'pid') pid = m.pid;
      else if (m.type === 'exit') {
        finished = true;
        stderrText = m.stderr ?? '';
        resolve(m.code ?? null);
      } else if (m.type === 'error') {
        finished = true;
        reject(new Error(`Could not start ffmpeg ("${ffmpeg}"): ${m.message ?? ''}`));
      }
      wake?.();
    });
    feeder.on('error', (e) => {
      finished = true;
      reject(e);
      wake?.();
    });
  });
  exited.catch(() => {}); // surfaced below
  const slot = (kind: 'draw' | 'repeat' | 'empty', buf?: ArrayBuffer) =>
    feeder.postMessage({ type: 'slot', kind, buf }, buf ? [buf] : []);
  // ffmpeg is a child of this process (not of the thread): kill it by pid.
  const kill = () => {
    if (pid !== undefined && !finished) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  };
  const onAbort = kill;
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  let plan: DepthPlan | undefined;
  if (mattes && wantsDepth(timeline)) {
    plan = planDepth(timeline, mattes, { createCanvas });
    opts.onDepthPlan?.(plan);
  }
  const stats = { drawn: 0, reused: 0, empty: 0, drawMs: 0, keyMs: 0, waitMs: 0 };
  let failure: Error | null = null;
  // Workers open the mattes themselves from the timeline's reference. Mattes passed in (the
  // pipeline opens them from that same reference) are only stood in for when the fingerprints of
  // the two agree; otherwise drawing stays here.
  const ref = mattesRef ?? (plan ? (timeline.mattes ?? null) : null);
  const fingerprint = plan && mattes && ref && !mattesRef ? matteFingerprint(mattes, ref.spans) : null;
  const threads = plan && !ref ? 0 : Math.max(0, Math.floor(opts.drawThreads ?? (plan && Object.values(plan.words).some((w) => w.keys.some(([, v]) => v > 0)) ? 2 : 0)));
  const pool =
    threads > 0
      ? await startDrawPool(
          threads,
          feeder,
          { timeline, box, plan: plan ?? null, mattesRef: ref, ghost, invert },
          (ms) => (stats.drawMs += ms),
          (e) => {
            failure ??= e;
            wake?.();
          },
          fingerprint,
        )
      : null;
  const draw = pool ? null : frameDrawer(timeline, box, plan && mattes ? { plan, mattes } : undefined, ghost ?? undefined, invert);
  const queue = QUEUE_FRAMES + 2 * (pool?.workers.length ?? 0);
  let lastKey = '';
  let lastPct = -1;

  try {
    for (let i = 0; i < frames; i++) {
      if (opts.signal?.aborted) throw new Error('Render aborted');
      if (failure) throw failure;
      if (finished) break; // ffmpeg died: its exit code and stderr explain why below
      const t = fromMs + i * frameMs;
      const k0 = performance.now();
      let key = stateKey(timeline, t);
      // The cutout follows the speaker: frames with an occluded word are never reused.
      if (key !== '' && plan && anyBehind(plan, timeline, t)) key += `@${i}`;
      stats.keyMs += performance.now() - k0;
      inFlight++;
      if (key === '') {
        slot('empty');
        lastKey = '';
        stats.empty++;
      } else if (key === lastKey) {
        slot('repeat');
        stats.reused++;
      } else {
        lastKey = key;
        stats.drawn++;
        if (pool) {
          pool.workers[stats.drawn % pool.workers.length]!.postMessage({ seq: i, t });
          slot('draw');
        } else {
          const d0 = performance.now();
          const px = draw!(t);
          stats.drawMs += performance.now() - d0;
          slot('draw', px.buffer as ArrayBuffer);
        }
      }
      // A few frames in flight: drawing and encoding overlap; memory stays bounded.
      if (inFlight > queue) {
        const w0 = performance.now();
        while (inFlight > queue && !finished && !failure) await new Promise<void>((r) => (wake = r));
        wake = null;
        stats.waitMs += performance.now() - w0;
      }
      const pct = Math.floor(((i + 1) / frames) * 100);
      if (pct !== lastPct) {
        lastPct = pct;
        opts.onProgress?.(Math.min(0.99, (i + 1) / frames));
      }
    }
  } catch (e) {
    kill();
    opts.signal?.removeEventListener('abort', onAbort);
    void feeder.terminate();
    if (pool) await Promise.all(pool.workers.map((w) => w.terminate()));
    throw e;
  } finally {
    feeder.postMessage({ type: 'end' });
  }

  let code: number | null;
  try {
    // A draw worker failing after start leaves a slot unfilled: stop ffmpeg rather than wait.
    code = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        const check = setInterval(() => {
          if (failure) {
            clearInterval(check);
            kill();
            reject(failure);
          }
        }, 100);
        void exited.finally(() => clearInterval(check)).catch(() => {});
      }),
    ]);
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    void feeder.terminate(); // its message port would otherwise keep the process alive
    await pool?.close();
  }
  if (opts.signal?.aborted) throw new Error('Render aborted');
  if (code !== 0) {
    const tail = stderrText.trim().split('\n').slice(-25).join('\n');
    throw new Error(`ffmpeg exited with code ${String(code)}\n${tail}\n(command: ${ffmpeg} ${args.join(' ')})`);
  }
  if (opts.mode === 'overlay' && cues.length > 0) {
    // Overlays carry no audio: the sounds go to a stem beside the video, for the editor's timeline.
    const stem = sfxMix(cues, files, { ...mixOptions, firstInput: 0, voice: null, stem: true });
    if (stem) {
      const out = opts.output.slice(0, opts.output.length - extname(opts.output).length) + '.sound.wav';
      await runFfmpeg(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...stem.inputs, '-filter_complex', stem.graph,
        '-map', '[aout]', '-t', (durMs / 1000).toFixed(3), '-c:a', 'pcm_s16le', out]);
    }
  }
  opts.onProgress?.(1);
  const wallMs = performance.now() - t0;
  opts.onStats?.({
    frames,
    drawnFrames: stats.drawn,
    reusedFrames: stats.reused,
    emptyFrames: stats.empty,
    drawMs: Math.round(stats.drawMs),
    keyMs: Math.round(stats.keyMs),
    waitMs: Math.round(stats.waitMs),
    drawThreads: pool?.workers.length ?? 0,
    encoder: args[args.indexOf('-c:v') + 1] ?? '',
    wallMs: Math.round(wallMs),
    realtime: (frames * frameMs) / wallMs,
  });
}

/** Audition a saved timeline without rendering a single video frame. */
export async function auditionSound(timeline: Timeline, output: string) {
  const ffmpeg = defaultFfmpeg();
  const { files, cues, ...balance } = await prepareSound(ffmpeg, timeline, timeline.video.hasAudio);
  const mix = sfxMix(cues, files, {
    ...balance, fromMs: 0, durMs: timeline.video.durationMs, firstInput: 1,
    voice: timeline.video.hasAudio ? '0:a:0' : null,
  });
  if (!mix) throw new Error('No matching sounds for this timeline.');
  await runFfmpeg(ffmpeg, ['-v', 'error', '-y', '-i', timeline.video.path, ...mix.inputs,
    '-filter_complex', mix.graph, '-map', '[aout]', '-c:a', 'pcm_s16le', '-f', 'wav', output]);
  return cues;
}
