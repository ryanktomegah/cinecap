// OWNER: Speech team. The director: one Treatment per caption, chosen from its content.
//
// No randomness in *what* a caption is: a question is a question, a number is a stat. The seed
// only re-rolls choices between near-equal options (which strong line gets the punch, which of two
// adjacent same-kind captions keeps its treatment). Pure and deterministic for a given seed.
import type { CaptionGroup, Treatment } from '../core/types.js';
import { scoreGroups, type WordFeatures } from './emphasis.js';
import { NUMBER_WORDS, fillerMask } from './lexicon.js';
import { coreOf, endsSentence, hasDigit } from './text.js';

export interface DirectOptions {
  /** Re-rolls near-equal choices. Same groups + seed → same result. Default 0. */
  seed?: number;
  /** Scene cuts (ms). A cut resets the punch budget and the "not twice in a row" rule. */
  cutsMs?: number[];
  /** At most one punch per this many ms (start to start, within a shot). Default 5000. */
  punchGapMs?: number;
  /** A silence at least this long after a caption makes it a punch candidate. Default 350. */
  punchPauseMs?: number;
}

/** Why a caption got its treatment (for docs, debugging and tests). */
export interface DirectorTrace {
  id: number;
  treatment: Treatment;
  /** Kinds the caption qualified for before budgets and the no-repeat rule. */
  candidates: Treatment[];
  punchScore: number | null;
}

const PUNCH_MIN_KEY = 3;
const ASIDE_MAX_KEY = 2;
/** Seeded spread when ranking punch candidates (scores span ~4–12): enough to re-roll near-equals. */
const PUNCH_JITTER = 1.5;
/** Seeded spread when choosing between adjacent same-kind captions. */
const JITTER = 0.5;

/** Plural/extra magnitudes beyond the shared NUMBER_WORDS lexicon ("thousands of", "des milliers"). */
const MAGNITUDES = new Set(['hundreds', 'thousands', 'trillion', 'trillions', 'milliers', 'centaines', 'dizaines']);

/** FNV-1a over (seed, text) with a murmur3 finaliser: a stable per-caption number in [0, 1). */
export function tieHash(seed: number, text: string): number {
  let h = 0x811c9dc5;
  const s = `${seed | 0}\u0000${text}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 2 ** 32;
}

export function isQuestion(text: string): boolean {
  return /\?[\s\u00a0\u202f"'»”’)\]]*$/.test(text.trim());
}

export function isStatWord(text: string): boolean {
  const core = coreOf(text);
  if (hasDigit(core)) return true;
  return core.split(/[\s\u00a0\u202f-]+/).some((p) => NUMBER_WORDS.has(p) || MAGNITUDES.has(p));
}

const CLOCK_UNITS = new Set(['h', 'heure', 'heures', "o'clock", 'am', 'pm', 'a.m', 'p.m', 'oclock']);

/** "8h", "17h30", "9 heures", "10:30", "at 5 pm": a clock time is not a statistic. */
export function isClockTime(words: Array<{ text: string }>, k: number): boolean {
  const core = coreOf(words[k]!.text);
  if (/^\d{1,2}h(\d{2})?$/.test(core) || /^\d{1,2}:\d{2}$/.test(core)) return true;
  const next = words[k + 1] ? coreOf(words[k + 1]!.text).replace(/\.$/, '') : '';
  return /^\d{1,2}$/.test(core) && CLOCK_UNITS.has(next);
}

function fillerShare(cores: string[], language: string): number {
  return cores.length ? fillerMask(cores, language).filter(Boolean).length / cores.length : 0;
}

interface Analysis {
  question: boolean;
  stat: boolean;
  punch: number | null;
  aside: number | null;
  /** Weight used when choosing between adjacent same-kind captions. */
  weight: number;
  segment: number;
  jitter: number;
}

function analyse(groups: CaptionGroup[], language: string, feats: WordFeatures[][], o: Required<Omit<DirectOptions, 'cutsMs'>> & { cuts: number[] }): Analysis[] {
  const segmentOf = (ms: number) => o.cuts.filter((c) => c <= ms).length;
  return groups.map((g, i) => {
    const f = feats[i]!;
    const words = g.words;
    const last = words[words.length - 1];
    const next = groups[i + 1];
    const prev = groups[i - 1];
    const segment = segmentOf(g.startMs);
    const text = words.map((w) => w.text).join(' ');
    const jitter = tieHash(o.seed, text) * JITTER;
    if (!last) return { question: false, stat: false, punch: null, aside: null, weight: 0, segment, jitter };

    // the key words as emphasis decided them; if none were marked, the best-scoring content word
    let keys = words.map((w, k) => (w.tier === 'key' ? k : -1)).filter((k) => k >= 0);
    if (keys.length === 0) {
      const content = f.map((x, k) => ({ x, k })).filter(({ x }) => !x.minor);
      const top = content.sort((a, b) => b.x.score - a.x.score || a.k - b.k)[0];
      keys = top ? [top.k] : [];
    }
    const contentCount = f.filter((x) => !x.minor).length;
    const keyScore = keys.reduce((m, k) => Math.max(m, f[k]?.score ?? 0), contentCount ? 0 : -Infinity);

    const question = isQuestion(last.text);
    const stat = keys.some((k) => isStatWord(words[k]!.text) && !isClockTime(words, k));

    // punch: a strong key on the phrase-final content word, closing a sentence or before a pause
    const gapAfter = next ? next.words[0]!.startMs - last.endMs : Infinity;
    const closes = (endsSentence(last.text) && !question) || gapAfter >= o.punchPauseMs;
    let lastContent = -1;
    f.forEach((x, k) => {
      if (!x.minor) lastContent = k;
    });
    const finalKey = lastContent >= 0 && keys.includes(lastContent) ? f[lastContent]!.score : null;
    let punch: number | null = null;
    if (closes && finalKey != null && finalKey >= PUNCH_MIN_KEY) {
      const prevLast = prev?.words[prev.words.length - 1];
      const buildUp = !!prev && !!prevLast && segmentOf(prev.startMs) === segment && !endsSentence(prevLast.text) && g.words[0]!.startMs - prevLast.endMs < o.punchPauseMs;
      const sentenceEnd = endsSentence(last.text);
      punch =
        finalKey +
        (buildUp ? 1.5 : 0) +
        Math.min(1, (Number.isFinite(gapAfter) ? gapAfter : 1000) / 1000) +
        (/!["'»”’)\]]*$/.test(last.text) ? 1 : 0) -
        (sentenceEnd ? 0 : 1.5); // a pause mid-sentence is a weaker landing than a full stop
    }

    // aside: fillers, or nothing that deserves weight
    const filler = fillerShare(f.map((x) => x.core), language);
    let aside: number | null = null;
    // a weak key alone only makes a short caption an aside; a long one is a sentence, not a breath
    // fillers never override a strong key ("this kind of PROBLEM", "tu vois le PROBLÈME")
    const fillerAside = filler >= 0.5 && keyScore < PUNCH_MIN_KEY;
    if (fillerAside || contentCount === 0 || (keyScore < ASIDE_MAX_KEY && words.length <= 4)) {
      aside = (fillerAside ? 2 : 0) + (contentCount === 0 ? 1.5 : 0) + Math.max(0, ASIDE_MAX_KEY - Math.max(-1, keyScore));
    }
    const weight = question ? 1 + words.length / 10 : stat ? keyScore : (aside ?? 0);
    return { question, stat, punch, aside, weight, segment, jitter };
  });
}

/** Max-weight subset of a run of consecutive indices with no two neighbours (path DP). */
function nonAdjacent(run: number[], weight: (i: number) => number): Set<number> {
  const take: number[] = [];
  const skip: number[] = [];
  run.forEach((idx, k) => {
    const w = weight(idx);
    take[k] = (k > 0 ? skip[k - 1]! : 0) + w;
    skip[k] = k > 0 ? Math.max(take[k - 1]!, skip[k - 1]!) : 0;
  });
  const chosen = new Set<number>();
  let k = run.length - 1;
  let mustSkip = false;
  while (k >= 0) {
    if (!mustSkip && take[k]! >= skip[k]!) {
      chosen.add(run[k]!);
      mustSkip = true;
    } else mustSkip = false;
    k--;
  }
  return chosen;
}

/** Same as direct(), plus the reasons. */
export function directWithTrace(groups: CaptionGroup[], language: string, opts: DirectOptions = {}): { groups: CaptionGroup[]; trace: DirectorTrace[] } {
  const o = {
    seed: opts.seed ?? 0,
    punchGapMs: opts.punchGapMs ?? 5000,
    punchPauseMs: opts.punchPauseMs ?? 350,
    cuts: [...(opts.cutsMs ?? [])].filter(Number.isFinite).sort((a, b) => a - b),
  };
  const feats = scoreGroups(groups, language);
  const a = analyse(groups, language, feats, o);
  const n = groups.length;
  const kind: Treatment[] = new Array<Treatment>(n).fill('plain');

  // 1. content-determined kinds, by priority: question > stat > (punch, decided below) > aside
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    if (x.question) kind[i] = 'question';
    else if (x.stat) kind[i] = 'stat';
    else if (x.punch == null && x.aside != null) kind[i] = 'aside';
  }

  // 2. punches: strongest first (seeded jitter breaks near-ties), one per punchGapMs within a shot
  const punchIdx = a
    .map((x, i) => ({ i, s: x.punch }))
    .filter((p): p is { i: number; s: number } => p.s != null && kind[p.i] === 'plain')
    .sort((p, q) => q.s + a[q.i]!.jitter * (PUNCH_JITTER / JITTER) - (p.s + a[p.i]!.jitter * (PUNCH_JITTER / JITTER)) || p.i - q.i);
  const punches: number[] = [];
  for (const { i } of punchIdx) {
    const clash = punches.some((j) => a[j]!.segment === a[i]!.segment && (Math.abs(groups[j]!.startMs - groups[i]!.startMs) < o.punchGapMs || Math.abs(i - j) === 1));
    if (!clash) punches.push(i);
  }
  for (const i of punches) kind[i] = 'punch';

  // 3. never the same non-plain kind twice in a row (within a shot): keep the best non-adjacent set
  for (const k of ['question', 'stat', 'aside'] as const) {
    let run: number[] = [];
    const flush = () => {
      if (run.length > 1) {
        const keep = nonAdjacent(run, (i) => a[i]!.weight + a[i]!.jitter);
        for (const i of run) if (!keep.has(i)) kind[i] = 'plain';
      }
      run = [];
    };
    for (let i = 0; i < n; i++) {
      const continues = run.length > 0 && run[run.length - 1] === i - 1 && a[i - 1]!.segment === a[i]!.segment;
      if (kind[i] === k) {
        if (!continues) flush();
        run.push(i);
      } else flush();
    }
    flush();
  }

  const out = groups.map((g, i) => ({ ...g, treatment: kind[i]! }));
  const trace = groups.map((g, i) => {
    const x = a[i]!;
    const candidates: Treatment[] = [];
    if (x.question) candidates.push('question');
    if (x.stat) candidates.push('stat');
    if (x.punch != null) candidates.push('punch');
    if (x.aside != null) candidates.push('aside');
    return { id: g.id, treatment: kind[i]!, candidates, punchScore: x.punch == null ? null : Math.round(x.punch * 100) / 100 };
  });
  return { groups: out, trace };
}

/**
 * Give every caption a Treatment from its content: 'question' (ends with ?), 'stat' (its key is a
 * number / amount / percentage), 'punch' (a strong sentence-final key, budgeted), 'aside' (fillers
 * or no strong key), else 'plain'. Run after emphasis (it reads the key tiers).
 */
export function direct(groups: CaptionGroup[], language: string, opts: DirectOptions = {}): CaptionGroup[] {
  return directWithTrace(groups, language, opts).groups;
}
