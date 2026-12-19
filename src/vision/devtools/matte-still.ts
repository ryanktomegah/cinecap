// Dev tool: one full-frame matte composite — video | big white letters behind the person | matte.
// Uses (or fills) the matte cache, so run it after matte-proof with the same cache dir to avoid
// recomputing.
//   scripts/heavy.sh pnpm exec tsx src/vision/devtools/matte-still.ts <outDir> <clip> <fromMs> <toMs> <tMs> <textY> <word> [name] [cacheDir]
// textY: normalised baseline-centre height of the word.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { sampleSpan } from '../frames.js';
import { computeMattes, openMattes } from '../matte.js';
import { probeVideo } from '../probe.js';

const [outDir, clip, fromS, toS, tS, yS, word, nameArg, cacheArg] = process.argv.slice(2);
mkdirSync(outDir!, { recursive: true });
const video = await probeVideo(clip!);
const vstep = 1000 / (video.fps || 30);
const from = Math.round(Number(fromS) / vstep) * vstep;
const ref = await computeMattes(clip!, [{ fromMs: from, toMs: Number(toS) }], { cacheDir: cacheArg ?? join(outDir!, '.mattes') });
const src = openMattes(ref);
const W = src.width, H = src.height;
// The frame nearest to tMs, through the same sampler the matte used.
const want = Number(tS);
let rgb: Uint8Array | null = null;
let at = want;
for await (const f of sampleSpan(video, { fromMs: Math.round(want / vstep) * vstep, toMs: want + vstep, fps: ref.fps, width: W, height: H })) {
  rgb = f.data;
  at = f.tMs;
  break;
}
if (!rgb) throw new Error('no frame');
const m = src.at(at)!;
const letters = createCanvas(W, H);
const lctx = letters.getContext('2d');
lctx.fillStyle = '#fff';
lctx.font = `900 ${Math.round(W * 0.24)}px sans-serif`;
lctx.textAlign = 'center';
lctx.textBaseline = 'middle';
lctx.fillText(word ?? 'death.', W / 2, H * Number(yS));
const L = lctx.getImageData(0, 0, W, H).data;
const comp = new Uint8ClampedArray(W * H * 4), plain = new Uint8ClampedArray(W * H * 4), mat = new Uint8ClampedArray(W * H * 4);
for (let i = 0; i < W * H; i++) {
  const cover = (L[i * 4 + 3]! / 255) * (1 - m[i]! / 255);
  for (let c = 0; c < 3; c++) {
    plain[i * 4 + c] = rgb[i * 3 + c]!;
    comp[i * 4 + c] = rgb[i * 3 + c]! * (1 - cover) + 255 * cover;
    mat[i * 4 + c] = m[i]!;
  }
  plain[i * 4 + 3] = comp[i * 4 + 3] = mat[i * 4 + 3] = 255;
}
const cv = createCanvas(W * 3, H);
const ctx = cv.getContext('2d');
ctx.putImageData(new ImageData(plain, W, H), 0, 0);
ctx.putImageData(new ImageData(comp, W, H), W, 0);
ctx.putImageData(new ImageData(mat, W, H), 2 * W, 0);
ctx.fillStyle = '#0f0';
ctx.font = '16px sans-serif';
ctx.fillText(`${clip} @ ${at} ms, matte ${W}x${H} @ ${ref.fps.toFixed(2)} fps`, 8, 20);
writeFileSync(join(outDir!, `${nameArg ?? 'still'}.jpg`), await cv.encode('jpeg', 90));
src.close();
