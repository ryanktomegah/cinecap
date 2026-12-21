import { describe, expect, it } from 'vitest';
import type { LaidOutGroup, LaidOutWord, StyleOptions, Timeline } from '../core/types.js';
import { DEFAULT_STYLE } from '../core/types.js';
import { barSpan, glitchFrame, hasFx, monoSaturation, monoSpans } from './fx.js';
import { ffmpegArgs } from './encode.js';

const word = (over: Partial<LaidOutWord> = {}): LaidOutWord =>
  ({
    index: 1, text: 'research', startMs: 1000, endMs: 1500, tier: 'key', x: 100, y: 200, width: 300,
    ascent: 60, descent: 15, fontSizePx: 80, fontFamily: 'Montserrat', fontWeight: 900, fontStyle: 'normal',
    color: '#FFFFFF', line: 0, ...over,
  }) as LaidOutWord;
const group = (words: LaidOutWord[], over: Partial<LaidOutGroup> = {}): LaidOutGroup =>
  ({ id: 3, startMs: 900, endMs: 2500, words, bbox: { x: 0, y: 0, w: 0, h: 0 }, ...over }) as LaidOutGroup;
const style = (fx: StyleOptions['fx']): StyleOptions => ({ ...DEFAULT_STYLE, fx });

describe('key-word effects', () => {
  it('apply to key words only, and only when asked', () => {
    expect(hasFx(style(['invert']), word(), 'invert')).toBe(true);
    expect(hasFx(style(['invert']), word({ tier: 'normal' }), 'invert')).toBe(false);
    expect(hasFx(style(['bar']), word(), 'invert')).toBe(false);
    expect(hasFx(DEFAULT_STYLE, word(), 'invert')).toBe(false);
  });

  it('bar grows before the word when there is room, then wipes away to the right', () => {
    const first = word({ index: 0, text: 'so', tier: 'normal', startMs: 400, endMs: 600 });
    const w = word();
    const g = group([first, w], { startMs: 300 });
    const s = style(['bar']);
    expect(barSpan(w, g, 700, s)).toBeNull();
    const growing = barSpan(w, g, 860, s)!;
    expect(growing[0]).toBe(0);
    expect(growing[1]).toBeGreaterThan(0);
    expect(growing[1]).toBeLessThan(1);
    const leaving = barSpan(w, g, 1020, s)!;
    expect(leaving[0]).toBeGreaterThan(0);
    expect(leaving[1]).toBe(1);
    expect(barSpan(w, g, 1200, s)).toBeNull();
  });

  it('bar on a word that opens its caption grows over the arriving word, then reveals it', () => {
    const w = word();
    const g = group([w]);
    const s = style(['bar']);
    expect(barSpan(w, g, 950, s)).toBeNull(); // nothing before the caption shows
    expect(barSpan(w, g, 1000, s)![0]).toBe(0);
    expect(barSpan(w, g, 1060, s)).toEqual([0, 1]);
    expect(barSpan(w, g, 1150, s)![0]).toBeGreaterThan(0);
    expect(barSpan(w, g, 1300, s)).toBeNull();
  });

  it('glitch is deterministic, settles on the real face, and stops', () => {
    const w = word();
    const g = group([w]);
    const appear = 960; // 40 ms before the spoken start
    expect(glitchFrame(w, g, appear - 1)).toBeNull();
    expect(glitchFrame(w, g, appear + 10)).toEqual(glitchFrame(w, g, appear + 20));
    expect(glitchFrame(w, g, appear + 250)!.face).toBeNull();
    expect(glitchFrame(w, g, appear + 260)).toBeNull();
  });

  it('mono marks at most one moment every 8 s, eased in ffmpeg', () => {
    const groups = [0, 3000, 9000].map((t, i) => group([word({ startMs: t + 100, endMs: t + 600 })], { id: i, startMs: t, endMs: t + 1000 }));
    const tl = { style: style(['mono']), groups, video: { width: 1920, height: 1080, fps: 30, path: 'x.mp4' } } as unknown as Timeline;
    expect(monoSpans(tl).map((s) => s.fromMs)).toEqual([60, 9060]);
    const expr = monoSaturation(tl, 0)!;
    expect(expr.startsWith('1-min(1,')).toBe(true);
    expect(expr).toContain('clip((t-0.060)/0.12,0,1)');
    expect(monoSaturation({ ...tl, style: DEFAULT_STYLE }, 0)).toBeNull();
  });

  it('burn with invert pipes double-height frames and negates the video through the mask', () => {
    const tl = { style: DEFAULT_STYLE, groups: [], video: { width: 1920, height: 1080, fps: 30, path: 'x.mp4' } } as unknown as Timeline;
    const args = ffmpegArgs(tl, {
      output: 'o.mp4', mode: 'burn', crf: 15, preset: 'veryfast', fromMs: 0, durMs: 1000, audio: 'none', matrix: 'bt709',
      box: { x: 100, y: 100, w: 400, h: 200 }, invert: true, mono: '1-min(1,0)',
    });
    expect(args).toContain('400x400');
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('alphaextract');
    expect(graph).toContain('negate');
    expect(graph).toContain("hue=s='1-min(1,0)'");
  });
});
