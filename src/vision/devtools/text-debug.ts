// Dev tool: overlay the PP-OCR probability map (red) and merged text blocks (cyan) on sampled frames.
//   scripts/heavy.sh pnpm exec tsx src/vision/devtools/text-debug.ts <out.jpg> <clip> [everyMs]
import { writeFile } from 'node:fs/promises';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { sampleFrames } from '../frames.js';
import { probeVideo } from '../probe.js';
import { dbBoxes, TextDetector } from '../textdet.js';

const [out, clip, every] = process.argv.slice(2);
const info = await probeVideo(clip!);
const det = await TextDetector.create();
const tiles: Array<{ rgba: Uint8ClampedArray; w: number; h: number; blocks: Awaited<ReturnType<TextDetector['detect']>>; lines: ReturnType<typeof dbBoxes>; t: number }> = [];
for await (const f of sampleFrames(info, { intervalMs: Number(every ?? 4000) })) {
  const { prob, W } = await det.probMap(f.data, f.width, f.height);
  const rgba = new Uint8ClampedArray(f.width * f.height * 4);
  for (let y = 0; y < f.height; y++) for (let x = 0; x < f.width; x++) {
    const i = y * f.width + x; const p = prob[y * W + x]!;
    rgba[i * 4] = Math.min(255, f.data[i * 3]! * (1 - p * 0.6) + 255 * p * 0.6);
    rgba[i * 4 + 1] = f.data[i * 3 + 1]! * (1 - p * 0.6);
    rgba[i * 4 + 2] = f.data[i * 3 + 2]! * (1 - p * 0.6);
    rgba[i * 4 + 3] = 255;
  }
  tiles.push({ rgba, w: f.width, h: f.height, blocks: await det.detect(f.data, f.width, f.height), lines: dbBoxes(prob, W, f.width, f.height), t: f.tMs });
}
const tw = tiles[0]!.w, th = tiles[0]!.h, n = Math.min(tiles.length, 6);
const cv = createCanvas(n * tw, th); const ctx = cv.getContext('2d');
for (let k = 0; k < n; k++) {
  const tl = tiles[Math.floor((k * tiles.length) / n)]!; const ox = k * tw;
  ctx.putImageData(new ImageData(tl.rgba, tw, th), ox, 0);
  ctx.lineWidth = 1; ctx.strokeStyle = '#ffff00';
  for (const l of tl.lines) ctx.strokeRect(ox + l.x0, l.y0, l.x1 - l.x0, l.y1 - l.y0);
  ctx.lineWidth = 3; ctx.strokeStyle = '#00e5ff';
  for (const b of tl.blocks) ctx.strokeRect(ox + b.x * tw, b.y * th, b.w * tw, b.h * th);
  ctx.fillStyle = '#fff'; ctx.font = '14px sans-serif'; ctx.fillText(`t=${tl.t}`, ox + 4, th - 6);
}
await writeFile(out!, await cv.encode('jpeg', 85));
console.log(tiles.map((t) => `${t.t}: ${t.blocks.map((b) => `[${b.x.toFixed(2)},${b.y.toFixed(2)} ${b.w.toFixed(2)}x${b.h.toFixed(2)} s${b.score.toFixed(2)}]`).join(' ')}`).join('\n'));
