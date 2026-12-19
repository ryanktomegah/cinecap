// Proof script: contact sheets for the v2 looks (float, slam, ghost, underline, box) on the
// portrait and landscape fixtures, styled exactly like the presets (src/presets.ts).
//   pnpm tsx test/render/looks.ts [outDir]
// Row 1–2: the middle group across its life (ghost wait → entrances → hold → exit).
// Row 3–4: the key word's own entrance, frame by frame (where the curve and decoration show).
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { wordAppearMs } from '../../src/render/animate.js';
import { drawFrame } from '../../src/render/draw.js';
import { DEFAULT_STYLE, type StyleOptions, type VideoInfo } from '../../src/core/types.js';
import { PRESETS } from '../../src/presets.js';
import { buildTimeline, LANDSCAPE, PORTRAIT, SAMPLE_GROUPS } from './fixtures.js';
import { canvasMeasure, REPO, registerBundledFonts } from './canvas-env.js';

const outDir = process.argv[2] ?? join(process.cwd(), 'out', 'looks');
mkdirSync(outDir, { recursive: true });
await registerBundledFonts();
const { resolveFace } = await import('../../src/layout/fonts.js');
const resolveWeight = (f: string, w: number, i: boolean) => resolveFace(f, w, i).weight;
const measure = canvasMeasure();

function presetStyle(name: string, portrait: boolean, extra: Partial<StyleOptions> = {}): StyleOptions {
  const p = PRESETS[name]!;
  const layers = [p.style, portrait ? p.portrait : p.landscape, extra];
  let s: StyleOptions = { ...DEFAULT_STYLE };
  for (const l of layers) if (l) s = { ...s, ...l, shadow: { ...s.shadow, ...l.shadow }, typeScale: { ...s.typeScale, ...l.typeScale } };
  return s;
}

const looks: { name: string; preset: string; extra?: Partial<StyleOptions>; key?: string }[] = [
  { name: 'float', preset: 'float' },
  { name: 'slam', preset: 'headline', extra: { keyDecoration: 'none' } },
  { name: 'ghost-float', preset: 'minimal' },
  { name: 'underline', preset: 'stack' },
  { name: 'box', preset: 'glow' },
  // Descender check: a lower-case key with y/p/g tails, underlined (stroke must clear the tails).
  { name: 'underline-tails', preset: 'float', extra: { keyDecoration: 'underline' }, key: 'playing' },
];

async function background(v: VideoInfo, name: string): Promise<Image | null> {
  const src = join(REPO, v.path);
  if (!existsSync(src)) return null;
  const png = join(outDir, `.bg-${name}.png`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '2.5', '-i', src, '-frames:v', '1', png]);
  return loadImage(png);
}

for (const [shape, video] of [
  ['portrait', PORTRAIT],
  ['landscape', LANDSCAPE],
] as const) {
  const portrait = shape === 'portrait';
  const bg = await background(video, shape);
  const W = video.width;
  const H = video.height;
  // Portrait: block low and centred. Landscape: beside the face, like the reel.
  const centerX = portrait ? 0.5 : 0.7;
  const centerY = portrait ? 0.74 : 0.5;
  const crop = portrait
    ? { x: 0, y: Math.round(H * 0.56), w: W, h: Math.round(H * 0.36) }
    : { x: Math.round(W * 0.42), y: Math.round(H * 0.18), w: Math.round(W * 0.56), h: Math.round(H * 0.64) };
  const S = portrait ? 0.6 : 0.6;
  const cols = 4;
  const cellW = Math.round(crop.w * S);
  const cellH = Math.round(crop.h * S);
  const labelH = 22;

  for (const look of looks) {
    const style = presetStyle(look.preset, portrait, look.extra);
    const groups = look.key
      ? SAMPLE_GROUPS.map((g) => ({ ...g, words: g.words.map((w) => (w[1] === 'key' ? ([look.key!, ...w.slice(1)] as typeof w) : w)) }))
      : SAMPLE_GROUPS;
    const tl = buildTimeline(groups, { video, style, measure, family: style.font1, centerX, centerY, resolveWeight });
    const g = tl.groups[1]!;
    const key = g.words.find((w) => w.tier === 'key')!;
    const a = wordAppearMs(key, g);
    const row1 = [g.startMs + 40, g.startMs + 140, 2200, 2500, a + 60, 3200, g.endMs - 120, g.endMs - 50];
    const row2 = [0, 33, 67, 100, 133, 200, 300, 400].map((d) => a + d);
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
        sc.drawImage(frame, crop.x, crop.y, crop.w, crop.h, col * cellW, y0 + labelH, cellW, cellH);
        sc.fillStyle = '#ddd';
        sc.font = '600 13px Helvetica';
        const rel = r === 0 ? `t=${t}` : `key +${t - a}ms`;
        sc.fillText(`${look.name} (${look.preset}) ${rel}`, col * cellW + 6, y0 + 15);
      });
    });
    const file = join(outDir, `look-${shape}-${look.name}.png`);
    writeFileSync(file, sheet.toBuffer('image/png'));
    console.log(file);
  }
}
