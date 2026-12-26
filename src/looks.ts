// `cinecap looks`: every look on a frame of the person's own video, as one labelled image.
// Someone choosing a caption style does not know what the names mean; they can point at a picture.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { pictureLead } from './core/picture.js';
import type { LaidOutGroup, Timeline } from './core/types.js';
import type { Word } from './core/types.js';
import { captionVideo, getTranscript, type CaptionJob } from './pipeline.js';
import { endsSentence } from './speech/text.js';
import { PRESETS } from './presets.js';
import { wordAppearMs } from './render/animate.js';
import { drawFrame } from './render/draw.js';

export interface LooksJob {
  input: string;
  /** The image to write (.jpg or .png). */
  output: string;
  /** Moment to show, in ms. Default: the strongest caption in the first seconds. */
  atMs?: number;
  /** Only these looks, in this order. Default: all. */
  only?: string[];
  transcript?: string;
  model?: string;
  language?: string;
  vocab?: string;
  log?: CaptionJob['log'];
}

export interface LookEntry {
  name: string;
  description: string;
  use: string;
  /** Position in the image, row by row from the top left, starting at 1. */
  tile: number;
  /** Second of the video shown in its tile. */
  shownAtS: number;
}

export interface LooksResult {
  output: string;
  columns: number;
  looks: LookEntry[];
}

/** Longest window analysed for the sample: enough for a few captions, short enough to be quick. */
const WINDOW_MS = 18000;

async function frameAt(input: string, tMs: number, width: number): Promise<Buffer> {
  // Until the picture starts, its first frame is what a burn shows.
  if (await pictureLead(input, 1000) * 1000 >= tMs) tMs = 0;
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-ss', (tMs / 1000).toFixed(3), '-i', input, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-f', 'image2pipe', '-c:v', 'png', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 && chunks.length ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg could not read a frame at ${tMs} ms: ${err.trim()}`))));
  });
}

/** The caption worth showing: a composed one with a key word, the more words the better. */
function showpiece(t: Timeline): LaidOutGroup | undefined {
  const score = (g: LaidOutGroup) => (g.words.some((w) => w.tier === 'key') ? 10 : 0) + Math.min(6, g.words.length) + (g.endMs - g.startMs >= 1200 ? 2 : 0);
  return [...t.groups].filter((g) => g.words.length > 0).sort((a, b) => score(b) - score(a) || a.startMs - b.startMs)[0];
}

/** When the whole caption has landed and is still fully there. */
function landedAt(g: LaidOutGroup): number {
  const last = Math.max(...g.words.map((w) => wordAppearMs(w, g)));
  return Math.round(Math.min(g.endMs - 260, Math.max(last + 520, g.startMs + 200)));
}

export async function looksSheet(job: LooksJob): Promise<LooksResult> {
  const names = (job.only?.length ? job.only : Object.keys(PRESETS)).filter((n) => {
    if (!PRESETS[n]) throw new Error(`Unknown look "${n}". Known: ${Object.keys(PRESETS).join(', ')}`);
    return true;
  });
  const window = job.atMs === undefined ? { fromMs: 0, toMs: WINDOW_MS } : { fromMs: Math.max(0, job.atMs - WINDOW_MS / 2), toMs: job.atMs + WINDOW_MS / 2 };
  const run = (preset: string) => captionVideo({
    input: job.input, preset, transcript: job.transcript, model: job.model, language: job.language, vocab: job.vocab,
    ...window,
    // A sample shows what the look can do: every caption composed, nothing that needs a slow matte.
    style: { depth: 'always', lockupDensity: 1, fxAuto: false },
    log: () => {},
  });

  const tiles: Array<{ name: string; timeline: Timeline; tMs: number }> = [];
  let anchor: number | undefined = job.atMs;
  for (const name of names) {
    job.log?.('looks', name);
    const { timeline } = await run(name);
    // The same spoken word in every tile, so the looks can be compared like for like.
    let group = anchor === undefined ? undefined : timeline.groups.find((g) => g.words.length && g.startMs <= anchor! && g.endMs > anchor!);
    group ??= showpiece(timeline);
    if (!group) continue;
    if (anchor === undefined) anchor = (group.words.find((w) => w.tier === 'key') ?? group.words[group.words.length - 1]!).startMs + 1;
    tiles.push({ name, timeline, tMs: landedAt(group) });
  }
  if (tiles.length === 0) throw new Error('No caption to show in that part of the video. Try --at with another moment.');

  const { width, height } = tiles[0]!.timeline.video;
  const portrait = height > width;
  const tileW = portrait ? 360 : 640;
  const tileH = Math.round((tileW * height) / width / 2) * 2;
  const label = 58;
  const gap = 10;
  const columns = Math.min(tiles.length, portrait ? 5 : 3);
  const rows = Math.ceil(tiles.length / columns);
  const sheet = createCanvas(columns * tileW + (columns + 1) * gap, rows * (tileH + label) + (rows + 1) * gap);
  const ctx = sheet.getContext('2d');
  ctx.fillStyle = '#111114';
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  const looks: LookEntry[] = [];
  for (const [i, tile] of tiles.entries()) {
    const x = gap + (i % columns) * (tileW + gap);
    const y = gap + Math.floor(i / columns) * (tileH + label + gap);
    const frame = await loadImage(await frameAt(job.input, tile.tMs, tileW * 2));
    // Captions are laid out in video pixels: draw them at full size, then place the tile scaled.
    const full = createCanvas(width, height);
    const fctx = full.getContext('2d');
    fctx.drawImage(frame, 0, 0, width, height);
    drawFrame(fctx, tile.timeline, tile.tMs);
    ctx.drawImage(full, x, y, tileW, tileH);
    const preset = PRESETS[tile.name]!;
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 22px "Inter"';
    ctx.fillText(`${i + 1}. ${tile.name}`, x + 2, y + tileH + 25);
    ctx.fillStyle = '#A9A9B2';
    ctx.font = '400 16px "Inter"';
    ctx.fillText(preset.use, x + 2, y + tileH + 47);
    looks.push({ name: tile.name, description: preset.description, use: preset.use, tile: i + 1, shownAtS: Math.round(tile.tMs / 100) / 10 });
  }
  await writeFile(job.output, /\.png$/i.test(job.output) ? sheet.toBuffer('image/png') : sheet.toBuffer('image/jpeg', 88));
  return { output: job.output, columns, looks };
}

// ───────────────────────────── The reel ─────────────────────────────

export interface ReelJob extends Omit<LooksJob, 'atMs'> {
  /** The video to write. */
  output: string;
  /** Show each look's name in the corner while it plays. [true] */
  labels?: boolean;
  /** Announce each look with a title card as its section starts. [true] */
  titles?: boolean;
  /**
   * Sound played as each title arrives: a file, or 'none'. Default: the bundled recorded swish
   * (assets/sfx/classic/whoosh.ogg, CC0).
   */
  titleSound?: string;
}

/** Title card timing, in seconds from the start of a section. */
export const TITLE = { in: 0.1, fade: 0.2, out: 1.9, fadeOut: 0.3, rise: 0.4 };
/** The title sound peaks this far under the voice's own peaks: heard at once, never over the words. */
const TITLE_SOUND_UNDER_VOICE_DB = 6;

/** The level a voice reaches in its loud moments (99.9th percentile of the samples), in dBFS. */
export function voicePeakDb(pcm: Float32Array): number {
  if (pcm.length === 0) return -18;
  const step = Math.max(1, Math.floor(pcm.length / 200000));
  const mags: number[] = [];
  for (let i = 0; i < pcm.length; i += step) mags.push(Math.abs(pcm[i]!));
  mags.sort((a, b) => a - b);
  return 20 * Math.log10(Math.max(mags[Math.floor(mags.length * 0.999)] ?? 0, 1e-4));
}

/** The bundled sound folder (works from src/ under tsx and from dist/). */
function bundledSound(name: string): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'assets', 'sfx', name);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function capture(cmd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => { err = (err + c.toString()).slice(-1000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`${cmd} failed: ${err.trim()}`))));
  });
}

/** Where a sound is loudest (the middle of its loudest 50 ms) and how loud, so it can be aligned and levelled. */
export function soundPeak(pcm: Float32Array, sampleRate: number): { peakMs: number; peakDb: number } {
  const win = Math.max(1, Math.round(sampleRate * 0.05));
  let best = 0;
  let bestAt = 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    sum += pcm[i]! * pcm[i]!;
    if (i >= win) sum -= pcm[i - win]! * pcm[i - win]!;
    if (i >= win - 1 && sum > best) {
      best = sum;
      bestAt = i - win / 2;
    }
  }
  let max = 0;
  for (const v of pcm) max = Math.max(max, Math.abs(v));
  return { peakMs: Math.max(0, Math.round((bestAt / sampleRate) * 1000)), peakDb: 20 * Math.log10(Math.max(max, 1e-6)) };
}

export interface ReelSection {
  name: string;
  use: string;
  fromS: number;
  toS: number;
}

/**
 * Where to change look: near each even share of the speech, in the pause that best ends a thought.
 * A cut inside a phrase would split a caption between two looks.
 */
export function planSections(words: Word[], durationMs: number, count: number): number[] {
  const cuts = [0];
  if (words.length < 2 || count < 2) return [0, durationMs];
  const first = words[0]!.startMs;
  const last = words[words.length - 1]!.endMs;
  const each = (last - first) / count;
  for (let k = 1; k < count; k++) {
    const target = first + k * each;
    let best = { at: Math.round(target), cost: Infinity };
    for (let i = 0; i + 1 < words.length; i++) {
      const a = words[i]!;
      const b = words[i + 1]!;
      const mid = (a.endMs + b.startMs) / 2;
      if (mid <= cuts[cuts.length - 1]! + each * 0.45 || Math.abs(mid - target) > each * 0.45) continue;
      const pause = Math.max(0, b.startMs - a.endMs);
      // Distance from the even split, forgiven for a sentence end and for a real pause.
      const cost = Math.abs(mid - target) - (endsSentence(a.text) ? 2500 : 0) - Math.min(pause, 1200) * 2 + (pause < 120 ? 4000 : 0);
      if (cost < best.cost) best = { at: Math.round(mid), cost };
    }
    cuts.push(Math.max(best.at, cuts[cuts.length - 1]! + 1000));
  }
  cuts.push(durationMs);
  return cuts;
}

export function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c: Buffer) => { err = (err + c.toString()).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${err.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}

/**
 * One video, every look: the recording is cut into sections at pauses and each plays in a
 * different look, named in the corner. The menu in motion.
 */
export async function looksReel(job: ReelJob): Promise<{ output: string; sections: ReelSection[] }> {
  const names = (job.only?.length ? job.only : Object.keys(PRESETS)).filter((n) => {
    if (!PRESETS[n]) throw new Error(`Unknown look "${n}". Known: ${Object.keys(PRESETS).join(', ')}`);
    return true;
  });
  const { transcript } = await getTranscript({ input: job.input, transcript: job.transcript, model: job.model, language: job.language, vocab: job.vocab });
  if (transcript.words.length === 0) throw new Error('No speech found in this video.');
  const work = await mkdtemp(join(tmpdir(), 'cinecap-reel-'));
  try {
    // The first section tells us the frame size and length; sections are planned on the speech.
    const probe = await captionVideo({ input: job.input, preset: names[0], transcript: job.transcript, model: job.model, language: job.language, vocab: job.vocab,
      fromMs: 0, toMs: 2000, style: { depth: 'always' }, log: () => {} }).catch(() => null);
    const durationMs = probe?.scene.video.durationMs ?? transcript.words[transcript.words.length - 1]!.endMs + 600;
    const size = probe?.scene.video ?? { width: 1920, height: 1080 };
    // Fewer looks than asked when the speech is too short to give each one a few seconds.
    const spoken = transcript.words[transcript.words.length - 1]!.endMs - transcript.words[0]!.startMs;
    const count = Math.max(1, Math.min(names.length, Math.floor(spoken / 5000)));
    const cuts = planSections(transcript.words, durationMs, count);
    const sections: ReelSection[] = [];
    const inputs: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = names[i]!;
      const [fromMs, toMs] = [cuts[i]!, cuts[i + 1]!];
      job.log?.('reel', `${i + 1}/${count} ${name}  ${(fromMs / 1000).toFixed(1)}–${(toMs / 1000).toFixed(1)} s`);
      const file = join(work, `section-${i}.mp4`);
      await captionVideo({ input: job.input, preset: name, transcript: job.transcript, model: job.model, language: job.language, vocab: job.vocab,
        fromMs, toMs, output: file, log: () => {} });
      inputs.push(file);
      sections.push({ name, use: PRESETS[name]!.use, fromS: Math.round(fromMs / 100) / 10, toS: Math.round(toMs / 100) / 10 });
    }
    // Each section's real length: the joins and the title sounds are timed on these.
    const lengths: number[] = [];
    for (const f of inputs) lengths.push(Number((await capture('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f])).toString().trim()));
    const fps = probe?.scene.video.fps ?? 30;
    const short = Math.min(size.width, size.height);
    const labelled = job.labels !== false;
    const titled = job.titles !== false;
    const args: string[] = inputs.flatMap((f) => ['-i', f]);
    const graph: string[] = [];
    let next = count;
    const image = async (file: string, seconds: number, draw: (ctx: ReturnType<ReturnType<typeof createCanvas>['getContext']>) => void) => {
      const c = createCanvas(size.width, size.height);
      draw(c.getContext('2d'));
      await writeFile(file, c.toBuffer('image/png'));
      args.push('-loop', '1', '-framerate', String(fps), '-t', seconds.toFixed(3), '-i', file);
      return next++;
    };
    for (let i = 0; i < count; i++) {
      let last = `${i}:v`;
      if (labelled) {
        // The small name, bottom left: the top corners are where a recording's own logo usually sits.
        const idx = await image(join(work, `label-${i}.png`), lengths[i]!, (ctx) => {
          const em = Math.round(short * 0.04);
          const text = `${i + 1}/${count}  ${names[i]}`;
          ctx.font = `700 ${em}px "Inter"`;
          const w = ctx.measureText(text).width;
          const pad = em * 0.55;
          const [x, y] = [Math.round(short * 0.035), Math.round(size.height - short * 0.035 - (em + pad * 1.3))];
          ctx.fillStyle = 'rgba(12,12,16,0.72)';
          ctx.beginPath();
          ctx.roundRect(x, y, w + pad * 2, em + pad * 1.3, em * 0.35);
          ctx.fill();
          ctx.fillStyle = '#FFFFFF';
          ctx.fillText(text, x + pad, y + em + pad * 0.42);
        });
        // With a title card, the small name takes over as the card leaves.
        const fade = titled ? `,fade=t=in:st=${(TITLE.out + 0.05).toFixed(2)}:d=0.25:alpha=1` : '';
        graph.push(`[${idx}:v]format=rgba${fade}[l${i}]`, `[${last}][l${i}]overlay=0:0:eof_action=pass[vl${i}]`);
        last = `vl${i}`;
      }
      if (titled) {
        // The title card: a panel across the lower third that opens as the look changes.
        const idx = await image(join(work, `title-${i}.png`), lengths[i]!, (ctx) => {
          const big = Math.round(short * 0.1);
          const small = Math.round(short * 0.03);
          const use = PRESETS[names[i]!]!.use;
          ctx.font = `800 ${big}px "Inter"`;
          const wName = ctx.measureText(names[i]!).width;
          ctx.font = `500 ${small}px "Inter"`;
          const over = `LOOK ${i + 1} OF ${count}`;
          const wUse = Math.max(ctx.measureText(use).width, ctx.measureText(over).width);
          const padX = big * 0.5;
          const w = Math.max(wName, wUse) + padX * 2;
          const h = small * 1.5 + big * 1.12 + small * 1.7 + big * 0.36;
          const x = (size.width - w) / 2;
          const y = size.height * 0.74 - h / 2;
          ctx.fillStyle = 'rgba(10,10,14,0.82)';
          ctx.beginPath();
          ctx.roundRect(x, y, w, h, big * 0.18);
          ctx.fill();
          ctx.textAlign = 'center';
          ctx.fillStyle = '#B9B9C4';
          ctx.fillText(over, size.width / 2, y + big * 0.2 + small);
          ctx.fillStyle = '#FFFFFF';
          ctx.font = `800 ${big}px "Inter"`;
          ctx.fillText(names[i]!, size.width / 2, y + big * 0.2 + small * 1.5 + big * 0.86);
          ctx.fillStyle = '#E4E4EA';
          ctx.font = `500 ${small}px "Inter"`;
          ctx.fillText(use, size.width / 2, y + big * 0.2 + small * 1.5 + big * 1.12 + small * 1.05);
        });
        const lift = Math.round(short * 0.035);
        graph.push(
          `[${idx}:v]format=rgba,fade=t=in:st=${TITLE.in}:d=${TITLE.fade}:alpha=1,fade=t=out:st=${TITLE.out - TITLE.fadeOut}:d=${TITLE.fadeOut}:alpha=1[t${i}]`,
          `[${last}][t${i}]overlay=x=0:y='${lift}*pow(max(0,1-(t-${TITLE.in})/${TITLE.rise}),2)':eof_action=pass[vt${i}]`,
        );
        last = `vt${i}`;
      }
      graph.push(`[${last}]setsar=1[v${i}]`);
    }
    graph.push(`${Array.from({ length: count }, (_, i) => `[v${i}][${i}:a]`).join('')}concat=n=${count}:v=1:a=1[v][talk]`);

    // The title sound: its loudest moment lands as each card arrives, at a level under the voice.
    const soundFile = !titled || job.titleSound === 'none' ? null : job.titleSound ?? bundledSound(join('classic', 'whoosh.ogg'));
    let audio = '[talk]';
    if (soundFile) {
      if (!existsSync(soundFile)) throw new Error(`Title sound not found: ${soundFile}`);
      const raw = await capture('ffmpeg', ['-nostdin', '-v', 'error', '-i', soundFile, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
      const { peakMs, peakDb } = soundPeak(new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4)), 48000);
      const talk = await capture('ffmpeg', ['-nostdin', '-v', 'error', '-i', job.input, '-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le', '-']);
      const voice = voicePeakDb(new Float32Array(talk.buffer, talk.byteOffset, Math.floor(talk.byteLength / 4)));
      const target = Math.min(-9, Math.max(-30, voice - TITLE_SOUND_UNDER_VOICE_DB));
      const gain = 10 ** ((target - peakDb) / 20);
      args.push('-i', soundFile);
      const idx = next++;
      graph.push(`[${idx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${gain.toFixed(4)},asplit=${count}${Array.from({ length: count }, (_, i) => `[s${i}]`).join('')}`);
      let start = 0;
      for (let i = 0; i < count; i++) {
        const at = Math.max(0, Math.round(start * 1000 + (TITLE.in + TITLE.fade / 2) * 1000 - peakMs));
        graph.push(`[s${i}]adelay=${at}:all=1[d${i}]`);
        start += lengths[i]!;
      }
      graph.push(`[talk]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[tk]`,
        `[tk]${Array.from({ length: count }, (_, i) => `[d${i}]`).join('')}amix=inputs=${count + 1}:normalize=0:duration=first,alimiter=limit=0.891[a]`);
      audio = '[a]';
    }
    await ffmpeg([...args, '-filter_complex', graph.join(';'), '-map', '[v]', '-map', audio,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', job.output]);
    return { output: job.output, sections };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
