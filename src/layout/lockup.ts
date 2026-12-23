// Lockups: a phrase composed as one typographic block, the way an editor sets a title, instead of
// lines of running text. Measured from professional short-form edits (docs/lockups.md):
//
//   - two faces: heavy words carry the meaning, small words in a second face are the glue;
//   - sizes come from width, not from a scale: a short heavy word is set huge, a long one smaller,
//     and neighbours differ by a clear step;
//   - leading is optical: a new line sits with its x-height just under the baseline above, so
//     ascenders and descenders cross into the neighbouring line wherever the letters leave room;
//   - lines are staggered, and a small word goes into whatever hole the big ones leave.
//
// Pure geometry: words in, placed words out. Colour, motion and the choice of lockup live elsewhere.
import { createCanvas } from '@napi-rs/canvas';
import type { Box, LaidOutWord, Tier } from '../core/types.js';
import { cssFont, resolveFace, type ResolvedFace } from './fonts.js';
import { faceMetrics, measureEm } from './measure.js';

export interface LockupFace {
  family: string;
  weight: number;
  italic: boolean;
  /** Tracking in em (negative = tighter). */
  track: number;
  uppercase?: boolean;
}

export interface LockupLook {
  /** The words that carry the meaning. */
  heavy: LockupFace;
  /** The glue words. */
  small: LockupFace;
  /** Small-word size as a share of the block's median heavy size. */
  smallScale: number;
  /** Gap between a line's x-height top and the baseline above, as a share of the block width. */
  lead: number;
  /** How far line centres step sideways, as shares of the block width (smallest to largest). */
  stagger: [number, number, number];
  /** Chance that the stagger changes direction from one line to the next. */
  flip: number;
}

/** The cascading stack: heavy oblique grotesque, upright serif glue. */
export const CASCADE: LockupLook = {
  heavy: { family: 'Inter', weight: 700, italic: true, track: -0.055 },
  small: { family: 'Besley', weight: 400, italic: false, track: -0.03 },
  smallScale: 0.36,
  lead: 0.014,
  stagger: [0.05, 0.1, 0.17],
  flip: 0.6,
};

export interface LockupWord {
  text: string;
  tier: Tier;
  startMs: number;
  endMs: number;
  /** Glue word: set small in the second face. */
  small: boolean;
}

export interface LockupInput {
  words: LockupWord[];
  look: LockupLook;
  /** The area the block may use, in px. */
  box: Box;
  align: 'left' | 'center' | 'right';
  vAlign: 'top' | 'middle' | 'bottom';
  /** Largest heavy em in px (frame-dependent: about 0.29 × the frame's short side). */
  maxEmPx: number;
  /** Smallest em in px a small word may get. */
  minEmPx: number;
  seed: number;
  color: string;
  accent?: string | null;
}

export interface Lockup {
  words: LaidOutWord[];
  bbox: Box;
  /** Share of the nominal size the block was shrunk to in order to fit the box. */
  fit: number;
}

/** Block width in layout units; sizes and offsets are shares of it until the final fit. */
const W = 1000;
const COL = 4;
const COLS = W / COL;
const RASTER = 64;

/** Deterministic 0..1 stream (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Profile {
  /** Advance width in em, tracking included. */
  width: number;
  /** Per raster column: ink above and below the baseline in em; -1 where the column is empty. */
  top: Float32Array;
  bottom: Float32Array;
  /** Column pitch in em. */
  step: number;
}

const profiles = new Map<string, Profile>();

/** The word's outline as a skyline: for each column, how far its ink reaches above and below the baseline. */
function profile(face: ResolvedFace, text: string, track: number): Profile {
  const key = `${face.family}|${face.weight}|${face.style}|${track}|${text}`;
  const hit = profiles.get(key);
  if (hit) return hit;
  const glyphs = [...text].length;
  const width = measureEm(face, text).width + Math.max(0, glyphs - 1) * track;
  const pad = Math.ceil(RASTER * 0.5);
  const w = Math.max(8, Math.ceil(width * RASTER) + 2 * pad);
  const h = RASTER * 3;
  const base = RASTER * 2;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d') as unknown as CanvasRenderingContext2D & { letterSpacing?: string };
  ctx.font = cssFont({ fontStyle: face.style, fontWeight: face.weight, fontSizePx: RASTER, fontFamily: face.family });
  if (typeof ctx.letterSpacing === 'string') ctx.letterSpacing = `${(track * RASTER).toFixed(2)}px`;
  ctx.fillStyle = '#fff';
  ctx.fillText(text, pad, base);
  const data = ctx.getImageData(0, 0, w, h).data;
  const n = Math.max(1, Math.ceil(width * RASTER));
  const top = new Float32Array(n).fill(-1);
  const bottom = new Float32Array(n).fill(-1);
  for (let c = 0; c < n; c++) {
    let first = -1;
    let last = -1;
    for (let y = 0; y < h; y++) {
      if (data[(y * w + c + pad) * 4 + 3]! > 96) {
        if (first < 0) first = y;
        last = y;
      }
    }
    if (first >= 0) {
      top[c] = (base - first) / RASTER;
      bottom[c] = (last + 1 - base) / RASTER;
    }
  }
  const out = { width, top, bottom, step: 1 / RASTER };
  profiles.set(key, out);
  return out;
}

interface Piece {
  /** Index range in the input words. */
  from: number;
  to: number;
  small: boolean;
  text: string;
  face: ResolvedFace;
  spec: LockupFace;
  /** em in layout units. */
  em: number;
  prof: Profile;
  x: number;
  baseline: number;
}

const shown = (text: string, f: LockupFace) => (f.uppercase ? text.toUpperCase() : text);

/**
 * Compose a phrase as a cascading stack. Each heavy word takes a line of its own; runs of glue
 * words share a small line. Returns placed words in px, fitted inside the box.
 */
export function composeCascade(input: LockupInput): Lockup {
  const { words, look, box } = input;
  if (words.length === 0) return { words: [], bbox: { x: box.x, y: box.y, w: 0, h: 0 }, fit: 1 };
  const random = rng(input.seed);
  const heavyFace = resolveFace(look.heavy.family, look.heavy.weight, look.heavy.italic);
  const smallFace = resolveFace(look.small.family, look.small.weight, look.small.italic);

  // 1. Pieces: one per heavy word, one per run of glue words (at most three to a run).
  const pieces: Piece[] = [];
  for (let i = 0; i < words.length; ) {
    const small = words[i]!.small;
    let j = i + 1;
    if (small) while (j < words.length && words[j]!.small && j - i < 3) j++;
    const spec = small ? look.small : look.heavy;
    const face = small ? smallFace : heavyFace;
    const text = words.slice(i, j).map((w) => shown(w.text, spec)).join(' ');
    pieces.push({ from: i, to: j, small, text, face, spec, em: 0, prof: profile(face, text, spec.track), x: 0, baseline: 0 });
    i = j;
  }
  const heavy = pieces.filter((p) => !p.small);
  // A phrase of glue words only is set as one heavy line: there is nothing to hang it on.
  if (heavy.length === 0) {
    const text = words.map((w) => shown(w.text, look.heavy)).join(' ');
    pieces.splice(0, pieces.length, { from: 0, to: words.length, small: false, text, face: heavyFace, spec: look.heavy, em: 0, prof: profile(heavyFace, text, look.heavy.track), x: 0, baseline: 0 });
    heavy.push(pieces[0]!);
  }

  // 2. Sizes from width. The payoff (last key word, else the last heavy word) fills the block; the
  //    others take a smaller share, and neighbours are pushed apart when they come out alike.
  const keyed = heavy.filter((p) => p.to - p.from === 1 && words[p.from]!.tier === 'key');
  const hero = keyed[keyed.length - 1] ?? heavy[heavy.length - 1]!;
  const cap = { hero: 0.46 * W, other: 0.3 * W, floor: 0.15 * W };
  let prev = 0;
  for (const p of heavy) {
    const share = p === hero ? 0.82 + 0.14 * random() : 0.46 + 0.22 * random();
    let em = (share * W) / p.prof.width;
    em = Math.min(p === hero ? cap.hero : cap.other, Math.max(cap.floor, em));
    if (prev > 0 && p !== hero) {
      const ratio = em / prev;
      if (ratio > 0.8 && ratio < 1.25) em = Math.max(cap.floor, prev / 1.38);
    }
    if (em * p.prof.width > W) em = W / p.prof.width;
    p.em = em;
    prev = em;
  }
  const sorted = heavy.map((p) => p.em).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const biggest = Math.max(...heavy.map((p) => p.em));
  const natural = input.maxEmPx / biggest;
  const extent = () => ({
    left: Math.min(...pieces.map((p) => p.x)),
    right: Math.max(...pieces.map((p) => p.x + p.prof.width * p.em)),
    top: Math.min(...pieces.map((p) => p.baseline - faceMetrics(p.face).ascender * p.em)),
    bottom: Math.max(...pieces.map((p) => p.baseline + faceMetrics(p.face).descender * p.em)),
  });
  const fitScale = () => {
    const e = extent();
    return Math.min(natural, box.w / (e.right - e.left), box.h / (e.bottom - e.top));
  };

  // 3. Place line by line. Default leading puts the new x-height just under the baseline above;
  //    among a few staggered positions, take the one that needs the least extra drop to keep
  //    its ink clear of what is already there.
  const colRange = (p: Piece, x: number, fn: (col: number, top: number, bottom: number) => void) => {
    const n = p.prof.top.length;
    for (let c = 0; c < n; c++) {
      if (p.prof.top[c]! < 0) continue;
      // A raster column of a big word spans several layout columns: cover them all.
      const from = Math.max(0, Math.floor((x + c * p.prof.step * p.em) / COL));
      const to = Math.min(COLS - 1, Math.floor((x + (c + 1) * p.prof.step * p.em) / COL));
      for (let col = from; col <= to; col++) fn(col, p.prof.top[c]! * p.em, p.prof.bottom[c]! * p.em);
    }
  };
  const lead = look.lead * W;
  const place = (smallEm: number) => {
    const random2 = rng(input.seed ^ 0x9e3779b9);
    for (const p of pieces) if (p.small) p.em = Math.min(smallEm, (0.6 * W) / p.prof.width);
    const floor = new Float32Array(COLS).fill(-Infinity);
    let lastBase = 0;
    let lastCentre = W / 2;
    let dir = random2() < 0.5 ? -1 : 1;
    pieces.forEach((p, li) => {
      const fm = faceMetrics(p.face);
      const width = p.prof.width * p.em;
      // Small words keep a little more air: they are read at a fraction of the size.
      const clear = (p.small ? 0.012 : 0.006) * W;
      const y0 = li === 0 ? fm.ascender * p.em : lastBase + fm.xHeight * p.em + lead;
      if (li > 0 && random2() < look.flip) dir = -dir;
      const steps = li === 0 ? [0] : [look.stagger[0], look.stagger[1], look.stagger[2], 0, -look.stagger[0], -look.stagger[1]];
      let best = { x: 0, drop: Infinity, cost: Infinity };
      steps.forEach((s, rank) => {
        const centre = li === 0 ? W / 2 : lastCentre + dir * s * W;
        const x = Math.min(W - width, Math.max(0, centre - width / 2));
        let drop = 0;
        colRange(p, x, (col, top) => {
          const need = floor[col]! + clear - (y0 - top);
          if (need > drop) drop = need;
        });
        // Tightness first; among equally tight positions keep the nearer stagger.
        const cost = drop + rank * 0.004 * W + (Math.abs(x + width / 2 - centre) > 1 ? 0.02 * W : 0);
        if (cost < best.cost) best = { x, drop, cost };
      });
      p.x = best.x;
      p.baseline = y0 + best.drop;
      // Side air too: the column test is vertical, so a neighbour could otherwise sit flush beside it.
      colRange(p, p.x, (col, _top, bottom) => {
        for (let c = Math.max(0, col - 2); c <= Math.min(COLS - 1, col + 2); c++) {
          floor[c] = Math.max(floor[c]!, p.baseline + bottom + (p.small ? 0.006 * W : 0));
        }
      });
      lastBase = p.baseline;
      lastCentre = p.x + width / 2;
    });
  };
  let smallEm = median * look.smallScale;
  place(smallEm);
  // Small words that would land under the readable floor are enlarged and the block set again.
  const need = input.minEmPx / fitScale();
  if (smallEm < need) {
    smallEm = Math.min(need, median * 0.6);
    place(smallEm);
  }

  // 4. Fit into the box and place it.
  const { left, right, top, bottom } = extent();
  const scale = fitScale();
  const blockW = (right - left) * scale;
  const blockH = (bottom - top) * scale;
  const bx = input.align === 'left' ? box.x : input.align === 'right' ? box.x + box.w - blockW : box.x + (box.w - blockW) / 2;
  const by = input.vAlign === 'top' ? box.y : input.vAlign === 'bottom' ? box.y + box.h - blockH : box.y + (box.h - blockH) / 2;

  const round = (v: number) => Math.round(v * 100) / 100;
  const out: LaidOutWord[] = [];
  pieces.forEach((p, li) => {
    const fm = faceMetrics(p.face);
    const em = p.em * scale;
    const space = (fm.space + p.spec.track) * em;
    let x = bx + (p.x - left) * scale;
    const y = by + (p.baseline - top) * scale;
    for (let i = p.from; i < p.to; i++) {
      const w = words[i]!;
      const text = shown(w.text, p.spec);
      const glyphs = [...text].length;
      const width = (measureEm(p.face, text).width + Math.max(0, glyphs - 1) * p.spec.track) * em;
      const word: LaidOutWord = {
        text,
        tier: w.tier,
        startMs: w.startMs,
        endMs: w.endMs,
        x: round(x),
        y: round(y),
        width: round(width),
        ascent: round(fm.ascender * em),
        descent: round(fm.descender * em),
        fontFamily: p.face.family,
        fontWeight: p.face.weight,
        fontStyle: p.face.style,
        fontSizePx: round(em),
        color: p === hero && input.accent ? input.accent : input.color,
        line: li,
        index: i,
        decoration: 'none',
      };
      if (p.spec.track !== 0) word.letterSpacingPx = round(p.spec.track * em);
      out.push(word);
      x += width + space;
    }
  });
  return { words: out, bbox: { x: round(bx), y: round(by), w: round(blockW), h: round(blockH) }, fit: Math.min(1, scale / natural) };
}
