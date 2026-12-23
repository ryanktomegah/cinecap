import { describe, expect, it } from 'vitest';
import { registerFonts } from './fonts.js';
import { CASCADE, composeCascade, type LockupInput, type LockupWord } from './lockup.js';

registerFonts([]);

const GLUE = new Set(['we', 'a', 'to', 'the', 'it', 'is', 'and', 'like', 'of']);
const phrase = (text: string, key: string): LockupWord[] =>
  text.split(' ').map((t, i) => ({ text: t, tier: t === key ? 'key' : 'normal', startMs: i * 200, endMs: i * 200 + 180, small: GLUE.has(t.toLowerCase()) }));
const input = (text: string, key: string, over: Partial<LockupInput> = {}): LockupInput => ({
  words: phrase(text, key), look: CASCADE, box: { x: 100, y: 200, w: 600, h: 900 }, align: 'center', vAlign: 'middle',
  maxEmPx: 300, minEmPx: 24, seed: 5, color: '#ffffff', accent: '#F4C712', ...over,
});

describe('cascade lockup', () => {
  it('keeps every word inside the box, in reading order down the block', () => {
    const { words, bbox } = composeCascade(input('We built a wearable that tracks strength training', 'training'));
    expect(words.map((w) => w.text).join(' ')).toBe('We built a wearable that tracks strength training');
    for (const w of words) {
      expect(w.x).toBeGreaterThanOrEqual(100 - 1);
      expect(w.x + w.width).toBeLessThanOrEqual(700 + 1);
      expect(w.y - w.ascent).toBeGreaterThanOrEqual(200 - 1);
      expect(w.y + w.descent).toBeLessThanOrEqual(1100 + 1);
    }
    const heavy = words.filter((w) => w.fontFamily === 'Inter');
    for (let i = 1; i < heavy.length; i++) expect(heavy[i]!.y).toBeGreaterThan(heavy[i - 1]!.y);
    expect(bbox.w).toBeLessThanOrEqual(600 + 1);
  });

  it('sets glue words small in the second face and the payoff word biggest, in the accent', () => {
    const { words } = composeCascade(input('it is hard to do research', 'research'));
    const of = (t: string) => words.find((w) => w.text === t)!;
    expect(of('is').fontFamily).toBe('Besley');
    expect(of('research').fontFamily).toBe('Inter');
    expect(of('research').color).toBe('#F4C712');
    expect(of('hard').color).toBe('#ffffff');
    expect(of('research').width).toBeGreaterThan(of('hard').width);
    expect(of('hard').fontSizePx / of('is').fontSizePx).toBeGreaterThan(2);
  });

  it('sizes by width: a short heavy word is set larger than a long one', () => {
    const { words } = composeCascade(input('open source is fundamentally necessary', 'necessary'));
    const of = (t: string) => words.find((w) => w.text === t)!;
    expect(of('open').fontSizePx).toBeGreaterThan(of('fundamentally').fontSizePx * 1.3);
  });

  it('tightens the leading: a line starts above the bottom of the line before it', () => {
    const { words } = composeCascade(input('even things like pull-ups', 'pull-ups'));
    const even = words.find((w) => w.text === 'even')!;
    const things = words.find((w) => w.text === 'things')!;
    expect(things.y - things.ascent).toBeLessThan(even.y + even.descent);
  });

  it('is repeatable for a seed and varies between seeds', () => {
    const shape = (seed: number) => composeCascade(input('We built a wearable that tracks strength training', 'training', { seed })).words.map((w) => `${w.x},${w.y},${w.fontSizePx}`).join('|');
    expect(shape(5)).toBe(shape(5));
    expect(new Set([1, 2, 3, 4, 5, 6].map(shape)).size).toBeGreaterThan(2);
  });

  it('keeps small words readable when the block has to shrink', () => {
    const { words } = composeCascade(input('We built a wearable that tracks strength training', 'training', { box: { x: 0, y: 0, w: 260, h: 600 } }));
    const small = words.filter((w) => w.fontFamily === 'Besley');
    expect(Math.min(...small.map((w) => w.fontSizePx))).toBeGreaterThanOrEqual(20);
  });
});
