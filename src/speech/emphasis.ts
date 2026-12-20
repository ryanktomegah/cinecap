// OWNER: Speech team. Offline, deterministic tiers (minor / normal / key) for English and French.
import type { CaptionGroup, EmphasisProvider, Tier } from '../core/types.js';
import { ELISIONS, NOT_PROPER, NUMBER_WORDS, PARTICLES, lexiconFor } from './lexicon.js';
import { coreOf, endsClause, endsSentence, hasDigit, isCapitalised } from './text.js';

export interface WordFeatures {
  core: string;
  /** Core with a French elided prefix removed ("l'homme" → "homme"). */
  stem: string;
  minor: boolean;
  score: number;
}

/** Strip one elided article/pronoun ("l'", "qu'", "jusqu'") so "l'homme" scores as "homme". */
export function stemOf(core: string): string {
  for (const e of ELISIONS) if (core.startsWith(e) && core.length > e.length) return core.slice(e.length);
  return core;
}

/**
 * Score every word of one group. `sentenceStart[k]` says whether word k opens a sentence (so a
 * capital letter there is not evidence of a proper noun).
 */
export function scoreGroup(texts: string[], sentenceStart: boolean[], language: string, confidences: Array<number | null> = [], followingText?: string): WordFeatures[] {
  const lex = lexiconFor(language);
  const feats = texts.map((text) => {
    const core = coreOf(text);
    const stem = stemOf(core);
    const isNumber = hasDigit(core) || NUMBER_WORDS.has(stem);
    const minor = !isNumber && (core === '' || lex.minor.has(core) || lex.minor.has(stem));
    return { text, core, stem, minor, isNumber, particle: false };
  });
  // A page-final particle right after a content word is stressed ("turn against", "give up").
  const lang = language.toLowerCase().slice(0, 2);
  const last = feats[feats.length - 1];
  const beforeLast = feats[feats.length - 2];
  const continuesWithObject = followingText && last && !endsClause(last.text) && !endsSentence(last.text) &&
    ['a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'our', 'their'].includes(coreOf(followingText));
  if (lang !== 'fr' && last && beforeLast && !beforeLast.minor && PARTICLES.has(last.core) && !continuesWithObject) {
    last.minor = false;
    last.particle = true;
  }
  // the last content word of a page carries the phrase stress (nuclear stress rule)
  let lastContent = -1;
  feats.forEach((f, k) => {
    if (!f.minor) lastContent = k;
  });

  return feats.map((f, k) => {
    let score = 1;
    if (f.isNumber) score += 5;
    const letters = f.stem.replace(/[^\p{L}]/gu, '').length;
    score += 0.3 * Math.min(6, Math.max(0, letters - 4));
    // a promoted particle is neither rare nor common: it may win only on phrase-final stress
    if (!f.particle) score += lex.common.has(f.stem) || lex.common.has(f.core) ? -1.5 : 1.5;
    if (lex.emphatic.has(f.stem) || lex.emphatic.has(f.core)) score += 3;
    // A quantifier before a determiner modifies the noun rather than providing the headline.
    if (f.core === 'all' && ['the', 'these', 'those', 'my', 'our', 'your', 'their'].includes(feats[k + 1]?.core ?? '') &&
      feats.slice(k + 2).some((next) => !next.minor)) score -= 3;
    const acronym = /^\p{Lu}{2,}$/u.test(f.text.replace(/[^\p{L}]/gu, ''));
    if (!f.minor && !NOT_PROPER.has(f.core) && (acronym || (isCapitalised(f.text) && !sentenceStart[k]))) score += 2.5;
    if (k === lastContent) score += 1.5;
    if (endsSentence(f.text)) score += 1;
    else if (endsClause(f.text)) score += 0.5;
    const conf = confidences[k];
    if (typeof conf === 'number' && conf < 0.35) score -= 1; // don't shout a word whisper is unsure of
    return { core: f.core, stem: f.stem, minor: f.minor, score: Math.round(score * 100) / 100 };
  });
}

/** Default key budget: 2, but only 1 for pages under 4 words (contract default). */
export const DEFAULT_MAX_KEY_WORDS = 2;

/**
 * Tiers for one group from its features. Deterministic: ties go to the earlier word.
 * `maxKeyWords` caps the keys (default 2). Extra keys beyond the first need a page of ≥ 4 words
 * (≥ 7 for a third) and a runner-up that is itself strong (≥ 2.5 and ≥ 60 % of the top score).
 * With maxKeyWords 1 each page with content gets at most one key.
 */
export function tiersFor(feats: WordFeatures[], maxKeyWords: number = DEFAULT_MAX_KEY_WORDS): Tier[] {
  const tiers: Tier[] = feats.map((f) => (f.minor ? 'minor' : 'normal'));
  const budget = Math.max(0, Math.floor(Number.isFinite(maxKeyWords) ? maxKeyWords : DEFAULT_MAX_KEY_WORDS));
  if (budget === 0 || feats.length === 0) return tiers;
  const content = feats.map((f, k) => ({ f, k })).filter(({ f }) => !f.minor);
  // Function-only fragments should be quiet; a pronoun or article need not become a headline.
  if (content.length === 0) return feats.map(() => 'normal');
  const ranked = [...content].sort((a, b) => b.f.score - a.f.score || a.k - b.k);
  const top = ranked[0]!;
  tiers[top.k] = 'key';
  for (let n = 1; n < budget && n < ranked.length; n++) {
    const next = ranked[n]!;
    const minWords = n === 1 ? 4 : 3 * n + 1;
    if (feats.length < minWords || next.f.score < 2.5 || next.f.score < 0.6 * top.f.score) break;
    tiers[next.k] = 'key';
  }
  return tiers;
}

export const heuristicEmphasis: EmphasisProvider = {
  name: 'heuristic',
  async assign(groups: CaptionGroup[], language: string, opts?: { maxKeyWords?: number }): Promise<CaptionGroup[]> {
    return assignHeuristic(groups, language, opts?.maxKeyWords);
  },
};

/** Word features for every group, with sentence starts tracked across groups. */
export function scoreGroups(groups: CaptionGroup[], language: string): WordFeatures[][] {
  let prevEndsSentence = true;
  return groups.map((g, i) => {
    const starts = g.words.map((w) => {
      const s = prevEndsSentence;
      prevEndsSentence = endsSentence(w.text);
      return s;
    });
    return scoreGroup(
      g.words.map((w) => w.text),
      starts,
      language,
      g.words.map((w) => w.confidence),
      groups[i + 1]?.words[0]?.text,
    );
  });
}

/** Synchronous core of heuristicEmphasis (also used as the LLM fallback). */
export function assignHeuristic(groups: CaptionGroup[], language: string, maxKeyWords?: number): CaptionGroup[] {
  const all = scoreGroups(groups, language);
  return groups.map((g, i) => {
    const tiers = tiersFor(all[i]!, maxKeyWords ?? DEFAULT_MAX_KEY_WORDS);
    return { ...g, words: g.words.map((w, k) => ({ ...w, tier: tiers[k] ?? 'normal' })) };
  });
}
