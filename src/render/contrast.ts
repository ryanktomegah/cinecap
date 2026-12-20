/**
 * Readability floor for dimmed ("ghost") words.
 *
 * Ghost words wait at ~35 % opacity with a shadow that fades with them. Over a bright background
 * (bookshelves, a white wall) they fell to ~1–2:1 against what is right around their glyphs, so
 * a muted viewer lost words that were about to be spoken.
 *
 * The fix measures, per word, the source frame under the word's box over the time it waits dim
 * (sampleBackdrop: one low-resolution ffmpeg pass), then applies the least intervention that
 * brings that word to the target (planGhostContrast), word by word:
 *   1. nothing, when it already passes (most words; a whole group that passes is not in the plan);
 *   2. a higher dim opacity, capped at GHOST_MAX_OPACITY so "not yet spoken" stays obvious;
 *   3. only if still short, a glyph-hugging soft shadow (the word's own letters, blurred, darkening
 *      just around them), as strong as the shortfall needs. It holds for the word's whole life in
 *      the group, so nothing pops when it is spoken; other words never get it.
 * No boxes or bands. Placement never changes.
 *
 * Contrast here is glyph-edge contrast, the gate used for the demo's labels: the luminance of the
 * word's fill against the p95 luminance of the ring 1–3 px around it, after compositing.
 */
import type { LaidOutGroup, LaidOutWord, Timeline } from '../core/types.js';
import { GHOST_OPACITY, groupStyle, wordAppearMs } from './animate.js';
import { drawFrame } from './draw.js';

/** WCAG AA for large text; captions are large text. */
export const GHOST_MIN_CONTRAST = 3;
/** What the plan aims for: margin for texture the low-resolution sample smooths away. */
export const GHOST_TARGET_CONTRAST = 3.5;
/** Dim words never get brighter than this (spoken = 1). */
export const GHOST_MAX_OPACITY = 0.5;

/** Background under one word while it waits dim: relative luminance (0..1) p95 and median. */
export interface BackdropWord {
  ring: number;
  fill: number;
}
/** Keyed like the depth plan: `${group.id}:${word.index}`. */
export type Backdrop = Record<string, BackdropWord>;

export interface GhostWordPlan {
  /** Dim opacity to draw this word with. */
  opacity: number;
  /** Strength (0..1) of the glyph-hugging soft shadow, held for the word's life (0 = none). */
  halo: number;
  /** Glyph-edge contrast while dim: as before, and as planned (model, or drawn when halo > 0). */
  before: number;
  after: number;
  /** Spoken (lit) glyph-edge contrast, before and after the halo, when the lit floor acted. */
  litBefore?: number;
  litAfter?: number;
}
export interface GhostGroupPlan {
  /** Only the words that change, by index. */
  words: Record<string, GhostWordPlan>;
}
export interface GhostPlan {
  version: 1;
  groups: Record<string, GhostGroupPlan>;
}

export const ghostKey = (g: LaidOutGroup, w: LaidOutWord): string => `${g.id}:${w.index}`;

/** The window a word waits dim: from its group's start to its own appear time. */
export function dimWindow(g: LaidOutGroup, w: LaidOutWord): [number, number] | null {
  const to = Math.min(g.endMs, wordAppearMs(w, g));
  return to > g.startMs ? [g.startMs, to] : null;
}

/** The window a word is drawn lit (spoken): from its appear time to its group's end. */
export function litWindow(g: LaidOutGroup, w: LaidOutWord): [number, number] | null {
  const from = Math.max(g.startMs, wordAppearMs(w, g));
  return g.endMs > from ? [from, g.endMs] : null;
}

/** Word box in video px (ink box plus a 0.1 em ring margin). */
export function wordBox(w: LaidOutWord): { x0: number; y0: number; x1: number; y1: number } {
  const m = 0.1 * w.fontSizePx;
  return { x0: w.x - m, y0: w.y - w.ascent - m, x1: w.x + w.width + m, y1: w.y + w.descent + m };
}

const enc = (l: number) => {
  const c = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(1, c));
};
const dec = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

function hexLuminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})/i.exec(hex);
  if (!m) return 1;
  const n = parseInt(m[1]!, 16);
  return 0.2126 * dec(((n >> 16) & 255) / 255) + 0.7152 * dec(((n >> 8) & 255) / 255) + 0.0722 * dec((n & 255) / 255);
}

/**
 * Modelled glyph-edge contrast of a dim word without any halo (pure; exported for tests).
 * Compositing happens on gamma-encoded values (canvas, then ffmpeg's overlay), so the model blends
 * in that space:
 *   ring = bg_p97
 *   fill = A · ink + (1 − A) · bg_p50 · (1 − its own contact shadow)
 * where A is the ink's coverage: with a shadow the fill is drawn twice (soft + contact passes), so
 * A = 1 − (1 − a)². Checked against drawn words over flat grays (test: within 8 %, on the low side).
 */
export function ghostContrast(bg: BackdropWord, ink: number, opacity: number, shadowOpacity: number, passes = shadowOpacity > 0 ? 2 : 1): number {
  const A = 1 - (1 - opacity) ** passes;
  const ring = enc(bg.ring);
  // The tight contact shadow under the glyph follows the dim opacity (draw.ts: shadowK).
  const contact = Math.min(1, shadowOpacity * 0.6 * opacity);
  const fill = A * enc(ink) + (1 - A) * enc(bg.fill) * (1 - contact);
  const lf = dec(fill);
  const lr = dec(ring);
  return (Math.max(lf, lr) + 0.05) / (Math.min(lf, lr) + 0.05);
}

interface CanvasLike {
  getContext(id: '2d'): unknown;
}
export interface PlanGhostOptions {
  /** Canvas factory (@napi-rs/canvas): the halo is sized by drawing the word. */
  createCanvas: (w: number, h: number) => CanvasLike;
}

const CLASSES = new WeakMap<LaidOutWord, { t: number; inner: number[]; ring: number[] }>();

/**
 * Glyph-edge contrast of one word as drawn at tMs with `plan`, its fill composited over gray
 * `bg.fill` and its ring over gray `bg.ring` (both relative luminance). Exported for tests/proofs.
 */
export function measureGhostWord(
  timeline: Timeline,
  g: LaidOutGroup,
  w: LaidOutWord,
  tMs: number,
  bg: BackdropWord,
  plan: GhostPlan | undefined,
  createCanvas: PlanGhostOptions['createCanvas'],
): number {
  const em = w.fontSizePx;
  const x0 = Math.floor(w.x - em);
  const y0 = Math.floor(w.y - w.ascent - em);
  const cw = Math.ceil(w.width + 2 * em);
  const ch = Math.ceil(w.ascent + w.descent + 2 * em);
  const solo: Timeline = { ...timeline, groups: [{ ...g, words: [w] }] };
  const draw = (tl: Timeline, p: GhostPlan | undefined) => {
    const c = createCanvas(cw, ch);
    const ctx = c.getContext('2d') as { setTransform(...a: number[]): void; getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } };
    ctx.setTransform(1, 0, 0, 1, -x0, -y0);
    drawFrame(ctx, tl, tMs, { createLayer: (a, b) => createCanvas(a, b) as never, ...(p ? { ghost: p } : {}) });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return ctx.getImageData(0, 0, cw, ch).data;
  };
  // Which pixels are fill and which are ring depends only on the word and time: classified once
  // (no-shadow ink mask) and reused by every step of the bisection.
  let cls = CLASSES.get(w);
  if (!cls || cls.t !== tMs) {
    const mask = draw({ ...solo, style: { ...solo.style, shadow: { ...solo.style.shadow, enabled: false } }, groups: [{ ...g, style: g.style ? { ...g.style, shadow: undefined } : g.style, words: [w] }] }, undefined);
    let mx = 0;
    for (let i = 3; i < mask.length; i += 4) mx = Math.max(mx, mask[i]!);
    const innerIdx: number[] = [];
    const ringIdx: number[] = [];
    if (mx > 0) {
      for (let y = 3; y < ch - 3; y++)
        for (let x = 3; x < cw - 3; x++) {
          const i = (y * cw + x) * 4;
          const a = mask[i + 3]!;
          if (a >= 0.9 * mx) innerIdx.push(i);
          else if (a <= 0.02 * mx) {
            let near = false;
            for (let dy = -3; dy <= 3 && !near; dy++) for (let dx = -3; dx <= 3; dx++) if (mask[((y + dy) * cw + x + dx) * 4 + 3]! > 0.5 * mx) near = true;
            if (near) ringIdx.push(i);
          }
        }
    }
    cls = { t: tMs, inner: innerIdx, ring: ringIdx };
    CLASSES.set(w, cls);
  }
  const cap = draw(solo, plan);
  const fb = enc(bg.fill);
  const rb = enc(bg.ring);
  const lum = (i: number, b: number) => {
    const a = cap[i + 3]! / 255;
    const ch3 = (k: number) => dec((cap[i + k]! / 255) * a + b * (1 - a));
    return 0.2126 * ch3(0) + 0.7152 * ch3(1) + 0.0722 * ch3(2);
  };
  const inner = cls.inner.map((i) => lum(i, fb));
  const ring = cls.ring.map((i) => lum(i, rb));
  if (inner.length === 0 || ring.length === 0) return Infinity;
  inner.sort((p, q) => p - q);
  ring.sort((p, q) => p - q);
  const lf = inner[inner.length >> 1]!;
  const lr = ring[Math.floor(0.95 * (ring.length - 1))]!;
  return (Math.max(lf, lr) + 0.05) / (Math.min(lf, lr) + 0.05);
}

/**
 * Least intervention per dim word: nothing, else a higher dim opacity (model), else at the cap a
 * glyph-hugging soft shadow, its strength found by drawing the word (bisection).
 */
export function planGhostContrast(timeline: Timeline, backdrop: Backdrop, opts: PlanGhostOptions): GhostPlan {
  const plan: GhostPlan = { version: 1, groups: {} };
  const step = 0.025;
  for (const g of timeline.groups) {
    const style = groupStyle(timeline.style, g);
    const base = style.ghostOpacity ?? GHOST_OPACITY;
    // Two fill passes only on the plain shadow path (draw.ts: stroke / text background draw once).
    const twice = style.shadow.enabled && style.shadow.opacity > 0 && !(style.stroke.enabled && style.stroke.width > 0) && !style.textBg.enabled;
    const shadowOp = style.shadow.enabled ? style.shadow.opacity : 0;
    const passes = twice ? 2 : 1;
    const top = Math.max(base, GHOST_MAX_OPACITY);
    const ghostLook = style.upcoming === 'ghost' && style.animation !== 'highlight';
    const out: GhostGroupPlan = { words: {} };
    for (const w of g.words) {
      if (w.text.trim() === '') continue;
      const ink = hexLuminance(w.color);
      if (ghostLook) planDim(w, ink);
      planLit(w, ink);
    }
    function planDim(w: LaidOutWord, ink: number): void {
      const bg = backdrop[ghostKey(g, w)];
      const win = dimWindow(g, w);
      if (!bg || !win) return;
      const model = (a: number) => ghostContrast(bg, ink, a, shadowOp, passes);
      const before = model(base);
      if (before >= GHOST_TARGET_CONTRAST) return;
      let a = base;
      while (a < top - 1e-9 && model(a) < GHOST_TARGET_CONTRAST) a = Math.min(top, a + step);
      a = Math.round(a * 1000) / 1000;
      if (model(a) >= GHOST_TARGET_CONTRAST) {
        out.words[String(w.index)] = { opacity: a, halo: 0, before: round2(before), after: round2(model(a)) };
        return;
      }
      // Still short at the opacity cap: size the halo on the drawn word, mid-wait (fully in).
      const t = Math.min(win[1] - 1, win[0] + 200);
      const at = (h: number) =>
        measureGhostWord(timeline, g, w, t, bg, { version: 1, groups: { [String(g.id)]: { words: { [String(w.index)]: { opacity: a, halo: h, before: 0, after: 0 } } } } }, opts.createCanvas);
      let lo = 0;
      let hi = 1;
      let got = at(1);
      if (got >= GHOST_TARGET_CONTRAST) {
        for (let k = 0; k < 5; k++) {
          const mid = (lo + hi) / 2;
          const c = at(mid);
          if (c >= GHOST_TARGET_CONTRAST) {
            hi = mid;
            got = c;
          } else lo = mid;
        }
      }
      out.words[String(w.index)] = { opacity: a, halo: Math.round(hi * 1000) / 1000, before: round2(before), after: round2(got) };
    }
    /** Spoken words: full opacity, so only the halo can help; it holds for the word's life. */
    function planLit(w: LaidOutWord, ink: number): void {
      const bg = backdrop[`${ghostKey(g, w)}:lit`];
      const win = litWindow(g, w);
      if (!bg || !win) return;
      const before = ghostContrast(bg, ink, 1, shadowOp, passes);
      if (before >= GHOST_TARGET_CONTRAST) return;
      const prev = out.words[String(w.index)];
      const opacity = prev?.opacity ?? base;
      // Fully in: past the entrance animation, before the exit.
      const t = Math.min(win[1] - 1, win[0] + 400);
      const at = (h: number) =>
        measureGhostWord(timeline, g, w, t, bg, { version: 1, groups: { [String(g.id)]: { words: { [String(w.index)]: { opacity, halo: h, before: 0, after: 0, litBefore: 0 } } } } }, opts.createCanvas);
      const h0 = prev?.halo ?? 0;
      const drawnBefore = at(h0);
      if (drawnBefore >= GHOST_TARGET_CONTRAST) return;
      let lo = h0;
      let hi = 1;
      let got = at(1);
      if (got >= GHOST_TARGET_CONTRAST) {
        for (let k = 0; k < 5; k++) {
          const mid = (lo + hi) / 2;
          const c = at(mid);
          if (c >= GHOST_TARGET_CONTRAST) {
            hi = mid;
            got = c;
          } else lo = mid;
        }
      }
      out.words[String(w.index)] = {
        opacity,
        halo: Math.round(hi * 1000) / 1000,
        before: prev?.before ?? 0,
        after: prev?.after ?? 0,
        litBefore: round2(drawnBefore),
        litAfter: round2(got),
      };
    }
    if (Object.keys(out.words).length) plan.groups[String(g.id)] = out;
  }
  return plan;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** True when some group draws dim words (after the timeline's own per-group styles). */
export function wantsGhost(timeline: Timeline): boolean {
  return timeline.groups.some((g) => {
    const s = groupStyle(timeline.style, g);
    return s.upcoming === 'ghost' && s.animation !== 'highlight';
  });
}
