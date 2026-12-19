// Proof script: PNG contact sheets per animation style.
//   pnpm tsx test/render/strips.ts [outDir]
// Row 1: one group across its life (entrance of each word → hold → exit).
// Row 2: the key word's entrance at 30 fps-ish spacing (where curve quality shows).
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANIMATION_STYLES, wordAppearMs } from '../../src/render/animate.js';
import { drawFrame } from '../../src/render/draw.js';
import type { AnimationStyle, StyleOptions } from '../../src/core/types.js';
import { PORTRAIT, sampleTimeline } from './fixtures.js';
import { canvasMeasure, REPO, registerTestFonts } from './canvas-env.js';

const outDir = process.argv[2] ?? join(process.cwd(), 'out', 'strips');
mkdirSync(outDir, { recursive: true });
const family = registerTestFonts();
const measure = canvasMeasure();

async function background(): Promise<Image | null> {
  const src = join(REPO, PORTRAIT.path);
  if (!existsSync(src)) return null;
  const png = join(outDir, '.bg.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '2.5', '-i', src, '-frames:v', '1', png]);
  return loadImage(png);
}

const bg = await background();
const W = PORTRAIT.width;
const H = PORTRAIT.height;
const crop = { y: Math.round(H * 0.64), h: Math.round(H * 0.28) };
const S = 0.6; // thumbnail scale (4 columns x 4 rows)
const cols = 4;
const cellW = Math.round(W * S);
const cellH = Math.round(crop.h * S);
const labelH = 22;

const variants: { name: string; animation: AnimationStyle; style?: Partial<StyleOptions> }[] = [
  ...ANIMATION_STYLES.map((a) => ({ name: a, animation: a })),
  { name: 'pop-textbg', animation: 'pop', style: { textBg: { enabled: true, color: '#000000', opacity: 0.55, radius: 14 }, shadow: { enabled: false, color: '#000', blur: 0, opacity: 0 } } },
  { name: 'slide-stroke', animation: 'slide', style: { stroke: { enabled: true, color: '#000000', width: 3 } } },
];

for (const v of variants) {
  const tl = sampleTimeline(PORTRAIT, v.animation, { measure, family, style: v.style });
  const g = tl.groups[1]!;
  const key = g.words.find((w) => w.tier === 'key')!;
  const a = wordAppearMs(key, g);
  const row1 = [g.startMs - 20, g.startMs + 60, g.startMs + 160, 2440, 2800, 3000, g.endMs - 90, g.endMs - 35];
  const row2 = [0, 33, 67, 100, 133, 200, 300, 450].map((d) => a + d);
  const sheet = createCanvas(cellW * cols, (cellH + labelH) * 4 + 8);
  const sc = sheet.getContext('2d');
  sc.fillStyle = '#111';
  sc.fillRect(0, 0, sheet.width, sheet.height);
  const frame = createCanvas(W, H);
  const fc = frame.getContext('2d');
  [row1, row2].forEach((row, r) => {
    row.forEach((t, k) => {
      fc.clearRect(0, 0, W, H);
      if (bg) fc.drawImage(bg, 0, 0, W, H);
      else {
        fc.fillStyle = '#3a4250';
        fc.fillRect(0, 0, W, H);
      }
      drawFrame(fc, tl, t, { createLayer: (w, h) => createCanvas(w, h) });
      const rowIdx = r * 2 + Math.floor(k / cols);
      const col = k % cols;
      const y0 = rowIdx * (cellH + labelH) + (r ? 8 : 0);
      sc.drawImage(frame, 0, crop.y, W, crop.h, col * cellW, y0 + labelH, cellW, cellH);
      sc.fillStyle = '#ddd';
      sc.font = '600 13px Helvetica';
      const rel = r === 0 ? `t=${t}` : `+${t - a}ms`;
      sc.fillText(`${v.name}  ${rel}`, col * cellW + 6, y0 + 15);
    });
  });
  const file = join(outDir, `strip-${v.name}.png`);
  writeFileSync(file, sheet.toBuffer('image/png'));
  console.log(file);
}
