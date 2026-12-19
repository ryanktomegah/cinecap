import { describe, expect, it } from 'vitest';
import type { Word } from '../core/types.js';
import { normalizeWords } from './normalize.js';

const w = (text: string, startMs: number, endMs: number): Word => ({ text, startMs, endMs, confidence: null });

describe('normalizeWords', () => {
  it('sorts, trims, drops empty words and rounds times', () => {
    const out = normalizeWords([w(' b ', 500.4, 700.6), w('', 0, 10), w('a', 100, 300)]);
    expect(out).toEqual([w('a', 100, 300), w('b', 500, 701)]);
  });

  it('keeps no-break spaces inside words (French thousands)', () => {
    expect(normalizeWords([w('10\u00a0000', 0, 300)])[0]!.text).toBe('10\u00a0000');
  });

  it('enforces a 60 ms minimum duration when there is room', () => {
    expect(normalizeWords([w('a', 100, 100), w('b', 1000, 1200)])[0]).toEqual(w('a', 100, 160));
  });

  it('never lets a word end after the next one starts', () => {
    const out = normalizeWords([w('a', 0, 500), w('b', 300, 600), w('c', 590, 650)]);
    out.forEach((x, i) => {
      const next = out[i + 1];
      if (next) expect(x.endMs).toBeLessThanOrEqual(next.startMs);
    });
  });

  it('separates words that start together so both get the minimum', () => {
    const out = normalizeWords([w('a', 100, 100), w('b', 100, 400)]);
    expect(out[0]).toEqual(w('a', 100, 160));
    expect(out[1]!.startMs).toBe(160);
    expect(out[1]!.endMs).toBe(400);
  });

  it('fixes end < start and non-finite values', () => {
    const out = normalizeWords([w('a', 300, 100), { text: 'b', startMs: Number.NaN, endMs: 50, confidence: 0.5 }]);
    expect(out.map((x) => x.text)).toEqual(['b', 'a']);
    for (const x of out) expect(x.endMs).toBeGreaterThanOrEqual(x.startMs);
  });
});
