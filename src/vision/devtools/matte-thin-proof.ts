// Dev tool: before/after proof for read-time thin-structure removal (openMattes `thin`).
//   pnpm exec tsx src/vision/devtools/matte-thin-proof.ts <outDir> <timeline.json|matteRef.json> <clip> <t1,t2,…> [thin=default] [word] [textX,textY]
// Env STRIP="t0,x,y,w,h" adds thin-strip.jpg: 12 frames every 2nd video frame over that crop,
// stored vs thin-removed, with the word behind the person, plus frame-to-frame change stats.
// Writes <outDir>/thin-<t>.jpg per time (rows: frame with removed coverage in red | matte before |
// matte after | big word composited behind the person, before | after) and thin-timing.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import type { MatteRef } from '../../core/types.js';
import { sampleSpan } from '../frames.js';
import { openMattes } from '../matte.js';
import { probeVideo } from '../probe.js';

const [outDir, refPath, clip, timesArg, thinArg, wordArg, posArg] = process.argv.slice(2);
mkdirSync(outDir!, { recursive: true });
const j = JSON.parse(readFileSync(refPath!, 'utf8')) as { mattes?: MatteRef } & MatteRef;
const ref: MatteRef = j.mattes ?? j;
const thin = thinArg && thinArg !== 'default' ? Number(thinArg) : 0.018;
const word = wordArg ?? 'looming.';
const [tx, ty] = (posArg ?? '0.08,0.36').split(',').map(Number) as [number, number];
const before = openMattes(ref, { thin: 0 });
const after = openMattes(ref, thinArg && thinArg !== 'default' ? { thin } : {}); // default = shipped
const W = before.width, H = before.height;
const video = await probeVideo(clip!);
const vstep = 1000 / (video.fps || 25);

async function frameAt(t: number): Promise<Uint8Array> {
  const from = Math.round(t / vstep) * vstep;
  for await (const f of sampleSpan(video, { fromMs: from, toMs: from + vstep, fps: video.fps, width: W, height: H })) return f.data;
  throw new Error(`no frame at ${t}`);
}
const letters = createCanvas(W, H);
const lctx = letters.getContext('2d');
lctx.fillStyle = '#fff';
lctx.font = `900 ${Math.round(H * 0.2)}px sans-serif`;
lctx.textBaseline = 'middle';
lctx.fillText(word, W * tx, H * ty);
const L = lctx.getImageData(0, 0, W, H).data;

for (const t of timesArg!.split(',').map(Number)) {
  const rgb = await frameAt(t);
  const mb = before.at(t), ma = after.at(t);
  if (!mb || !ma) {
    console.log(`t=${t}: outside the matte spans`);
    continue;
  }
  const panels: Uint8ClampedArray[] = [];
  const red = new Uint8ClampedArray(W * H * 4), pb = new Uint8ClampedArray(W * H * 4), pa = new Uint8ClampedArray(W * H * 4);
  const cb = new Uint8ClampedArray(W * H * 4), ca = new Uint8ClampedArray(W * H * 4);
  let removed = 0, kept = 0;
  for (let i = 0; i < W * H; i++) {
    const gone = (mb[i]! - ma[i]!) / 255;
    if (mb[i]! >= 128) (ma[i]! >= 128 ? kept++ : removed++);
    for (let c = 0; c < 3; c++) {
      const v = rgb[i * 3 + c]!;
      red[i * 4 + c] = c === 0 ? v * (1 - gone) + 255 * gone : v * (1 - gone);
      pb[i * 4 + c] = mb[i]!;
      pa[i * 4 + c] = ma[i]!;
      const lb = (L[i * 4 + 3]! / 255) * (1 - mb[i]! / 255);
      const la = (L[i * 4 + 3]! / 255) * (1 - ma[i]! / 255);
      cb[i * 4 + c] = v * (1 - lb) + 255 * lb;
      ca[i * 4 + c] = v * (1 - la) + 255 * la;
    }
    red[i * 4 + 3] = pb[i * 4 + 3] = pa[i * 4 + 3] = cb[i * 4 + 3] = ca[i * 4 + 3] = 255;
  }
  panels.push(red, pb, pa, cb, ca);
  const labels = ['removed coverage (red)', 'matte, stored', `matte, thin ${thin}`, 'word behind: stored', 'word behind: thin removed'];
  const cv = createCanvas(W * 3, H * 2);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, cv.width, cv.height);
  const pos: Array<[number, number]> = [[0, 0], [W, 0], [2 * W, 0], [0, H], [W, H]];
  panels.forEach((p, k) => {
    ctx.putImageData(new ImageData(p, W, H), pos[k]![0], pos[k]![1]);
    ctx.fillStyle = '#0f0';
    ctx.font = '18px sans-serif';
    ctx.fillText(labels[k]!, pos[k]![0] + 8, pos[k]![1] + 24);
  });
  ctx.fillStyle = '#0f0';
  ctx.font = '18px sans-serif';
  ctx.fillText(`t = ${t} ms, r = ${Math.round(thin * Math.min(W, H))} px at ${W}x${H}`, 2 * W + 12, H + 30);
  ctx.fillText(`person pixels kept ${kept}, removed ${removed} (${((100 * removed) / Math.max(1, kept + removed)).toFixed(1)} %)`, 2 * W + 12, H + 56);
  writeFileSync(join(outDir!, `thin-${t}.jpg`), await cv.encode('jpeg', 88));
  console.log(`t=${t}: removed ${removed} of ${kept + removed} person pixels`);
}

if (process.env.STRIP) {
  const [s0, cx, cy, cw, ch] = process.env.STRIP.split(',').map(Number) as [number, number, number, number, number];
  const x0 = Math.round(cx * W), y0 = Math.round(cy * H), w0 = Math.round(cw * W), h0 = Math.round(ch * H);
  const ts: number[] = [];
  for (let k = 0; k < 12; k++) ts.push(Math.round(Math.round(s0 / vstep) * vstep + k * 2 * vstep));
  const cv = createCanvas(12 * w0, 2 * (h0 + 22) + 18);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, cv.width, cv.height);
  const flick = { stored: 0, thin: 0 };
  let prev: { stored: Uint8Array; thin: Uint8Array } | null = null;
  for (let k = 0; k < ts.length; k++) {
    const t = ts[k]!;
    const rgb = await frameAt(t);
    const mats = { stored: before.at(t)!, thin: after.at(t)! };
    (['stored', 'thin'] as const).forEach((key, row) => {
      const m = mats[key];
      const img = new Uint8ClampedArray(w0 * h0 * 4);
      for (let y = 0; y < h0; y++) for (let x = 0; x < w0; x++) {
        const si = (y + y0) * W + x + x0, di = y * w0 + x;
        const cover = (L[si * 4 + 3]! / 255) * (1 - m[si]! / 255);
        for (let c = 0; c < 3; c++) img[di * 4 + c] = rgb[si * 3 + c]! * (1 - cover) + 255 * cover;
        img[di * 4 + 3] = 255;
      }
      const oy = row * (h0 + 22) + 22;
      ctx.putImageData(new ImageData(img, w0, h0), k * w0, oy);
      if (k === 0) {
        ctx.fillStyle = '#0f0';
        ctx.font = '14px sans-serif';
        ctx.fillText(key === 'stored' ? 'stored matte' : `thin removed (default)`, 4, oy - 6);
      }
      if (prev) {
        let sum = 0;
        for (let y = y0; y < y0 + h0; y++) for (let x = x0; x < x0 + w0; x++) sum += Math.abs(m[y * W + x]! - prev[key][y * W + x]!);
        flick[key] += sum / (w0 * h0) / (ts.length - 1);
      }
    });
    prev = mats;
    ctx.fillStyle = '#aaa';
    ctx.font = '11px sans-serif';
    ctx.fillText(`${t}`, k * w0 + 4, cv.height - 4);
  }
  writeFileSync(join(outDir!, 'thin-strip.jpg'), await cv.encode('jpeg', 88));
  const st = { crop: [cx, cy, cw, ch], times: ts, meanAbsFrameDelta: { stored: +flick.stored.toFixed(2), thin: +flick.thin.toFixed(2) } };
  writeFileSync(join(outDir!, 'thin-strip.json'), JSON.stringify(st, null, 2));
  console.log(JSON.stringify(st));
}

// Timing: sequential at() over 10 s at the video rate, thin on vs off (fresh sources: cold cache).
const t0 = Number(timesArg!.split(',')[0]);
function timeIt(o: { thin: number }) {
  const s = openMattes(ref, o);
  let n = 0, worst = 0;
  const start = performance.now();
  for (let t = t0; t < t0 + 10000; t += vstep) {
    const a = performance.now();
    if (s.at(t)) n++;
    worst = Math.max(worst, performance.now() - a);
  }
  const avg = (performance.now() - start) / Math.max(1, n);
  s.close();
  return { calls: n, avgMs: +avg.toFixed(2), worstMs: +worst.toFixed(2) };
}
timeIt({ thin }); // warm-up (JIT)
const timing = { matte: `${W}x${H}`, thin, off: timeIt({ thin: 0 }), on: timeIt({ thin }) };
writeFileSync(join(outDir!, 'thin-timing.json'), JSON.stringify(timing, null, 2));
console.log(JSON.stringify(timing));
before.close();
after.close();
