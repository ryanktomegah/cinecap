// Key-word effects (`style.fx`). Each one applies to key-tier words only, so ordinary words stay
// calm and the effect marks the punchline:
//
//   invert : the word shows the negative of the picture under it (white text, "difference"
//            blend): dark over a light wall, light over a dark shirt. Burn only: the encoder pipes
//            a second, mask frame under the caption frame and negates the video inside it.
//            Overlays and the preview have no video pixels: the word is drawn normally there.
//   bar    : a solid bar grows where the word will land, then the word arrives and the bar
//            slides away to the right.
//   glitch : for its first 260 ms the word flickers through other typefaces while horizontal
//            slices of it jump sideways, then it settles.
//   mono   : the whole picture turns black and white while the word is on screen (at most once
//            every 8 s, so it stays an event). Burn only (an ffmpeg hue expression).

import type { LaidOutGroup, LaidOutWord, StyleOptions, Timeline } from '../core/types.js';
import { groupStyle, groupVisibleFrom, wordAppearMs } from './animate.js';

export type KeyFx = 'invert' | 'bar' | 'glitch' | 'mono';
export const KEY_FX: readonly KeyFx[] = ['invert', 'bar', 'glitch', 'mono'];

export function hasFx(style: StyleOptions, w: LaidOutWord, fx: KeyFx): boolean {
  return w.tier === 'key' && (style.fx?.includes(fx) ?? false);
}

// ── bar ─────────────────────────────────────────────────────────────────────────────────────
/** Bar grows over BAR_GROW ms ending BAR_LEAD ms before the word appears, then leaves in BAR_OUT. */
const BAR_GROW = 150;
const BAR_LEAD = 30;
const BAR_OUT = 160;

/** The bar's horizontal extent as fractions of the word box [from, to], or null when not shown. */
export function barSpan(w: LaidOutWord, g: LaidOutGroup, tMs: number, style: StyleOptions): [number, number] | null {
  const a = wordAppearMs(w, g);
  let start = Math.max(groupVisibleFrom(g, style), a - BAR_LEAD - BAR_GROW);
  let growEnd = a - BAR_LEAD;
  let leave = a;
  if (growEnd - start < 90) {
    // No room before the word (it opens its caption): the bar grows fast over the arriving word,
    // which it covers, then wipes away to reveal it.
    start = a;
    growEnd = a + 90;
    leave = a + 110;
  }
  if (tMs < start || tMs >= leave + BAR_OUT) return null;
  if (tMs < growEnd) return [0, easeOut((tMs - start) / Math.max(1, growEnd - start))];
  if (tMs < leave) return [0, 1];
  return [easeIn((tMs - leave) / BAR_OUT), 1];
}

// ── glitch ──────────────────────────────────────────────────────────────────────────────────
const GLITCH_MS = 260;
/** A new glitch frame every 45 ms (a flicker, not a blur: the same look holds for a few frames). */
const GLITCH_STEP = 45;
const GLITCH_FACES: ReadonlyArray<{ family: string; weight: number; italic: boolean }> = [
  { family: 'Playfair Display', weight: 400, italic: true },
  { family: 'Anton', weight: 400, italic: false },
  { family: 'Instrument Serif', weight: 400, italic: false },
  { family: 'Bebas Neue', weight: 400, italic: false },
  { family: 'DM Serif Display', weight: 400, italic: false },
  { family: 'Montserrat', weight: 900, italic: false },
];

export interface GlitchFrame {
  /** Face drawn this step, or null for the word's own face. */
  face: { family: string; weight: number; italic: boolean } | null;
  /** Horizontal shift of each of the slices, in em. */
  slices: number[];
}

/** The glitch look at tMs (deterministic per word and step), or null once settled. */
export function glitchFrame(w: LaidOutWord, g: LaidOutGroup, tMs: number): GlitchFrame | null {
  const a = wordAppearMs(w, g);
  if (tMs < a || tMs >= a + GLITCH_MS) return null;
  const step = Math.floor((tMs - a) / GLITCH_STEP);
  const last = Math.floor((GLITCH_MS - 1) / GLITCH_STEP);
  const r = rng(hash(w.index * 7919 + g.id * 104729 + step));
  // The final step shows the real face, still sliced, so the landing reads as the word itself.
  const face = step === last ? null : GLITCH_FACES[Math.floor(r() * GLITCH_FACES.length)]!;
  const fade = 1 - step / (last + 1);
  const slices = Array.from({ length: 5 }, () => (r() < 0.55 ? (r() * 2 - 1) * 0.22 * fade : 0));
  return { face, slices };
}

// ── mono ────────────────────────────────────────────────────────────────────────────────────
const MONO_GAP_MS = 8000;
const MONO_FADE_S = 0.12;

/** Spans (ms) during which the picture is black and white. */
export function monoSpans(timeline: Timeline): Array<{ fromMs: number; toMs: number }> {
  const out: Array<{ fromMs: number; toMs: number }> = [];
  let last = -Infinity;
  for (const g of timeline.groups) {
    const style = groupStyle(timeline.style, g);
    const w = g.words.find((x) => hasFx(style, x, 'mono'));
    if (!w) continue;
    const from = wordAppearMs(w, g);
    if (from - last < MONO_GAP_MS) continue;
    out.push({ fromMs: from, toMs: g.endMs });
    last = from;
  }
  return out;
}

/**
 * ffmpeg `hue` saturation expression for the mono spans (t in seconds from the render start), or
 * null when there are none. Each span eases in and out over 120 ms.
 */
export function monoSaturation(timeline: Timeline, fromMs: number): string | null {
  const spans = monoSpans(timeline);
  if (spans.length === 0) return null;
  const f = MONO_FADE_S;
  const terms = spans.map(({ fromMs: a, toMs: b }) => {
    const s = ((a - fromMs) / 1000).toFixed(3);
    const e = ((b - fromMs) / 1000).toFixed(3);
    return `clip((t-${s})/${f},0,1)*clip((${e}-t)/${f},0,1)`;
  });
  // Quoted in the filtergraph (encode.ts), so its commas need no escaping.
  return `1-min(1,${terms.join('+')})`;
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────
function easeOut(x: number): number {
  return 1 - (1 - x) ** 3;
}
function easeIn(x: number): number {
  return Math.min(1, Math.max(0, x)) ** 2;
}
function hash(n: number): number {
  let h = n | 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return (h ^ (h >>> 16)) >>> 0;
}
function rng(seed: number): () => number {
  let s = seed || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}
