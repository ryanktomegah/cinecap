// OWNER: Typography team. Font measurement through @napi-rs/canvas.
// Everything is measured once at a 1000 px reference size and scaled linearly: canvas ink bounds
// are rounded to whole pixels at real sizes (40 vs 41 px at 54 px), widths are linear in size,
// and a single reference makes shrink-to-fit closed-form and the output deterministic.
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import { cssFont, type ResolvedFace } from './fonts.js';

const REF = 1000;
let ctx: SKRSContext2D | null = null;
const cache = new Map<string, TextMetricsEm>();

function context(): SKRSContext2D {
  if (!ctx) ctx = createCanvas(4, 4).getContext('2d');
  return ctx;
}

/** Metrics in em (multiply by the font size in px). */
export interface TextMetricsEm {
  width: number;
  inkAscent: number;
  inkDescent: number;
  /** Ink left / right edges from the pen origin (left: + = ink starts right of the origin). */
  inkLeft: number;
  inkRight: number;
}

export function measureEm(face: ResolvedFace, text: string): TextMetricsEm {
  const font = cssFont({ fontStyle: face.style, fontWeight: face.weight, fontSizePx: REF, fontFamily: face.family });
  const key = `${font}\u0000${text}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const c = context();
  c.font = font;
  const m = c.measureText(text);
  const out: TextMetricsEm = {
    width: m.width / REF,
    inkAscent: Math.max(0, m.actualBoundingBoxAscent) / REF,
    inkDescent: Math.max(0, m.actualBoundingBoxDescent) / REF,
    inkLeft: -(m.actualBoundingBoxLeft ?? 0) / REF,
    inkRight: (m.actualBoundingBoxRight ?? m.width) / REF,
  };
  cache.set(key, out);
  return out;
}

/** Per-face reference metrics in em. */
export interface FaceMetricsEm {
  capHeight: number;
  xHeight: number;
  /** Ink top of ascenders (b d h k l). */
  ascender: number;
  /** Ink bottom of descenders (g j p q y). */
  descender: number;
  space: number;
}

const faceCache = new Map<string, FaceMetricsEm>();

export function faceMetrics(face: ResolvedFace): FaceMetricsEm {
  const key = `${face.family}|${face.weight}|${face.style}`;
  const hit = faceCache.get(key);
  if (hit) return hit;
  const out: FaceMetricsEm = {
    capHeight: measureEm(face, 'HIE').inkAscent,
    xHeight: measureEm(face, 'xvwz').inkAscent,
    ascender: Math.max(measureEm(face, 'bdhkl').inkAscent, measureEm(face, 'HIE').inkAscent),
    descender: measureEm(face, 'gjpqy').inkDescent,
    space: measureEm(face, ' ').width,
  };
  faceCache.set(key, out);
  return out;
}
