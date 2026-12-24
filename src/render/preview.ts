import { foregroundTimeline } from './foreground.js';
// OWNER: Motion & Render team. Writes a self-contained review folder:
//   index.html          player UI (video + live canvas captions, play/pause/scrub, style switcher)
//   cinecap-preview.js  esbuild IIFE bundle of animate + draw + preview-client (same code as the render)
//   timeline.json       the timeline as data;  timeline.js  the same, as a script (file:// blocks fetch)
//   fonts/              copies of the font files used, declared with @font-face
//   depth/              person mattes (gray+alpha PNG per video frame, alpha = matte) for the frames
//                       where a word sits behind the speaker; the depth plan rides in timeline.js
// The video is referenced by absolute file:// URL, or copied next to the page with { copyVideo: true }.

import { build } from 'esbuild';
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MatteSource, Timeline } from '../core/types.js';
import { anyBehind, planDepth, type DepthPlan } from './depth.js';
import { defaultFfmpeg, openTimelineMattes, wantsDepth } from './encode.js';
import { sampleBackdrop } from './backdrop.js';
import { planGhostContrast, type GhostPlan } from './contrast.js';

/** A font file and, optionally, the weight/style it provides (else guessed from its name). */
export interface FontFileSpec {
  path: string;
  weight?: number | string;
  style?: 'normal' | 'italic';
}

export interface PreviewOptions {
  /** family → files (or folders). Families not listed are looked up in assets/fonts/<Family>/. */
  fonts?: Record<string, (string | FontFileSpec)[] | string>;
  /** Extra folders searched as <dir>/<Family>/ (after the fonts map, before the bundled assets). */
  fontDirs?: string[];
  /** Copy the source video into the folder (portable) instead of linking it by file:// URL. */
  copyVideo?: boolean;
  title?: string;
  /** Person mattes for depth; else opened from timeline.mattes (vision). Not closed here. */
  mattes?: MatteSource;
  /** Plan the dim-word readability floor (off by default, as in renderVideo). */
  ghostFloor?: boolean;
  /** ffmpeg binary, to sample the background for the dim-word readability floor. */
  ffmpegPath?: string;
}

/** Depth data the page gets: the plan + which frames have a matte PNG, or why depth is absent. */
export type PreviewDepth =
  | { plan: DepthPlan; frameMs: number; width: number; height: number; frames: number[] }
  | { unavailable: string; inRender: boolean };

/** 8-bit gray+alpha PNG (gray 255, alpha = matte): what drawFrame's mask needs, small on disk. */
export function alphaPng(m: Uint8Array, w: number, h: number): Buffer {
  // Filter "Up" (2) on every row: soft matte edges (hair) repeat from row to row, so the
  // differences deflate far better than the raw values. Lossless.
  const raw = Buffer.alloc((w * 2 + 1) * h);
  for (let y = 0, o = 0; y < h; y++) {
    raw[o++] = 2;
    for (let x = 0; x < w; x++) {
      raw[o++] = 0; // gray 255 - 255 above (row 0: 255 - 0 = 255)
      if (y === 0) raw[o - 1] = 255;
      raw[o++] = (m[y * w + x]! - (y > 0 ? m[(y - 1) * w + x]! : 0)) & 255;
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 4; // gray + alpha
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Plan depth exactly as renderVideo does and write the matte of every video frame that has a word
 * behind the speaker (same sample times as the render, so the page matches it frame for frame).
 */
async function writeDepth(timeline: Timeline, dir: string, opts: PreviewOptions): Promise<PreviewDepth | null> {
  if (!wantsDepth(timeline)) return null;
  let mattes = opts.mattes ?? null;
  let own = false;
  if (!mattes) {
    // The render has none either: both draw every word in front (no difference, just say so).
    if (!timeline.mattes) return { unavailable: 'no person mattes for this video', inRender: false };
    try {
      mattes = await openTimelineMattes(timeline.mattes);
      own = true;
    } catch (e) {
      return { unavailable: e instanceof Error ? e.message : String(e), inRender: true };
    }
  }
  try {
    const plan = planDepth(timeline, mattes, { createCanvas });
    const out = join(dir, 'depth');
    await mkdir(out, { recursive: true });
    for (const f of await readdir(out)) if (/^m\d+\.png$/.test(f)) await rm(join(out, f));
    const frameMs = 1000 / timeline.video.fps;
    const total = Math.ceil(timeline.video.durationMs / frameMs);
    const frames: number[] = [];
    for (let k = 0; k < total; k++) {
      const t = k * frameMs;
      if (!anyBehind(plan, timeline, t)) continue;
      const m = mattes.at(t);
      if (!m) continue;
      await writeFile(join(out, `m${k}.png`), alphaPng(m, mattes.width, mattes.height));
      frames.push(k);
    }
    return { plan, frameMs, width: mattes.width, height: mattes.height, frames };
  } finally {
    if (own) mattes.close();
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));

/** Finds the repo/package assets/fonts folder from src/render or dist/src/render. */
function bundledFontsDir(): string | null {
  let dir = HERE;
  for (let i = 0; i < 6; i++) {
    const cand = join(dir, 'assets', 'fonts');
    if (existsSync(cand)) return cand;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

const WEIGHT_NAMES: [RegExp, number][] = [
  [/extra-?light|ultra-?light/i, 200],
  [/semi-?bold|demi-?bold/i, 600],
  [/extra-?bold|ultra-?bold/i, 800],
  [/thin|hairline/i, 100],
  [/light/i, 300],
  [/medium/i, 500],
  [/black|heavy/i, 900],
  [/bold/i, 700],
  [/regular|normal|book/i, 400],
];

/** Weight/style from a file name: "Montserrat-Variable.ttf" → "100 900", "Inter-BoldItalic.ttf" → 700 italic. */
export function describeFontFile(file: string): { weight: string; style: 'normal' | 'italic' } {
  const name = basename(file, extname(file));
  const style = /italic|oblique/i.test(name) ? 'italic' : 'normal';
  if (/variable|\[wght/i.test(name)) return { weight: '100 900', style };
  const tail = name.includes('-') ? name.slice(name.lastIndexOf('-') + 1) : name;
  for (const [re, w] of WEIGHT_NAMES) if (re.test(tail)) return { weight: String(w), style };
  return { weight: '400', style };
}

const FONT_EXT = new Set(['.ttf', '.otf', '.woff', '.woff2']);

async function listFonts(path: string): Promise<string[]> {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return FONT_EXT.has(extname(path).toLowerCase()) ? [path] : [];
  const entries = await readdir(path);
  return entries.filter((e) => FONT_EXT.has(extname(e).toLowerCase())).sort().map((e) => join(path, e));
}

async function resolveFamily(family: string, opts: PreviewOptions): Promise<FontFileSpec[]> {
  const given = opts.fonts?.[family];
  if (given) {
    const list = Array.isArray(given) ? given : [given];
    const out: FontFileSpec[] = [];
    for (const item of list) {
      if (typeof item === 'string') for (const f of await listFonts(resolve(item))) out.push({ path: f });
      else out.push({ ...item, path: resolve(item.path) });
    }
    return out;
  }
  const folder = family.replace(/\s+/g, '');
  const dirs = [...(opts.fontDirs ?? []).map((d) => resolve(d)), bundledFontsDir()].filter((d): d is string => !!d);
  for (const d of dirs) {
    for (const name of [folder, family]) {
      const files = await listFonts(join(d, name));
      if (files.length) return files.map((path) => ({ path }));
    }
  }
  return [];
}

async function bundleClient(): Promise<string> {
  const entry = ['preview-client.ts', 'preview-client.js'].map((f) => join(HERE, f)).find((f) => existsSync(f));
  if (!entry) throw new Error(`preview-client not found next to ${HERE}`);
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome111', 'safari16', 'firefox115'],
    minify: true,
    legalComments: 'none',
    write: false,
    logLevel: 'silent',
  });
  const out = res.outputFiles[0];
  if (!out) throw new Error('esbuild produced no output');
  return out.text;
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const cssStr = (s: string): string => s.replace(/["\\\n]/g, (c) => (c === '\n' ? ' ' : `\\${c}`));

export async function writePreview(timeline: Timeline, outDir: string, opts: PreviewOptions = {}): Promise<string> {
  timeline = foregroundTimeline(timeline);
  const dir = resolve(outDir);
  await mkdir(join(dir, 'fonts'), { recursive: true });

  // Fonts: every family the timeline draws with (plus the style's declared families).
  const families = new Set<string>();
  const faces = new Map<string, { family: string; weight: number; style: 'normal' | 'italic' }>();
  for (const g of timeline.groups) {
    for (const w of g.words) {
      families.add(w.fontFamily);
      faces.set(`${w.fontFamily}|${w.fontWeight}|${w.fontStyle}`, { family: w.fontFamily, weight: w.fontWeight, style: w.fontStyle });
    }
  }
  for (const f of [timeline.style.font1, timeline.style.font2]) if (f) families.add(f);

  const fontFace: string[] = [];
  const missing: string[] = [];
  const used = new Set<string>();
  for (const family of families) {
    const files = await resolveFamily(family, opts);
    if (!files.length) {
      missing.push(family);
      continue;
    }
    for (const spec of files) {
      let name = basename(spec.path);
      for (let k = 2; used.has(name); k++) name = `${basename(spec.path, extname(spec.path))}-${k}${extname(spec.path)}`;
      used.add(name);
      await copyFile(spec.path, join(dir, 'fonts', name));
      const guess = describeFontFile(spec.path);
      const weight = spec.weight !== undefined ? String(spec.weight) : guess.weight;
      const style = spec.style ?? guess.style;
      const fmt = { '.ttf': 'truetype', '.otf': 'opentype', '.woff': 'woff', '.woff2': 'woff2' }[extname(name).toLowerCase()] ?? 'truetype';
      fontFace.push(
        `@font-face{font-family:"${cssStr(family)}";src:url("fonts/${encodeURIComponent(name)}") format("${fmt}");` +
          `font-weight:${weight};font-style:${style};font-display:block}`,
      );
    }
  }
  if (missing.length) {
    console.warn(`[cinecap preview] no font files found for: ${missing.join(', ')} (the browser will substitute)`);
  }

  // Video: link by absolute file:// URL (no copy of a possibly huge file) unless asked to copy.
  const src = resolve(timeline.video.path);
  let videoSrc = pathToFileURL(src).href;
  if (opts.copyVideo) {
    const name = `source${extname(src) || '.mp4'}`;
    await copyFile(src, join(dir, name));
    videoSrc = name;
  }

  const depth = await writeDepth(timeline, dir, opts);
  // Dim-word readability floor, planned as renderVideo does, for every word (the page's ghost
  // toggle can turn dim words on for any look). Best effort: without it the page draws them plain.
  let ghost: GhostPlan | null = null;
  if (opts.ghostFloor === true) try {
    ghost = planGhostContrast(timeline, await sampleBackdrop(opts.ffmpegPath ?? defaultFfmpeg(), timeline.video.path, timeline), { createCanvas });
  } catch (e) {
    console.warn(`[cinecap preview] dim-word readability floor skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
  const data = { timeline, fonts: [...faces.values()], depth, ghost };
  await writeFile(join(dir, 'timeline.json'), JSON.stringify(timeline, null, 2));
  // </script> can't appear inside JSON strings safely without escaping "<".
  await writeFile(join(dir, 'timeline.js'), `window.__CINECAP__=${JSON.stringify(data).replace(/</g, '\\u003c')};\n`);
  await writeFile(join(dir, 'cinecap-preview.js'), await bundleClient());

  const title = opts.title ?? `cinecap preview: ${basename(src)}`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
${fontFace.join('\n')}
:root{color-scheme:dark;--bg:#0c0c0d;--panel:#161618;--line:#2a2a2e;--text:#ececef;--muted:#8d8d96;--accent:#f2f2f2}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{height:100%;display:grid;grid-template-rows:1fr auto;gap:12px;padding:16px}
.viewport{min-height:0;min-width:0;display:grid;place-items:center;overflow:hidden}
#stage{position:relative;background:#000;border-radius:10px;overflow:hidden;box-shadow:0 0 0 1px var(--line)}
#stage video,#stage canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
#stage video{object-fit:fill}
#stage canvas{cursor:pointer}
.bar{display:flex;align-items:center;gap:12px;padding:10px 12px;background:var(--panel);border:1px solid var(--line);border-radius:10px;max-width:960px;width:100%;margin:0 auto}
button,select{font:inherit;color:var(--text);background:#222226;border:1px solid var(--line);border-radius:8px;height:36px;padding:0 14px;cursor:pointer}
button{min-width:84px;font-weight:600}
button:hover,select:hover{border-color:#3a3a40}
button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid #7aa2ff;outline-offset:2px}
input[type=range]{flex:1;accent-color:var(--accent);height:36px;cursor:pointer}
#time{font-variant-numeric:tabular-nums;color:var(--muted);min-width:118px;text-align:right}
label{color:var(--muted);display:flex;align-items:center;gap:8px}
label.check{white-space:nowrap;cursor:pointer;min-height:36px}
label.check input{width:18px;height:18px;accent-color:var(--accent);cursor:pointer;margin:0}
#depthBadge{position:absolute;top:10px;left:10px;padding:6px 10px;border-radius:8px;background:rgba(12,12,13,.82);color:#ffd28a;font-size:12px;font-weight:600;letter-spacing:.01em;box-shadow:0 0 0 1px rgba(255,210,138,.35);pointer-events:none}
#note{max-width:960px;margin:0 auto;color:#ffb4a8;font-size:13px}
.hint{color:var(--muted);font-size:12px;text-align:center}
</style>
</head>
<body>
<main>
  <div class="viewport" id="viewport">
    <div id="stage">
      <video id="video" src="${esc(videoSrc)}" playsinline preload="auto"></video>
      <canvas id="captions" aria-label="Captions"></canvas>
      <div id="depthBadge" role="status" hidden></div>
    </div>
  </div>
  <div>
    <div class="bar">
      <button id="play" type="button" aria-pressed="false">Play</button>
      <input id="scrub" type="range" min="0" max="1" step="1" value="0" aria-label="Seek">
      <span id="time">00:00.00</span>
      <label>Style <select id="style" aria-label="Animation style"></select></label>
      <label class="check"><input id="ghost" type="checkbox"> Ghost words</label>
      <label class="check" id="depthToggle" hidden><input id="depth" type="checkbox" checked disabled> Depth</label>
    </div>
    <div id="note" hidden></div>
    <p class="hint">Space play/pause · ←/→ one frame · Shift+←/→ one second</p>
  </div>
</main>
<script src="timeline.js"></script>
<script src="cinecap-preview.js"></script>
</body>
</html>
`;
  const htmlPath = join(dir, 'index.html');
  await writeFile(htmlPath, html);
  return htmlPath;
}
