import { describe, expect, it } from 'vitest';
import { registerFonts } from './fonts.js';
import { CASCADE, EDITORIAL, HERO, composeCascade, composeLockup, type LockupInput, type LockupWord } from './lockup.js';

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

describe('editorial lockup', () => {
  const words = (text: string, keys: string[]): LockupWord[] =>
    text.split(' ').map((t, i) => ({ text: t, tier: keys.includes(t) ? 'key' : 'normal', startMs: i * 200, endMs: i * 200 + 180, small: !keys.includes(t) }));
  const ed = (text: string, keys: string[], over: Partial<LockupInput> = {}) => composeLockup({
    words: words(text, keys), look: EDITORIAL, box: { x: 0, y: 0, w: 700, h: 900 }, align: 'center', vAlign: 'middle',
    maxEmPx: 260, minEmPx: 24, smallEmPx: 48, seed: 3, color: '#ffffff', accent: '#F2262B', ...over,
  });

  it('sets linking words in the sans and key words in the serif italic, the first italic line in the accent', () => {
    const out = ed('the single greatest skill you can develop', ['greatest', 'skill', 'develop']).words;
    const of = (t: string) => out.find((w) => w.text === t)!;
    expect(of('single').fontFamily).toBe('Poppins');
    expect(of('greatest').fontFamily).toBe('Playfair Display');
    expect(of('greatest').fontStyle).toBe('italic');
    expect(of('greatest').y).toBe(of('skill').y); // two key words share a line
    expect(of('greatest').color).toBe('#F2262B');
    expect(of('develop').color).toBe('#ffffff');
    expect(of('develop').fontSizePx).toBeGreaterThan(of('greatest').fontSizePx);
  });

  it('keeps the linking words at one steady size, block after block', () => {
    const a = ed('the single greatest skill you can develop', ['greatest', 'skill', 'develop']).words;
    const b = ed('it is hard to do research', ['research']).words;
    const glue = (ws: typeof a) => [...new Set(ws.filter((w) => w.fontFamily === 'Poppins').map((w) => Math.round(w.fontSizePx)))];
    expect(glue(a)).toHaveLength(1);
    expect(glue(b)).toHaveLength(1);
    expect(Math.abs(glue(a)[0]! - 48)).toBeLessThanOrEqual(3);
    expect(Math.abs(glue(b)[0]! - 48)).toBeLessThanOrEqual(3);
  });

  it('wraps a long run of linking words instead of shrinking it', () => {
    const out = ed('I had this long conversation with my friend Demis', ['Demis'], { box: { x: 0, y: 0, w: 420, h: 900 } }).words;
    const glue = out.filter((w) => w.fontFamily === 'Poppins');
    expect(new Set(glue.map((w) => w.y)).size).toBeGreaterThanOrEqual(2);
    for (const w of out) expect(w.x + w.width).toBeLessThanOrEqual(421);
  });
});

describe('cascade stays as measured', () => {
  it('still gives each heavy word its own line', () => {
    const out = composeCascade({ words: 'open source wins'.split(' ').map((t, i) => ({ text: t, tier: 'normal' as const, startMs: i, endMs: i + 1, small: false })),
      look: CASCADE, box: { x: 0, y: 0, w: 600, h: 900 }, align: 'center', vAlign: 'middle', maxEmPx: 300, minEmPx: 24, seed: 1, color: '#fff' }).words;
    expect(new Set(out.map((w) => w.y)).size).toBe(3);
  });
});

describe('hero lockup', () => {
  const hero = (text: string, key: string, box = { x: 0, y: 0, w: 640, h: 700 }) => composeLockup({
    words: text.split(' ').map((t, i) => ({ text: t, tier: t === key ? 'key' as const : 'normal' as const, startMs: i * 200, endMs: i * 200 + 180, small: t !== key })),
    look: HERO, box, align: 'center', vAlign: 'middle', maxEmPx: 240, minEmPx: 30, seed: 2, color: '#ffffff', accent: null,
  }).words;

  it('sets one word two to four times bigger, everything in one face and colour', () => {
    const out = hero('what is love?', 'love?');
    const big = out.find((w) => w.text === 'love?')!;
    const small = out.filter((w) => w !== big);
    expect(new Set(out.map((w) => w.fontFamily))).toEqual(new Set(['Inter']));
    expect(new Set(out.map((w) => w.color))).toEqual(new Set(['#ffffff']));
    for (const w of small) {
      expect(big.fontSizePx / w.fontSizePx).toBeGreaterThan(2);
      expect(big.fontSizePx / w.fontSizePx).toBeLessThan(4.5);
    }
  });

  it('narrows the ratio beside a long hero word rather than letting the small words vanish', () => {
    const out = hero('the conversation that ends up', 'conversation', { x: 0, y: 0, w: 420, h: 700 });
    const small = out.filter((w) => w.text !== 'conversation');
    expect(Math.min(...small.map((w) => w.fontSizePx))).toBeGreaterThanOrEqual(29);
  });
});
