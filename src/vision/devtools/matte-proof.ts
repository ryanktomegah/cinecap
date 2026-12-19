// Dev tool: matte stability proof. Computes raw (per-frame MODNet, no temporal filter, no clean-up)
// and shipped (default options) mattes over a span, measures the edge frame to frame, and renders
// a 15 fps strip with big white letters composited *behind* the person, as the renderer does.
//   scripts/heavy.sh pnpm exec tsx src/vision/devtools/matte-proof.ts <outDir> <clip> <fromMs> <toMs> <cropX> <cropY> <cropW> <cropH> [name]
// Crop is in normalised frame coordinates. Env: FPS, TAU, RADIUS override the shipped options;
// ROW15=1 adds a third strip row: the 15 fps option, lerped at the in-between frame.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { sampleSpan } from '../frames.js';
import { computeMattes, openMattes, type MatteOptions } from '../matte.js';
import { probeVideo } from '../probe.js';

const [outDir, clip, fromS, toS, cxS, cyS, cwS, chS, nameArg] = process.argv.slice(2);
const crop = { x: Number(cxS), y: Number(cyS), w: Number(cwS), h: Number(chS) };
const name = nameArg ?? 'proof';
mkdirSync(outDir!, { recursive: true });
const cacheDir = join(outDir!, '.mattes');
const video = await probeVideo(clip!);
const vstep = 1000 / (video.fps || 30);
// Snap to the frame grid exactly as computeMattes does, so every stamp below is a matte sample.
const from = Math.round(Number(fromS) / vstep) * vstep;
const to = Number(toS);
const tune: MatteOptions = {
  ...(process.env.TAU ? { temporalTau: Number(process.env.TAU) } : {}),
  ...(process.env.RADIUS ? { temporalRadius: Number(process.env.RADIUS) } : {}),
  ...(process.env.FPS ? { fps: Number(process.env.FPS) } : {}),
};
const span = [{ fromMs: from, toMs: to }];
const t0 = performance.now();
const rawRef = await computeMattes(clip!, span, { cacheDir, noCache: true, temporal: false, clean: false, ...(tune.fps ? { fps: tune.fps } : {}) });
const tRaw = performance.now() - t0;
const t1 = performance.now();
const filtRef = await computeMattes(clip!, span, { cacheDir, noCache: true, ...tune });
const tFilt = performance.now() - t1;
const lerpRef = process.env.ROW15 && filtRef.fps > 15 ? await computeMattes(clip!, span, { cacheDir, noCache: true, ...tune, fps: 15 }) : null;
const raw = openMattes(rawRef), filt = openMattes(filtRef), lerp = lerpRef ? openMattes(lerpRef) : null;
const W = raw.width, H = raw.height;

// The video frames at the very same stamps (same sampler, same grid).
const frames = new Map<number, Uint8Array>();
for await (const f of sampleSpan(video, { fromMs: from, toMs: to, fps: filtRef.fps, width: W, height: H })) frames.set(f.tMs, f.data);
const samples = [...frames.keys()];
const lumas = new Map<number, Float32Array>();
const lumaAt = (t: number) => {
  let l = lumas.get(t);
  if (!l) {
    const rgb = frames.get(t)!; l = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) l[i] = (0.299 * rgb[i * 3]! + 0.587 * rgb[i * 3 + 1]! + 0.114 * rgb[i * 3 + 2]!) / 255;
    lumas.set(t, l);
  }
  return l;
};

const x0 = Math.round(crop.x * W), x1 = Math.round((crop.x + crop.w) * W);
const y0c = Math.round(crop.y * H), y1c = Math.round((crop.y + crop.h) * H);
type Src = ReturnType<typeof openMattes>;
const get = (src: Src, t: number) => {
  const m = src.at(t);
  if (!m) throw new Error(`null matte at ${t}`);
  return m;
};

// Edge position on 5 rows (left→right) and 5 columns (top→bottom): first alpha 0.5 crossing.
const rows = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => Math.round((crop.y + crop.h * f) * H));
const cols = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => Math.round((crop.x + crop.w * f) * W));
function crossRow(m: Uint8Array, y: number): number | null {
  for (let x = x0; x < x1 - 1; x++) {
    const a = m[y * W + x]! / 255, b = m[y * W + x + 1]! / 255;
    if ((a - 0.5) * (b - 0.5) <= 0 && a !== b) return x + (0.5 - a) / (b - a);
  }
  return null;
}
function crossCol(m: Uint8Array, x: number): number | null {
  for (let y = y0c; y < y1c - 1; y++) {
    const a = m[y * W + x]! / 255, b = m[(y + 1) * W + x]! / 255;
    if ((a - 0.5) * (b - 0.5) <= 0 && a !== b) return y + (0.5 - a) / (b - a);
  }
  return null;
}
function jitter(src: Src) {
  const deltas: number[] = [];
  const lines = [...rows.map((y) => (m: Uint8Array) => crossRow(m, y)), ...cols.map((x) => (m: Uint8Array) => crossCol(m, x))];
  for (const line of lines) {
    let prev: number | null = null;
    for (const t of samples) {
      const c = line(get(src, t));
      if (c !== null && prev !== null) deltas.push(Math.abs(c - prev));
      prev = c;
    }
  }
  const sorted = [...deltas].sort((a, b) => a - b);
  const mean = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
  return { n: deltas.length, mean: +mean.toFixed(3), p95: +(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(3) };
}
// Crawl: matte change on edge pixels where the picture did NOT change (|ΔY| < 1.5 %).
// Lag: |shipped − raw| on edge pixels where the picture DID change (|ΔY| ≥ 5 %): a filter that just
// froze the matte would win on crawl and lose here (ghost / lag).
function pixelStats(src: Src) {
  let cs = 0, cn = 0, ls = 0, ln = 0;
  let prevM: Uint8Array | null = null, prevY: Float32Array | null = null;
  for (const t of samples) {
    const m = get(src, t), r = get(raw, t), yv = lumaAt(t);
    if (prevM && prevY) for (let y = y0c; y < y1c; y++) for (let x = x0; x < x1; x++) {
      const i = y * W + x;
      const dY = Math.abs(yv[i]! - prevY[i]!);
      const edge = (prevM[i]! > 10 && prevM[i]! < 245) || (m[i]! > 10 && m[i]! < 245);
      if (!edge) continue;
      if (dY < 0.015) { cs += Math.abs(m[i]! - prevM[i]!); cn++; }
      if (dY >= 0.05) { ls += Math.abs(m[i]! - r[i]!); ln++; }
    }
    prevM = m; prevY = yv;
  }
  return { crawl: +(cs / Math.max(1, cn)).toFixed(2), lagVsRaw: +(ls / Math.max(1, ln)).toFixed(2) };
}
const nS = samples.length + 2 * Math.round(0.14 * filtRef.fps);
const stats = {
  clip, from: Math.round(from), to, crop, tune, matte: `${W}x${H}`, fps: +filtRef.fps.toFixed(2),
  msPerSample: { raw: Math.round(tRaw / nS), shipped: Math.round(tFilt / nS) },
  secondsPerSecondOfSpan: +((tFilt / 1000) / ((to - from) / 1000)).toFixed(2),
  edgeJitterPx: { raw: jitter(raw), shipped: jitter(filt) },
  pixels: { raw: pixelStats(raw), shipped: pixelStats(filt) },
};

// Strip: 12 frames at a 15 fps cadence. Rows: raw | shipped | (15 fps option lerped, ROW15).
const every = Math.max(1, Math.round(filtRef.fps / 15));
const stripT = samples.filter((_, k) => k % every === 0).slice(0, 12);
const cw = x1 - x0, ch = y1c - y0c;
const rowDefs: Array<[string, (t: number) => Uint8Array, number]> = [
  [`raw MODNet (${stats.fps} fps)`, (t) => get(raw, t), 0],
  [`shipped: colour-gated median + clean-up (${stats.fps} fps)`, (t) => get(filt, t), 0],
];
if (lerp) rowDefs.push([`15 fps option, lerped at the in-between frame (+${Math.round(1000 / filtRef.fps)} ms)`, (t) => get(lerp, t), 1]);
const cv = createCanvas(stripT.length * cw, rowDefs.length * (ch + 20) + 20);
const ctx = cv.getContext('2d');
ctx.fillStyle = '#111';
ctx.fillRect(0, 0, cv.width, cv.height);
const letters = createCanvas(cw, ch);
const lctx = letters.getContext('2d');
lctx.fillStyle = '#fff';
lctx.font = `900 ${Math.round(ch * 0.42)}px sans-serif`;
lctx.textBaseline = 'middle';
lctx.fillText('death.', cw * 0.02, ch * 0.5);
const L = lctx.getImageData(0, 0, cw, ch).data;
stripT.forEach((t, k) => {
  rowDefs.forEach(([label, matte, shift], r) => {
    const tt = samples[samples.indexOf(t) + shift] ?? t; // the in-between frame for the lerp row
    const rgb = frames.get(tt)!, m = matte(tt);
    const img = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const si = (y + y0c) * W + x + x0, di = y * cw + x;
      const cover = (L[di * 4 + 3]! / 255) * (1 - m[si]! / 255);
      for (let c = 0; c < 3; c++) img[di * 4 + c] = rgb[si * 3 + c]! * (1 - cover) + 255 * cover;
      img[di * 4 + 3] = 255;
    }
    const oy = r * (ch + 20) + 20;
    ctx.putImageData(new ImageData(img, cw, ch), k * cw, oy);
    if (k === 0) {
      ctx.fillStyle = '#0f0';
      ctx.font = '13px sans-serif';
      ctx.fillText(label, 4, oy - 5);
    }
  });
  ctx.fillStyle = '#aaa';
  ctx.font = '11px sans-serif';
  ctx.fillText(`${t}`, k * cw + 4, cv.height - 6);
});
writeFileSync(join(outDir!, `${name}.strip.jpg`), await cv.encode('jpeg', 88));
writeFileSync(join(outDir!, `${name}.stats.json`), JSON.stringify(stats, null, 2));
console.log(JSON.stringify(stats));
raw.close();
filt.close();
lerp?.close();
