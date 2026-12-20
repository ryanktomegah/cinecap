import { describe, expect, it } from 'vitest';
import type { CaptionGroup, Tier } from '../core/types.js';
import { assignHeuristic, heuristicEmphasis, stemOf } from './emphasis.js';

function group(id: number, text: string): CaptionGroup {
  const words = text.split(' ').map((t, i) => ({ text: t, startMs: id * 2000 + i * 300, endMs: id * 2000 + i * 300 + 250, confidence: null, tier: 'normal' as Tier }));
  return { id, startMs: words[0]!.startMs, endMs: words.at(-1)!.endMs, words };
}

function tiers(lang: string, ...texts: string[]): string[] {
  return assignHeuristic(texts.map((t, i) => group(i, t)), lang).map((g) => g.words.map((w) => `${w.text}:${w.tier}`).join(' '));
}

const keysOf = (s: string) => s.split(' ').filter((x) => x.endsWith(':key')).map((x) => x.split(':')[0]);

describe('heuristicEmphasis — reference samples (exact current output; see docs/speech.md)', () => {
  it.each([
    ['a large language model', 'a:minor large:normal language:key model:key'],
    ['maybe not until late', 'maybe:normal not:minor until:minor late:key'],
    ['But just, you know,', 'But:minor just,:minor you:minor know,:key'],
    ['this arc to life', 'this:minor arc:key to:minor life:key'],
  ])('%s', (text, expected) => {
    expect(tiers('en', text)[0]).toBe(expected);
  });
});

describe('heuristicEmphasis — English', () => {
  it('marks function words minor and picks content keys (reference: "a large language model")', () => {
    const [g] = tiers('en', 'a large language model.');
    expect(g).toMatch(/^a:minor /);
    expect(keysOf(g!)).toContain('model.');
    expect(keysOf(g!).length).toBe(2); // 4-word group with two strong content words
  });

  it('reference: "this arc to life" — function words minor, both nouns strong', () => {
    const [g] = tiers('en', 'this arc to life.');
    expect(g).toMatch(/this:minor/);
    expect(g).toMatch(/to:minor/);
    expect(keysOf(g!)).toContain('life.');
  });

  it('reference: "maybe not until late" — not/until minor', () => {
    const [g] = tiers('en', 'maybe not until late');
    expect(g).toMatch(/not:minor/);
    expect(g).toMatch(/until:minor/);
    expect(keysOf(g!).length).toBeGreaterThanOrEqual(1);
  });

  it('numbers and percentages always win', () => {
    expect(keysOf(tiers('en', 'only 1.6% of')[0]!)).toContain('1.6%');
    expect(keysOf(tiers('en', 'more than 90%')[0]!)).toEqual(['90%']);
    expect(keysOf(tiers('en', 'about three million people')[0]!)).toContain('million');
  });

  it('emphatic words are key', () => {
    expect(keysOf(tiers('en', 'I never said')[0]!)).toEqual(['never']);
  });

  it('proper nouns mid-sentence beat common words', () => {
    const [, g] = tiers('en', 'I am the', 'founder of Acme.');
    expect(keysOf(g!)).toEqual(['Acme.']);
  });

  it('handles contractions as function words', () => {
    const [g] = tiers('en', "it's what you're doing");
    expect(g).toMatch(/it's:minor/);
    expect(g).toMatch(/you're:minor/);
  });

  it('does not inflate a function-only caption into a headline', () => {
    const [g] = tiers('en', 'and I am');
    expect(keysOf(g!)).toEqual([]);
    expect(g).toBe('and:normal I:normal am:normal');
  });

  it('never marks a minor word key when a content word exists', () => {
    for (const g of tiers('en', 'the house of the', 'of a model', 'into your home')) {
      for (const k of keysOf(g)) expect(['the', 'of', 'a', 'into', 'your']).not.toContain(k);
    }
  });

  it('one key for short groups, at most two', () => {
    for (const g of tiers('en', 'washing machine', 'traditional way of doing', 'West African households own')) {
      const k = keysOf(g).length;
      expect(k).toBeGreaterThanOrEqual(1);
      expect(k).toBeLessThanOrEqual(2);
    }
    expect(keysOf(tiers('en', 'washing machine')[0]!).length).toBe(1);
  });
});

describe('heuristicEmphasis — French', () => {
  it('articles, prepositions and pronouns are minor; nouns carry the key', () => {
    const [g] = tiers('fr', 'la pile de linge');
    expect(g).toBe('la:minor pile:normal de:minor linge:key');
  });

  it("scores elided words on their stem (l'homme is content, qu'il is minor)", () => {
    expect(stemOf("l'homme")).toBe('homme');
    expect(stemOf("jusqu'à")).toBe('à');
    const [g] = tiers('fr', "qu'il voit l'éléphant");
    expect(g).toMatch(/qu'il:minor/);
    expect(keysOf(g!)).toContain("l'éléphant");
  });

  it('emphatic French words are key', () => {
    expect(keysOf(tiers('fr', 'elle arrive vraiment.')[0]!)).toEqual(['vraiment.']);
    expect(keysOf(tiers('fr', 'je ne sais jamais')[0]!)).toContain('jamais');
  });

  it('numbers with French thousands spacing stay whole and win', () => {
    expect(keysOf(tiers('fr', "c'est 4 500 francs")[0]!)).toContain('4 500');
  });

  it('works with an unknown language by merging both lexicons', () => {
    const [g] = tiers('und', 'the coin de la');
    expect(g).toMatch(/the:minor/);
    expect(g).toMatch(/de:minor/);
  });
});

describe('heuristicEmphasis provider', () => {
  it('is deterministic, keeps timing and does not mutate input', async () => {
    const groups = [group(0, 'a large language model'), group(1, 'and you pay her.')];
    const before = structuredClone(groups);
    const a = await heuristicEmphasis.assign(groups, 'en');
    const b = await heuristicEmphasis.assign(groups, 'en');
    expect(a).toEqual(b);
    expect(groups).toEqual(before);
    expect(a.map((g) => [g.startMs, g.endMs])).toEqual(groups.map((g) => [g.startMs, g.endMs]));
    expect(heuristicEmphasis.name).toBe('heuristic');
  });

  it('lowers words whisper was unsure of', async () => {
    const g = group(0, 'Kofi Annan spoke');
    g.words[0]!.confidence = 0.1;
    const [out] = await heuristicEmphasis.assign([g], 'en');
    expect(out!.words.find((w) => w.tier === 'key')!.text).toBe('Annan');
  });
});

describe('heuristicEmphasis — maxKeyWords and the reference reel', () => {
  const keysWith = (lang: string, text: string, maxKeyWords: number) =>
    keysOf(assignHeuristic([group(0, text)], lang, maxKeyWords).map((g) => g.words.map((w) => `${w.text}:${w.tier}`).join(' '))[0]!);

  // Keys observed in the reel (maxKeyWords 1): the meaning-carrying, usually phrase-final word.
  it.each([
    ['You never control anything.', 'anything.'],
    ['So it looks like work to them,', 'work'],
    ['but to you it feels like play.', 'play.'],
    ['When did you know you were good?', 'good?'],
    ["There's no option.", 'option.'],
    ['Success or death.', 'death.'],
    ['Our dystopia is the result of', 'dystopia'],
  ])('maxKeyWords 1: %s → %s', (text, key) => {
    expect(keysWith('en', text, 1)).toEqual([key]);
  });

  it('headline group with maxKeyWords 2: the stranded particle "against" is key (reel: humans + against; ours: AI + against)', () => {
    expect(keysWith('en', 'humans telling AI to turn against', 2)).toEqual(['AI', 'against']);
    // "Our dystopia is the result of": the runner-up is too weak for a second key
    expect(keysWith('en', 'Our dystopia is the result of', 2)).toEqual(['dystopia']);
  });

  it('a stranded ordinary preposition does not steal the key from its verb', () => {
    expect(keysWith('en', 'the people who live in', 1)).toEqual(['live']);
    expect(keysWith('en', 'we were sitting on', 1)).toEqual(['sitting']);
  });

  it('a particle is only stressed at the end of a page, after a content word', () => {
    expect(tiers('en', 'we turn against them')[0]).toMatch(/against:minor/);
    expect(tiers('en', 'they never give up')[0]).toMatch(/up:(normal|key)/);
    expect(tiers('en', 'look up')[0]).toMatch(/up:(normal|key)/);
    expect(tiers('en', 'and then up')[0]).toMatch(/up:(minor|normal)/); // after a function word: stays quiet
  });

  it('maxKeyWords 1 gives one content key, 0 gives none, default keeps two in long pages', () => {
    const pages = ['a large language model.', 'the workforce already exists.', 'and you pay her.', 'Our dystopia is the result of humans'];
    for (const p of pages) expect(keysWith('en', p, 1).length).toBe(1);
    expect(keysWith('en', 'of the', 1)).toEqual([]);
    expect(keysWith('en', 'All the machines will be making', 1)).toEqual(['machines']);
    for (const p of pages) expect(keysWith('en', p, 0)).toEqual([]);
    expect(keysWith('en', 'a large language model.', 2).length).toBe(2);
    expect(keysWith('en', 'washing machine', 2).length).toBe(1); // under 4 words: one key
  });

  it('allows a third key only in long pages', () => {
    expect(keysWith('en', 'Kofi Annan met Nelson Mandela in Johannesburg', 3).length).toBe(3);
    expect(keysWith('en', 'Kofi Annan met Mandela', 3).length).toBeLessThanOrEqual(2);
  });

  it('the provider honours the third assign() argument', async () => {
    const g = group(0, 'a large language model.');
    const [one] = await heuristicEmphasis.assign([g], 'en', { maxKeyWords: 1 });
    expect(one!.words.filter((w) => w.tier === 'key').length).toBe(1);
    const [dflt] = await heuristicEmphasis.assign([g], 'en');
    expect(dflt!.words.filter((w) => w.tier === 'key').length).toBe(2);
  });
});


it('keeps a preposition quiet when its object continues in the next caption', () => {
  const captions = assignHeuristic([group(0, 'and you think about'), group(1, 'a caterpillar')], 'en', 1);
  expect(captions[0]!.words.find((w) => w.text === 'about')!.tier).not.toBe('key');
  expect(captions[1]!.words.find((w) => w.tier === 'key')!.text).toBe('caterpillar');
});
