import { describe, expect, it } from 'vitest';
import type { Word } from './core/types.js';
import { PASSAGE, directMix, planPassages, type Passage } from './mix.js';

/** Sentences of `n` words at `gapMs` a word; a 600 ms pause after each. */
function speech(spec: Array<[words: number, gapMs: number, last?: string]>): Word[] {
  const out: Word[] = [];
  let t = 300;
  for (const [n, gap, last] of spec) {
    for (let k = 0; k < n; k++) {
      out.push({ text: k === n - 1 ? last ?? 'end.' : 'word', startMs: t, endMs: t + gap - 40, confidence: 1 });
      t += gap;
    }
    t += 600;
  }
  return out;
}

describe('passages', () => {
  const words = speech(Array.from({ length: 30 }, (_, i) => [8 + (i % 4), 320] as [number, number]));
  const duration = words[words.length - 1]!.endMs + 500;
  const passages = planPassages(words, duration);

  it('cover the whole video without gaps, ending on sentences', () => {
    expect(passages[0]!.fromMs).toBe(0);
    expect(passages[passages.length - 1]!.toMs).toBe(duration);
    for (let i = 1; i < passages.length; i++) expect(passages[i]!.fromMs).toBe(passages[i - 1]!.toMs);
    expect(passages.reduce((n, p) => n + p.words, 0)).toBe(words.length);
  });

  it('keep each passage long enough to register and short enough to keep moving', () => {
    for (const p of passages.slice(0, -1)) {
      expect(p.toMs - p.fromMs).toBeGreaterThanOrEqual(PASSAGE.minMs - 700);
      expect(p.toMs - p.fromMs).toBeLessThanOrEqual(PASSAGE.maxMs + 1500);
    }
  });

  it('vary in length, so looks do not change on a beat', () => {
    const lengths = passages.map((p) => Math.round((p.toMs - p.fromMs) / 1000));
    expect(new Set(lengths).size).toBeGreaterThan(2);
  });

  it('read a number, a question and fast speech', () => {
    const [p] = planPassages(speech([[6, 200, '45%.'], [5, 200, 'why?']]), 4000);
    expect(p!.number).toBe(true);
    expect(p!.question).toBe(true);
    expect(p!.rate).toBeGreaterThan(4);
    const [slow] = planPassages(speech([[12, 480]]), 7000);
    expect(slow!.energy).toBeLessThan(p!.energy);
  });
});

describe('mixing director', () => {
  const passage = (i: number, over: Partial<Passage> = {}): Passage => ({ fromMs: i * 6000, toMs: (i + 1) * 6000, words: 18, rate: 3, number: false, question: false, punchy: false, energy: 0.4, ...over });
  const talk = [
    passage(0, { energy: 0.7, punchy: true }), passage(1, { energy: 0.3 }), passage(2, { energy: 0.6, number: true }), passage(3, { energy: 0.2 }),
    passage(4, { energy: 0.5, rate: 4.1 }), passage(5, { energy: 0.35 }), passage(6, { energy: 0.8, punchy: true }), passage(7, { energy: 0.25, question: true }),
    passage(8, { energy: 0.45 }), passage(9, { energy: 0.55, number: true }), passage(10, { energy: 0.3 }), passage(11, { energy: 0.65, punchy: true }),
  ];
  const looks = ['hero', 'karaoke', 'headline', 'cascade', 'film'];
  const plan = directMix(talk, looks);

  it('never plays the same look twice in a row', () => {
    for (let i = 1; i < plan.length; i++) expect(plan[i]!.look).not.toBe(plan[i - 1]!.look);
  });

  it('uses every chosen look, and brings looks back', () => {
    const used = plan.map((c) => c.look);
    expect(new Set(used)).toEqual(new Set(looks));
    expect(Math.max(...looks.map((n) => used.filter((u) => u === n).length))).toBeGreaterThanOrEqual(2);
  });

  it('gives numbers to the look that is good at them, fast speech to the one that follows every word, calm to the quiet one', () => {
    expect(plan[2]!.look).toBe('hero');
    expect(plan[2]!.why).toMatch(/number/);
    expect(plan[4]!.look).toBe('karaoke');
    expect(plan[3]!.look).toBe('film');
  });

  it('reads the speaker against themselves: a calm talk still gets its loud looks', () => {
    const calm = talk.map((p) => ({ ...p, energy: 0.2 + p.energy * 0.2, number: false, punchy: false, question: false, rate: 2.8 }));
    const used = new Set(directMix(calm, looks).map((c) => c.look));
    expect(used.has('cascade') || used.has('hero')).toBe(true);
    expect(used.size).toBe(5);
  });

  it('works with two looks, and says no to a look that does not exist', () => {
    const two = directMix(talk, ['hero', 'film']).map((c) => c.look);
    expect(new Set(two).size).toBe(2);
    expect(() => directMix(talk, ['hero', 'nope'])).toThrow(/Unknown look/);
  });
});
