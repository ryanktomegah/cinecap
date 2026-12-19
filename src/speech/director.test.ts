import { describe, expect, it } from 'vitest';
import type { CaptionGroup, Tier } from '../core/types.js';
import { direct, directWithTrace, isClockTime, isQuestion, isStatWord, tieHash } from './director.js';
import { assignHeuristic } from './emphasis.js';

/**
 * Captions from text pages. Words last 250 ms with 30 ms gaps; `pauseAfter[i]` adds silence after
 * page i. Emphasis runs first, as in the pipeline (the director reads the key tiers).
 */
function pages(texts: string[], opts: { pauseAfter?: Record<number, number>; t0?: number; lang?: string; maxKeyWords?: number } = {}): CaptionGroup[] {
  let t = opts.t0 ?? 0;
  const groups: CaptionGroup[] = texts.map((text, id) => {
    const words = text.split(' ').map((w) => {
      const word = { text: w, startMs: t, endMs: t + 250, confidence: null, tier: 'normal' as Tier };
      t += 280;
      return word;
    });
    t += opts.pauseAfter?.[id] ?? 0;
    return { id, startMs: words[0]!.startMs, endMs: words.at(-1)!.endMs, words };
  });
  return assignHeuristic(groups, opts.lang ?? 'en', opts.maxKeyWords);
}

const treatments = (gs: CaptionGroup[]) => gs.map((g) => g.treatment);

describe('direct — content rules', () => {
  it('questions', () => {
    expect(treatments(direct(pages(['So when did you', 'know you were good?']), 'en'))[1]).toBe('question');
    expect(isQuestion('soir ?')).toBe(true);
    expect(isQuestion('Vraiment\u00a0?\u00a0»')).toBe(true); // French spacing + closing guillemet
    expect(isQuestion('Really.')).toBe(false);
  });

  it('stats: the key is a number, amount or percentage — not a clock time', () => {
    const gs = direct(pages(['only 1.6% of households', 'own a washing machine.']), 'en');
    expect(gs[0]!.treatment).toBe('stat');
    expect(direct(pages(["c'est 4 500 francs", 'par mois.'], { lang: 'fr' }), 'fr')[0]!.treatment).toBe('stat');
    expect(direct(pages(['about three million people', 'live here.']), 'en')[0]!.treatment).toBe('stat');
    expect(direct(pages(['elle arrive à 9 heures', 'et repart.'], { lang: 'fr' }), 'fr')[0]!.treatment).not.toBe('stat');
    expect(isStatWord('90%')).toBe(true);
    expect(isStatWord('million')).toBe(true);
    expect(isStatWord('maison')).toBe(false);
    expect(isClockTime([{ text: '17h,' }], 0)).toBe(true);
    expect(isClockTime([{ text: '9' }, { text: 'heures.' }], 0)).toBe(true);
    expect(isClockTime([{ text: '9' }, { text: 'personnes' }], 0)).toBe(false);
  });

  it('a question with a number stays a question', () => {
    expect(direct(pages(['did you pay 500 francs?']), 'en')[0]!.treatment).toBe('question');
  });

  it('punch: a strong sentence-final key after a build-up', () => {
    const { groups, trace } = directWithTrace(pages(['So it looks like work', 'to them, but to you', 'it feels like play.']), 'en');
    expect(groups[2]!.treatment).toBe('punch');
    expect(trace[2]!.candidates).toContain('punch');
  });

  it('punch: a pause after the page also qualifies, but a full stop lands harder', () => {
    const paused = directWithTrace(pages(['and we lost everything', 'we started over.'], { pauseAfter: { 0: 500 } }), 'en').trace[0]!;
    const stopped = directWithTrace(pages(['and we lost everything.', 'we started over.'], { pauseAfter: { 0: 500 } }), 'en').trace[0]!;
    expect(paused.candidates).toContain('punch');
    expect(paused.punchScore!).toBeLessThan(stopped.punchScore!);
  });

  it('aside: fillers and pages without content', () => {
    const gs = direct(pages(['and you know,', 'the market collapsed overnight.']), 'en');
    expect(gs[0]!.treatment).toBe('aside');
    expect(direct(pages(['en fait tu vois', 'le marché a changé.'], { lang: 'fr' }), 'fr')[0]!.treatment).toBe('aside');
    expect(direct(pages(['and then it', 'collapsed completely overnight.']), 'en')[0]!.treatment).toBe('aside');
  });

  it('fillers never override a strong key, and only count in their own language', () => {
    expect(direct(pages(['this kind of disaster', 'happens every year.']), 'en')[0]!.treatment).not.toBe('aside');
    expect(direct(pages(['tu vois le désastre', 'chaque année.'], { lang: 'fr' }), 'fr')[0]!.treatment).not.toBe('aside');
    // "genre" is a French filler, an ordinary noun in English
    expect(direct(pages(['the genre exploded', 'last summer.']), 'en')[0]!.treatment).not.toBe('aside');
  });

  it('spelled-out numbers are stats (same lexicon as the emphasis number bonus)', () => {
    expect(isStatWord('trois')).toBe(true);
    expect(isStatWord('thousands')).toBe(true);
    expect(direct(pages(['il a refait le calcul trois fois.'], { lang: 'fr' }), 'fr')[0]!.treatment).toBe('stat');
  });

  it('a long page with a weak key is a sentence, not an aside', () => {
    expect(direct(pages(['Ça veut dire "Je n\'en peux plus."'], { lang: 'fr' }), 'fr')[0]!.treatment).not.toBe('aside');
  });
});

describe('direct — budgets and rhythm', () => {
  const strong = ['We built the company.', 'Investors laughed.', 'Customers stayed.', 'Revenue tripled.'];

  it('at most one punch per punchGapMs, never two in a row', () => {
    const gs = direct(pages(strong), 'en');
    const punches = gs.filter((g) => g.treatment === 'punch');
    expect(punches.length).toBe(1);
    for (let i = 1; i < gs.length; i++) if (gs[i]!.treatment === 'punch') expect(gs[i - 1]!.treatment).not.toBe('punch');
  });

  it('a shorter punchGapMs allows more punches, still never adjacent', () => {
    const gs = direct(pages(strong), 'en', { punchGapMs: 500 });
    const idx = gs.map((g, i) => (g.treatment === 'punch' ? i : -1)).filter((i) => i >= 0);
    expect(idx.length).toBe(2);
    expect(idx[1]! - idx[0]!).toBeGreaterThan(1);
  });

  it('a scene cut resets the budget', () => {
    const gs = pages(strong);
    const cut = gs[2]!.startMs - 10;
    const punches = direct(gs, 'en', { cutsMs: [cut] }).filter((g) => g.treatment === 'punch');
    expect(punches.length).toBe(2);
    expect(punches.some((g) => g.startMs < cut) && punches.some((g) => g.startMs > cut)).toBe(true);
  });

  it('never the same non-plain kind twice in a row', () => {
    const gs = direct(pages(['Is it cheap?', 'Is it fast?', 'Is it good?', 'Yes it is.']), 'en');
    expect(treatments(gs).slice(0, 3)).toEqual(['question', 'plain', 'question']);
    const stats = direct(pages(['1.6% own one', '90% wash by hand', '20 000 francs a month']), 'en');
    for (let i = 1; i < stats.length; i++) if (stats[i]!.treatment !== 'plain') expect(stats[i]!.treatment).not.toBe(stats[i - 1]!.treatment);
  });

  it('plain is the majority on an ordinary paragraph', () => {
    const text = [
      'During our research', 'and analysis we found', 'that only 1.6%', 'of West African households',
      'own a washing machine.', 'More than 90% use', 'the traditional way', 'of doing laundry,',
      'which is by hand.', 'And across West African cities,', 'the workforce already exists.',
      'A washerwoman comes', 'into your home', 'on the weekend,', 'she does your laundry', 'and you pay her.',
    ];
    const gs = direct(pages(text), 'en');
    const plain = gs.filter((g) => g.treatment === 'plain').length / gs.length;
    expect(plain).toBeGreaterThanOrEqual(0.55);
    expect(plain).toBeLessThanOrEqual(0.75);
  });
});

describe('direct — determinism and seeds', () => {
  const text = ['We built the company.', 'Investors laughed.', 'Customers stayed.', 'Revenue tripled.', 'Nobody believed us.', 'Then it worked.'];

  it('same groups + seed → same result; input untouched; timing and ids kept', () => {
    const gs = pages(text);
    const before = structuredClone(gs);
    const a = direct(gs, 'en', { seed: 4 });
    expect(direct(gs, 'en', { seed: 4 })).toEqual(a);
    expect(gs).toEqual(before);
    expect(a.map((g) => [g.id, g.startMs, g.endMs])).toEqual(gs.map((g) => [g.id, g.startMs, g.endMs]));
    expect(a.every((g) => g.treatment)).toBe(true);
  });

  it('seeds re-roll which near-equal line gets the punch, never what a caption is', () => {
    const gs = pages(text);
    const picks = new Set<string>();
    for (let seed = 0; seed < 12; seed++) {
      const d = direct(gs, 'en', { seed });
      picks.add(d.map((g) => g.treatment).join(','));
      // content kinds never change with the seed
      d.forEach((g) => expect(['punch', 'plain', 'aside']).toContain(g.treatment));
    }
    expect(picks.size).toBeGreaterThan(1);
  });

  it('tieHash depends on both seed and text', () => {
    expect(tieHash(0, 'a')).not.toBe(tieHash(1, 'a'));
    expect(tieHash(1, 'a')).not.toBe(tieHash(2, 'a')); // regression: seed XOR cancelled the seed digit
    expect(tieHash(0, 'a')).not.toBe(tieHash(0, 'b'));
    const h = tieHash(7, 'x');
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(1);
  });

  it('handles no groups and empty pages', () => {
    expect(direct([], 'en')).toEqual([]);
    const empty: CaptionGroup = { id: 0, startMs: 0, endMs: 100, words: [] };
    expect(direct([empty], 'en')[0]!.treatment).toBe('plain');
  });

  it('works when emphasis marked no keys (maxKeyWords 0)', () => {
    const gs = direct(pages(['only 1.6% of households', 'own a machine.'], { maxKeyWords: 0 }), 'en');
    expect(gs[0]!.treatment).toBe('stat');
  });
});
