// OWNER: Motion & Render team. Draws one caption frame on a 2D context. Standard Canvas 2D API only
// (no Node imports) so the exact same code runs in @napi-rs/canvas and in the browser preview.
//
// Pixel sizes in StyleOptions (stroke.width, shadow.blur, textBg.radius) are read as pixels at a
// 1080 px short side and scaled to the frame, so one style looks the same at 720p, 1080p and 4K.
// Shadow blur/offset are also scaled by the context transform (the preview draws scaled down).

import type { LaidOutGroup, LaidOutWord, StyleOptions, Timeline, WordFrameState } from '../core/types.js';
import { applyOverrides, exitStartMs, GHOST_OPACITY, groupStyle, groupVisibleFrom, highlightEligible, wordAppearMs, wordState } from './animate.js';
import { cubicOut, lerp, quadIn, smoothstep } from './easing.js';
import { depthBlocked, depthStrength, type DepthPlan } from './depth.js';
import type { GhostGroupPlan, GhostPlan } from './contrast.js';
import { barSpan, glitchFrame, hasFx } from './fx.js';

interface Matrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

/** Subset of CanvasRenderingContext2D used here; satisfied by @napi-rs/canvas and browsers. */
export interface Ctx2D {
  canvas?: { width: number; height: number };
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  getTransform?(): Matrix;
  beginPath(): void;
  rect(x: number, y: number, w: number, h: number): void;
  clip(): void;
  fill(): void;
  createLinearGradient?(x0: number, y0: number, x1: number, y1: number): {
    addColorStop(offset: number, color: string): void;
  };
  stroke(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number): void;
  closePath(): void;
  fillText(text: string, x: number, y: number): void;
  strokeText(text: string, x: number, y: number): void;
  measureText(text: string): {
    width: number;
    actualBoundingBoxLeft?: number;
    actualBoundingBoxRight?: number;
    actualBoundingBoxAscent?: number;
    actualBoundingBoxDescent?: number;
  };
  drawImage(image: unknown, dx: number, dy: number): void;
  drawImage(image: unknown, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void;
  font: string;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineJoin: string;
  lineCap: string;
  miterLimit: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  imageSmoothingEnabled: boolean;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  textAlign: string;
  textBaseline: string;
  letterSpacing?: string;
  filter?: string;
}

/** An offscreen canvas the size of the target (OffscreenCanvas, @napi-rs/canvas Canvas, ...). */
export interface LayerCanvas {
  width: number;
  height: number;
  getContext(type: '2d'): unknown;
}

export interface DrawOptions {
  /** Override the timeline's animation style (preview style switcher). */
  animation?: Timeline['style']['animation'];
  /** Override style.upcoming (preview ghost toggle). */
  upcoming?: 'hidden' | 'ghost';
  /** Accent used by the highlight pill when the timeline has no accent colour. */
  fallbackAccent?: string;
  /**
   * Makes an offscreen layer. Exiting groups are drawn opaque into it and composited with one
   * alpha, so text never shows its own shadow/stroke through itself while fading. Defaults to
   * OffscreenCanvas when the runtime has it; without any layer the fade is applied per word.
   */
  createLayer?: (width: number, height: number) => LayerCanvas;
  /**
   * Depth (text behind the speaker): the plan from planDepth and the person matte at tMs as a
   * drawable whose ALPHA is the matte coverage, covering the whole video frame. Words the plan
   * puts behind are drawn on a layer, cut out by the matte (shadows and decorations included),
   * then composited; front words are drawn on top. Needs layers (createLayer / OffscreenCanvas).
   */
  depth?: { plan: DepthPlan; mask: (tMs: number) => MaskFrame | null };
  /**
   * Readability floor for dim (ghost) words, from planGhostContrast: per word a higher dim opacity
   * and, where that is not enough, a glyph-hugging soft shadow. Used only where a group is drawn
   * with ghost words.
   */
  ghost?: GhostPlan;
  /**
   * Key words with the 'invert' effect (burn only). 'skip': leave them out of this frame (the
   * encoder draws them as video negative); 'mask': draw only them, white and unshadowed, as the
   * mask of that negative. Unset: draw them like any other word (preview, overlays).
   */
  invertPass?: 'skip' | 'mask';
}

/** A matte frame to composite: `image` (any drawable) and the source rect holding the matte. */
export interface MaskFrame {
  image: unknown;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

const DEFAULT_ACCENT = '#FFD43B';
/** Pill behind accent-coloured (key) words: dark, so the word keeps its colour. */
/** Pill behind a spoken word that is itself in the accent colour: white, the word re-inked dark
 *  (founder 2026-12-20: the old dark box "is not nice at all"). */
const KEY_PILL = '#FFFFFF';
/** Below this many px a blur is invisible: skip the (costly) filter. */
const MIN_BLUR_PX = 0.35;

interface Caps {
  letterSpacing: boolean;
  filter: boolean;
}
const capsCache = new WeakMap<object, Caps>();
function caps(ctx: Ctx2D): Caps {
  let c = capsCache.get(ctx as object);
  if (!c) {
    c = { letterSpacing: typeof ctx.letterSpacing === 'string', filter: typeof ctx.filter === 'string' };
    capsCache.set(ctx as object, c);
  }
  return c;
}

const layers = new WeakMap<object, Array<{ canvas: LayerCanvas; ctx: Ctx2D }>>();
/** Offscreen layer `slot` for this context (0 = exit fade, 1 = depth), sized like its canvas. */
function getLayer(c: Ctx2D, opts: DrawOptions, slot = 0): { canvas: LayerCanvas; ctx: Ctx2D } | null {
  const target = c.canvas;
  if (!target || !c.getTransform) return null;
  let slots = layers.get(c as object);
  if (!slots) layers.set(c as object, (slots = []));
  const cached = slots[slot];
  if (cached && cached.canvas.width === target.width && cached.canvas.height === target.height) return cached;
  let canvas: LayerCanvas | null = null;
  if (opts.createLayer) canvas = opts.createLayer(target.width, target.height);
  else {
    const OC = (globalThis as { OffscreenCanvas?: new (w: number, h: number) => LayerCanvas }).OffscreenCanvas;
    if (OC) canvas = new OC(target.width, target.height);
  }
  if (!canvas) return null;
  const ctx = canvas.getContext('2d') as Ctx2D | null;
  if (!ctx) return null;
  const layer = { canvas, ctx };
  slots[slot] = layer;
  return layer;
}

function prepare(c: Ctx2D): void {
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.lineJoin = 'round';
  c.miterLimit = 2;
}

/** 1 before the group's exit, easing to 0 at group.endMs (same curve as animate.ts). */
function exitFactor(g: LaidOutGroup, tMs: number): number {
  const ex = exitStartMs(g);
  if (tMs < ex) return 1;
  return 1 - quadIn((tMs - ex) / Math.max(1, (g.animationEndMs ?? g.endMs) - ex));
}

/** Draw every caption visible at tMs. Does not clear the canvas: callers own the background. */
export function drawFrame(ctx: unknown, timeline: Timeline, tMs: number, opts: DrawOptions = {}): void {
  const c = ctx as Ctx2D;
  const { width, height } = timeline.video;
  if (timeline.sideLight && opts.invertPass !== 'mask' && c.createLinearGradient) {
    const edge = timeline.sideLight === 'left' ? 0 : width;
    const shade = c.createLinearGradient(edge, 0, width - edge, 0);
    for (const [at, alpha] of [[0, 0.71], [0.28, 0.64], [0.43, 0.51], [0.54, 0.21], [0.62, 0.035], [0.68, 0]] as const) {
      shade.addColorStop(at, `rgba(9,16,26,${alpha})`);
    }
    c.save();
    c.fillStyle = shade;
    c.beginPath();
    c.rect(0, 0, width, height);
    c.fill();
    c.restore();
  }
  const groups = visibleGroups(timeline, tMs, opts);
  if (groups.length === 0) return;
  const unit = Math.min(timeline.video.width, timeline.video.height) / 1080;
  const accent = timeline.accentColor ?? opts.fallbackAccent ?? DEFAULT_ACCENT;
  INVERT_PASS = opts.invertPass;
  try {
    drawGroups(c, opts, timeline, groups, tMs, unit, accent);
  } finally {
    INVERT_PASS = undefined;
  }
}

/** Set by drawFrame for the duration of one call (see DrawOptions.invertPass). */
let INVERT_PASS: 'skip' | 'mask' | undefined;

function drawGroups(
  c: Ctx2D,
  opts: DrawOptions,
  timeline: Timeline,
  groups: Array<{ g: LaidOutGroup; style: StyleOptions }>,
  tMs: number,
  unit: number,
  accent: string,
): void {
  c.save();
  prepare(c);
  for (const { g, style } of groups) {
    const gp = opts.ghost && style.upcoming === 'ghost' && style.animation !== 'highlight' ? opts.ghost.groups[String(g.id)] : undefined;
    const states = g.words.map((w) => wordState(ghostStyle(style, gp, w), w, g, tMs));
    const halo = gp ? g.words.map((w) => gp.words[String(w.index)]?.halo ?? 0) : undefined;
    const xf = exitFactor(g, tMs);
    // Also in the invert mask pass: the person's matte cuts the negative the same way it cuts the
    // ink, so an inverted word goes behind the speaker too.
    if (opts.depth && c.getTransform) {
      // Overrides (preview) may switch a group to a look that keeps words in front.
      const strength = g.words.map((w, i) =>
        states[i]?.visible && !depthBlocked(style, w) ? depthStrength(opts.depth!.plan, g, w, tMs) : 0,
      );
      if (strength.some((v) => v > 0.002)) {
        const mask = opts.depth.mask(tMs);
        if (mask && drawDepthGroup(c, opts, timeline, style, g, states, strength, mask, tMs, unit, accent, xf, halo)) continue;
        if (style.depth === 'always') throw new Error('Missing speaker mask or layer at ' + tMs + ' ms');
      }
    }
    const layer = xf < 0.999 && xf > 0.002 ? getLayer(c, opts) : null;
    const dr = layer ? deviceRect(c, timeline, g) : null;
    if (layer && dr && c.getTransform) {
      // Draw the group as if not exiting, then composite it once with the exit alpha. Only the
      // group's own rectangle is cleared and composited (nothing of it can be drawn outside).
      const L = layer.ctx;
      startLayer(L, c.getTransform(), dr);
      L.save();
      prepare(L);
      drawGroup(L, style, g, unexit(states, xf), tMs, unit, accent, 1, undefined, true, halo);
      L.restore();
      composite(c, layer, xf, dr);
    } else if (layer && !dr) {
      // Entirely off this canvas.
    } else {
      drawGroup(c, style, g, states, tMs, unit, accent, xf, undefined, true, halo);
    }
  }
  c.restore();
}

/** The group style with this word's planned dim opacity (the style's own when unplanned). */
function ghostStyle(style: StyleOptions, gp: GhostGroupPlan | undefined, w: LaidOutWord): StyleOptions {
  const a = gp?.words[String(w.index)]?.opacity;
  return a === undefined || a === (style.ghostOpacity ?? GHOST_OPACITY) ? style : { ...style, ghostOpacity: a };
}

/** Exiting groups are drawn as if not exiting, then composited once with the exit alpha. */
function unexit(states: WordFrameState[], xf: number): WordFrameState[] {
  if (xf >= 0.999) return states;
  return states.map((s) => (s.opacity > 0 ? { ...s, opacity: Math.min(1, s.opacity / xf), visible: true } : s));
}

/** Draw `L` (a layer) onto `c` in device pixels with alpha `a`. */
/** Device-pixel rectangle of a group on canvas `c` (transform: scale + translate), whole pixels. */
function deviceRect(c: Ctx2D, timeline: Timeline, g: LaidOutGroup): PxRect | null {
  const r = groupBounds(timeline, g);
  const target = c.canvas;
  if (!r || !target || !c.getTransform) return null;
  const m = c.getTransform();
  const xa = m.a * r.x + m.e;
  const xb = m.a * (r.x + r.w) + m.e;
  const ya = m.d * r.y + m.f;
  const yb = m.d * (r.y + r.h) + m.f;
  const x0 = Math.max(0, Math.floor(Math.min(xa, xb)));
  const y0 = Math.max(0, Math.floor(Math.min(ya, yb)));
  const x1 = Math.min(target.width, Math.ceil(Math.max(xa, xb)));
  const y1 = Math.min(target.height, Math.ceil(Math.max(ya, yb)));
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** Clear a layer and set it up to draw like `c` (only `r`, in device px, is touched). */
function startLayer(L: Ctx2D, m: { a: number; b: number; c: number; d: number; e: number; f: number }, r: PxRect): void {
  L.setTransform(1, 0, 0, 1, 0, 0);
  L.clearRect(r.x, r.y, r.w, r.h);
  L.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
}

/** Draw rectangle `r` (device px) of layer `L` onto `c` with alpha `a`. */
function composite(c: Ctx2D, L: { canvas: LayerCanvas }, a: number, r: PxRect): void {
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalAlpha = a;
  c.drawImage(L.canvas, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
  c.restore();
}

/**
 * A group with words behind the speaker. Per occlusion strength s (usually one value): draw those
 * words (with their shadows and decorations) on a layer, cut the matte out of it at alpha s
 * (ink × (1 − s·matte): linear, so a crossfade never dips), composite at the exit alpha. Then the
 * front words, normally. Returns false when no layer is available (caller draws all in front).
 */
function drawDepthGroup(
  c: Ctx2D,
  opts: DrawOptions,
  timeline: Timeline,
  style: StyleOptions,
  g: LaidOutGroup,
  states: WordFrameState[],
  strength: number[],
  mask: MaskFrame,
  tMs: number,
  unit: number,
  accent: string,
  xf: number,
  halo?: number[],
): boolean {
  const D = getLayer(c, opts, 1);
  if (!D || !c.getTransform) return false;
  const m = c.getTransform();
  // Every layer operation covers only this group's rectangle: nothing of it can be drawn outside,
  // and a 1080p frame costs several times the group's area per pass otherwise.
  const dr = deviceRect(c, timeline, g);
  if (!dr) return true;
  const opaque = unexit(states, xf);
  const buckets = new Map<number, Set<number>>();
  strength.forEach((v, i) => {
    if (v <= 0.002) return;
    const q = Math.round(Math.min(1, v) * 256) / 256;
    let b = buckets.get(q);
    if (!b) buckets.set(q, (b = new Set()));
    b.add(i);
  });
  const { width: VW, height: VH } = timeline.video;
  for (const [sv, idx] of buckets) {
    const L = D.ctx;
    startLayer(L, m, dr);
    L.save();
    prepare(L);
    // backdrop on: a highlight pill under a word that goes behind goes behind with it.
    drawGroup(L, style, g, opaque, tMs, unit, accent, 1, (i) => idx.has(i), true, halo);
    L.restore();
    L.save();
    L.setTransform(1, 0, 0, 1, 0, 0);
    L.beginPath();
    L.rect(dr.x, dr.y, dr.w, dr.h);
    L.clip();
    L.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    L.globalCompositeOperation = 'destination-out';
    L.globalAlpha = sv;
    L.imageSmoothingEnabled = true;
    L.drawImage(mask.image, mask.sx, mask.sy, mask.sw, mask.sh, 0, 0, VW, VH);
    L.restore();
    composite(c, D, xf, dr);
  }
  // Front words of the group (and its text background / pill, if any).
  const front = (i: number) => !(strength[i]! > 0.002);
  if (!g.words.some((_, i) => front(i) && states[i]?.visible)) return true;
  const E = xf < 0.999 && xf > 0.002 ? getLayer(c, opts, 0) : null;
  if (E) {
    const L = E.ctx;
    startLayer(L, m, dr);
    L.save();
    prepare(L);
    drawGroup(L, style, g, opaque, tMs, unit, accent, 1, front, true, halo);
    L.restore();
    composite(c, E, xf, dr);
  } else {
    drawGroup(c, style, g, states, tMs, unit, accent, xf, front, true, halo);
  }
  return true;
}

/**
 * Groups on screen at tMs, each with the style it is drawn with: its own LaidOutGroup.style merged
 * over the timeline style, then the preview overrides (style switcher, ghost toggle).
 */
export function visibleGroups(
  timeline: Timeline,
  tMs: number,
  opts: Pick<DrawOptions, 'animation' | 'upcoming'> = {},
): { g: LaidOutGroup; style: StyleOptions }[] {
  const out: { g: LaidOutGroup; style: StyleOptions }[] = [];
  const frameTime = Math.round(tMs);
  for (const g of timeline.groups) {
    if (frameTime >= g.endMs || frameTime < g.startMs) continue;
    const style = applyOverrides(groupStyle(timeline.style, g), opts);
    if (frameTime >= groupVisibleFrom(g, style)) out.push({ g, style });
  }
  return out;
}

/** True when drawFrame would draw nothing at tMs (lets encoders skip work). */
export function isFrameEmpty(timeline: Timeline, tMs: number, animation?: Timeline['style']['animation']): boolean {
  return !timeline.sideLight && visibleGroups(timeline, tMs, animation ? { animation } : {}).length === 0;
}

function drawGroup(
  c: Ctx2D,
  style: Timeline['style'],
  g: LaidOutGroup,
  states: WordFrameState[],
  tMs: number,
  unit: number,
  accent: string,
  exit: number,
  /** Only these words (depth passes); all when omitted. */
  only?: (i: number) => boolean,
  /** Draw the text background and highlight pill (front pass only). */
  backdrop = true,
  /** Per word: strength of the glyph-hugging soft shadow (ghost readability floor). */
  halo?: number[],
): void {
  if (INVERT_PASS === 'mask') {
    // Mask of the video negative: the invert words only, plain white ink (no shadow, no outline).
    const plain = { ...style, stroke: { ...style.stroke, enabled: false }, shadow: { ...style.shadow, enabled: false } };
    for (let i = 0; i < g.words.length; i++) {
      const w = g.words[i];
      const st = states[i];
      if (!w || !st || !st.visible || (only && !only(i)) || !hasFx(style, w, 'invert')) continue;
      paintWord(c, plain, g, w, st, '#FFFFFF', unit, false, 0, tMs);
    }
    return;
  }
  // The halo holds for the word's life in the group: it fades in and out with the group only.
  const env = halo ? cubicOut((tMs - (g.animationStartMs ?? g.startMs)) / 130) * exit : 0;
  if (backdrop && style.textBg.enabled && style.textBg.opacity > 0) drawTextBg(c, style, g, states, tMs, unit, exit);

  // Highlight: one pill behind the spoken word, sweeping in or gliding from the previous one.
  let litIndex = -1;
  if (backdrop && style.animation === 'highlight') {
    for (let i = 0; i < g.words.length; i++) {
      const st = states[i];
      if (st && st.visible && st.highlight > 0) litIndex = i;
    }
  }
  // The pill belongs to its lit word's layer: behind the speaker with it, or in front with it.
  const pill = litIndex >= 0 && (!only || only(litIndex)) ? drawPill(c, g, states, litIndex, accent) : null;

  for (let i = 0; i < g.words.length; i++) {
    const w = g.words[i];
    const st = states[i];
    if (!w || !st || !st.visible || (only && !only(i))) continue;
    if (INVERT_PASS === 'skip' && hasFx(style, w, 'invert')) continue;
    // No drop shadow on words a pill sits behind (it would smudge the pill).
    const underPill = pill !== null && overlaps(wordRect(w, 0, 0), pill);
    paintWord(c, style, g, w, st, w.color, unit, !underPill, halo ? (halo[i] ?? 0) * env : 0, tMs);
  }

  if (pill && pill.ink > 0.01) {
    // "Ink" pass: where an accent pill sits, re-draw the words in a colour legible on it, clipped
    // to the pill, so the colour change travels with the sweep instead of popping.
    const inkColor = luminance(pill.color) > 0.45 ? '#111111' : '#FFFFFF';
    for (let i = 0; i < g.words.length; i++) {
      const w = g.words[i];
      const st = states[i];
      if (!w || !st || !st.visible || (only && !only(i)) || !overlaps(wordRect(w, 0, 0), pill)) continue;
      c.save();
      roundRect(c, pill.x, pill.y, pill.w, pill.h, pill.r);
      c.clip();
      drawWord(c, style, w, { ...st, opacity: Math.min(st.opacity, pill.alpha * pill.ink) }, inkColor, unit, false);
      c.restore();
    }
  }
  // 'bar' effect: a solid bar lands where the key word goes, on top of it, then wipes away to
  // the right and reveals it.
  for (let i = 0; i < g.words.length; i++) {
    const w = g.words[i];
    if (!w || (only && !only(i)) || !hasFx(style, w, 'bar')) continue;
    const span = barSpan(w, g, tMs, style);
    if (!span || span[1] - span[0] < 0.002) continue;
    const top = w.y - w.ascent * 0.74;
    const h = w.ascent * 0.74 + w.descent * 0.15;
    c.save();
    c.globalAlpha = exit;
    c.fillStyle = hasFx(style, w, 'invert') ? '#FFFFFF' : w.color;
    c.beginPath();
    c.rect(w.x + w.width * span[0], top, w.width * (span[1] - span[0]), h);
    c.fill();
    c.restore();
  }
}

/**
 * Text background that grows with the words: the union of the shown words' boxes, each easing
 * in from 70 % of its size, padded. Never a big empty box waiting for words to arrive.
 */
function drawTextBg(
  c: Ctx2D,
  style: Timeline['style'],
  g: LaidOutGroup,
  states: WordFrameState[],
  tMs: number,
  unit: number,
  exit: number,
): void {
  const from = groupVisibleFrom(g, style);
  const env = cubicOut((tMs - from) / 160) * exit;
  if (env <= 0.001) return;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let em = 0;
  for (let i = 0; i < g.words.length; i++) {
    const w = g.words[i];
    const st = states[i];
    if (!w || !st || (!st.visible && st.opacity <= 0)) continue;
    const k = style.animation === 'highlight' ? 1 : lerp(0.7, 1, cubicOut((tMs - wordAppearMs(w, g)) / 220));
    const r = wordRect(w, 0, 0);
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    x0 = Math.min(x0, cx - (r.w / 2) * k);
    x1 = Math.max(x1, cx + (r.w / 2) * k);
    y0 = Math.min(y0, cy - (r.h / 2) * k);
    y1 = Math.max(y1, cy + (r.h / 2) * k);
    em = Math.max(em, w.fontSizePx);
  }
  if (!Number.isFinite(x0)) return;
  const padX = 0.36 * em;
  const padY = 0.14 * em;
  c.save();
  c.globalAlpha = style.textBg.opacity * env;
  c.fillStyle = style.textBg.color;
  roundRect(c, x0 - padX, y0 - padY, x1 - x0 + 2 * padX, y1 - y0 + 2 * padY, style.textBg.radius * unit);
  c.fill();
  c.restore();
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

interface PillRect {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  alpha: number;
  /** 0..1: strength of the re-ink pass (always on: both pills re-ink the words they sit behind). */
  ink: number;
  /** The pill's colour as drawn (accent, white, or between while gliding). */
  color: string;
}

/** drawWord, through the 'glitch' effect while it runs: another face, horizontal slices shifted. */
function paintWord(
  c: Ctx2D,
  style: Timeline['style'],
  g: LaidOutGroup,
  w: LaidOutWord,
  st: WordFrameState,
  ink: string,
  unit: number,
  allowShadow: boolean,
  halo: number,
  tMs: number,
): void {
  const gl = hasFx(style, w, 'glitch') ? glitchFrame(w, g, tMs) : null;
  if (!gl) {
    drawWord(c, style, w, st, ink, unit, allowShadow, halo);
    return;
  }
  let face = w;
  if (gl.face) {
    c.save();
    c.font = `${gl.face.italic ? 'italic ' : ''}${gl.face.weight} ${w.fontSizePx}px "${gl.face.family}"`;
    const width = c.measureText(w.text).width;
    c.restore();
    face = { ...w, fontFamily: gl.face.family, fontWeight: gl.face.weight, fontStyle: gl.face.italic ? 'italic' : 'normal', x: w.x + (w.width - width) / 2, width };
  }
  const em = w.fontSizePx;
  const top = w.y - w.ascent - em * 0.1;
  const full = w.ascent + w.descent + em * 0.2;
  const n = gl.slices.length;
  for (let k = 0; k < n; k++) {
    c.save();
    c.beginPath();
    c.rect(Math.min(w.x, face.x) - em, top + (full * k) / n, Math.max(w.width, face.width) + 2 * em, full / n + 0.5);
    c.clip();
    drawWord(c, style, { ...face, x: face.x + gl.slices[k]! * em }, st, ink, unit, allowShadow, halo);
    c.restore();
  }
}

function wordRect(w: LaidOutWord, padX: number, padY: number) {
  return { x: w.x - padX, y: w.y - w.ascent - padY, w: w.width + 2 * padX, h: w.ascent + w.descent + 2 * padY };
}

const isAccentWord = (w: LaidOutWord, accent: string): boolean => w.color.toLowerCase() === accent.toLowerCase();

function drawPill(c: Ctx2D, g: LaidOutGroup, states: WordFrameState[], i: number, accent: string): PillRect | null {
  const w = g.words[i];
  const st = states[i];
  if (!w || !st) return null;
  const h = st.highlight;
  // Extra room on top only: clears the i/j tittle (it poked out above a white key-word pill)
  // without reaching into the line below.
  const pad = (word: LaidOutWord) => {
    const r = wordRect(word, 0.14 * word.fontSizePx, 0.03 * word.fontSizePx);
    const up = 0.05 * word.fontSizePx;
    return { ...r, y: r.y - up, h: r.h + up };
  };
  const cur = pad(w);
  const curDark = isAccentWord(w, accent) ? 1 : 0;
  // Glide from the previous pill-eligible word when it sits on the same line.
  const eligible = highlightEligible(g);
  let prevWord: LaidOutWord | undefined;
  for (const x of g.words) {
    if (x.index < w.index && eligible(x) && (!prevWord || x.index > prevWord.index)) prevWord = x;
  }
  let r: { x: number; y: number; w: number; h: number };
  let alpha = st.opacity;
  let dark = curDark;
  if (prevWord && prevWord.line === w.line) {
    const prev = pad(prevWord);
    r = { x: lerp(prev.x, cur.x, h), y: lerp(prev.y, cur.y, h), w: lerp(prev.w, cur.w, h), h: lerp(prev.h, cur.h, h) };
    dark = lerp(isAccentWord(prevWord, accent) ? 1 : 0, curDark, h);
  } else {
    // First pill on its line: sweep in from the word's left edge.
    r = { ...cur, w: Math.max(cur.h * 0.6, cur.w * h) };
    alpha *= Math.min(1, h * 2.5);
  }
  const radius = Math.min(r.h * 0.22, 0.14 * w.fontSizePx);
  c.save();
  const color = mix(accent, KEY_PILL, dark);
  c.globalAlpha = alpha;
  c.fillStyle = color;
  roundRect(c, r.x, r.y, r.w, r.h, radius);
  c.fill();
  c.restore();
  return { ...r, r: radius, alpha, ink: 1, color };
}

function drawWord(
  c: Ctx2D,
  style: Timeline['style'],
  w: LaidOutWord,
  st: WordFrameState,
  inkColor: string,
  unit: number,
  allowShadow: boolean,
  /** Glyph-hugging soft shadow alpha (dim-word readability floor), independent of the word's opacity. */
  halo = 0,
): void {
  const em = w.fontSizePx;
  const cap = caps(c);
  let text = w.text;
  // Typewriter: integer part of `chars` = glyphs fully shown, fraction = next glyph's opacity.
  let tail = '';
  let tailAlpha = 0;
  if (Number.isFinite(st.chars)) {
    const glyphs = Array.from(w.text);
    const full = Math.max(0, Math.floor(st.chars));
    text = glyphs.slice(0, full).join('');
    tailAlpha = Math.max(0, Math.min(1, st.chars - full));
    tail = tailAlpha > 0.01 ? (glyphs[full] ?? '') : '';
  }
  if (!text && !tail) return;
  const n = Array.from(text).length;
  let color = inkColor;

  c.save();
  c.globalAlpha = Math.max(0, Math.min(1, st.opacity));
  c.font = `${w.fontStyle === 'italic' ? 'italic ' : ''}${w.fontWeight} ${w.fontSizePx}px "${w.fontFamily}"`;

  // Scale around the word's visual centre, after the motion offset.
  const cx = w.x + w.width / 2 + st.dx;
  const cy = w.y - (w.ascent - w.descent) / 2 + st.dy;
  if (st.scale !== 1) {
    c.translate(cx, cy);
    c.scale(st.scale, st.scale);
    c.translate(-cx, -cy);
  }
  // Shadows ignore the transform: scale them by it so the preview matches the render.
  const m = c.getTransform?.();
  const devScale = m ? Math.hypot(m.a, m.b) : st.scale;

  const tracking = st.tracking > 0.01 ? st.tracking : 0;
  // Base tracking from layout (LaidOutWord.letterSpacingPx): already inside w.width, so it is
  // applied but not re-centred; only the animated extra is centred.
  const baseLs = Number(w.letterSpacingPx) || 0;
  const spacing = tracking + baseLs;
  // letterSpacing adds space after every glyph; centre the extra (n-1) gaps on the word.
  const x = w.x + st.dx - (tracking * (n - 1)) / 2;
  const y = w.y + st.dy;

  // Box decoration: a light rounded box with a soft glow behind the word; the word turns to ink.
  // Drawn before the blur clip so the glow is never cut off.
  const box = w.decoration === 'box' ? Math.max(0, Math.min(1, st.box ?? 0)) : 0;
  const decorated = box > 0.001 || (w.decoration === 'underline' && (st.underline ?? 0) > 0.001);
  // Ink extents at the drawn position (base tracking included; animated tracking centred away).
  const ink = decorated ? inkOf(c, w, x + (tracking * (n - 1)) / 2, baseLs) : null;
  if (box > 0.001 && ink) {
    drawBox(c, w, ink, st.dy, box, em, devScale);
    // Ink switches early and fast: a grey word on a half-opaque box reads as mud.
    color = mix(color, style.boxInk ?? '#111111', smoothstep(0.1, 0.5, box));
  }
  const boxed = box > 0.5;

  if (halo > 0.002) {
    // The word's own letters, blurred, darkening just around them. Drawn far off the canvas so
    // only the shadow lands; no box, no band.
    const OFF = 20000;
    c.save();
    c.globalAlpha = 1;
    if (cap.letterSpacing && baseLs) c.letterSpacing = `${baseLs.toFixed(2)}px`;
    c.fillStyle = '#000000';
    c.shadowColor = `rgba(0,0,0,${Math.min(1, halo).toFixed(4)})`;
    c.shadowBlur = HALO_BLUR_EM * em * devScale;
    c.shadowOffsetX = OFF * devScale;
    c.shadowOffsetY = 0;
    // Letters thickened by a round stroke, then blurred: dark right up to ~0.1 em from the ink,
    // fading out by ~0.25 em (a blur alone leaves the ring 1–3 px out nearly untouched).
    c.strokeStyle = '#000000';
    c.lineWidth = HALO_SPREAD_EM * em;
    c.lineJoin = 'round';
    c.strokeText(text + tail, x - OFF, y);
    c.fillText(text + tail, x - OFF, y);
    // Knock the letters themselves out of it: the dim fill keeps the picture behind it (a halo
    // under a 50 % fill turns the word grey and loses the edge contrast it is there for).
    c.shadowColor = 'rgba(0,0,0,0)';
    c.shadowBlur = 0;
    c.shadowOffsetX = 0;
    c.globalCompositeOperation = 'destination-out';
    c.fillText(text + tail, x, y);
    c.restore();
  }

  c.save(); // text pass: the blur clip and filter end with it
  if (st.blur >= MIN_BLUR_PX) {
    // Clip to the word's padded box first: a filter over the whole canvas costs ~8x more.
    const pad = st.blur * 3 + 0.1 * em;
    c.beginPath();
    c.rect(x - pad, y - w.ascent - pad, w.width + tracking * n + 2 * pad, w.ascent + w.descent + 2 * pad);
    c.clip();
    if (cap.filter) c.filter = `blur(${(st.blur * devScale).toFixed(2)}px)`;
    else c.globalAlpha *= 1 / (1 + (st.blur / em) * 4); // no ctx.filter (older Safari): fade instead
  }

  const drawText = (op: 'fill' | 'stroke') => {
    const put = (s: string, px: number) => (op === 'fill' ? c.fillText(s, px, y) : c.strokeText(s, px, y));
    if (tail) {
      // Typewriter never tracks: the shown prefix, then the fading-in next glyph.
      if (text) put(text, x);
      const a = c.globalAlpha;
      c.globalAlpha = a * tailAlpha;
      put(tail, x + (text ? c.measureText(text).width : 0));
      c.globalAlpha = a;
    } else if (spacing === 0) {
      put(text, x);
    } else if (cap.letterSpacing) {
      c.letterSpacing = `${spacing.toFixed(2)}px`;
      put(text, x);
      c.letterSpacing = '0px';
    } else {
      // Per-glyph fallback (browsers without ctx.letterSpacing).
      const glyphs = Array.from(text);
      let prefix = '';
      for (let k = 0; k < glyphs.length; k++) {
        const ch = glyphs[k] ?? '';
        put(ch, x + c.measureText(prefix).width + k * spacing);
        prefix += ch;
      }
    }
  };

  const shadow = allowShadow && style.shadow.enabled && style.shadow.opacity > 0;
  // Two-layer shadow: a soft, offset drop for depth + a tight contact shadow that keeps thin,
  // light glyphs legible on bright backgrounds.
  // A blurred word with a full shadow reads as a grey smear: bring the shadow in as focus lands.
  // Ghost words waiting dim: shadow alpha follows opacity once more (≈ opacity²), so the dim words
  // stay light instead of reading as grey mud.
  const shadowK =
    (st.blur > 0 ? Math.max(0, 1 - st.blur / (0.1 * em)) : 1) *
    (style.upcoming === 'ghost' && st.opacity < 1 ? Math.max(0, st.opacity) : 1);
  const soft = () => {
    c.shadowColor = withAlpha(style.shadow.color, style.shadow.opacity * shadowK);
    c.shadowBlur = style.shadow.blur * unit * devScale;
    c.shadowOffsetX = 0;
    c.shadowOffsetY = 0.04 * em * devScale;
  };
  const tight = () => {
    c.shadowColor = withAlpha(style.shadow.color, Math.min(1, style.shadow.opacity * 0.6 * shadowK));
    c.shadowBlur = Math.max(1, 0.035 * em * devScale);
    c.shadowOffsetX = 0;
    c.shadowOffsetY = 0.012 * em * devScale;
  };
  const none = () => {
    c.shadowColor = 'rgba(0,0,0,0)';
    c.shadowBlur = 0;
    c.shadowOffsetY = 0;
  };

  c.fillStyle = color;
  if (boxed) {
    // Ink on the box: no drop shadow (it would smudge the box).
    none();
    drawText('fill');
  } else if (style.stroke.enabled && style.stroke.width > 0) {
    // Stroke under the fill: twice the width because the fill covers the inner half.
    if (shadow) soft();
    c.strokeStyle = style.stroke.color;
    c.lineWidth = 2 * style.stroke.width * unit;
    c.lineJoin = 'round';
    drawText('stroke');
    none();
    drawText('fill');
  } else if (w.inkEdge) {
    // A close, soft contact shadow follows each glyph without changing the layout.
    c.shadowColor = withAlpha(w.inkEdge, .96 * shadowK);
    c.shadowBlur = Math.max(1, .046 * em * devScale);
    c.shadowOffsetX = c.shadowOffsetY = 0;
    drawText('fill');
    drawText('fill');
  } else if (shadow) {
    soft();
    drawText('fill');
    tight();
    drawText('fill');
  } else {
    drawText('fill');
  }
  c.restore();

  if (w.decoration === 'underline' && (st.underline ?? 0) > 0.001) {
    if (shadow) soft();
    else none();
    if (ink) drawUnderline(c, w, ink, st.dy, Math.min(1, st.underline ?? 0), w.color, em, unit);
  }
  c.restore();
}

/**
 * Decoration geometry, measured on the reference reel (frame-stepped, observation only). Lengths
 * in em of the word's size unless noted; layout mirrors these to reserve room (DECORATION in
 * src/layout/engine.ts), so change both together.
 */
/** Dim-word halo: stroke width around the letters and blur (canvas shadowBlur ≈ 2σ), in em. */
export const HALO_SPREAD_EM = 0.2;
export const HALO_BLUR_EM = 0.1;

export const DECORATION_GEOMETRY = {
  underline: {
    /** Stroke top under the baseline: max(topEm, descent + descentGapEm), where layout reports an
     *  underlined word's real ink descent in LaidOutWord.descent (0 for "humans", ≈ 0.2 em for
     *  "dystopia"), so the stroke clears y/p/g tails. Same formula as layout's DECORATION
     *  (layout contract request 7). The reel's stroke top measures 0.16–0.18 em. */
    topEm: 0.12,
    descentGapEm: 0.06,
    /** Stroke width ≈ 8 px at a 1080 px short side (reel: 7–9 px), kept within 0.025–0.07 em. */
    widthPx1080: 8,
    minWidthEm: 0.025,
    maxWidthEm: 0.07,
    /** Rise from the left end to the right end (reel ≈ 0.03 em). */
    riseEm: 0.03,
    /** Second, hairline pass: width × 0.4, this far under the main stroke, over 15–85 % of it. */
    secondOffsetEm: 0.035,
    /** Total depth reached under the stroke top (main width + rise + second pass), within the
     *  0.11 em layout reserves. */
    depthEm: 0.11,
  },
  box: {
    /** Horizontal padding from the word's ink (reel: 0.19 / 0.29 em incl. side bearings). */
    padXEm: 0.2,
    /** Vertical padding beyond the font's ascender/descender ink (reel ≈ 0.03 em). */
    padYEm: 0.03,
    /** Near-square corners (reel ≈ 0.02 em). */
    radiusEm: 0.03,
    /** Glow (shadow blur) and its alpha. */
    glowEm: 0.6,
    glowAlpha: 0.55,
  },
} as const;

/** Reference glyphs for a font's full ascender/descender ink (same box height for every word). */
const REF_GLYPHS = 'Hbdfhklgjpqy';

interface Ink {
  /** Ink left/right, absolute x. */
  l: number;
  r: number;
  /** Font ink ascent/descent from REF_GLYPHS (px). */
  fontAsc: number;
  fontDesc: number;
}

/** The word's real ink extents (measureText actual bounds), with a box-metrics fallback. */
function inkOf(c: Ctx2D, w: LaidOutWord, x0: number, spacing: number): Ink {
  const m = c.measureText(w.text);
  const n = Array.from(w.text).length;
  const extra = spacing * Math.max(0, n - 1); // ink spans the inner gaps only (no trailing gap)
  const ref = c.measureText(REF_GLYPHS);
  const has = typeof m.actualBoundingBoxRight === 'number' && typeof ref.actualBoundingBoxAscent === 'number';
  if (!has) return { l: x0, r: x0 + w.width, fontAsc: w.ascent, fontDesc: w.descent };
  return {
    l: x0 - (m.actualBoundingBoxLeft ?? 0),
    r: x0 + (m.actualBoundingBoxRight ?? w.width) + extra,
    fontAsc: ref.actualBoundingBoxAscent ?? w.ascent,
    fontDesc: ref.actualBoundingBoxDescent ?? w.descent,
  };
}

/**
 * Hand-drawn underline (geometry: DECORATION_GEOMETRY.underline): one slightly curved stroke rising
 * to the right, spanning the word's ink, plus a hairline second pass a little lower and shorter,
 * both drawn left → right with `progress`. Never crosses descenders: it starts under the word's
 * reported descent (layout gives underlined words their real ink descent).
 */
function drawUnderline(c: Ctx2D, w: LaidOutWord, ink: Ink, dy: number, progress: number, color: string, em: number, unit: number): void {
  const G = DECORATION_GEOMETRY.underline;
  const lw = Math.min(G.maxWidthEm * em, Math.max(G.minWidthEm * em, G.widthPx1080 * unit));
  const top = Math.max(G.topEm * em, Math.max(0, w.descent) + G.descentGapEm * em);
  const yc = w.y + dy + top + lw / 2;
  // Round caps reach lw/2 past each end: pull the ends in so the ink-to-ink span is kept.
  const x0 = ink.l + lw / 2;
  const x1 = Math.max(x0 + 1, ink.r - lw / 2);
  const rise = G.riseEm * em;
  // Quadratic: a touch low on the left, a slight sag, ending higher on the right (a pen swoosh).
  const main = { ax: x0, ay: yc + rise * 0.4, cx: (x0 + x1) / 2, cy: yc + rise * 0.3, bx: x1, by: yc - rise * 0.6 };
  c.strokeStyle = color;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.lineWidth = lw;
  strokeQuad(c, main, 0, progress);
  // Second pass: hairline, a little lower, starting later in the stroke and in time.
  const p2 = Math.max(0, Math.min(1, (progress - 0.25) / 0.75));
  if (p2 > 0.001) {
    const a = c.globalAlpha;
    c.globalAlpha = a * 0.6;
    c.lineWidth = Math.max(1, lw * 0.4);
    const off = G.secondOffsetEm * em;
    const second = { ax: lerp(x0, x1, 0.15), ay: lerp(main.ay, main.by, 0.15) + off, cx: main.cx, cy: main.cy + off, bx: lerp(x0, x1, 0.85), by: lerp(main.ay, main.by, 0.85) + off };
    strokeQuad(c, second, 0, p2);
    c.globalAlpha = a;
  }
}

interface Quad {
  ax: number;
  ay: number;
  cx: number;
  cy: number;
  bx: number;
  by: number;
}

/** Strokes the part [t0, t1] of a quadratic curve as a polyline (partial draws for the reveal). */
function strokeQuad(c: Ctx2D, q: Quad, t0: number, t1: number): void {
  const at = (t: number) => {
    const u = 1 - t;
    return { x: u * u * q.ax + 2 * u * t * q.cx + t * t * q.bx, y: u * u * q.ay + 2 * u * t * q.cy + t * t * q.by };
  };
  const steps = Math.max(2, Math.ceil(28 * (t1 - t0)));
  c.beginPath();
  const p0 = at(t0);
  c.moveTo(p0.x, p0.y);
  for (let i = 1; i <= steps; i++) {
    const p = at(t0 + ((t1 - t0) * i) / steps);
    c.lineTo(p.x, p.y);
  }
  c.stroke();
}

/** Box decoration (geometry: DECORATION_GEOMETRY.box): a tight, near-square box in the word colour
 * around the word's ink (font ascender/descender height, so every boxed word has the same height),
 * with a soft glow, scaling 0.94 → 1 and fading in with `box`. */
function drawBox(c: Ctx2D, w: LaidOutWord, ink: Ink, dy: number, box: number, em: number, devScale: number): void {
  const G = DECORATION_GEOMETRY.box;
  const x = ink.l - G.padXEm * em;
  const y = w.y + dy - ink.fontAsc - G.padYEm * em;
  const bw = ink.r - ink.l + 2 * G.padXEm * em;
  const bh = ink.fontAsc + ink.fontDesc + 2 * G.padYEm * em;
  const k = lerp(0.94, 1, box);
  c.save();
  c.translate(x + bw / 2, y + bh / 2);
  c.scale(k, k);
  c.translate(-(x + bw / 2), -(y + bh / 2));
  c.globalAlpha *= box;
  c.fillStyle = w.color;
  c.shadowColor = withAlpha(w.color, G.glowAlpha);
  c.shadowBlur = G.glowEm * em * devScale;
  c.shadowOffsetX = 0;
  c.shadowOffsetY = 0;
  roundRect(c, x, y, bw, bh, G.radiusEm * em);
  c.fill();
  c.restore();
}

function roundRect(c: Ctx2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  c.beginPath();
  c.moveTo(x + rr, y);
  c.lineTo(x + w - rr, y);
  c.arcTo(x + w, y, x + w, y + rr, rr);
  c.lineTo(x + w, y + h - rr);
  c.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  c.lineTo(x + rr, y + h);
  c.arcTo(x, y + h, x, y + h - rr, rr);
  c.lineTo(x, y + rr);
  c.arcTo(x, y, x + rr, y, rr);
  c.closePath();
}

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m || !m[1]) return null;
  let h = m[1];
  if (h.length === 3) h = h.replace(/./g, (ch) => ch + ch);
  const v = parseInt(h, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

export function withAlpha(color: string, a: number): string {
  const rgb = parseHex(color);
  if (!rgb) return color;
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}

/** Linear mix of two hex colours (t=0 → a, t=1 → b), as a hex string. */
export function mix(a: string, b: string, t: number): string {
  const x = parseHex(a);
  const y = parseHex(b);
  if (!x || !y) return t < 0.5 ? a : b;
  const h = (i: 0 | 1 | 2) => Math.round(lerp(x[i], y[i], Math.max(0, Math.min(1, t)))).toString(16).padStart(2, '0');
  return `#${h(0)}${h(1)}${h(2)}`;
}

/** Relative luminance 0..1 (sRGB), for picking legible text on the highlight pill. */
export function luminance(color: string): number {
  const rgb = parseHex(color);
  if (!rgb) return 1;
  const lin = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * (lin[0] ?? 0) + 0.7152 * (lin[1] ?? 0) + 0.0722 * (lin[2] ?? 0);
}

/** A pixel rectangle of the video frame. */
export interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const boundsMemo = new WeakMap<LaidOutGroup, { base: StyleOptions; r: PxRect | null }>();

/**
 * Where drawFrame can put ink for one group (video px, unaligned): the union of its words' rest
 * boxes grown by the largest motion and effects any style applies (scale ≤ 1.3 about the centre,
 * ±0.6 em travel, blur, shadow, stroke, box glow, cinematic tracking), plus text backgrounds.
 * Checked frame by frame against real drawing in draw.test.ts. Memoised per group.
 */
export function groupBounds(timeline: Timeline, g: LaidOutGroup): PxRect | null {
  const hit = boundsMemo.get(g);
  if (hit && hit.base === timeline.style) return hit.r;
  const { width: W, height: H } = timeline.video;
  const unit = Math.min(W, H) / 1080;
  const style = groupStyle(timeline.style, g);
  const fx = (style.shadow.enabled ? style.shadow.blur * unit * 1.5 : 0) + (style.stroke.enabled ? style.stroke.width * unit * 2 : 0);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const w of g.words) {
    const em = w.fontSizePx;
    const h = w.ascent + w.descent;
    const n = Array.from(w.text).length;
    const padX = 1.25 * em + 0.15 * w.width + 0.1 * em * n + fx;
    const padY = 1.25 * em + 0.15 * h + fx;
    x0 = Math.min(x0, w.x - padX);
    x1 = Math.max(x1, w.x + w.width + padX);
    y0 = Math.min(y0, w.y - w.ascent - padY);
    y1 = Math.max(y1, w.y + w.descent + padY);
  }
  const r = Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  boundsMemo.set(g, { base: timeline.style, r });
  return r;
}

/**
 * Where drawFrame can put ink over the whole timeline: the union of groupBounds, even-aligned
 * (4:2:0 chroma) and clamped to the frame; null when there is nothing to draw. The encoder draws
 * and composites only this rectangle; the rest of each frame passes through untouched.
 *
 * The width is rounded up to a multiple of 16 when the frame allows: ffmpeg 8.1's swscale takes
 * a less precise path for YUV↔RGB rows of other widths (measured on 1080p: a 1196 px wide crop
 * came back 44.6 dB against the source, ±2 levels on half the samples; 1200 px: 53.1 dB, like the
 * whole frame). The x offset doesn't matter.
 */
export function captionBounds(timeline: Timeline, align = 2, widthAlign = 16): PxRect | null {
  const { width: W, height: H } = timeline.video;
  if (timeline.sideLight) return { x: 0, y: 0, w: W, h: H };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const g of timeline.groups) {
    const r = groupBounds(timeline, g);
    if (!r) continue;
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  if (!Number.isFinite(x0)) return null;
  const ax = Math.max(0, Math.floor(x0 / align) * align);
  const ay = Math.max(0, Math.floor(y0 / align) * align);
  const bx = Math.min(W - (W % align), Math.ceil(x1 / align) * align);
  const by = Math.min(H - (H % align), Math.ceil(y1 / align) * align);
  if (bx <= ax || by <= ay) return null;
  let x = ax;
  let w = bx - ax;
  const wide = Math.ceil(w / widthAlign) * widthAlign;
  if (wide <= W) {
    // Grow to the right; slide left at the frame edge (keeping x even).
    x = Math.min(x, W - wide);
    x -= x % align;
    w = wide;
  }
  return { x, y: ay, w, h: by - ay };
}
