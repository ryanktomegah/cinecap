// OWNER: Motion & Render team. Pure per-word animation: (style, word, group, t) → WordFrameState.
// No DOM, no Node: this file is bundled into the browser preview unchanged.
//
// Timing model (all styles):
//   appear  = max(group.startMs, word.startMs - LEAD_MS)   word enters as it is spoken
//   exit    = [group.endMs - EXIT_MS, group.endMs)          whole group leaves together
//   visible = appear <= t < group.endMs                     (highlight / ghost: group.startMs <= t)
// The exit finishes *by* group.endMs so back-to-back groups never overlap in one region, and the
// lead is clamped to the group start so a word never shows before its own group.

import type { AnimationStyle, LaidOutGroup, LaidOutWord, StyleOptions, Tier, WordFrameState } from '../core/types.js';
import { clamp01, cubicOut, expoOut, lerp, quadIn, quadOut, quartOut, smoothstep, spring } from './easing.js';

/** Words start entering this long before they are spoken (perceived sync). */
export const LEAD_MS = 40;
/** Group exit: fade (+ slight shrink and upward drift for the motion styles), ending exactly at
 * group.endMs. 180 ms, measured on the reference reel (150–200 ms). */
export const EXIT_MS = 180;
/** Shortest exit, used when the last word is spoken right before the group ends. */
export const MIN_EXIT_MS = 60;
/** The last word is held fully on screen at least this long before the exit starts (if it fits). */
export const LAST_WORD_HOLD_MS = 160;
/** Highlight style: dim level of not-yet-spoken words. */
export const HIGHLIGHT_DIM = 0.45;
/** style.upcoming = 'ghost': default opacity of not-yet-spoken words. */
export const GHOST_OPACITY = 0.35;
/** Ghost words flip from dim to full over this long once spoken. */
export const GHOST_FLIP_MS = 100;
/** Underline decoration: starts this long after the word appears, draws over UNDERLINE_DRAW_MS. */
export const UNDERLINE_DELAY_MS = 150;
export const UNDERLINE_DRAW_MS = 200;
/** Box decoration: box + glow come in over this long from the word's appearance. */
export const BOX_IN_MS = 140;

export const ANIMATION_STYLES: readonly AnimationStyle[] = [
  'pop',
  'slide',
  'fade',
  'bounce',
  'typewriter',
  'wave',
  'cinematic',
  'highlight',
  'float',
  'slam',
  'focus',
  'press',
];

/** Entrance duration per style and tier (ms). Key words get a slightly longer, stronger entrance. */
export const ENTER_MS: Record<AnimationStyle, Record<Tier, number>> = {
  pop: { minor: 260, normal: 320, key: 380 },
  slide: { minor: 360, normal: 420, key: 480 },
  fade: { minor: 140, normal: 160, key: 200 },
  bounce: { minor: 380, normal: 440, key: 500 },
  typewriter: { minor: 0, normal: 0, key: 0 }, // driven by the word's spoken duration
  wave: { minor: 260, normal: 320, key: 380 },
  cinematic: { minor: 400, normal: 480, key: 560 },
  highlight: { minor: 140, normal: 160, key: 180 },
  float: { minor: 280, normal: 320, key: 380 },
  slam: { minor: 140, normal: 160, key: 200 },
  press: { minor: 120, normal: 165, key: 240 },
  focus: { minor: 110, normal: 150, key: 240 },
};

/** Pop: start scale and peak overshoot (fraction of travel) per tier. normal = 0.72 → 1.06 → 1. */
const POP: Record<Tier, { from: number; overshoot: number }> = {
  minor: { from: 0.8, overshoot: 0.04 / 0.2 }, // 0.80 → 1.04 → 1
  normal: { from: 0.72, overshoot: 0.06 / 0.28 }, // 0.72 → 1.06 → 1
  key: { from: 0.68, overshoot: 0.07 / 0.32 }, // 0.68 → 1.07 → 1
};
const POP_OPACITY_MS = 90;
const POP_SETTLE = 4.6;

const SLIDE_EM: Record<Tier, number> = { minor: 0.28, normal: 0.35, key: 0.42 };
// Small drop: words sit on stacked lines, a long fall would cross the line above.
const BOUNCE_EM: Record<Tier, number> = { minor: 0.18, normal: 0.22, key: 0.26 };
const BOUNCE_OVERSHOOT = 0.16;

const WAVE_AMP_EM = 0.035;
const WAVE_PERIOD_MS = 1800;
// Small phase step: neighbours move almost together (a travelling swell), baselines never zig-zag.
const WAVE_PHASE = 0.45;

const CINE = { blurEm: 0.2, trackingEm: 0.18, scale: 1.06 }; // blur 0.2em ≈ 14 px at 70 px type

const TYPE_MIN_PER_CHAR = 22;
const TYPE_MAX_PER_CHAR = 60;
/** The reveal ends before the word does, so text never trails the voice. */
const TYPE_SPOKEN_SHARE = 0.85;

// Float: measured on the reel, words fade in over ~130 ms with a small blur clearing; big key
// words land over ~200 ms (blur → sharp) with a slight scale-up.
const FLOAT = {
  riseEm: { minor: 0.12, normal: 0.12, key: 0.08 } as Record<Tier, number>,
  blurEm: 0.065, // ≈ 4 px at 60 px type
  opacityMs: { minor: 120, normal: 130, key: 200 } as Record<Tier, number>,
  focusMs: { minor: 160, normal: 180, key: 220 } as Record<Tier, number>,
  keyScaleFrom: 0.94,
};
// Slam: fast, confident scale-down onto the line. Every word also clears a small blur (the reel
// shows small words arriving dim and soft, key words one blurred frame before landing sharp).
const SLAM = {
  from: { minor: 1.1, normal: 1.12, key: 1.16 } as Record<Tier, number>,
  blurEm: { minor: 0.06, normal: 0.06, key: 0.05 } as Record<Tier, number>,
  focusMs: { minor: 80, normal: 80, key: 100 } as Record<Tier, number>,
  opacityMs: 50,
};
/** Ghost words carry at most this much of the entrance blur while waiting (soft, not smeared). */
const GHOST_BLUR_EM = 0.02;

/** A block that arrives whole: fade, and a rise of this many em of its smallest word. */
export const BLOCK_FADE_MS = 560;
export const BLOCK_RISE_MS = 660;
export const BLOCK_RISE_EM = 0.8;
/** Heavy words of a lockup fade in over this long. */
export const LOCKUP_FADE_MS = 300;

/** Styles whose exit is a plain fade (the reel's calm looks); the others also shrink and drift. */
const FADE_ONLY_EXIT: ReadonlySet<AnimationStyle> = new Set(['float', 'slam', 'focus', 'press']);

const EXIT_SCALE = 0.04;
const EXIT_DRIFT_EM = 0.08;

export const HIDDEN: WordFrameState = Object.freeze({
  visible: false,
  opacity: 0,
  scale: 1,
  dx: 0,
  dy: 0,
  blur: 0,
  chars: Number.POSITIVE_INFINITY,
  highlight: 0,
  tracking: 0,
}) as WordFrameState;

export function wordAppearMs(word: LaidOutWord, group: LaidOutGroup): number {
  return Math.max(group.animationStartMs ?? group.startMs, word.startMs - LEAD_MS);
}

/** Which words a group shows before they are spoken: an animation name, or the style itself. */
export type ShowMode = AnimationStyle | Pick<StyleOptions, 'animation' | 'upcoming' | 'plain'>;

/** True when every word of a group is on screen from the group start (highlight, ghost words). */
export function showsWholeGroup(mode: ShowMode): boolean {
  if (typeof mode === 'string') return mode === 'highlight';
  return mode.animation === 'highlight' || mode.upcoming === 'ghost' || mode.plain === true;
}

/** First moment anything of this group is drawn. */
export function groupVisibleFrom(group: LaidOutGroup, mode: ShowMode): number {
  if (showsWholeGroup(mode)) return group.startMs;
  let first = Number.POSITIVE_INFINITY;
  for (const w of group.words) first = Math.min(first, wordAppearMs(w, group));
  return Number.isFinite(first) ? Math.max(group.startMs, first) : group.startMs;
}

/**
 * Exit start: normally EXIT_MS before the end, but never while the last word is still being
 * spoken (speech keeps a group up ~180 ms past its last word, so a long final word would otherwise
 * fade mid-word), and the last word gets LAST_WORD_HOLD_MS on screen to land (fast, back-to-back
 * speech). Either way the exit compresses down to MIN_EXIT_MS (speech's contract request 2).
 */
export function exitStartMs(group: LaidOutGroup): number {
  const startMs = group.animationStartMs ?? group.startMs;
  const endMs = group.animationEndMs ?? group.endMs;
  let hold = startMs;
  for (const w of group.words) hold = Math.max(hold, wordAppearMs(w, group) + LAST_WORD_HOLD_MS, w.endMs);
  const ideal = endMs - EXIT_MS;
  const start = Math.max(ideal, Math.min(hold, endMs - MIN_EXIT_MS));
  return Math.max(startMs, start);
}

/** Code points, so typewriter never splits a surrogate pair. */
export function charCount(text: string): number {
  return Array.from(text).length;
}

/** Duration over which the typewriter reveals a word: its spoken length, clamped per character. */
export function typewriterRevealMs(word: LaidOutWord): number {
  const n = Math.max(1, charCount(word.text));
  const spoken = Math.max(0, word.endMs - word.startMs) * TYPE_SPOKEN_SHARE + LEAD_MS;
  return Math.round(Math.min(n * TYPE_MAX_PER_CHAR, Math.max(n * TYPE_MIN_PER_CHAR, spoken)));
}

/**
 * Animation state of one word at time tMs. Pure and deterministic: the same inputs always give the
 * same state (no clocks, no randomness), so a frame can be re-rendered or seeked to exactly.
 */
export function wordState(style: StyleOptions, word: LaidOutWord, group: LaidOutGroup, tMs: number): WordFrameState {
  const anim = style.animation;
  // Cuts are stored in integer milliseconds. A 30 fps frame at 65766.667 ms belongs
  // to the placement slice beginning at 65767 ms, not the preceding camera angle.
  const frameTime = Math.round(tMs);
  if (frameTime >= group.endMs || frameTime < group.startMs) return HIDDEN;
  // A plain caption swaps in and out whole: measured on edited videos, the quiet captions between
  // composed ones have no animation at all.
  if (style.plain) return { visible: true, opacity: 1, scale: 1, dx: 0, dy: 0, blur: 0, chars: Number.POSITIVE_INFINITY, highlight: 0, tracking: 0 };
  const appear = wordAppearMs(word, group);
  const ghost = style.upcoming === 'ghost' && anim !== 'highlight';
  if (!showsWholeGroup(style) && tMs < appear) return HIDDEN;
  const s = entrance(style, word, group, tMs, appear);

  if (ghost) {
    // Ghost words: the whole group is on screen dim from its start; a word flips to full as it is
    // spoken. Only opacity and blur animate (no position jump in an already-placed block).
    const ghostA = style.ghostOpacity ?? GHOST_OPACITY;
    const groupIn = cubicOut((tMs - (group.animationStartMs ?? group.startMs)) / 130);
    const em = word.fontSizePx;
    const restBlur = Math.min(entrance(style, word, group, appear, appear).blur, GHOST_BLUR_EM * em);
    const dt = tMs - appear;
    s.scale = 1;
    s.dx = 0;
    s.dy = 0;
    s.tracking = 0;
    s.chars = Number.POSITIVE_INFINITY;
    if (dt < 0) {
      s.opacity = groupIn * ghostA;
      s.blur = restBlur;
    } else {
      s.opacity = groupIn * lerp(ghostA, 1, quadOut(dt / GHOST_FLIP_MS));
      s.blur = Math.min(s.blur, restBlur);
    }
  }

  // Key-word decorations (resolved per word by layout), timed from when the word is spoken.
  if (word.decoration === 'underline') {
    // Cubic-out: a pen stroke starts fast and eases into its end.
    s.underline = cubicOut((tMs - appear - UNDERLINE_DELAY_MS) / UNDERLINE_DRAW_MS);
  } else if (word.decoration === 'box') {
    s.box = tMs < appear ? 0 : expoOut((tMs - appear) / BOX_IN_MS, 8);
  }

  // Shared group exit: accelerate away (ease-in); motion styles also shrink and drift up.
  const ex = exitStartMs(group);
  if (tMs >= ex) {
    const em = word.fontSizePx;
    const q = quadIn((tMs - ex) / Math.max(1, (group.animationEndMs ?? group.endMs) - ex));
    s.opacity *= 1 - q;
    if (!FADE_ONLY_EXIT.has(anim) && !ghost) {
      s.scale *= 1 - EXIT_SCALE * q;
      s.dy -= EXIT_DRIFT_EM * em * q;
    }
    if (anim === 'cinematic') s.blur += 0.06 * em * q;
  }

  // Fully transparent frames report visible=false but keep their motion values (useful to tools).
  if (s.opacity <= 0.001) s.visible = false;
  return s;
}

/** The style's own entrance at tMs (before ghost, decorations and exit are applied). */
function entrance(style: StyleOptions, word: LaidOutWord, group: LaidOutGroup, tMs: number, appear: number): WordFrameState {
  const anim = style.animation;

  const em = word.fontSizePx;
  const tier = word.tier;
  const s: WordFrameState = {
    visible: true,
    opacity: 1,
    scale: 1,
    dx: 0,
    dy: 0,
    blur: 0,
    chars: Number.POSITIVE_INFINITY,
    highlight: 0,
    tracking: 0,
  };
  const dt = tMs - appear;

  switch (anim) {
    case 'pop':
    case 'wave': {
      const p = clamp01(dt / ENTER_MS[anim][tier]);
      const cfg = POP[tier];
      s.scale = lerp(cfg.from, 1, spring(p, cfg.overshoot, POP_SETTLE));
      s.opacity = quadOut(dt / POP_OPACITY_MS);
      if (anim === 'wave') {
        // Bob eases in after the entrance lands so the two motions never fight.
        const enter = ENTER_MS.wave[tier];
        const ramp = smoothstep(enter * 0.6, enter + 420, dt);
        const phase = (2 * Math.PI * dt) / WAVE_PERIOD_MS + word.index * WAVE_PHASE;
        s.dy = -WAVE_AMP_EM * em * Math.sin(phase) * ramp;
      }
      break;
    }
    case 'slide': {
      const d = ENTER_MS.slide[tier];
      const p = clamp01(dt / d);
      // k=7 (not 10): the rise stays visible across the duration instead of landing in 3 frames.
      s.dy = SLIDE_EM[tier] * em * (1 - expoOut(p, 7));
      s.opacity = cubicOut(dt / (d * 0.55));
      break;
    }
    case 'fade': {
      if (style.lockup && style.lockup !== 'none' && style.lockupMotion === 'block') {
        // Measured on stacked blocks: one fade and one rise for the whole block, decelerating, and
        // each later word cuts on inside it at whatever strength the block has reached.
        let first = Number.POSITIVE_INFINITY;
        let small = Number.POSITIVE_INFINITY;
        for (const w of group.words) {
          first = Math.min(first, wordAppearMs(w, group));
          small = Math.min(small, w.fontSizePx);
        }
        const bt = tMs - first;
        s.opacity = quadOut(bt / BLOCK_FADE_MS);
        s.dy = BLOCK_RISE_EM * small * (1 - cubicOut(bt / BLOCK_RISE_MS));
        break;
      }
      if (style.lockup && style.lockup !== 'none') {
        // Measured on composed blocks: glue words cut on, heavy words reach full ink in about nine
        // frames at 30 fps along 1 − (1 − t)², in place.
        s.opacity = tier === 'minor' ? 1 : quadOut(dt / LOCKUP_FADE_MS);
        break;
      }
      const remaining = Math.max(1, (group.animationEndMs ?? group.endMs) - appear);
      const duration = style.editorial ? Math.min(ENTER_MS.fade[tier], remaining * 0.45) : ENTER_MS.fade[tier];
      s.opacity = cubicOut(dt / duration);
      break;
    }
    case 'bounce': {
      const d = ENTER_MS.bounce[tier];
      const p = clamp01(dt / d);
      // Falls from above, passes rest once by BOUNCE_OVERSHOOT of the drop, settles.
      s.dy = -BOUNCE_EM[tier] * em * (1 - spring(p, BOUNCE_OVERSHOOT, 5.2));
      s.opacity = quadOut(dt / 110);
      break;
    }
    case 'typewriter': {
      const n = charCount(word.text);
      const reveal = typewriterRevealMs(word);
      const p = dt / reveal;
      // Fractional: the integer part is fully shown, the fraction is the next glyph's opacity, so
      // each character fades in over its slot instead of blinking on.
      s.chars = p >= 1 ? Number.POSITIVE_INFINITY : Math.min(n, p * n + 0.35);
      break;
    }
    case 'cinematic': {
      const d = ENTER_MS.cinematic[tier];
      const p = clamp01(dt / d);
      // Focus and tracking resolve in the first 65 % (legible while spoken, no collisions with
      // neighbours); scale keeps settling over the full duration for the slow "title" finish.
      const focus = expoOut(p / 0.65, 8);
      s.blur = CINE.blurEm * em * (1 - focus);
      s.tracking = CINE.trackingEm * em * (1 - focus);
      s.scale = lerp(CINE.scale, 1, expoOut(p, 8));
      s.opacity = quartOut(dt / (d * 0.6));
      break;
    }
    case 'highlight': {
      // Group fades in dimmed; each word brightens and takes the accent box while it is spoken.
      const groupIn = cubicOut((tMs - (group.animationStartMs ?? group.startMs)) / 160);
      // Minor words brighten but never take the pill (a pill on "in" is noise); it glides past them.
      const eligible = highlightEligible(group);
      const next = nextWord(group, word, eligible);
      const nextAppear = next ? wordAppearMs(next, group) : Number.POSITIVE_INFINITY;
      const spoken = tMs >= appear;
      const lit = spoken ? quadOut(dt / 120) : 0;
      s.opacity = groupIn * lerp(HIGHLIGHT_DIM, 1, lit);
      s.scale = lerp(0.98, 1, groupIn);
      if (spoken && tMs < nextAppear && eligible(word)) s.highlight = expoOut(dt / ENTER_MS.highlight[tier], 8);
      break;
    }
    case 'float': {
      const p = clamp01(dt / ENTER_MS.float[tier]);
      const e = expoOut(p, 7);
      s.dy = FLOAT.riseEm[tier] * em * (1 - e);
      s.blur = FLOAT.blurEm * em * (1 - expoOut(dt / FLOAT.focusMs[tier], 6));
      s.opacity = cubicOut(dt / FLOAT.opacityMs[tier]);
      if (tier === 'key') s.scale = lerp(FLOAT.keyScaleFrom, 1, e);
      break;
    }
    case 'press': {
      // Land before a short page disappears. A cut only changes the placement.
      const remaining = Math.max(1, (group.animationEndMs ?? group.endMs) - appear);
      const p = clamp01(dt / Math.min(ENTER_MS.press[tier], remaining * 0.62));
      s.scale = lerp(tier === 'key' ? 0.78 : 0.92, 1, cubicOut(p));
      s.opacity = smoothstep(0, 0.52, p);
      break;
    }
    case 'focus': {
      if (style.editorial && style.upcoming !== 'ghost') {
        // Reference fades reach full ink in about four to six frames at 30 fps.
        // Focus can trail that fade across the next word on a held display line.
        const remaining = Math.max(1, (group.animationEndMs ?? group.endMs) - appear);
        const compact = style.editorial === 'compact';
        const fade = Math.min(compact ? 135 : 205, remaining * 0.48);
        const held = !compact && tier === 'key' && remaining > 550;
        const cascade = compact && group.words.length >= 3 && group.words.every((w, i) => w.line === i);
        const settle = Math.min(cascade ? 620 : held ? 490 : fade * 1.6, remaining * 0.73);
        const motion = 1 - smoothstep(0, settle, dt);
        s.opacity = smoothstep(0, fade, dt);
        s.blur = (cascade ? 0.15 : held ? 0.09 : compact ? 0.022 : 0.06) * em * motion;
        s.dy = -0.065 * em * motion;
        break;
      }
      // Fast speech shortens the pull into focus. Use the unsplit word clock across cuts.
      const d = Math.min(ENTER_MS.focus[tier], Math.max(80, word.endMs - appear));
      const e = cubicOut(dt / d);
      s.blur = (tier === 'key' ? 0.085 : 0.045) * em * (1 - e);
      s.opacity = quadOut(dt / (d * 0.55));
      if (tier === 'key') s.scale = lerp(0.94, 1, e);
      break;
    }
    case 'slam': {
      const d = ENTER_MS.slam[tier];
      const e = expoOut(dt / d, 7);
      s.scale = lerp(SLAM.from[tier], 1, e);
      // Opaque within 50 ms so the oversized frame is seen; focus lands by ~80–100 ms.
      s.opacity = quadOut(dt / SLAM.opacityMs);
      s.blur = SLAM.blurEm[tier] * em * (1 - expoOut(dt / SLAM.focusMs[tier], 6));
      break;
    }
  }
  return s;
}

function nextWord(group: LaidOutGroup, word: LaidOutWord, eligible: (w: LaidOutWord) => boolean): LaidOutWord | undefined {
  let best: LaidOutWord | undefined;
  for (const w of group.words) {
    if (w.index > word.index && eligible(w) && (!best || w.index < best.index)) best = w;
  }
  return best;
}

/** Highlight style: which words take the pill (non-minor ones; all of them if the group has no other). */
export function highlightEligible(group: LaidOutGroup): (w: LaidOutWord) => boolean {
  const anyMajor = group.words.some((w) => w.tier !== 'minor');
  return anyMajor ? (w) => w.tier !== 'minor' : () => true;
}

/** Groups that draw anything at tMs (cheap pre-filter for renderers). */
/**
 * Groups visible at tMs. `mode` is the timeline style (each group's own `style` is merged over it,
 * so ghost/animation may differ per group), or an animation name that applies to every group.
 */
export function activeGroups(groups: readonly LaidOutGroup[], mode: ShowMode, tMs: number): LaidOutGroup[] {
  const out: LaidOutGroup[] = [];
  const frameTime = Math.round(tMs);
  for (const g of groups) {
    if (frameTime >= g.endMs) continue;
    const m: ShowMode =
      typeof mode === 'string' || !g.style
        ? mode
        : { animation: g.style.animation ?? mode.animation, upcoming: g.style.upcoming ?? mode.upcoming };
    if (frameTime >= groupVisibleFrom(g, m)) out.push(g);
  }
  return out;
}

// ───────────────────────── Per-group style (director) ─────────────────────────

const merged = new WeakMap<LaidOutGroup, { base: StyleOptions; style: StyleOptions }>();

/**
 * The style a group is drawn with: LaidOutGroup.style merged over the timeline style (nested
 * effect blocks merge key by key, like the pipeline's mergeStyle). Memoised per group.
 */
export function groupStyle(base: StyleOptions, g: LaidOutGroup): StyleOptions {
  const o = g.style;
  if (!o) return base;
  const hit = merged.get(g);
  if (hit && hit.base === base) return hit.style;
  const style: StyleOptions = {
    ...base,
    ...o,
    textBg: { ...base.textBg, ...o.textBg },
    stroke: { ...base.stroke, ...o.stroke },
    shadow: { ...base.shadow, ...o.shadow },
    typeScale: o.typeScale ? { ...base.typeScale, ...o.typeScale } : base.typeScale,
  };
  merged.set(g, { base, style });
  return style;
}

/** Preview overrides (style switcher, ghost toggle) applied on top of the merged group style. */
export interface StyleOverrides {
  animation?: AnimationStyle;
  upcoming?: 'hidden' | 'ghost';
}

export function applyOverrides(style: StyleOptions, o: StyleOverrides | undefined): StyleOptions {
  if (!o || (o.animation === undefined && o.upcoming === undefined)) return style;
  return { ...style, animation: o.animation ?? style.animation, upcoming: o.upcoming ?? style.upcoming };
}
