// Node-side helpers for proof scripts: font registration (a caller concern) and canvas measuring.
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Measure } from './fixtures.js';

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Registers the bundled Montserrat variable font (weight axis works in @napi-rs/canvas 1.2). */
export function registerTestFonts(): string {
  const file = join(REPO, 'assets/fonts/Montserrat/Montserrat-Variable.ttf');
  if (existsSync(file)) {
    GlobalFonts.registerFromPath(file, 'Montserrat');
    return 'Montserrat';
  }
  // Fallback for machines without the bundle: any system sans.
  return 'Helvetica';
}

/** Registers every bundled family the way the pipeline does (layout's registerFonts, with
 * weight/style descriptors), so v2 looks can use Inter + Instrument Serif italic. */
export async function registerBundledFonts(): Promise<string[]> {
  const { registerFonts } = await import('../../src/layout/fonts.js');
  return registerFonts();
}

export function canvasMeasure(): Measure {
  const ctx = createCanvas(16, 16).getContext('2d');
  return (text, font, size) => {
    ctx.font = font;
    const m = ctx.measureText(text);
    return { width: m.width, ascent: size * 0.74, descent: size * 0.2, inkDescent: Math.max(0, m.actualBoundingBoxDescent) };
  };
}
