// OWNER: Typography team. Font registry: bundled SIL OFL fonts + user fonts, registered with
// explicit @font-face-style descriptors, plus face snapping so layout never asks the renderer
// for a weight/style the family does not really have (the canvas would synthesise it: smeared
// fake bold on Anton, a sheared fake italic, wrong advance widths).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GlobalFonts } from '@napi-rs/canvas';
import { readSfnt } from './sfnt.js';

export interface BundledFont {
  family: string;
  /** Folder under assets/fonts. */
  dir: string;
  category: 'sans' | 'display' | 'serif';
  /** Weights actually available (variable fonts cover the whole range). */
  weights: string;
  italic: boolean;
  /** Suggested use. */
  role: string;
  license: 'OFL-1.1';
}

/** The curated set shipped in assets/fonts (all SIL Open Font License 1.1, from github.com/google/fonts). */
export const BUNDLED_FONTS: readonly BundledFont[] = [
  { family: 'Montserrat', dir: 'Montserrat', category: 'sans', weights: '100–900 (variable)', italic: true, role: 'default font1: geometric, heavy weights read on any footage', license: 'OFL-1.1' },
  { family: 'Inter', dir: 'Inter', category: 'sans', weights: '100–900 (variable, opsz)', italic: true, role: 'neutral, compact font1', license: 'OFL-1.1' },
  { family: 'Poppins', dir: 'Poppins', category: 'sans', weights: '400–900 (static)', italic: true, role: 'rounded geometric font1', license: 'OFL-1.1' },
  { family: 'Anton', dir: 'Anton', category: 'display', weights: '400 only', italic: false, role: 'condensed poster caps (use with uppercase)', license: 'OFL-1.1' },
  { family: 'Bebas Neue', dir: 'BebasNeue', category: 'display', weights: '400 only', italic: false, role: 'all-caps condensed display', license: 'OFL-1.1' },
  { family: 'Besley', dir: 'Besley', category: 'serif', weights: '400–900 (variable)', italic: true, role: 'font2: sturdy serif italic for key words', license: 'OFL-1.1' },
  { family: 'Playfair Display', dir: 'PlayfairDisplay', category: 'serif', weights: '400–900 (variable)', italic: true, role: 'font2: high-contrast documentary italic', license: 'OFL-1.1' },
  { family: 'Instrument Serif', dir: 'InstrumentSerif', category: 'serif', weights: '400 only', italic: true, role: 'font2: condensed editorial italic (glow / headline looks)', license: 'OFL-1.1' },
  { family: 'DM Serif Display', dir: 'DMSerifDisplay', category: 'serif', weights: '400 only', italic: true, role: 'font2: elegant display serif', license: 'OFL-1.1' },
];

interface Face {
  min: number;
  max: number;
  italic: boolean;
  path: string;
}

const faces = new Map<string, Face[]>(); // canonical family → faces
const canonical = new Map<string, string>(); // lower-case → canonical family
const registeredPaths = new Map<string, string>(); // absolute path → family
const order: string[] = [];

const FONT_EXT = new Set(['.ttf', '.otf']);

/** Absolute path of the bundled assets/fonts folder (works from src/ under tsx and from dist/). */
export function fontsDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'assets', 'fonts');
    if (existsSync(join(candidate, 'Montserrat'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('cinecap: bundled fonts folder (assets/fonts) not found');
}

function fontFiles(path: string): string[] {
  const st = statSync(path);
  if (st.isFile()) return FONT_EXT.has(extname(path).toLowerCase()) ? [path] : [];
  if (!st.isDirectory()) return [];
  return readdirSync(path)
    .sort()
    .flatMap((name) => fontFiles(join(path, name)));
}

function registerFile(path: string): string {
  const abs = resolve(path);
  const known = registeredPaths.get(abs);
  if (known) return known;
  const info = readSfnt(readFileSync(abs));
  const [min, max] = info.weightRange ?? [info.weight, info.weight];
  const key = GlobalFonts.registerFromPath(abs, info.family, {
    weight: min === max ? min : `${min} ${max}`,
    style: info.italic ? 'italic' : 'normal',
  });
  if (!key) throw new Error(`cinecap: could not register font ${abs}`);
  const lower = info.family.toLowerCase();
  const family = canonical.get(lower) ?? info.family;
  if (!canonical.has(lower)) {
    canonical.set(lower, family);
    faces.set(family, []);
    order.push(family);
  }
  faces.get(family)!.push({ min, max, italic: info.italic, path: abs });
  registeredPaths.set(abs, family);
  return family;
}

/**
 * Register bundled fonts (assets/fonts) plus any extra .ttf/.otf files or folders.
 * Each file is registered under its own typographic family name with exact weight/style
 * descriptors (variable fonts get their full `wght` range). Idempotent.
 * Returns every family registered through cinecap (bundled first), as plain family names.
 */
export function registerFonts(extra: string[] = []): string[] {
  const root = fontsDir();
  for (const f of BUNDLED_FONTS) for (const file of fontFiles(join(root, f.dir))) registerFile(file);
  for (const p of extra) {
    if (!existsSync(p)) throw new Error(`cinecap: font path not found: ${p}`);
    const files = fontFiles(p);
    if (files.length === 0) throw new Error(`cinecap: no .ttf/.otf font in ${p}`);
    for (const file of files) registerFile(file);
  }
  return [...order];
}

/** Canonical family name for a (case-insensitive) family, or null when not registered. */
export function resolveFamily(family: string): string | null {
  return canonical.get(family.trim().replace(/^["']|["']$/g, '').toLowerCase()) ?? null;
}

export function hasItalic(family: string): boolean {
  return (faces.get(family) ?? []).some((f) => f.italic);
}

export interface ResolvedFace {
  family: string;
  weight: number;
  style: 'normal' | 'italic';
}

/**
 * Snap a wanted weight/style to a face the family really has (CSS-like nearest weight).
 * A family without an italic face returns style 'normal' (no fake oblique).
 */
export function resolveFace(family: string, weight: number, italic: boolean): ResolvedFace {
  const list = faces.get(family);
  if (!list || list.length === 0) throw new Error(`cinecap: font family not registered: ${family}`);
  const sameStyle = list.filter((f) => f.italic === italic);
  const pool = sameStyle.length > 0 ? sameStyle : list;
  const style = pool[0]!.italic ? 'italic' : 'normal';
  let best = weight;
  let bestDist = Infinity;
  for (const f of pool) {
    const w = Math.min(f.max, Math.max(f.min, weight));
    const d = Math.abs(w - weight);
    // On ties prefer the heavier face for heavy requests and the lighter one otherwise.
    if (d < bestDist || (d === bestDist && (weight >= 500 ? w > best : w < best))) {
      best = w;
      bestDist = d;
    }
  }
  return { family, weight: best, style };
}

/** CSS font shorthand understood by canvas (both @napi-rs/canvas and browsers). */
export function cssFont(word: {
  fontStyle: 'normal' | 'italic';
  fontWeight: number;
  fontSizePx: number;
  fontFamily: string;
}): string {
  const fam = word.fontFamily.replace(/["\\]/g, '');
  return `${word.fontStyle} ${word.fontWeight} ${word.fontSizePx}px "${fam}"`;
}
