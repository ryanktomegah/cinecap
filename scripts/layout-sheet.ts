// Layout contact sheets: lays out realistic sample captions (EN + FR) for a 1080×1920 portrait
// and a 1920×1080 landscape frame and renders them as PNG grids for visual review.
//
//   pnpm exec tsx scripts/layout-sheet.ts [outDir]
//
//   pnpm exec tsx scripts/layout-sheet.ts [outDir] --looks
//
// --looks: the five reel looks (glow, stack, minimal, float, headline) with the reel's phrases,
// drawn by the real renderer (drawFrame) once every word has settled, in two sets:
//   looks-briefed-<orientation>.png      the preset values as briefed
//   looks-calibrated-<orientation>.png   the values measured from the reel (docs/layout.md)
//
// --depth: text behind the speaker. The real presets (src/presets.ts) and vision's own region
// choice (chooseRegions) around a mock speaker drawn from layout's silhouette estimate; each scene
// with depth 'off' and 'auto'. The renderer's depth pass is emulated: a "behind" word is cut by the
// silhouette unless more than depthMaxCover of its ink would be hidden (then it stays in front).
//   depth-landscape.png, depth-portrait.png
//
// Otherwise writes, per variant (montserrat | playfair | anton-caps):
//   <variant>-portrait-frames.png    whole frames, to judge size and placement
//   <variant>-portrait-detail.png    crops around the captions, to judge typography
//   <variant>-landscape-frames.png / <variant>-landscape-detail.png
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import { DEFAULT_STYLE, type CaptionGroup, type LaidOutGroup, type Region, type SceneAnalysis, type StyleOptions, type Tier, type Timeline } from '../src/core/types.js';
import { cssFont, defaultRegion, layoutGroups, registerFonts } from '../src/layout/index.js';

// ── Samples: "word:tier" with m = minor, n = normal, k = key ──
const TIERS: Record<string, Tier> = { m: 'minor', n: 'normal', k: 'key' };

/** "a:m large:k language:n model:k" → CaptionGroup (words 300 ms apart; "_" = a space inside a word). */
function group(id: number, spec: string): CaptionGroup {
  const words = spec.trim().split(/\s+/).map((part, i) => {
    const m = /^(.*):([mnk])$/.exec(part);
    if (!m) throw new Error(`bad sample word: ${part}`);
    const text = m[1]!.replace(/_/g, ' ');
    return { text, tier: TIERS[m[2]!]!, startMs: i * 300, endMs: i * 300 + 260, confidence: null };
  });
  return { id, startMs: 0, endMs: words.length * 300 + 400, words };
}

const SAMPLES_EN = [
  'a:m large:k language:n model:k',
  'maybe:n not:k',
  'until:m late:k',
  'maybe:n not:k until:m late:k',
  'But:m just,:n you:m know,:k',
  'this:m arc:k to:m life:k',
  'the:m whole:n point:k',
  'every:n single:n day:k',
  'we:m changed:n everything.:k',
  'and:m that’s:n why:k',
  'It:m was:m incredible.:k',
  'language:k model:k',
];

const SAMPLES_FR = [
  '11_500:k F:k par:m mois:n',
  'les:m laveuses:n professionnelles:k',
  "C'est:m vraiment:n trop:n cher:k !:k",
  'Pourquoi:n pas?:k',
  '«:m Ta:m laveuse:k »:k',
  'deux:k fois:n par:m mois:n',
];

const outDir = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? '.cache/layout-sheet';
const LOOKS_MODE = process.argv.includes('--looks');
const DEPTH_MODE = process.argv.includes('--depth');
mkdirSync(outDir, { recursive: true });
registerFonts();

const ACCENT = '#F5C542';

function scene(width: number, height: number): SceneAnalysis {
  return {
    video: { path: 'sample.mp4', width, height, fps: 30, durationMs: 10_000, hasAudio: true },
    faces: [],
    cuts: [],
    palette: [],
    baseColor: '#FFFFFF',
    accentColor: ACCENT,
  };
}

function background(ctx: SKRSContext2D, w: number, h: number, seed: number): void {
  // Mid-grey footage stand-in: a soft diagonal gradient plus a darker "subject" blob.
  const tones = [
    ['#5a6068', '#2e3238'],
    ['#6b5f55', '#2f2a26'],
    ['#4f5d63', '#22292c'],
  ][seed % 3]!;
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, tones[0]!);
  g.addColorStop(1, tones[1]!);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const r = ctx.createRadialGradient(w * 0.5, h * 0.36, 0, w * 0.5, h * 0.36, Math.min(w, h) * 0.42);
  r.addColorStop(0, 'rgba(210,190,170,0.35)');
  r.addColorStop(1, 'rgba(210,190,170,0)');
  ctx.fillStyle = r;
  ctx.fillRect(0, 0, w, h);
}

function drawRegion(ctx: SKRSContext2D, region: Region, w: number, h: number): void {
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.setLineDash([10, 8]);
  ctx.lineWidth = 2;
  ctx.strokeRect(region.x * w, region.y * h, region.w * w, region.h * h);
  ctx.restore();
}

function drawGroup(ctx: SKRSContext2D, g: LaidOutGroup, style: StyleOptions): void {
  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const w of g.words) {
    ctx.font = cssFont(w);
    ctx.shadowColor = `rgba(0,0,0,${style.shadow.opacity})`;
    ctx.shadowBlur = style.shadow.blur;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = w.color;
    ctx.fillText(w.text, w.x, w.y);
  }
  ctx.restore();
}

function label(ctx: SKRSContext2D, text: string, x: number, y: number, size: number): void {
  ctx.save();
  ctx.font = `500 ${size}px "Inter"`;
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.fillText(text, x, y);
  ctx.restore();
}

interface Variant {
  name: string;
  style: StyleOptions;
}

const VARIANTS: Variant[] = [
  { name: 'montserrat', style: { ...DEFAULT_STYLE } },
  { name: 'playfair', style: { ...DEFAULT_STYLE, font2: 'Playfair Display' } },
  { name: 'anton-caps', style: { ...DEFAULT_STYLE, font1: 'Anton', uppercase: true } },
];

function layoutAll(width: number, height: number, style: StyleOptions): { tl: Timeline; specs: string[] } {
  const sc = scene(width, height);
  const specs = [...SAMPLES_EN, ...SAMPLES_FR];
  const base = defaultRegion(sc.video);
  // A couple of off-centre regions (beside a face) to check alignment handling.
  const side: Region[] = [
    { x: 0.05, y: 0.12, w: 0.5, h: 0.22, align: 'left', vAlign: 'top' },
    { x: 0.45, y: 0.12, w: 0.5, h: 0.22, align: 'right', vAlign: 'top' },
  ];
  const regions = specs.map((_, i) => (i === 3 ? side[0]! : i === 7 ? side[1]! : base));
  const en = layoutGroups(SAMPLES_EN.map((s, i) => group(i, s)), regions.slice(0, SAMPLES_EN.length), sc, style, { language: 'en' });
  const fr = layoutGroups(SAMPLES_FR.map((s, i) => group(100 + i, s)), regions.slice(SAMPLES_EN.length), sc, style, { language: 'fr' });
  return { tl: { ...en, groups: [...en.groups, ...fr.groups] }, specs };
}

function framesSheet(width: number, height: number, v: Variant, file: string): void {
  const { tl, specs } = layoutAll(width, height, v.style);
  const cols = width < height ? 6 : 4;
  const scale = width < height ? 0.28 : 0.26;
  const cw = Math.round(width * scale);
  const ch = Math.round(height * scale);
  const pad = 14;
  const lab = 22;
  const rows = Math.ceil(tl.groups.length / cols);
  const canvas = createCanvas(cols * (cw + pad) + pad, rows * (ch + pad + lab) + pad);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  tl.groups.forEach((g, i) => {
    const x = pad + (i % cols) * (cw + pad);
    const y = pad + Math.floor(i / cols) * (ch + pad + lab);
    label(ctx, specs[i]!.replace(/:[mnk]/g, (m) => ({ ':m': '·', ':n': '', ':k': '*' })[m]!).replace(/_/g, ' '), x, y + 15, 14);
    ctx.save();
    ctx.translate(x, y + lab);
    ctx.beginPath();
    ctx.rect(0, 0, cw, ch);
    ctx.clip();
    ctx.scale(scale, scale);
    background(ctx, width, height, i);
    drawRegion(ctx, g.region, width, height);
    drawGroup(ctx, g, v.style);
    ctx.restore();
  });
  writeFileSync(file, canvas.toBuffer('image/png'));
}

function detailSheet(width: number, height: number, v: Variant, file: string): void {
  const { tl, specs } = layoutAll(width, height, v.style);
  const cols = 3;
  const scale = 0.6;
  const cropW = width < height ? 1000 : 1500;
  const cropH = 330;
  const cw = Math.round(cropW * scale);
  const ch = Math.round(cropH * scale);
  const pad = 12;
  const lab = 20;
  const rows = Math.ceil(tl.groups.length / cols);
  const canvas = createCanvas(cols * (cw + pad) + pad, rows * (ch + pad + lab) + pad);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  tl.groups.forEach((g, i) => {
    const x = pad + (i % cols) * (cw + pad);
    const y = pad + Math.floor(i / cols) * (ch + pad + lab);
    label(ctx, `${g.words.length}w · ${g.words.map((w) => `${w.fontWeight}${w.fontStyle === 'italic' ? 'i' : ''}/${Math.round(w.fontSizePx)}`).join(' ')}`, x, y + 14, 13);
    // Crop centred on the caption block.
    const cx = g.bbox.x + g.bbox.w / 2 - cropW / 2;
    const cy = g.bbox.y + g.bbox.h / 2 - cropH / 2;
    ctx.save();
    ctx.translate(x, y + lab);
    ctx.beginPath();
    ctx.rect(0, 0, cw, ch);
    ctx.clip();
    ctx.scale(scale, scale);
    ctx.translate(-cx, -cy);
    background(ctx, width, height, i);
    ctx.strokeStyle = 'rgba(120,200,255,0.25)';
    ctx.lineWidth = 1;
    ctx.strokeRect(g.bbox.x, g.bbox.y, g.bbox.w, g.bbox.h);
    drawGroup(ctx, g, v.style);
    ctx.restore();
    void specs;
  });
  writeFileSync(file, canvas.toBuffer('image/png'));
}

for (const v of LOOKS_MODE || DEPTH_MODE ? [] : VARIANTS) {
  for (const [w, h, o] of [
    [1080, 1920, 'portrait'],
    [1920, 1080, 'landscape'],
  ] as const) {
    framesSheet(w, h, v, join(outDir, `${v.name}-${o}-frames.png`));
    detailSheet(w, h, v, join(outDir, `${v.name}-${o}-detail.png`));
  }
}
if (!LOOKS_MODE && !DEPTH_MODE) console.log(`contact sheets written to ${outDir}`);

// ───────────────────────────── Reel looks ─────────────────────────────

type Orientation = 'portrait' | 'landscape';
interface Look {
  name: string;
  phrases: string[];
  style: Partial<StyleOptions>;
  baseSize: Record<Orientation, number>;
}

const ts = (minor: [number, number], normal: [number, number], key: [number, number]): StyleOptions['typeScale'] => ({
  minor: { size: minor[0], weight: minor[1] },
  normal: { size: normal[0], weight: normal[1] },
  key: { size: key[0], weight: key[1] },
});

const REEL_PHRASES = {
  glow: ['You:m never:n control:n anything.:k'],
  stack: ['So:m it:m looks:n like:m WORK:k to:m them,:n', 'but:m to:m you:m it:m feels:n like:m PLAY.:k'],
  minimal: ['When:m did:m you:m know:n you:m were:m good?:k'],
  float: ['Success:n or:m death.:k', 'There’s:n no:m option.:n'],
  headline: ['Our:m dystopia:k is:m the:m result:n of:m', 'humans:k telling:n AI:n to:m turn:n against:k'],
};

/** The five looks as briefed by the integrator (src/presets.ts at 69a9c2c). */
function briefedLooks(): Look[] {
  return [
    { name: 'glow', phrases: REEL_PHRASES.glow, baseSize: { portrait: 0.045, landscape: 0.024 }, style: { font2: 'Instrument Serif', typeScale: ts([1, 600], [1, 600], [1.2, 400]), keyDecoration: 'box', lineAlign: 'center' } },
    { name: 'stack', phrases: REEL_PHRASES.stack, baseSize: { portrait: 0.05, landscape: 0.026 }, style: { typeScale: ts([0.8, 700], [0.8, 700], [2.6, 900]), keyUppercase: true, keyOwnLine: true, keyDecoration: 'underline', lineAlign: 'center' } },
    { name: 'minimal', phrases: REEL_PHRASES.minimal, baseSize: { portrait: 0.042, landscape: 0.022 }, style: { typeScale: ts([1, 400], [1, 400], [1, 700]), lineAlign: 'center' } },
    { name: 'float', phrases: REEL_PHRASES.float, baseSize: { portrait: 0.045, landscape: 0.024 }, style: { typeScale: ts([1, 400], [1, 400], [2.4, 700]), keyOwnLine: true, lineAlign: 'auto' } },
    { name: 'headline', phrases: REEL_PHRASES.headline, baseSize: { portrait: 0.055, landscape: 0.03 }, style: { font2: 'Instrument Serif', typeScale: ts([1, 700], [1, 700], [2.1, 800]), keyDecoration: 'mixed', lineAlign: 'auto' } },
  ];
}

/**
 * Values measured from the reel (font size backed out of ink widths, see docs/layout.md):
 * the briefed baseSize numbers match the reel's cap height, not its font size (× ≈ 1.4).
 */
function calibratedLooks(): Look[] {
  const b = briefedLooks();
  const set = (name: string, baseSize: Record<Orientation, number>, typeScale?: StyleOptions['typeScale']): void => {
    const l = b.find((x) => x.name === name)!;
    l.baseSize = baseSize;
    if (typeScale) l.style = { ...l.style, typeScale };
  };
  set('glow', { portrait: 0.064, landscape: 0.034 }, ts([1, 600], [1, 600], [1.6, 400]));
  b.find((x) => x.name === 'glow')!.style.lineHeight = 1.13;
  b.find((x) => x.name === 'minimal')!.style.lineHeight = 1.02;
  set('stack', { portrait: 0.086, landscape: 0.045 }, ts([0.8, 700], [0.8, 700], [3.0, 900]));
  set('minimal', { portrait: 0.062, landscape: 0.033 });
  set('float', { portrait: 0.066, landscape: 0.036 }, ts([1, 400], [1, 400], [2.6, 700]));
  set('headline', { portrait: 0.075, landscape: 0.041 }, ts([1, 700], [1, 700], [1.9, 800]));
  return b;
}

/** Regions from the reel: portrait captions centre on the chest (≈ 0.68 H); landscape looks sit
 *  beside the face, left edge at 0.65 W, between 0.22 and 0.72 H; headline blocks hang from eye
 *  level (top ≈ 0.23 H), float blocks are centred. */
function lookRegion(look: Look, o: Orientation): Region {
  if (o === 'portrait') return { x: 0.06, y: 0.54, w: 0.88, h: 0.3, align: 'center', vAlign: 'middle' };
  if (look.name === 'headline') return { x: 0.65, y: 0.22, w: 0.31, h: 0.56, align: 'left', vAlign: 'top' };
  if (look.name === 'float') return { x: 0.65, y: 0.22, w: 0.31, h: 0.5, align: 'left', vAlign: 'middle' };
  return { x: 0.12, y: 0.66, w: 0.76, h: 0.26, align: 'center', vAlign: 'middle' };
}

/** A grey stand-in for the speaker, so placement beside / under the face can be judged. */
function speaker(ctx: SKRSContext2D, w: number, h: number, o: Orientation): void {
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, '#3a3d42');
  g.addColorStop(1, '#16171a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const cx = o === 'portrait' ? 0.5 * w : 0.4 * w;
  const cy = o === 'portrait' ? 0.3 * h : 0.4 * h;
  const r = o === 'portrait' ? 0.17 * w : 0.1 * w;
  ctx.fillStyle = '#5a5650';
  ctx.beginPath();
  ctx.ellipse(cx, cy, r * 0.8, r, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#24262b';
  ctx.beginPath();
  ctx.ellipse(cx, cy + r * 3.1, r * 2.4, r * 1.9, 0, 0, Math.PI * 2);
  ctx.fill();
}

async function looksSheets(): Promise<void> {
  const { drawFrame } = await import('../src/render/index.js');
  mkdirSync(outDir, { recursive: true });
  for (const [set, looks] of [
    ['briefed', briefedLooks()],
    ['calibrated', calibratedLooks()],
  ] as const) {
    for (const [W, H, o] of [
      [1080, 1920, 'portrait'],
      [1920, 1080, 'landscape'],
    ] as const) {
      const scale = o === 'portrait' ? 0.3 : 0.3;
      const cw = W * scale;
      const ch = H * scale;
      const cols = 2;
      const lab = 22;
      const pad = 14;
      const canvas = createCanvas(pad + cols * (cw + pad), pad + looks.length * (ch + lab + pad));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#101010';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      looks.forEach((look, row) => {
        const style: StyleOptions = {
          ...DEFAULT_STYLE,
          font1: 'Inter',
          font2: null,
          accentKeyWords: false,
          colorOverride: '#FFFFFF',
          shadow: { enabled: true, color: '#000000', blur: 18, opacity: 0.35 },
          animation: 'fade',
          ...look.style,
          baseSize: look.baseSize[o],
        };
        look.phrases.forEach((spec, col) => {
          const g = group(row * 10 + col, spec);
          g.endMs = g.words.length * 300 + 4000;
          const tl = layoutGroups([g], [lookRegion(look, o)], scene(W, H), style, { language: 'en' });
          const x = pad + col * (cw + pad);
          const y = pad + row * (ch + lab + pad);
          ctx.fillStyle = '#bbbbbb';
          ctx.font = '600 14px "Inter"';
          ctx.fillText(`${look.name} · ${set} · base ${look.baseSize[o]} · key ×${style.typeScale?.key?.size ?? '-'}`, x, y + 15);
          ctx.save();
          ctx.translate(x, y + lab);
          ctx.beginPath();
          ctx.rect(0, 0, cw, ch);
          ctx.clip();
          ctx.scale(scale, scale);
          speaker(ctx, W, H, o);
          drawFrame(ctx, tl, g.words.length * 300 + 1500);
          ctx.restore();
        });
      });
      const file = join(outDir, `looks-${set}-${o}.png`);
      writeFileSync(file, canvas.toBuffer('image/png'));
    }
  }
  console.log(`look sheets written to ${outDir}`);
}

if (LOOKS_MODE) await looksSheets();

// ───────────────────────────── Depth (text behind the speaker) ─────────────────────────────

interface DepthScene {
  label: string;
  preset: 'float' | 'headline' | 'stack';
  W: number;
  H: number;
  face: { x: number; y: number; w: number; h: number };
  spec: string;
}

const DEPTH_SCENES: DepthScene[] = [
  // 16:9, speaker left of centre as in the reel; vision puts the block beside the face.
  { label: 'float · beside', preset: 'float', W: 1920, H: 1080, face: { x: 0.36, y: 0.24, w: 0.12, h: 0.24 }, spec: 'Success:n or:m death.:k' },
  { label: 'headline · beside', preset: 'headline', W: 1920, H: 1080, face: { x: 0.36, y: 0.2, w: 0.12, h: 0.24 }, spec: 'humans:k telling:n AI:n to:m turn:n against:k' },
  { label: 'headline · beside', preset: 'headline', W: 1920, H: 1080, face: { x: 0.36, y: 0.2, w: 0.12, h: 0.24 }, spec: 'Our:m dystopia:k is:m the:m result:n of:m' },
  // 9:16, speaker low in the frame: vision puts the block above the head (magazine cover).
  { label: 'stack · above head', preset: 'stack', W: 1080, H: 1920, face: { x: 0.33, y: 0.6, w: 0.34, h: 0.19 }, spec: 'but:m to:m you:m it:m feels:n like:m play.:k' },
  { label: 'float · above head', preset: 'float', W: 1080, H: 1920, face: { x: 0.33, y: 0.6, w: 0.34, h: 0.19 }, spec: 'Success:n or:m death.:k' },
];

async function depthSheets(): Promise<void> {
  const { drawFrame } = await import('../src/render/index.js');
  const { chooseRegions } = await import('../src/vision/regions.js');
  const { PRESETS } = await import('../src/presets.js');
  const { mergeGroupStyle, silhouette } = await import('../src/layout/index.js');
  mkdirSync(outDir, { recursive: true });
  for (const o of ['landscape', 'portrait'] as const) {
    const scenes = DEPTH_SCENES.filter((d) => (d.W > d.H) === (o === 'landscape'));
    const scale = o === 'landscape' ? 0.42 : 0.3;
    const [W0, H0] = o === 'landscape' ? [1920, 1080] : [1080, 1920];
    const cw = W0 * scale;
    const ch = H0 * scale;
    const lab = 22;
    const pad = 14;
    const canvas = createCanvas(pad + 2 * (cw + pad), pad + scenes.length * (ch + lab + pad));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    scenes.forEach((d, row) => {
      const g = group(row, d.spec);
      g.endMs = g.words.length * 300 + 4000;
      const sc = scene(d.W, d.H);
      sc.faces = [0, 1000, 2000, 3000].map((tMs) => ({ tMs, faces: [{ ...d.face, score: 0.95 }] }));
      const preset = PRESETS[d.preset]!;
      const base = mergeGroupStyle(mergeGroupStyle(DEFAULT_STYLE, preset.style), o === 'portrait' ? preset.portrait : preset.landscape);
      const region = chooseRegions([g], sc, 'auto')[0]!;
      const facePx = { x: d.face.x * d.W, y: d.face.y * d.H, w: d.face.w * d.W, h: d.face.h * d.H };
      const person = silhouette(facePx);
      (['off', 'auto'] as const).forEach((depth, col) => {
        const style: StyleOptions = { ...base, depth };
        const tl = layoutGroups([g], [region], sc, style, { language: 'en' });
        const x = pad + col * (cw + pad);
        const y = pad + row * (ch + lab + pad);
        // Background, then the mock speaker from layout's own silhouette estimate.
        const frame = createCanvas(d.W, d.H);
        const f = frame.getContext('2d');
        const bg = f.createLinearGradient(0, 0, d.W, d.H);
        bg.addColorStop(0, '#4a4d55');
        bg.addColorStop(1, '#1c1d21');
        f.fillStyle = bg;
        f.fillRect(0, 0, d.W, d.H);
        f.fillStyle = '#0d0d10';
        f.beginPath();
        f.moveTo(person.cx, person.headTop);
        for (let yy = person.headTop; yy <= d.H; yy += 4) f.lineTo(person.cx + person.halfWidth(yy), yy);
        for (let yy = d.H; yy >= person.headTop; yy -= 4) f.lineTo(person.cx - person.halfWidth(yy), yy);
        f.closePath();
        f.fill();
        f.fillStyle = '#6a625a';
        f.beginPath();
        f.ellipse(facePx.x + facePx.w / 2, facePx.y + facePx.h / 2, facePx.w / 2, facePx.h / 2, 0, 0, Math.PI * 2);
        f.fill();
        f.strokeStyle = 'rgba(255,90,90,0.8)';
        f.lineWidth = 3;
        f.strokeRect(facePx.x, facePx.y, facePx.w, facePx.h);
        // Captions on their own layer; emulate the renderer's depth pass on it.
        const layer = createCanvas(d.W, d.H);
        const L = layer.getContext('2d');
        drawFrame(L, tl, g.words.length * 300 + 1500);
        const notes: string[] = [];
        for (const w of tl.groups[0]!.words) {
          if (w.depth !== 'behind') continue;
          const rx = Math.max(0, Math.floor(w.x - 0.1 * w.fontSizePx));
          const ry = Math.max(0, Math.floor(w.y - w.ascent - 0.1 * w.fontSizePx));
          const rw = Math.min(d.W - rx, Math.ceil(w.width + 0.2 * w.fontSizePx));
          const rh = Math.min(d.H - ry, Math.ceil(w.ascent + w.descent + 0.2 * w.fontSizePx));
          const img = L.getImageData(rx, ry, rw, rh);
          let ink = 0;
          let hidden = 0;
          const inside = (px: number, py: number) => py >= person.headTop && Math.abs(px - person.cx) <= person.halfWidth(py);
          for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) {
            const a = img.data[(j * rw + i) * 4 + 3]!;
            if (a < 128) continue;
            ink += 1;
            if (inside(rx + i, ry + j)) hidden += 1;
          }
          const share = ink > 0 ? hidden / ink : 0;
          const max = style.depthMaxCover ?? 0.25;
          if (share > 0 && share <= max) {
            for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) if (inside(rx + i, ry + j)) img.data[(j * rw + i) * 4 + 3] = 0;
            L.putImageData(img, rx, ry);
            notes.push(`${w.text} behind ${(share * 100).toFixed(0)} %`);
          } else notes.push(`${w.text} ${share > max ? `front (guard: ${(share * 100).toFixed(0)} %)` : 'clear'}`);
        }
        f.drawImage(layer, 0, 0);
        ctx.fillStyle = '#bbbbbb';
        ctx.font = '600 14px "Inter"';
        ctx.fillText(`${d.label} · depth ${depth}${notes.length ? ' · ' + notes.join(', ') : ''}`, x, y + 15);
        ctx.drawImage(frame, x, y + lab, cw, ch);
      });
    });
    writeFileSync(join(outDir, `depth-${o}.png`), canvas.toBuffer('image/png'));
  }
  console.log(`depth sheets written to ${outDir}`);
}

if (DEPTH_MODE) await depthSheets();
