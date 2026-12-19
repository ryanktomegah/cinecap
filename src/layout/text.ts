// OWNER: Typography team. Text preparation before measurement: typographic apostrophes, digit
// grouping, French spacing, upper-casing, and gluing stray punctuation tokens onto their word.
import type { CaptionWord, Tier } from '../core/types.js';

export const THIN_NBSP = '\u202F'; // narrow no-break space (French ? ! : ;)
export const NBSP = '\u00A0'; // no-break space (inside French « »)
const SPACES = /[ \u00A0\u202F\u2009]/;

export interface Token {
  text: string;
  tier: Tier;
  startMs: number;
  endMs: number;
}

export interface TextOptions {
  french: boolean;
  uppercase: boolean;
  /** Locale for upper-casing ("fr", "tr"...). */
  locale?: string;
}

const CLOSING = /^[?!:;,.…»)\]%’”]+$/u;
const OPENING = /^[«(\[¿¡“‘"]+$/u;
const TIER_RANK: Record<Tier, number> = { minor: 0, normal: 1, key: 2 };

function stronger(a: Tier, b: Tier): Tier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

/**
 * French typography: narrow no-break space (U+202F) before ? ! : ; and a no-break space
 * (U+00A0, the traditional « espace insécable ») inside « », which a thin space leaves looking
 * glued at caption sizes.
 */
export function frenchSpacing(text: string): string {
  // English-style curly quotes (from typeset) become guillemets in French.
  let t = text.replace(/“/gu, '«').replace(/”/gu, '»');
  // Existing (breaking or not) space before high punctuation → narrow no-break space.
  t = t.replace(/[ \u00A0\u2009]+([?!;:])/gu, `${THIN_NBSP}$1`);
  t = t.replace(/[ \u202F\u2009]+»/gu, `${NBSP}»`);
  t = t.replace(/«[ \u202F\u2009]+/gu, `«${NBSP}`);
  // Attached high punctuation: "quoi?" → "quoi ?", "attention:" → "attention :".
  // A colon between digits (10:30) is left alone; only trailing clusters are spaced.
  t = t.replace(/([^\s\u202F\u00A0?!;:«])([?!;:]+)(?=[»”"’)]*$)/u, `$1${THIN_NBSP}$2`);
  t = t.replace(/«(?=[^\s\u202F\u00A0])/gu, `«${NBSP}`);
  t = t.replace(/([^\s\u202F\u00A0])»/gu, `$1${NBSP}»`);
  return t;
}

/** Light typographic clean-up shared by every language. */
export function typeset(text: string): string {
  return (
    text
      .trim()
      // Straight apostrophe → typographic one ("l'eau" → "l’eau", "don't" → "don’t").
      .replace(/(\p{L})'(?=\p{L}|$)/gu, '$1’')
      .replace(/^'(?=\p{L})/u, '’')
      // Straight double quotes from ASR → curly: opening at the word start, closing at its end
      // (before any trailing punctuation). French turns them into « » in frenchSpacing.
      .replace(/^"(?=\S)/u, '“')
      .replace(/(?<=\S)"(?=[.,!?;:…]*$)/u, '”')
      // Digit groups: "11 500" → "11 500" (narrow no-break space, never splits).
      .replace(/(\d)[ \u00A0](?=\d{3}(?!\d))/g, `$1${THIN_NBSP}`)
  );
}

/**
 * Words → display tokens. Pure-punctuation words that an ASR may emit on their own ("?", "»",
 * "«") are glued to their neighbour instead of being laid out as words.
 */
export function prepareTokens(words: CaptionWord[], opts: TextOptions): Token[] {
  const out: Token[] = [];
  let pendingOpen: { text: string; startMs: number } | null = null;
  for (const w of words) {
    let text = typeset(w.text);
    if (text.length === 0) continue;
    if (CLOSING.test(text) && out.length > 0) {
      const prev = out[out.length - 1]!;
      const sep = !opts.french ? '' : /^[?!:;]/u.test(text) ? THIN_NBSP : /^»/u.test(text) ? NBSP : '';
      prev.text += sep + text;
      prev.endMs = Math.max(prev.endMs, w.endMs);
      continue;
    }
    if (OPENING.test(text)) {
      pendingOpen = pendingOpen
        ? { text: pendingOpen.text + text, startMs: pendingOpen.startMs }
        : { text, startMs: w.startMs };
      continue;
    }
    let startMs = w.startMs;
    if (pendingOpen) {
      text = pendingOpen.text + text;
      startMs = Math.min(startMs, pendingOpen.startMs);
      pendingOpen = null;
    }
    out.push({ text, tier: w.tier, startMs, endMs: w.endMs });
  }
  if (pendingOpen) {
    // Opening punctuation with nothing after it: keep it on the last word.
    const last = out[out.length - 1];
    if (last) last.text += pendingOpen.text;
    else out.push({ text: pendingOpen.text, tier: 'minor', startMs: pendingOpen.startMs, endMs: pendingOpen.startMs });
  }
  for (const t of out) {
    if (opts.french) {
      t.text = frenchSpacing(t.text);
      // Inside « », a no-break space set at key size (1.5×) opens a hole; the narrow one at key
      // size matches the full one on minor/normal words, so the two sides look even.
      if (t.tier === 'key') t.text = t.text.replace(/\u00A0(?=»)/gu, THIN_NBSP).replace(/(?<=«)\u00A0/gu, THIN_NBSP);
    }
    if (opts.uppercase) t.text = t.text.toLocaleUpperCase(opts.locale);
  }
  return out;
}

const UNIT = /^(f|fcfa|cfa|xof|€|\$|£|%|eur|euros?|usd|dollars?|francs?|km|kg|g|m|cm|mm|h|min|s|ms|ans?|ml|l)[.,!?;:…\u202F]*$/iu;
const DIGITS = /\d/;

/**
 * True when a line must not break between token a and the following token b:
 * "11 | 500", "500 | F", "20 | %", "3 | km".
 */
export function noBreakBetween(a: string, b: string): boolean {
  const aNum = /\d[\d\u202F.,]*$/u.test(a);
  if (!aNum) return false;
  if (/^\d{3}(?!\d)/u.test(b)) return true;
  return UNIT.test(b);
}

/** Does the token end a clause (comma, full stop...)? Returns 0 (no), 1 (soft) or 2 (strong). */
export function clauseEnd(text: string): 0 | 1 | 2 {
  const t = text.replace(/[»”"’)\]\u202F]+$/u, '');
  if (/[.!?…]$/u.test(t)) return 2;
  if (/[,;:—–]$/u.test(t)) return 1;
  return 0;
}

export function hasLetters(text: string): boolean {
  return /\p{L}/u.test(text) || DIGITS.test(text);
}

export function isSpace(ch: string): boolean {
  return SPACES.test(ch);
}

// Words that lean on the next one: a line must not end on them ("a | large", "de | la").
const FORWARD = new Set([
  // English
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto',
  'until', 'till', 'about', 'after', 'before', 'over', 'under', 'through', 'between', 'without',
  'within', 'during', 'across', 'against', 'around', 'because', 'when', 'while', 'than',
  'my', 'your', 'his', 'her', 'our', 'their', 'its', 'this', 'these', 'those', 'and', 'or',
  'but', 'nor', 'if', 'very', 'every', 'each', 'such',
  // French
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'au', 'aux', 'à', 'en', 'par', 'pour',
  'avec', 'sans', 'sur', 'sous', 'dans', 'chez', 'vers', 'mon', 'ma', 'mes', 'ton', 'ta',
  'tes', 'son', 'sa', 'ses', 'notre', 'votre', 'nos', 'vos', 'leur', 'leurs', 'ce', 'cet',
  'cette', 'ces', 'et', 'ou', 'mais', 'ne', 'très', 'si', 'quand', 'comme', 'que', 'qui',
  'dont', 'depuis', 'pendant', 'parce', 'entre', 'contre', 'après', 'avant', 'chaque', 'jusqu’',
]);

/** True for articles, prepositions, conjunctions, possessives, and elided forms (l’, d’, qu’). */
export function bindsForward(text: string): boolean {
  if (/[’'](?=[»”"\u202F]*$)/u.test(text)) return true;
  if (clauseEnd(text) > 0) return false;
  const w = text.toLowerCase().replace(/[^\p{L}’']/gu, '');
  return FORWARD.has(w);
}

const FR_WORDS = new Set([
  'le', 'la', 'les', 'de', 'des', 'du', 'et', 'est', 'un', 'une', 'que', 'qui', 'pas', 'je', 'tu',
  'vous', 'nous', 'ça', 'pour', 'dans', 'avec', 'sur', 'au', 'aux', 'mais', 'ce', 'cette', 'on',
  'il', 'elle', 'c’est', "c'est", 'très', 'plus', 'mon', 'ma', 'mes', 'votre', 'notre', 'sont',
]);

/** Guess French from the words themselves (used when no language is given). */
export function looksFrench(texts: string[]): boolean {
  if (texts.length === 0) return false;
  if (texts.some((t) => /[«»]/u.test(t))) return true;
  let hits = 0;
  for (const t of texts) {
    const w = t.toLowerCase().replace(/[^\p{L}’']/gu, '');
    if (FR_WORDS.has(w)) hits++;
  }
  return hits / texts.length >= 0.12;
}
