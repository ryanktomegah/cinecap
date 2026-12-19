import { describe, expect, it } from 'vitest';
import { DEFAULT_GROUPING, type CaptionGroup, type Word } from '../core/types.js';
import { danglingPenalty, groupWords } from './group.js';

/** Words spoken back to back: each `dur` ms, `gap` ms apart; `pauses` maps word index → extra pause before it. */
function speak(text: string, opts: { dur?: number; gap?: number; t0?: number; pauses?: Record<number, number> } = {}): Word[] {
  const dur = opts.dur ?? 250;
  const gap = opts.gap ?? 30;
  let t = opts.t0 ?? 1000;
  return text.split(' ').map((w, i) => {
    t += opts.pauses?.[i] ?? 0;
    const word: Word = { text: w, startMs: t, endMs: t + dur, confidence: null };
    t += dur + gap;
    return word;
  });
}

const texts = (gs: CaptionGroup[]) => gs.map((g) => g.words.map((w) => w.text).join(' '));

function checkInvariants(gs: CaptionGroup[], words: Word[]) {
  expect(gs.flatMap((g) => g.words.map((w) => w.text))).toEqual(words.map((w) => w.text));
  gs.forEach((g, i) => {
    expect(g.id).toBe(i);
    expect(g.words.length).toBeGreaterThan(0);
    expect(g.startMs).toBeLessThanOrEqual(g.words[0]!.startMs);
    expect(g.words[0]!.startMs - g.startMs).toBeLessThanOrEqual(80);
    expect(g.endMs).toBeGreaterThanOrEqual(g.words[g.words.length - 1]!.endMs);
    for (const w of g.words) expect(w.tier).toBe('normal');
    const next = gs[i + 1];
    if (next) expect(g.endMs).toBeLessThanOrEqual(next.startMs);
    if (i > 0) expect(g.startMs).toBeGreaterThanOrEqual(gs[i - 1]!.words.at(-1)!.endMs);
  });
}

describe('groupWords', () => {
  it('returns nothing for no words', () => {
    expect(groupWords([], DEFAULT_GROUPING)).toEqual([]);
  });

  it('keeps every word once, in order, within hard limits', () => {
    const words = speak('so this is a fairly long sentence that just keeps going and going without any punctuation at all for a while');
    const gs = groupWords(words, DEFAULT_GROUPING);
    checkInvariants(gs, words);
    for (const g of gs) {
      expect(g.words.length).toBeLessThanOrEqual(4);
      expect(g.words.map((w) => w.text).join(' ').length).toBeLessThanOrEqual(28);
    }
  });

  it('breaks after sentence punctuation', () => {
    const gs = groupWords(speak('We tried. It worked really well.'), DEFAULT_GROUPING);
    expect(texts(gs)).toEqual(['We tried.', 'It worked really well.']);
  });

  it('breaks after a comma once the group has enough words', () => {
    const gs = groupWords(speak('When it rains, we stay inside'), DEFAULT_GROUPING);
    expect(texts(gs)[0]).toBe('When it rains,');
  });

  it('forces a break on a pause ≥ breakOnPauseMs', () => {
    const gs = groupWords(speak('one two three four', { pauses: { 2: 600 } }), DEFAULT_GROUPING);
    expect(texts(gs)).toEqual(['one two', 'three four']);
  });

  it('does not end a group on a dangling function word when it can move on', () => {
    const gs = groupWords(speak('it is a large language model that we trained'), DEFAULT_GROUPING);
    for (const g of gs.slice(0, -1)) expect(danglingPenalty(g.words.at(-1)!.text)).toBeLessThan(4);
  });

  it('handles French function words the same way', () => {
    const gs = groupWords(speak('la pile de linge lui arrive à la hanche'), DEFAULT_GROUPING);
    for (const g of gs.slice(0, -1)) expect(['de', 'à', 'la', 'le', 'les', 'un', 'une', 'et']).not.toContain(g.words.at(-1)!.text);
  });

  it('avoids single-word orphans when timing allows', () => {
    const gs = groupWords(speak('this arc to life'), DEFAULT_GROUPING);
    expect(texts(gs)).toEqual(['this arc to life']);
    const gs5 = groupWords(speak('we brought this arc to life'), DEFAULT_GROUPING);
    expect(gs5.every((g) => g.words.length >= 2)).toBe(true);
  });

  it('prefers cutting before a linker and never inside a name', () => {
    const gs = groupWords(speak('my name is Ada Lovelace and I am the founder of Acme.'), DEFAULT_GROUPING);
    const t = texts(gs);
    expect(t.some((x) => x.endsWith('Ada'))).toBe(false);
    expect(t.some((x) => x.startsWith('and'))).toBe(true);
  });

  it('respects maxChars and lets one over-long word stand alone', () => {
    const words = speak('internationalisation-compatible anticonstitutionnellement ok go');
    const gs = groupWords(words, { ...DEFAULT_GROUPING, maxChars: 20 });
    checkInvariants(gs, words);
    expect(texts(gs)).toContain('internationalisation-compatible');
    for (const g of gs) if (g.words.length > 1) expect(g.words.map((w) => w.text).join(' ').length).toBeLessThanOrEqual(20);
  });

  it('respects maxGroupMs', () => {
    const words = speak('slow words spoken very slowly here', { dur: 900, gap: 100 });
    const gs = groupWords(words, DEFAULT_GROUPING);
    for (const g of gs) if (g.words.length > 1) expect(g.words.at(-1)!.endMs - g.words[0]!.startMs).toBeLessThanOrEqual(2600);
  });

  it('respects maxWords / minWords options', () => {
    const words = speak('a b c d e f g h i j k l');
    const gs = groupWords(words, { ...DEFAULT_GROUPING, minWords: 1, maxWords: 2 });
    for (const g of gs) expect(g.words.length).toBeLessThanOrEqual(2);
    checkInvariants(gs, words);
  });

  it('times groups: lead-in ≤ 80 ms, contiguous across short gaps, hold after the last', () => {
    const words = speak('Hello there. How are you today?', { t0: 2000 });
    const gs = groupWords(words, DEFAULT_GROUPING);
    expect(gs[0]!.startMs).toBe(1920);
    expect(gs[0]!.endMs).toBe(gs[1]!.startMs);
    const last = gs.at(-1)!;
    expect(last.endMs).toBe(last.words.at(-1)!.endMs + 600);
  });

  it('lead-in never starts before the previous word ends', () => {
    const words: Word[] = [
      { text: 'Yes.', startMs: 0, endMs: 300, confidence: null },
      { text: 'Fine', startMs: 320, endMs: 500, confidence: null },
      { text: 'then.', startMs: 520, endMs: 700, confidence: null },
    ];
    const gs = groupWords(words, { ...DEFAULT_GROUPING, minWords: 1 });
    expect(gs.length).toBe(2);
    // "Yes." ends at 300: the next page gives up its lead-in (up to its first word) so "Yes." is
    // not fading out while it is still being said (render exits over the last 180 ms)
    expect(gs[1]!.startMs).toBe(320);
    expect(gs[0]!.endMs).toBe(320);
  });

  it('does not keep a stale page on screen through a long silence', () => {
    const gs = groupWords(speak('first page here then second page', { pauses: { 3: 5000 } }), DEFAULT_GROUPING);
    expect(gs.length).toBe(2);
    expect(gs[0]!.endMs).toBe(gs[0]!.words.at(-1)!.endMs + 600);
    expect(gs[0]!.endMs).toBeLessThan(gs[1]!.startMs);
  });

  it('first group lead-in is clamped at 0', () => {
    const gs = groupWords(speak('right away now', { t0: 30 }), DEFAULT_GROUPING);
    expect(gs[0]!.startMs).toBe(0);
  });

  it('fills missing options from defaults', () => {
    const words = speak('one two three four five six');
    expect(groupWords(words, {} as never)).toEqual(groupWords(words, DEFAULT_GROUPING));
  });

  it('is deterministic and does not mutate its input', () => {
    const words = speak('We tried. It worked, and then it broke again on the weekend.');
    const copy = structuredClone(words);
    const a = groupWords(words, DEFAULT_GROUPING);
    const b = groupWords(words, DEFAULT_GROUPING);
    expect(a).toEqual(b);
    expect(words).toEqual(copy);
  });

  it('copes with a long transcript quickly', () => {
    const words = speak(Array.from({ length: 3000 }, (_, i) => (i % 9 === 8 ? 'end.' : 'word')).join(' '), { dur: 200, gap: 20 });
    const t = performance.now();
    const gs = groupWords(words, DEFAULT_GROUPING);
    expect(performance.now() - t).toBeLessThan(1000);
    checkInvariants(gs, words);
  });
});

describe('danglingPenalty', () => {
  it('is strong for articles/prepositions, soft for auxiliaries, zero for content', () => {
    expect(danglingPenalty('the')).toBe(4);
    expect(danglingPenalty('de')).toBe(4);
    expect(danglingPenalty("n'a")).toBe(4);
    expect(danglingPenalty('is')).toBe(1.5);
    expect(danglingPenalty('model.')).toBe(0);
    expect(danglingPenalty('The,')).toBe(4);
  });
});

describe('groupWords — long-group looks (maxWords 7, maxChars 40)', () => {
  const LONG = { ...DEFAULT_GROUPING, minWords: 2, maxWords: 7, maxChars: 40, maxKeyWords: 1 };
  /** Reel-like pacing: duration grows with word length, 40 ms between words. */
  function talk(text: string, pauses: Record<number, number> = {}): Word[] {
    let t = 1000;
    return text.split(' ').map((w, i) => {
      t += pauses[i] ?? 0;
      const d = 180 + 25 * w.length;
      const word: Word = { text: w, startMs: t, endMs: t + d, confidence: null };
      t += d + 40;
      return word;
    });
  }

  it.each([
    ['You never control anything. So it looks like work to them, but to you it feels like play.', ['You never control anything.', 'So it looks like work to them,', 'but to you it feels like play.']],
    ["When did you know you were good? There's no option. Success or death.", ['When did you know you were good?', "There's no option.", 'Success or death.']],
  ])('reel phrases: %s', (text, expected) => {
    const words = talk(text);
    const gs = groupWords(words, LONG);
    expect(texts(gs)).toEqual(expected);
    checkInvariants(gs, words);
  });

  it('reel headline: splits after "of" when the speaker pauses there, keeps "result of humans" otherwise', () => {
    const s = 'Our dystopia is the result of humans telling AI to turn against';
    expect(texts(groupWords(talk(s, { 6: 300 }), LONG))).toEqual(['Our dystopia is the result of', 'humans telling AI to turn against']);
    expect(texts(groupWords(talk(s), LONG))).toEqual(['Our dystopia is the result of humans', 'telling AI to turn against']);
  });

  it('keeps quantity noun phrases whole ("one household in twenty", "only 1.6%")', () => {
    const a = texts(groupWords(talk('only one household in twenty owns a washing machine in Lomé today'), LONG));
    expect(a.some((t) => t.includes('one household in twenty'))).toBe(true);
    const b = texts(groupWords(talk('we found out that only 1.6% of West African households own a washing machine'), LONG));
    expect(b.some((t) => t.includes('only 1.6%'))).toBe(true);
  });

  it('gives the last word of a page ≥ 250 ms on screen by trimming the next lead-in', () => {
    // "it." starts 120 ms before the next sentence's first word; lead-in would hide it at 40 ms
    const words: Word[] = [
      { text: 'We', startMs: 0, endMs: 150, confidence: null },
      { text: 'did', startMs: 160, endMs: 300, confidence: null },
      { text: 'it.', startMs: 310, endMs: 420, confidence: null },
      { text: 'Then', startMs: 600, endMs: 800, confidence: null },
      { text: 'we', startMs: 810, endMs: 900, confidence: null },
      { text: 'left.', startMs: 910, endMs: 1200, confidence: null },
    ];
    const gs = groupWords(words, LONG);
    expect(texts(gs)).toEqual(['We did it.', 'Then we left.']);
    // ≥ 250 ms after "it." starts (560) and ≥ EXIT_PAD_MS after it ends (600): 600
    expect(gs[0]!.endMs).toBe(600);
    expect(gs[1]!.startMs).toBe(600);
    // and never later than the next page's first word
    const tight = words.map((w, i) => (i >= 3 ? { ...w, startMs: w.startMs - 150, endMs: w.endMs - 150 } : w));
    const g2 = groupWords(tight, LONG);
    expect(g2[0]!.endMs).toBe(450);
    expect(g2[1]!.startMs).toBe(450);
  });

  it('uses leadInMs from the shared GroupingOptions', () => {
    const gs = groupWords(talk('Hello there friend.'), { ...LONG, leadInMs: 0 });
    expect(gs[0]!.startMs).toBe(1000);
  });
});

describe('groupWords — hesitant speech (lone fillers, flashes, scene cuts)', () => {
  const HEADLINE = { ...DEFAULT_GROUPING, minWords: 2, maxWords: 7, maxChars: 40, maxKeyWords: 2, language: 'en' };
  /** Podcast-like pacing; `pauses[i]` is extra silence before word i. */
  function talk(text: string, pauses: Record<number, number> = {}): Word[] {
    let t = 1000;
    return text.split(' ').map((w, i) => {
      t += pauses[i] ?? 0;
      const d = 150 + 20 * w.length;
      const word: Word = { text: w, startMs: t, endMs: t + d, confidence: null };
      t += d + 30;
      return word;
    });
  }
  const lone = (gs: CaptionGroup[]) => texts(gs).filter((x) => !x.includes(' '));

  it('a lone "And" before a hesitation joins what follows (pause ≤ bridgeMs)', () => {
    const words = talk('That is how it started. And I promise you it works.', { 5: 900, 6: 1100 });
    const gs = groupWords(words, HEADLINE);
    expect(texts(gs)).toEqual(['That is how it started.', 'And I promise you it works.']);
    checkInvariants(gs, words);
  });

  it('filler-only pages ("you know,", "and so,") join a neighbour', () => {
    const words = talk("And let's say, you know, I am late by a couple of days, and so,", { 3: 900 });
    const gs = groupWords(words, HEADLINE);
    expect(lone(gs)).toEqual([]);
    expect(texts(gs).some((x) => x === 'you know,' || x === 'and so,')).toBe(false); // filler-only pages
    expect(texts(gs).at(-1)).toBe('by a couple of days, and so,');
    for (const g of gs.slice(0, -1)) expect(g.endMs - g.startMs).toBeGreaterThanOrEqual(700);
    for (const g of gs) expect(g.words.length).toBeLessThanOrEqual(7);
    checkInvariants(gs, words);
  });

  it('a filler leans forward: "how" joins "strange that is." rather than the page before', () => {
    const words = talk('so hard to explain to my friends how strange that is. And that has no equal.', { 7: 800, 8: 1300, 12: 300, 13: 1000 });
    const gs = groupWords(words, HEADLINE);
    expect(texts(gs)).toContain('how strange that is.');
    expect(texts(gs).some((x) => x.startsWith('And that'))).toBe(true);
    expect(lone(gs)).toEqual([]);
  });

  it('borrows the next words when the whole next page would not fit', () => {
    const words = talk('you know, our neighbourhood and its people, that is all we need', { 2: 1000 });
    const gs = groupWords(words, HEADLINE);
    expect(texts(gs)[0]!.startsWith('you know, our')).toBe(true);
    for (const g of gs) {
      expect(g.words.length).toBeLessThanOrEqual(7);
      expect(g.words.map((w) => w.text).join(' ').length).toBeLessThanOrEqual(40);
    }
    checkInvariants(gs, words);
  });

  it('past bridgeMs forward, the filler joins the page before instead', () => {
    const words = talk('That is how it started. And I promise you it works.', { 5: 900, 6: 2000 });
    expect(texts(groupWords(words, HEADLINE))).toEqual(['That is how it started. And', 'I promise you it works.']);
    expect(texts(groupWords(words, { ...HEADLINE, bridgeMs: 2500 }))).toContain('And I promise you it works.');
  });

  it('never groups across a scene cut, and no page outlives a cut', () => {
    const words = talk('That is how it started. And I promise you it works.', { 5: 900, 6: 1100 });
    const cut = words[6]!.startMs - 300; // between "And" and "I"
    const gs = groupWords(words, { ...HEADLINE, cutsMs: [cut] });
    const and = gs.find((g) => g.words.some((w) => w.text === 'And'))!;
    expect(and.words.some((w) => w.text === 'I')).toBe(false);
    for (const g of gs) {
      const before = g.words.every((w) => (w.startMs + w.endMs) / 2 < cut);
      const after = g.words.every((w) => (w.startMs + w.endMs) / 2 >= cut);
      expect(before || after).toBe(true);
      if (before) expect(g.endMs).toBeLessThanOrEqual(cut);
      if (after) expect(g.startMs).toBeGreaterThanOrEqual(cut);
    }
    checkInvariants(gs, words);
  });

  it('a short page merges with a neighbour (minimum on-screen life)', () => {
    const quick: Word[] = [
      { text: 'We', startMs: 0, endMs: 150, confidence: null },
      { text: 'won,', startMs: 160, endMs: 300, confidence: null },
      { text: 'they', startMs: 310, endMs: 420, confidence: null },
      { text: 'said', startMs: 430, endMs: 600, confidence: null },
      { text: 'nothing', startMs: 610, endMs: 900, confidence: null },
      { text: 'at', startMs: 910, endMs: 1000, confidence: null },
      { text: 'all.', startMs: 1010, endMs: 1300, confidence: null },
    ];
    expect(texts(groupWords(quick, { ...HEADLINE, minLifeMs: 0 }))[0]).toBe('We won,');
    const gs = groupWords(quick, HEADLINE);
    expect(texts(gs)).toEqual(['We won, they said nothing at all.']);
  });

  it('does not end a page on a verb form whose object follows ("of running washing | the sheets")', () => {
    const words = talk('less than 20% of the energy bill of running washing the restaurant sheets or the table-cloth napkins.', { 3: 400, 15: 500 });
    expect(texts(groupWords(words, HEADLINE))).toEqual([
      'less than 20%',
      'of the energy bill',
      'of running washing the restaurant sheets',
      'or the table-cloth napkins.',
    ]);
  });

  it('uses the transcript language for fillers: "genre" is a filler in French only', () => {
    const fr = talk('Le film est sorti. Genre, tout le monde a adoré.', { 4: 800, 5: 800 });
    expect(texts(groupWords(fr, { ...HEADLINE, language: 'fr' }))).toEqual(['Le film est sorti.', 'Genre, tout le monde a adoré.']);
    const en = talk('The film came out. Genre, everyone loved it.', { 4: 800, 5: 800 });
    expect(texts(groupWords(en, HEADLINE))).toContain('Genre,');
  });
});
