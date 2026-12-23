// `cinecap looks`: every look on a frame of the person's own video, as one labelled image.
// Someone choosing a caption style does not know what the names mean; they can point at a picture.
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { LaidOutGroup, Timeline } from './core/types.js';
import { captionVideo, type CaptionJob } from './pipeline.js';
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

function frameAt(input: string, tMs: number, width: number): Promise<Buffer> {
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
    style: { depth: 'off', lockupDensity: 1, fxAuto: false },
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
