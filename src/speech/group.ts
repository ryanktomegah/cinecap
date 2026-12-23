// OWNER: Speech team. Words → caption pages. Pure and deterministic.
//
// Grouping is a shortest-path over break positions (dynamic programming), not a greedy scan:
// every candidate page gets a cost (too short/long, a sentence or comma swallowed inside it, a
// dangling "the"/"de" at its end, a mid-phrase cut not at a pause...) and the cheapest overall
// split wins. Hard limits (maxWords, maxChars, maxGroupMs, pauses ≥ breakOnPauseMs) are never
// crossed, except that one over-long word may stand alone.
//
// Hesitant speech ("And… [1 s] I promise", "you know," for 0.2 s) needs two more rules: a page
// made only of a filler word may bridge a pause up to `bridgeMs` to join its neighbour (the
// pause no longer forces a split there), and a page on screen for less than `minLifeMs` costs
// extra, so the DP merges it or borrows words from the next page. Scene cuts are hard splits.
import { DEFAULT_GROUPING, type CaptionGroup, type GroupingOptions, type Word } from '../core/types.js';
import { LINKERS, NUMBER_WORDS, fillerMask, minorFor } from './lexicon.js';
import { coreOf, endsClause, endsSentence } from './text.js';

/** Shared GroupingOptions plus speech-only extras the pipeline may pass. */
export type GroupWordsOptions = Partial<GroupingOptions> & {
  /** Scene cuts (ms): no page holds words from both sides of a cut, and none stays on screen past one. */
  cutsMs?: number[];
  /** Transcript language, for the filler / function-word lists (both EN and FR when absent). */
  language?: string;
  /** A page shown for less than this costs extra (merged or re-split when possible). [700] */
  minLifeMs?: number;
  /** Prefer breaks where the last word has time to resolve before the next page. */
  minTailMs?: number;
  /** Weight of a page ending on a function word ("the", "of", "and"). [1] */
  danglingScale?: number;
  /** Longest pause a filler-only stretch may bridge to join its neighbour. [1500] */
  bridgeMs?: number;
};

export const MIN_LIFE_MS = 700;
export const BRIDGE_MS = 1500;
/** A page that is a single function word or only fillers ("And", "you know,"). */
const FILLER_PAGE_COST = 12;
/** A two-word page of function words only ("it's just,"). */
const FRAGMENT_COST = 4;
/** Cost of a page shown for 0 ms; scales down linearly to 0 at minLifeMs. */
const SHORT_LIFE_COST = 8;
/** Cost of bridging a pause ≥ breakOnPauseMs (grows by up to +2 at bridgeMs). A filler leans on
 *  what follows ("And… I promise"), so carrying it forward is cheaper than tacking it on behind. */
const BRIDGE_FORWARD_COST = 3;
const BRIDGE_BACK_COST = 5;

/** The render layer wants the last word of a page on screen at least this long when timing allows. */
export const MIN_LAST_WORD_VIEW_MS = 250;
/**
 * Render fades a page out over the last 180 ms before group.endMs (animate.ts EXIT_MS). When timing
 * allows, a page ends at least this long after its last word ends, so it is not fading while that
 * word is still being said; the next page's lead-in is trimmed for it (never past its first word).
 */
export const EXIT_PAD_MS = 180;

const QUANT_MODIFIERS = new Set([
  'only', 'just', 'about', 'around', 'nearly', 'almost', 'over', 'under', 'than', 'least', 'most', 'some', 'even',
  'seulement', 'environ', 'presque', 'plus', 'moins', 'que', 'juste', 'même', 'près',
]);

const COMPLEMENT = new Set(['of', 'de', 'du', 'des', "d'"]);

/** Prepositions that take a verb form: "of booking", "for building", "de faire", "pour aller". */
const PREPOSITIONS = new Set([
  'of', 'to', 'in', 'on', 'at', 'by', 'for', 'from', 'with', 'into', 'about', 'without', 'than',
  'de', "d'", 'à', 'pour', 'sans', 'par', 'avant', 'après',
]);
/** -ing words that are usually nouns, not verb forms. */
const ING_NOUNS = new Set(['thing', 'things', 'something', 'nothing', 'anything', 'everything', 'morning', 'evening', 'ceiling', 'during', 'king', 'ring', 'spring', 'string', 'wing', 'wedding', 'sibling']);

/**
 * "of booking", "for building", "de faire": a preposition + a verb form (gerund / infinitive). Such
 * a pair opens a verb phrase whose object follows, so a page should not end on it while the phrase
 * goes on ("the energy bill of running | the machines"). A preposition + noun is complete ("the
 * result of humans | telling AI…", the reference reel's own break).
 */
const DETERMINERS = new Set([
  'the', 'a', 'an', 'my', 'your', 'his', 'her', 'its', 'our', 'their', 'this', 'that', 'these', 'those', 'some', 'any',
  'le', 'la', 'les', "l'", 'un', 'une', 'des', 'du', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses', 'ce', 'cet', 'cette', 'ces', 'notre', 'votre', 'leur', 'leurs',
]);

const isVerbForm = (core: string) =>
  (/^[a-z]{3,}ing$/.test(core) && !ING_NOUNS.has(core)) || /^[a-zàâçéèêëîïôûùüÿœ]{3,}er$/.test(core);

/** "washing | the sheets", "faire | le travail": a verb form split from its object. */
function splitsVerbObject(word: string, next: string): boolean {
  return isVerbForm(coreOf(word)) && DETERMINERS.has(coreOf(next));
}

function isVerbTail(prep: string, word: string): boolean {
  if (!PREPOSITIONS.has(coreOf(prep))) return false;
  const core = coreOf(word);
  if (/^[a-z]{3,}ing$/.test(core) && !ING_NOUNS.has(core)) return true;
  return /^[a-zàâçéèêëîïôûùüÿœ]{3,}er$/.test(core) && ['de', "d'", 'à', 'pour', 'sans', 'avant', 'après', 'par'].includes(coreOf(prep));
}

/** Words that should not end a caption when they can move to the next one (strong penalty). */
const DANGLING = new Set([
  // English: articles, prepositions, conjunctions, possessives, subject pronouns
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'from', 'with', 'into', 'and', 'or', 'but', 'nor',
  'my', 'your', 'his', 'her', 'its', 'our', 'their', 'this', 'these', 'those', 'as', 'than', 'if',
  'because', 'i', "i'm", 'we', 'you', 'they', 'he', 'she', 'it', "it's", "we're", "they're", "you're",
  // French
  'de', "d'", 'du', 'des', 'le', 'la', 'les', "l'", 'un', 'une', 'et', 'ou', 'mais', 'à', 'au', 'aux', 'en', 'dans', 'par', 'pour',
  'sur', 'sous', 'avec', 'sans', 'chez', 'vers', 'ce', 'cet', 'cette', 'ces', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa',
  'ses', 'notre', 'nos', 'votre', 'vos', 'leur', 'leurs', 'que', "qu'", 'qui', 'je', "j'", 'tu', 'il', 'elle', 'on', 'nous',
  'vous', 'ils', 'elles', 'ne', "n'", 'se', "s'", 'me', "m'", 'te', "t'", 'si', 'car', "c'est", "jusqu'à",
]);

/** Weaker: ending on these reads unfinished but is sometimes the best split ("my name is | Ada"). */
const SOFT_DANGLING = new Set([
  'is', 'are', 'was', 'were', 'be', 'am', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'do', 'does', 'did',
  'very', 'not', 'so', 'that', 'est', 'sont', 'était', 'a', 'ont', 'très', 'plus', 'donc', 'va', 'vais',
  // a relative pronoun opens the clause that follows it ("laundry, which | is by hand")
  'which', 'who', 'whom', 'whose', 'where', 'dont', 'où',
]);

/** 0 when `text` may end a caption, otherwise a penalty (4 strong, 1.5 soft). */
export function danglingPenalty(text: string): number {
  const core = coreOf(text);
  // French negation "n'a", "n'est", "ne" waits for its "pas"/"plus"/"jamais"
  if (DANGLING.has(core) || core.startsWith("n'")) return 4;
  return SOFT_DANGLING.has(core) ? 1.5 : 0;
}


function isCardinal(text: string): boolean {
  return /^[\d\u00a0]+$/.test(text) || NUMBER_WORDS.has(text.toLowerCase());
}

function isNameLike(text: string): boolean {
  const core = coreOf(text);
  return core !== 'i' && core.length > 0 && /^\p{Lu}/u.test(text);
}

export function isDangling(text: string): boolean {
  return danglingPenalty(text) > 0;
}

export function groupWords(words: Word[], opts: GroupWordsOptions = {}): CaptionGroup[] {
  const o = { ...DEFAULT_GROUPING, leadInMs: 80, ...stripUndefined(opts) } as Required<Pick<GroupingOptions, 'leadInMs'>> & GroupingOptions;
  const minLife = opts.minLifeMs ?? MIN_LIFE_MS;
  const bridge = Math.max(o.breakOnPauseMs, opts.bridgeMs ?? BRIDGE_MS);
  const cuts = [...(opts.cutsMs ?? [])].filter(Number.isFinite).sort((a, b) => a - b);
  const minWords = Math.max(1, Math.floor(o.minWords));
  const maxWords = Math.max(minWords, Math.floor(o.maxWords));
  // sweet spot: 3 words for the 2–4 TikTok look, 5 for the 6–7-word looks
  const target = Math.min(maxWords, Math.max(minWords, Math.round(maxWords * 0.75)));
  const isNum = words.map((w) => /\p{N}/u.test(w.text) || NUMBER_WORDS.has(coreOf(w.text)));
  const n = words.length;
  if (n === 0) return [];

  const gapAfter = (k: number): number => (k + 1 < n ? words[k + 1]!.startMs - words[k]!.endMs : Infinity);
  // shot index of each word (by its midpoint)
  const shot = words.map((w) => {
    const mid = (w.startMs + w.endMs) / 2;
    let s = 0;
    while (s < cuts.length && cuts[s]! <= mid) s++;
    return s;
  });
  // filler-ish words: function words or parts of a filler phrase ("you know", "en fait")
  const cores = words.map((w) => coreOf(w.text));
  const minor = minorFor(opts.language);
  const inPhrase = fillerMask(cores, opts.language);
  const fillerish = cores.map((c, k) => inPhrase[k]! || minor.has(c) || c === '');
  // prefix count of filler-ish words, for "is words[a..b] all filler-ish?" in O(1)
  const fillPre = [0];
  for (let k = 0; k < n; k++) fillPre.push(fillPre[k]! + (fillerish[k] ? 1 : 0));
  const allFillerish = (a: number, b: number) => b < a || fillPre[b + 1]! - fillPre[a]! === b - a + 1;
  const anyPhrase = (a: number, b: number) => {
    for (let k = a; k <= b; k++) if (inPhrase[k]) return true;
    return false;
  };
  // roughly how long a page stays on screen (the timing pass below refines it)
  const lifeOf = (i: number, j: number): number => {
    const start = words[i]!.startMs - Math.max(0, o.leadInMs);
    const lastEnd = words[j - 1]!.endMs;
    if (j >= n || shot[j] !== shot[j - 1]) return lastEnd + Math.max(0, o.holdMs) - start;
    const nextStart = words[j]!.startMs - Math.max(0, o.leadInMs);
    const end = gapAfter(j - 1) < o.breakOnPauseMs ? Math.max(lastEnd, nextStart) : Math.min(nextStart, lastEnd + Math.max(0, o.holdMs));
    return Math.max(lastEnd, end) - start;
  };

  // cost of the page words[i..j-1]; Infinity when it breaks a hard limit
  const pageCost = (i: number, j: number): number => {
    const count = j - i;
    if (count > maxWords) return Infinity;
    if (shot[i] !== shot[j - 1]) return Infinity; // never across a scene cut
    let chars = 0;
    for (let k = i; k < j; k++) chars += words[k]!.text.length + (k > i ? 1 : 0);
    // pauses this page bridges (allowed only to carry a filler-only stretch to its neighbour)
    let bridged = 0;
    let cost = 0;
    for (let k = i; k < j - 1; k++) {
      const g = gapAfter(k);
      if (g < o.breakOnPauseMs) continue;
      if (g > bridge) return Infinity;
      const forward = allFillerish(i, k);
      if (!forward && !allFillerish(k + 1, j - 1)) return Infinity; // a real pause splits
      bridged += g;
      cost += (forward ? BRIDGE_FORWARD_COST : BRIDGE_BACK_COST) + (2 * (g - o.breakOnPauseMs)) / Math.max(1, bridge - o.breakOnPauseMs);
    }
    if (count > 1) {
      if (chars > o.maxChars) return Infinity;
      // bridged silence is dead air, not reading time
      if (words[j - 1]!.endMs - words[i]!.startMs - bridged > o.maxGroupMs) return Infinity;
    }
    // a lone function word ("And", "how") or a page of fillers only ("you know,") looks broken
    if (n > 1 && allFillerish(i, j - 1)) {
      if (count === 1 || anyPhrase(i, j - 1)) cost += FILLER_PAGE_COST;
      // two function words ("it's just,", "and so") are a fragment too; three make a phrase ("and I am")
      else if (count === 2) cost += FRAGMENT_COST;
    }
    // a page that flashes by
    if (n > 1) {
      const life = lifeOf(i, j);
      // quadratic: a 0.2 s flash is a real defect, a 0.65 s page barely matters; a lone word
      // flashing by is worse still (linear)
      const short = Math.max(0, 1 - Math.max(0, life) / minLife);
      cost += count === 1 ? SHORT_LIFE_COST * short : SHORT_LIFE_COST * short * short;
    }
    if (j < n && opts.minTailMs && opts.minTailMs > 0) {
      // Moving the break is safer than showing the next word early or delaying it.
      const available = words[j]!.startMs - words[j - 1]!.startMs;
      cost += 12 * Math.max(0, 1 - available / opts.minTailMs) ** 2;
    }
    // size
    if (count < minWords) cost += count === 1 ? 4 : 2 * (minWords - count);
    else cost += 0.4 * Math.abs(count - target);
    // what the page swallows
    for (let k = i; k < j - 1; k++) {
      const t = words[k]!.text;
      const g = gapAfter(k);
      // "…that is. And" drags the next sentence's opener back; a tag ("That's it, you know") is fine
      if (endsSentence(t)) cost += allFillerish(k + 1, j - 1) ? 9 : 6;
      if (g >= o.breakOnPauseMs) continue; // bridged pause: priced above
      else if (endsClause(t)) cost += k - i + 1 >= minWords ? 2 : 0.6;
      cost += 2.5 * Math.max(0, g) / o.breakOnPauseMs;
    }
    // how it ends (only matters when something follows)
    if (j < n) {
      const last = words[j - 1]!.text;
      // a scene cut is as good a boundary as a long pause
      const g = shot[j] !== shot[j - 1] ? Infinity : gapAfter(j - 1);
      if (endsSentence(last)) cost += 0;
      else if (endsClause(last)) cost += 0.3;
      else {
        const next = words[j]!.text;
        // a cut right before "and / which / mais / qui…" is a natural phrase boundary
        const midPhrase = LINKERS.has(coreOf(next)) ? 0.2 : 1;
        const pause = Math.min(1, Math.max(0, g) / o.breakOnPauseMs);
        cost += midPhrase * (1 - pause);
        // a dangling "of / the / de" is forgiven in proportion to the speaker's own pause there
        // …but a pause short enough to bridge is a hesitation, not a phrase end: forgive only half
        const hesitation = g >= o.breakOnPauseMs && g <= bridge && fillerish[j - 1];
        // A composed block ends on its strongest word: a trailing "and / of / been" is weighed more
        // there, and the speaker's pause no longer excuses it in full.
        const dangle = opts.danglingScale ?? 1;
        cost += danglingPenalty(last) * dangle * (hesitation ? 0.5 : Math.max(1 - pause, dangle > 1 ? 0.5 : 0));
        // a preposition + verb-form tail that the next words continue: "the cost of booking | the…"
        if (j - i >= 3 && isVerbTail(words[j - 2]!.text, last) && !LINKERS.has(coreOf(next))) cost += 1.5 * (1 - pause);
        else if (!endsClause(last) && splitsVerbObject(last, next)) cost += 1.5 * (1 - pause);
        // don't cut a multi-word name ("Ada | Lovelace", "West | African")
        if (isNameLike(last) && isNameLike(next)) cost += 2;
        // keep noun phrases whole: "result | of humans", "1.6% | of …", "one household | in twenty"
        const lastCore = coreOf(last);
        // (but "price | of booking the rooms": a gerund complement is its own phrase, a fine place to cut)
        const gerundComplement = j + 1 < n && isVerbTail(next, words[j + 1]!.text);
        if (COMPLEMENT.has(coreOf(next)) && !danglingPenalty(last) && !gerundComplement) cost += 1 * (1 - pause);
        // a bare cardinal before a content word is that word's determiner ("one | household",
        // "22 | ans"); amounts like "90%" or "17h," close their phrase and may end a page
        if (isCardinal(last) && !danglingPenalty(next) && !LINKERS.has(coreOf(next))) cost += 1.5 * (1 - pause);
        // "only | 1.6%", "more than | 90%", "environ | 500": the modifier belongs to its number
        if (isNum[j] && QUANT_MODIFIERS.has(lastCore)) cost += 2 * (1 - pause);
        const numBefore = isNum[j - 1] || isNum[j - 2] === true;
        const numAfter = isNum[j] || isNum[j + 1] === true;
        if (numBefore && numAfter && lastCore !== '') cost += 1.5 * (1 - pause);
      }
      // the last word needs time to be read before the next page replaces it
      const view = words[j]!.startMs - words[j - 1]!.startMs;
      if (view < MIN_LAST_WORD_VIEW_MS) cost += 0.5 * (1 - Math.max(0, view) / MIN_LAST_WORD_VIEW_MS);
    }
    return cost;
  };

  const best = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(-1);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = j - 1; i >= Math.max(0, j - maxWords); i--) {
      if (best[i] === Infinity) continue;
      const c = pageCost(i, j);
      // a single word always fits on its own, whatever the limits
      const cost = c === Infinity && j - i === 1 ? 50 : c;
      if (best[i]! + cost < best[j]!) {
        best[j] = best[i]! + cost;
        from[j] = i;
      }
    }
  }

  const spans: Array<[number, number]> = [];
  for (let j = n; j > 0; j = from[j]!) spans.push([from[j]!, j]);
  spans.reverse();

  const groups: CaptionGroup[] = spans.map(([i, j], id) => ({
    id,
    startMs: words[i]!.startMs,
    endMs: words[j - 1]!.endMs,
    words: words.slice(i, j).map((w) => ({ ...w, tier: 'normal' as const })),
  }));

  // timing: lead-in, then hold until the next page (or holdMs after a pause / at the end)
  for (let g = 0; g < groups.length; g++) {
    const cur = groups[g]!;
    const prev = groups[g - 1];
    const first = cur.words[0]!;
    const floor = prev ? prev.words[prev.words.length - 1]!.endMs : 0;
    cur.startMs = Math.max(floor, first.startMs - Math.max(0, o.leadInMs));
    if (cur.startMs > first.startMs) cur.startMs = first.startMs;
  }
  for (let g = 0; g < groups.length; g++) {
    const cur = groups[g]!;
    const next = groups[g + 1];
    const lastEnd = cur.words[cur.words.length - 1]!.endMs;
    if (!next) {
      cur.endMs = lastEnd + Math.max(0, o.holdMs);
      continue;
    }
    const gap = next.words[0]!.startMs - lastEnd;
    // give the last word ≥ 250 ms on screen by trimming the next page's lead-in when needed
    // …and keep the page up until its last word has been said (+ render's exit), at the cost of the
    // next page's lead-in only
    const wanted = Math.max(cur.words[cur.words.length - 1]!.startMs + MIN_LAST_WORD_VIEW_MS, lastEnd + EXIT_PAD_MS);
    if (next.startMs < wanted) next.startMs = Math.min(next.words[0]!.startMs, wanted);
    // a scene cut between the pages: the next page waits for the cut, this one leaves at it
    const lastWord = cur.words[cur.words.length - 1]!;
    const firstNext = next.words[0]!;
    const cut = cuts.find((c) => c > (lastWord.startMs + lastWord.endMs) / 2 && c <= (firstNext.startMs + firstNext.endMs) / 2);
    if (cut !== undefined) next.startMs = Math.min(firstNext.startMs, Math.max(next.startMs, cut));
    cur.endMs = gap < o.breakOnPauseMs ? next.startMs : Math.min(next.startMs, Math.max(lastEnd + Math.max(0, o.holdMs), wanted));
    if (cut !== undefined) cur.endMs = Math.min(cur.endMs, Math.max(lastEnd, cut));
    if (cur.endMs < lastEnd) cur.endMs = Math.min(lastEnd, next.startMs);
  }
  return groups;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(typeof v === 'number' && !Number.isFinite(v)))) as Partial<T>;
}
