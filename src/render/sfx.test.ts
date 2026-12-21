import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from '../core/types.js';
import type { LaidOutGroup, LaidOutWord, StyleOptions, Timeline } from '../core/types.js';
import { MIN_GAP_MS, bundledSfxDir, sfxCues, sfxFiles, sfxMix } from './sfx.js';

const word = (startMs: number, o: Partial<LaidOutWord> = {}): LaidOutWord =>
  ({ index: 0, text: 'word', tier: 'key', startMs, endMs: startMs + 300, x: 0, y: 0, width: 100, ascent: 40, descent: 10, ...o }) as unknown as LaidOutWord;
const group = (id: number, words: LaidOutWord[]): LaidOutGroup =>
  ({ id, startMs: words[0]!.startMs - 100, endMs: words[words.length - 1]!.endMs + 200, words, lines: [] }) as unknown as LaidOutGroup;
const timeline = (groups: LaidOutGroup[], fx: StyleOptions['fx']): Timeline =>
  ({ style: { ...DEFAULT_STYLE, fx, sfx: true }, groups, video: { width: 1920, height: 1080, fps: 30, path: 'x.mp4' } }) as unknown as Timeline;

describe('key-word sounds', () => {
  it('pick the sound from the effect, key words only', () => {
    const tl = (fx: StyleOptions['fx']) => timeline([group(1, [word(0, { tier: 'normal' }), word(1000)])], fx);
    expect(sfxCues(tl(['glitch'])).map((c) => c.kind)).toEqual(['glitch']);
    expect(sfxCues(tl(['invert'])).map((c) => c.kind)).toEqual(['hit']);
    expect(sfxCues(tl(['bar'])).map((c) => c.kind)).toEqual(['whoosh']);
    expect(sfxCues(tl(undefined)).map((c) => c.kind)).toEqual(['pop']);
  });

  it('never chatter: punchlines first, at least MIN_GAP_MS apart', () => {
    const ws = [
      word(1000, { index: 0, text: 'every' }),
      word(1800, { index: 1, text: 'country,' }),
      word(2600, { index: 2, text: 'revolution.' }),
      word(4200, { index: 3, text: 'hard' }),
      word(7000, { index: 4, text: 'innovate' }),
    ];
    const cues = sfxCues(timeline([group(1, ws)], ['invert']));
    for (let i = 1; i < cues.length; i++) expect(cues[i]!.atMs - cues[i - 1]!.atMs).toBeGreaterThanOrEqual(MIN_GAP_MS);
    // "revolution." (sentence end) wins its neighbourhood over the earlier "every" and "country,".
    expect(cues.map((c) => c.atMs)).toEqual([2560, 6960]);
  });

  it('mixes the voice and delayed sounds without normalising the voice down', () => {
    const files = sfxFiles(bundledSfxDir());
    expect(Object.keys(files).sort()).toEqual(['glitch', 'hit', 'pop', 'whoosh']);
    const m = sfxMix(
      [{ atMs: 500, kind: 'hit', gain: 1 }, { atMs: 2500, kind: 'hit', gain: 1 }, { atMs: 9000, kind: 'pop', gain: 1 }],
      files,
      { fromMs: 400, durMs: 5000, firstInput: 2, voice: '0:a:0' },
    )!;
    expect(m.inputs).toEqual(['-i', files.hit]); // the pop at 9 s is outside the range
    expect(m.graph).toContain('[2:a]');
    expect(m.graph).toContain('asplit=2');
    expect(m.graph).toContain('adelay=100:all=1');
    expect(m.graph).toContain('adelay=2100:all=1');
    expect(m.graph).toContain('[0:a:0]');
    expect(m.graph).toContain('amix=inputs=3:normalize=0');
    expect(sfxMix([], files, { fromMs: 0, durMs: 1000, firstInput: 2, voice: null })).toBeNull();
  });

  it('music bed: looped, high-passed, levelled, faded, ducked under the voice', () => {
    const m = sfxMix([], {}, { fromMs: 0, durMs: 20000, firstInput: 2, voice: '0:a:0', music: '/m/bed.ogg' })!;
    expect(m.inputs).toEqual(['-stream_loop', '-1', '-i', '/m/bed.ogg']);
    expect(m.graph).toContain('[2:a]');
    expect(m.graph).toContain('highpass=f=120');
    expect(m.graph).toContain('loudnorm=I=');
    expect(m.graph).toContain('afade=t=out:st=18.500');
    expect(m.graph).toContain('asplit=2[voice][vkey]');
    expect(m.graph).toContain('[bed0][vkey]sidechaincompress');
    expect(m.graph).toContain('[voice][bed]amix=inputs=2');
    // Overlay stem: the voice only keys the ducking, it is not mixed in.
    const stem = sfxMix([], {}, { fromMs: 0, durMs: 20000, firstInput: 1, voice: '0:a:0', voiceKeyOnly: true, music: '/m/bed.ogg' })!;
    expect(stem.graph).toContain('[0:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[vkey]');
    expect(stem.graph).toContain('[bed]amix=inputs=1');
  });

  it('a directed word carries its own effect and sound; fx [] keeps a key word quiet', () => {
    const ws = [word(1000, { index: 0, fx: ['glitch'] }), word(5000, { index: 1, fx: [] }), word(9000, { index: 2, tier: 'normal', fx: ['bar'] })];
    expect(sfxCues(timeline([group(1, ws)], ['invert'])).map((c) => c.kind)).toEqual(['glitch', 'whoosh']);
  });
});
