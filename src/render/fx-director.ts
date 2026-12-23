// The effect director: one look per video, its key-word effects mixed by meaning.
//
// An editor does not put every effect on every key word, and does not switch caption styles mid
// video either. The look stays; a few moments get an accent, chosen by what the caption is doing:
// a punchline inverts, a number gets a bar, a question glitches, a sentence-final key word in an
// ordinary line may get a bar or a glitch. Each effect stays rare (at most EFFECT_MAX in any
// 30 s, never twice in a row, accents at least ACCENT_GAP_MS apart), and quiet asides get none.
//
// The choice is written to each word's own `fx` (the "directed" field), so the timeline JSON shows
// it, `cinecap render` reproduces it, a person can still change it by hand, and sounds follow it.
import type { KeyFx } from './fx.js';
import type { LaidOutGroup, LaidOutWord, Timeline, Treatment } from '../core/types.js';
import { wordAppearMs } from './animate.js';

/** Effects to try for a caption doing this, best first. Asides get none. */
const PREFERENCE: Record<Treatment, readonly KeyFx[]> = {
  punch: ['invert', 'glitch', 'bar'],
  stat: ['bar', 'invert'],
  question: ['glitch', 'bar'],
  plain: ['bar', 'glitch'],
  aside: [],
};
/** Any one effect at most this many times in any 30 s. */
export const EFFECT_MAX = 2;
/** Two accents at least this far apart: an effect is an accent, not a rhythm. */
export const ACCENT_GAP_MS = 4000;
const WINDOW_MS = 30000;

/** The word a caption's accent goes on: its last key word (where the sentence lands). */
function accentWord(g: LaidOutGroup): LaidOutWord | undefined {
  const keys = g.words.filter((w) => w.tier === 'key');
  return keys[keys.length - 1];
}

/** A plain line is a candidate only when its key word ends a sentence or clause. */
const landsHard = (w: LaidOutWord) => /[.!?,;:]["”’)]*$/.test(w.text);

/**
 * A caption's role when the look ran no director: read from the text itself. A question mark is
 * a question, a digit or number word a stat, a key word that ends the sentence a punchline.
 */
function inferRole(g: LaidOutGroup, w: LaidOutWord): Treatment {
  const text = g.words.map((x) => x.text).join(' ');
  if (/\?/.test(text)) return 'question';
  if (/\d|%|\b(hundred|thousand|million|billion|percent)\b/i.test(text)) return 'stat';
  if (/[.!]["”’)]*$/.test(w.text)) return 'punch';
  return 'plain';
}

/**
 * Picks key-word effects for the whole timeline, in place. Does nothing when any word already
 * carries its own `fx` (a hand-directed timeline wins). `allowed` limits the effects it may use.
 */
export function directEffects(timeline: Timeline, allowed: readonly KeyFx[] = ['invert', 'bar', 'glitch']): void {
  if (timeline.groups.some((g) => g.words.some((w) => w.fx))) return;
  const used: Array<{ fx: KeyFx; atMs: number }> = [];
  for (const g of timeline.groups) {
    // Do not punctuate protected dialogue or a reflective line with a surprise glitch.
    if (g.visual && !['impact', 'figure', 'contrast'].includes(g.visual.role)) continue;
    if (g.visual && ['tight', 'fast', 'rest', 'simplified'].includes(g.visual.fit)) continue;
    const w = accentWord(g);
    if (!w) continue;
    const role = g.treatment ?? inferRole(g, w);
    if (role === 'plain' && !landsHard(w)) continue;
    const at = wordAppearMs(w, g);
    const last = used[used.length - 1];
    if (last && at - last.atMs < ACCENT_GAP_MS) continue;
    const fx = PREFERENCE[role].find(
      (f) =>
        allowed.includes(f) &&
        f !== last?.fx &&
        used.filter((u) => u.fx === f && at - u.atMs < WINDOW_MS).length < EFFECT_MAX,
    );
    if (!fx) continue;
    used.push({ fx, atMs: at });
    w.fx = [fx];
  }
  // Every other word is directed to nothing, so no key word falls back to style.fx.
  for (const g of timeline.groups) for (const w of g.words) w.fx ??= [];
}
