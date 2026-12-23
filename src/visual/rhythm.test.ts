import { describe, expect, it } from 'vitest';
import type { CaptionGroup, Tier } from '../core/types.js';
import { scoreRhythm } from './rhythm.js';

/** "the:m plan:n works.:k" → a caption; ids and times follow the index. */
function cap(i: number, spec: string): CaptionGroup {
  const words = spec.split(' ').map((s, k) => {
    const [text, t] = s.split(':');
    const tier: Tier = t === 'k' ? 'key' : t === 'm' ? 'minor' : 'normal';
    return { text: text!, tier, startMs: i * 2000 + k * 300, endMs: i * 2000 + k * 300 + 250, confidence: 1 };
  });
  return { id: i, startMs: i * 2000, endMs: i * 2000 + 1800, words };
}
const talk = [
  'so:m here:n is:m the:m thing:n',
  'we:m built:n a:m lighthouse:k',
  'and:m it:m tracks:n everything.:k',
  'you:m know:n',
  'it:m costs:n 45:k dollars:n',
  'which:m is:m kind:n of:m',
  'what:m people:n wanted:k',
  'and:m then:m we:m shipped:n it:m',
  'to:m the:m whole:n world.:k',
  'is:m that:m crazy?:k',
  'maybe:n a:m little:n',
  'but:m it:m works.:k',
].map((s, i) => cap(i, s));
const weights = (density: number) => scoreRhythm(talk, 'en', { density }).map((r) => r.weight);

describe('rhythm', () => {
  it('composes about the asked share, opening and closing included', () => {
    const w = weights(0.5);
    const blocks = w.filter((x) => x === 'block').length;
    expect(blocks).toBeGreaterThanOrEqual(5);
    expect(blocks).toBeLessThanOrEqual(8);
    expect(w[0]).toBe('block');
    expect(w[w.length - 1]).toBe('block');
  });

  it('gives the number and the question a block before ordinary speech', () => {
    const r = scoreRhythm(talk, 'en', { density: 0.4 });
    expect(r[4]!.weight).toBe('block');
    expect(r[4]!.cue).toMatch(/number/);
    expect(r[9]!.weight).toBe('block');
    expect(r[9]!.cue).toMatch(/question/);
  });

  it('never runs more than three blocks or three rests in a row', () => {
    for (const d of [0.3, 0.5, 0.7]) {
      const w = weights(d).join(',');
      expect(w).not.toMatch(/(block,){3}block/);
      expect(w).not.toMatch(/(rest,){3}rest/);
    }
  });

  it('density 1 composes everything that can be; 0 nothing', () => {
    expect(weights(1).every((x) => x === 'block')).toBe(true);
    expect(weights(0).every((x) => x === 'rest')).toBe(true);
  });

  it('never composes a caption with no word to carry it', () => {
    const glue = [cap(0, 'and:m it:m is:m'), cap(1, 'the:m plan:n works.:k')];
    expect(scoreRhythm(glue, 'en', { density: 1 }).map((r) => r.weight)).toEqual(['rest', 'block']);
  });

  it('is repeatable', () => {
    expect(weights(0.5)).toEqual(weights(0.5));
  });
});
