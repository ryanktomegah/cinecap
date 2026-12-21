import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from '../core/types.js';
import type { LaidOutGroup, LaidOutWord, Timeline, Treatment } from '../core/types.js';
import { ACCENT_GAP_MS, EFFECT_MAX, directEffects } from './fx-director.js';

const word = (startMs: number, text: string, tier: 'key' | 'normal' = 'key'): LaidOutWord =>
  ({ index: 0, text, tier, startMs, endMs: startMs + 300, x: 0, y: 0, width: 100, ascent: 40, descent: 10 }) as unknown as LaidOutWord;
const cap = (ms: number, treatment: Treatment, text = 'country.'): LaidOutGroup =>
  ({ id: ms, startMs: ms, endMs: ms + 1500, words: [word(ms, 'the', 'normal'), word(ms + 300, text)], treatment }) as unknown as LaidOutGroup;
const tl = (groups: LaidOutGroup[]): Timeline =>
  ({ width: 1920, height: 1080, fps: 30, durationMs: 120000, style: { ...DEFAULT_STYLE }, groups }) as unknown as Timeline;
const fxOf = (t: Timeline) => t.groups.map((g) => g.words[1]!.fx?.[0] ?? '-');

describe('effect director', () => {
  it('picks the effect by what the caption is doing', () => {
    const t = tl([cap(0, 'punch'), cap(10000, 'stat', '40%'), cap(20000, 'question', 'why?'), cap(30000, 'aside')]);
    directEffects(t);
    expect(fxOf(t)).toEqual(['invert', 'bar', 'glitch', '-']);
  });

  it('never the same effect twice in a row, and accents stay apart', () => {
    const t = tl([cap(0, 'punch'), cap(5000, 'punch'), cap(5000 + ACCENT_GAP_MS - 1, 'punch')]);
    directEffects(t);
    expect(fxOf(t)).toEqual(['invert', 'glitch', '-']);
  });

  it('keeps each effect rare: at most EFFECT_MAX in any 30 s', () => {
    const t = tl(Array.from({ length: 8 }, (_, i) => cap(i * 4000, 'punch')));
    directEffects(t);
    const inverts = fxOf(t).filter((f) => f === 'invert').length;
    expect(inverts).toBeLessThanOrEqual(EFFECT_MAX);
    expect(new Set(fxOf(t).filter((f) => f !== '-')).size).toBeGreaterThanOrEqual(3); // mixed
  });

  it('leaves a plain line alone unless its key word lands a sentence', () => {
    const t = tl([cap(0, 'plain', 'country'), cap(10000, 'plain', 'country.')]);
    directEffects(t);
    expect(fxOf(t)).toEqual(['-', 'bar']);
  });

  it('a hand-directed timeline wins', () => {
    const t = tl([cap(0, 'punch'), cap(10000, 'stat')]);
    t.groups[1]!.words[1]!.fx = ['glitch'];
    directEffects(t);
    expect(fxOf(t)).toEqual(['-', 'glitch']);
  });

  it('reads the role from the text when the look ran no director', () => {
    const plain = (ms: number, text: string) => ({ ...cap(ms, 'plain', text), treatment: undefined }) as unknown as LaidOutGroup;
    const t = tl([plain(0, 'revolution.'), plain(10000, 'why?'), plain(20000, '40%')]);
    directEffects(t);
    expect(fxOf(t)).toEqual(['invert', 'glitch', 'bar']);
  });
});
