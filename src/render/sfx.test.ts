import { arrangeSound } from './sound-director.js';
import { wordAppearMs } from './animate.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ON_FILE_CLOCK } from '../core/audio.js';
import { DEFAULT_STYLE } from '../core/types.js';
import type { LaidOutGroup, LaidOutWord, StyleOptions, Timeline } from '../core/types.js';
import { MIN_GAP_MS, bundledSfxDir, personalSfxDir, recipeFor, sfxCues, sfxFiles, sfxMix, soundInfo, soundPlays, useSfxDir } from './sfx.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every temp folder a test makes is removed when the file is done.
const made: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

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
      word(11000, { index: 4, text: 'innovate' }),
    ];
    const cues = sfxCues(timeline([group(1, ws)], ['invert']));
    for (let i = 1; i < cues.length; i++) expect(cues[i]!.atMs - cues[i - 1]!.atMs).toBeGreaterThanOrEqual(MIN_GAP_MS);
    // "revolution." (sentence end) wins its neighbourhood over the earlier "every" and "country,".
    expect(cues.map((c) => c.atMs)).toEqual([2560, 10960]);
  });

  it('mixes the voice and delayed sounds without normalising the voice down', () => {
    const files = sfxFiles(bundledSfxDir());
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['glitch', 'hit', 'pop', 'whoosh', 'open.swell', 'close', 'text', 'type', 'shutter']));
    expect(Object.keys(sfxFiles(join(bundledSfxDir(), 'classic'))).sort()).toEqual(['glitch', 'hit', 'pop', 'whoosh']);
    const m = sfxMix(
      [{ atMs: 500, kind: 'hit', gain: 1 }, { atMs: 2500, kind: 'hit', gain: 1 }, { atMs: 9000, kind: 'pop', gain: 1 }],
      files,
      { fromMs: 400, durMs: 5000, firstInput: 2, voice: '0:a:0' },
    )!;
    expect(m.inputs).toEqual(['-i', files.hit![0]![0]]); // the pop at 9 s is outside the range
    expect(m.graph).toContain('[2:a]');
    expect(m.graph).toContain('asplit=2');
    expect(m.graph).toContain('adelay=100:all=1');
    expect(m.graph).toContain('adelay=2100:all=1');
    expect(m.graph).toContain('[0:a:0]');
    expect(m.graph).toContain('[clock][s0_0d][s0_1d]amix=inputs=3:normalize=0');
    expect(m.graph).toContain('[voice][effects]amix=inputs=2:normalize=0');
    expect(sfxMix([], files, { fromMs: 0, durMs: 1000, firstInput: 2, voice: null })).toBeNull();
  });

  it('a directed word carries its own effect and sound; fx [] keeps a key word quiet', () => {
    const ws = [word(1000, { index: 0, fx: ['glitch'] }), word(5000, { index: 1, fx: [] }), word(9000, { index: 2, tier: 'normal', fx: ['bar'] })];
    expect(sfxCues(timeline([group(1, ws)], ['invert'])).map((c) => c.kind)).toEqual(['glitch', 'whoosh']);
  });

  it('measures where a sound peaks and levels it', () => {
    const sr = 8000;
    const x = new Float32Array(sr); // 1 s: quiet, then a burst at 0.5 s
    for (let i = 4000; i < 4400; i++) x[i] = 0.5 * Math.sin(i);
    const info = soundInfo(x, sr);
    expect(info.peakMs).toBeGreaterThan(480);
    expect(info.peakMs).toBeLessThan(560);
    expect(info.gain).toBeGreaterThan(0);
    expect(soundInfo(new Float32Array(sr), sr).gain).toBe(0);
  });

  it('lines each layer up by its peak and plays extra layers lower', () => {
    const files = { hit: [['/s/hit.wav', '/s/hit-snap.wav']] };
    const info = { '/s/hit.wav': { peakMs: 300, gain: 1 }, '/s/hit-snap.wav': { peakMs: 50, gain: 1 } };
    const m = sfxMix([{ atMs: 2000, kind: 'hit', gain: 1 }], files, { fromMs: 0, durMs: 5000, firstInput: 2, voice: null, info })!;
    expect(m.inputs).toEqual(['-i', '/s/hit.wav', '-i', '/s/hit-snap.wav']);
    expect(m.graph).toContain('adelay=1700:all=1'); // main hit starts 300 ms early
    expect(m.graph).toContain('adelay=1950:all=1'); // snap layer starts 50 ms early
    // A lead-in that would start before the clip is cut at its front.
    const early = sfxMix([{ atMs: 100, kind: 'hit', gain: 1 }], files, { fromMs: 0, durMs: 5000, firstInput: 2, voice: null, info })!;
    expect(early.graph).toContain('atrim=start=0.200');
  });

  it('finds layers in a folder: kind first, then kind-*', () => {
    const d = temp('sfx-');
    for (const n of ['hit.wav', 'hit-snap.wav', 'hitch.wav', 'whoosh_2.mp3', 'notes.txt']) writeFileSync(join(d, n), '');
    const f = sfxFiles(d);
    expect(f.hit).toEqual([[join(d, 'hit.wav'), join(d, 'hit-snap.wav')]]);
    expect(f.whoosh).toEqual([[join(d, 'whoosh_2.mp3')]]);
  });

  it('finds numbered recipes and plays them in turn', () => {
    const d = temp('sfx-');
    for (const n of ['whoosh.wav', 'whoosh-air.wav', 'whoosh.2.wav', 'whoosh.2-gravel.wav', 'whoosh.3-drone.wav']) writeFileSync(join(d, n), '');
    const f = sfxFiles(d);
    expect(f.whoosh).toEqual([
      [join(d, 'whoosh.wav'), join(d, 'whoosh-air.wav')],
      [join(d, 'whoosh.2.wav'), join(d, 'whoosh.2-gravel.wav')],
      [join(d, 'whoosh.3-drone.wav')],
    ]);
    const files = { whoosh: [['/a.wav'], ['/b.wav']] };
    const cues = [1000, 4000, 7000].map((atMs) => ({ atMs, kind: 'whoosh' as const, gain: 1 }));
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 9000, firstInput: 2, voice: null })!;
    expect(m.inputs).toEqual(['-i', '/a.wav', '-i', '/b.wav']);
    // a.wav plays at 1 s and 7 s, b.wav at 4 s.
    expect(m.graph).toMatch(/\[2:a\][^;]*asplit=2/);
    expect(m.graph).toMatch(/\[3:a\][^;]*asplit=1/);
  });

  it('opens and closes on transitions when the folder has them', () => {
    const t = timeline([group(1, [
      word(200, { text: 'We', tier: 'normal' }),
      word(600, { index: 1, text: 'build', fx: ['bar'] }),
      word(5000, { index: 2, text: 'everything.', fx: ['glitch'], endMs: 6000 }),
    ])], undefined);
    const plain = sfxCues(t).map((c) => c.kind);
    expect(plain).not.toContain('open');
    const cues = sfxCues(t, new Set(['open', 'close', 'whoosh', 'glitch'] as const));
    expect(cues[0]).toMatchObject({ kind: 'open' });
    expect(cues[0]!.atMs).toBeLessThanOrEqual(200);
    expect(cues.at(-1)).toMatchObject({ kind: 'close', atMs: 6000 });
    // The bar's whoosh is within 1 s of the opening: the transition carries that moment.
    expect(cues.map((c) => c.kind)).toEqual(['open', 'glitch', 'close']);
  });

  it('re-pitches each reuse and keeps its peak on the event', () => {
    const files = { whoosh: [['/w.wav']] };
    const info = { '/w.wav': { peakMs: 600, gain: 1 } };
    const cues = [1000, 5000].map((atMs) => ({ atMs, kind: 'whoosh' as const, gain: 1 }));
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 9000, firstInput: 2, voice: null, info })!;
    expect(m.graph).toContain('adelay=400:all=1'); // first use: original pitch
    const rate = 2 ** (-2 / 12); // second use: two semitones down, slower, its peak later
    expect(m.graph).toContain(`asetrate=${Math.round(48000 * rate)}`);
    expect(m.graph).toContain(`adelay=${Math.round(5000 - 600 / rate)}:all=1`);
  });

  it('plays the caption texture whenever the folder has it, unless style.sfxText is false', () => {
    const t = timeline([group(1, [word(1000, { tier: 'normal' })]), group(2, [word(4000, { tier: 'normal' })])], undefined);
    const kinds = new Set(['text'] as const);
    expect(sfxCues(t, kinds).map((c) => c.kind)).toEqual(['text', 'text']);
    const off = { ...t, style: { ...t.style, sfxText: false } } as Timeline;
    expect(sfxCues(off, kinds)).toEqual([]);
  });

  it('directed by emotion: once a word names its sound, only named words play', () => {
    const t = timeline([group(1, [
      word(1000, { text: 'AI', sound: 'intro' }),
      word(3000, { index: 1, text: 'every', fx: ['bar'] }),
      word(9000, { index: 2, text: 'proprietary,', sound: 'tension' }),
    ])], ['bar']);
    expect(sfxCues(t, new Set(['intro', 'tension', 'whoosh'])).map((c) => c.kind)).toEqual(['intro', 'tension']);
    const d = temp('sfx-');
    for (const n of ['intro.wav', 'intro-boom.wav', 'tension.wav']) writeFileSync(join(d, n), '');
    expect(sfxFiles(d).intro).toEqual([[join(d, 'intro.wav'), join(d, 'intro-boom.wav')]]);
  });

  it('lets a sound ring until the next one, and the last one ring out', () => {
    const files = { intro: [['/b.wav']], tension: [['/t.wav']] };
    const info = { '/b.wav': { peakMs: 0, gain: 1 }, '/t.wav': { peakMs: 0, gain: 1 } };
    const cues = [{ atMs: 1000, kind: 'intro', gain: 1 }, { atMs: 6000, kind: 'tension', gain: 1 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 20000, firstInput: 2, voice: null, info })!;
    expect(m.graph).toContain('atrim=0:5'); // intro rings 5 s, up to the tension
    expect(m.graph).not.toMatch(/\[s1_0\][^;]*atrim=0:\d/); // the last sound is not cut early
  });

  it('keeps the texture layer under a directed mix, away from its moments', () => {
    const t = timeline([
      group(1, [word(1000, { text: 'AI', sound: 'intro' })]),
      group(2, [word(4000, { tier: 'normal' })]),
      group(3, [word(7000, { tier: 'normal' })]),
    ], undefined);
    const on = { ...t, style: { ...t.style, sfxText: true } } as Timeline;
    // The first caption's click would land on the intro hook: left out.
    expect(sfxCues(on, new Set(['intro', 'text'])).map((c) => c.kind)).toEqual(['intro', 'text', 'text']);
  });

  it('types out highlighted words (a burst of typing) and clicks captions without one', () => {
    const t = timeline([
      group(1, [word(1000, { tier: 'normal' }), word(1300, { index: 1, text: 'COUNTRY!', tier: 'key', sound: undefined })]),
      group(2, [word(4000, { tier: 'normal' })]),
      group(3, [word(9000, { text: 'END', sound: 'outro' })]),
    ], undefined);
    const on = { ...t, style: { ...t.style, sfxText: true } } as Timeline;
    const cues = sfxCues(on, new Set(['text', 'type', 'outro']));
    const typed = cues.filter((c) => c.kind === 'type').map((c) => c.atMs);
    expect(typed).toHaveLength(1); // one burst of typing for the highlighted word
    expect(cues.filter((c) => c.kind === 'text')).toHaveLength(1);
  });

  it('mixes ticks and typing: short highlights tick, long ones type, never three alike in a row', () => {
    const w = (ms: number, text: string) => group(ms, [word(ms, { text, tier: 'key' })]);
    const t = timeline([
      w(1000, 'RESEARCHER'), w(2000, 'STUDENT'), w(3000, 'EVERYTHING'), w(4000, 'AI'), w(5000, 'TOP'),
      w(6000, 'JOIN'), group(9000, [word(9000, { text: 'END', sound: 'outro' })]),
    ], undefined);
    const on = { ...t, style: { ...t.style, sfxText: true } } as Timeline;
    const kinds = sfxCues(on, new Set(['text', 'type', 'outro'])).map((c) => c.kind);
    expect(kinds).toEqual(['type', 'type', 'text', 'text', 'type', 'text', 'outro']);
  });

  it('runs a typeline on a highlight only: from the moment it lands until it ends', () => {
    const cap = (ms: number) => group(ms, [word(ms, { text: 'RESEARCHER', tier: 'key' }), word(ms + 400, { index: 1, text: 'here', tier: 'normal' })]);
    const t = timeline([cap(1000), cap(4000), group(9000, [word(9000, { text: 'END', sound: 'outro' })])], undefined);
    const on = { ...t, style: { ...t.style, sfxText: true } } as Timeline;
    const cues = sfxCues(on, new Set(['text', 'type', 'typeline', 'outro']));
    expect(cues.map((c) => c.kind)).toEqual(['typeline', 'type', 'outro']); // 3 s later: too soon for another
    const line = cues[0]!;
    const hi = on.groups[0]!.words[0]!;
    expect(line.atMs).toBe(Math.round(wordAppearMs(hi, on.groups[0]!)));
    expect(line.atMs + line.durMs!).toBe(Math.round(hi.endMs));
    const files = { typeline: [['/tl.wav']] };
    const m = sfxMix([line], files, { fromMs: 0, durMs: 20000, firstInput: 2, voice: null, info: { '/tl.wav': { peakMs: 2000, gain: 1 } } })!;
    expect(m.graph).toContain(`adelay=${line.atMs}:all=1`); // from its start, not its loudest key
    expect(m.graph).toContain(`atrim=0:${line.durMs! / 1000}`);
  });

  it('keeps the typewriter rare: at most three in 30 s, spread apart', () => {
    const cap = (ms: number) => group(ms, [word(ms, { text: 'RESEARCHER', tier: 'key' })]);
    const t = timeline([...[1, 4, 9, 12, 17, 22, 26].map((s) => cap(s * 1000)), group(29000, [word(29000, { text: 'END', sound: 'outro' })])], undefined);
    const on = { ...t, style: { ...t.style, sfxText: true } } as Timeline;
    const lines = sfxCues(on, new Set(['text', 'type', 'typeline', 'outro'])).filter((c) => c.kind === 'typeline');
    expect(lines).toHaveLength(3);
    lines.slice(1).forEach((l, i) => expect(l.atMs - lines[i]!.atMs).toBeGreaterThanOrEqual(7500));
  });

  it('puts the film shutter in the middle in place of one burst, one typewriter and one tick, spread apart', () => {
    const cap = (ms: number, text: string) => group(ms, [word(ms, { text, tier: 'key' })]);
    const t = timeline([
      group(0, [word(0, { text: 'GO', sound: 'intro' })]),
      ...[[4, 'RESEARCHER'], [8, 'TOP'], [12, 'STUDENT'], [16, 'COUNTRY'], [20, 'HARD'], [24, 'INDUSTRY'], [28, 'JOIN']]
        .map(([s, w]) => cap((s as number) * 1000, w as string)),
      group(34000, [word(34000, { text: 'END', sound: 'outro' })]),
    ], undefined);
    const on = { ...t, style: { ...t.style, sfxText: true } } as Timeline;
    const cues = sfxCues(on, new Set(['text', 'type', 'typeline', 'shutter', 'intro', 'outro']));
    const shots = cues.filter((c) => c.kind === 'shutter');
    expect(shots).toHaveLength(3);
    shots.slice(1).forEach((s, i) => expect(s.atMs - shots[i]!.atMs).toBeGreaterThanOrEqual(6000));
    expect(cues.filter((c) => c.kind === 'text').length).toBeGreaterThan(0); // the rest stays texture
  });

  it('a kind the folder lacks claims no moment: the texture gets the word instead', () => {
    const t = timeline([group(1, [word(3000, { text: 'RESEARCHER', tier: 'key' })]), group(2, [word(9000, { text: 'END' })])], undefined);
    const kinds = sfxCues(t, new Set(['type', 'text'])).map((c) => c.kind);
    expect(kinds).not.toContain('pop');
    expect(kinds).toContain('type');
  });

  it('lets the opening hook ring over the texture, until the next big moment', () => {
    const files = { open: [['/b.wav']], text: [['/t.wav']], hit: [['/h.wav']] };
    const info = { '/b.wav': { peakMs: 0, gain: 1 }, '/t.wav': { peakMs: 0, gain: 1 }, '/h.wav': { peakMs: 0, gain: 1 } };
    const cues = [{ atMs: 0, kind: 'open', gain: 1 }, { atMs: 1000, kind: 'text', gain: 1 }, { atMs: 7000, kind: 'hit', gain: 1 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 20000, firstInput: 2, voice: null, info })!;
    expect(m.graph).toContain('atrim=0:7,'); // rings 7 s, to the hit, not 1 s to the tick
  });

  it('plays an opening riser whole: the hook moves later rather than cutting its build', () => {
    const files = { open: [['/hit.wav', '/hit-riser.wav']] };
    const info = { '/hit.wav': { peakMs: 0, gain: 1 }, '/hit-riser.wav': { peakMs: 2800, gain: 1 } };
    const m = sfxMix([{ atMs: 100, kind: 'open', gain: 1 }], files, { fromMs: 0, durMs: 20000, firstInput: 2, voice: null, info })!;
    expect(m.graph).not.toContain('atrim=start'); // nothing cut off the riser
    expect(m.graph).toContain('adelay=0:all=1'); // the riser starts with the video
    expect(m.graph).toContain('adelay=2800:all=1'); // the hit lands on its peak
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('the mixed effects, run for real', () => {
  // ffmpeg's amix takes its clock from its first input and loses it when that input ends before
  // the others (measured on ffmpeg 8.1; sometimes on every run, sometimes on one run in five).
  // What follows then carries no timestamp, and the fade and the trim after it, which work by
  // timestamp, misfire: no fade at the cut, sounds gone silent, an output of the wrong length.
  // A test's own timeout cannot stop a synchronous call: an ffmpeg that hangs is stopped here.
  const STUCK_MS = 20000;
  let dir = '';
  let files: Record<string, string[][]> = {};
  let voice = '';
  let empty = '';
  let lateVoice = '';
  let holedVoice = '';
  let farVoice = '';
  let said = '';
  let saidRounded = '';
  let said44 = '';
  // Made here and not in the block's body: that body runs even when the block is skipped.
  beforeAll(() => {
    dir = temp('mix-');
    const make = (name: string, src: string, ...cut: string[]) => {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', src, '-ac', '2', '-ar', '48000', ...cut, join(dir, name)], { timeout: STUCK_MS });
      return join(dir, name);
    };
    files = { tone: [[make('tone.wav', 'sine=f=440:d=3')]], click: [[make('click.wav', 'sine=f=1000:d=0.1')]] };
    voice = make('voice.wav', 'anullsrc=r=48000:cl=stereo:d=3');
    empty = make('empty.wav', 'anullsrc=r=48000:cl=stereo', '-t', '0'); // an audio track with no sound in it
    // A picture with a voice beside it: a 200 Hz tone a tenth of a second long at each of `said`
    // (seconds into the voice track). `late` starts the track that long after the picture, and
    // `hole` leaves a stretch out of it, timestamps included.
    const talk = (name: string, o: { said: number[]; voiceS: number; late?: number; pictureS?: number; hole?: [number, number] }) => {
      const tones = o.said.map((at) => `between(t,${at},${at + 0.1})`).join('+');
      const cut = o.hole ? `,aselect='not(between(t,${o.hole[0]},${o.hole[1]}))'` : '';
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=s=16x16:r=25:d=${o.pictureS ?? 2}`,
        ...(o.late ? ['-itsoffset', String(o.late)] : []), '-f', 'lavfi', '-i', `aevalsrc='0.5*sin(2*PI*200*t)*(${tones})':s=48000:d=${o.voiceS}${cut}`,
        '-c:v', 'mjpeg', '-c:a', 'pcm_s16le', '-ac', '2', join(dir, name)], { timeout: STUCK_MS });
      return join(dir, name);
    };
    lateVoice = talk('late.mkv', { said: [0.5], voiceS: 1.5, late: 0.3 });
    holedVoice = talk('hole.mkv', { said: [0.2, 1.8], voiceS: 2, hole: [0.5, 1.5] });
    farVoice = talk('far.mkv', { said: [0.5], voiceS: 1.5, late: 3, pictureS: 5 });
    // The same voice twice, in place both times: as a WAV, and beside a picture in a container
    // that rounds every timestamp to a millisecond. And one at 44.1 kHz, in frames a seek cuts into.
    said = make('said.wav', "aevalsrc='0.4*sin(2*PI*200*t)*gt(sin(2*PI*3*t),0)':s=48000:d=2");
    saidRounded = join(dir, 'said.mkv');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=16x16:r=25:d=2', '-i', said, '-c:v', 'mjpeg', '-c:a', 'copy', saidRounded], { timeout: STUCK_MS });
    said44 = join(dir, 'said44.m4a');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.4*sin(2*PI*200*t)*gt(sin(2*PI*3*t),0)':s=44100:d=3", '-ac', '2', '-c:a', 'aac', said44], { timeout: STUCK_MS });
  }, 30000);
  const mixed = (m: { inputs: string[]; graph: string }, before: string[] = []) => {
    const pcm = execFileSync('ffmpeg', ['-v', 'error', ...before, ...m.inputs, '-filter_complex', m.graph, '-map', '[aout]', '-f', 'f32le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1 << 25, timeout: STUCK_MS });
    return new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
  };
  const level = (x: Float32Array, fromS: number, toS: number) => {
    const a = Math.round(fromS * 48000), b = Math.round(toS * 48000);
    let sum = 0;
    for (let i = a; i < b; i++) sum += (x[i] ?? 0) ** 2;
    return Math.sqrt(sum / (b - a));
  };
  const LOUD = 0.02; // a lavfi sine at half gain measures 0.044

  it('without a voice: every sound present, the right length, faded at the cut, on every run', () => {
    // A short click, the click again, then a tone still ringing when the two-second clip ends:
    // with a file played twice the mix without its own clock went wrong on every run.
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'click', atMs: 600, gain: 0.5 }, { kind: 'tone', atMs: 1000, gain: 0.5 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 0, voice: null })!;
    for (let run = 0; run < 6; run++) {
      const x = mixed(m);
      expect(x.length, `run ${run}: length`).toBe(96000);
      expect(level(x, 0.12, 0.18), `run ${run}: the click is there`).toBeGreaterThan(LOUD);
      expect(level(x, 0.3, 0.5), `run ${run}: silence after the click`).toBeLessThan(0.001);
      expect(level(x, 0.62, 0.68), `run ${run}: the click again`).toBeGreaterThan(LOUD);
      expect(level(x, 0.75, 0.95), `run ${run}: silence before the tone`).toBeLessThan(0.001);
      const ringing = level(x, 1.2, 1.4);
      expect(ringing, `run ${run}: the tone is there`).toBeGreaterThan(LOUD);
      expect(level(x, 1.99, 2), `run ${run}: faded at the cut`).toBeLessThan(ringing * 0.25);
    }
  }, 30000);

  it('plays one file twice: the second play is not lost when the first ends', () => {
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'click', atMs: 1200, gain: 0.5 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 0, voice: null })!;
    for (let run = 0; run < 6; run++) {
      const x = mixed(m);
      expect(x.length, `run ${run}: length`).toBe(96000);
      expect(level(x, 0.12, 0.18), `run ${run}: first play`).toBeGreaterThan(LOUD);
      expect(level(x, 1.22, 1.28), `run ${run}: second play`).toBeGreaterThan(LOUD);
    }
  }, 30000);

  it('keeps the whole clip when the voice track ends before the effects do', () => {
    // Three seconds of voice under six seconds of clip, with a tone that rings from 2 s to 5 s.
    // Without the padded voice the clip ended with the tone, a second early, on about half of
    // the runs (25 of 40 measured): hence the ten runs.
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'tone', atMs: 2000, gain: 0.5 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 6000, firstInput: 1, voice: '0:a:0' })!;
    for (let run = 0; run < 10; run++) {
      const x = mixed(m, ['-i', voice]);
      expect(x.length, `run ${run}: length`).toBe(288000);
      expect(level(x, 3.2, 4.8), `run ${run}: the tone plays on after the voice has ended`).toBeGreaterThan(LOUD);
    }
  }, 30000);

  it('treats a voice track with no sound in it as no voice at all', () => {
    // An audio track that holds no frame, or a preview that starts after the audio has ended.
    // The silence that pads such a voice carries no timestamp unless the mix stamps it, and the
    // clip then came out more than twice too long.
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'tone', atMs: 1000, gain: 0.5 }];
    const bytes = (x: Float32Array) => Buffer.from(x.buffer, x.byteOffset, x.byteLength);
    const alone = mixed(sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 0, voice: null })!);
    expect(alone.length).toBe(96000);
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    for (const [what, before] of [['an empty track', ['-i', empty]], ['a start past the end', ['-ss', '5', '-i', voice]]] as const) {
      for (let run = 0; run < 4; run++) {
        const x = mixed(m, [...before]);
        expect(x.length, `${what}, run ${run}: length`).toBe(96000);
        expect(bytes(x).equals(bytes(alone)), `${what}, run ${run}: the same sound as without a voice`).toBe(true);
      }
    }
  }, 30000);

  // The picture's clock is the file's: a voice track can start after the file does, or skip a
  // stretch of its timestamps. amix lines its inputs up sample for sample from their first frame,
  // whatever their timestamps say, so such a voice has to be put in place before the mix.
  it('puts a voice that starts after the picture where the file has it, under sounds that keep their times', () => {
    // The voice track starts 0.3 s into the file and says its tone 0.5 s in: 0.8 s on the file's clock.
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'click', atMs: 1500, gain: 0.5 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    for (let run = 0; run < 4; run++) {
      const x = mixed(m, ['-i', lateVoice]);
      expect(x.length, `run ${run}: length`).toBe(96000);
      expect(level(x, 0.12, 0.18), `run ${run}: the first click at 0.1 s`).toBeGreaterThan(LOUD);
      expect(level(x, 0.5, 0.6), `run ${run}: no voice where the track alone would put it`).toBeLessThan(0.001);
      expect(level(x, 0.82, 0.88), `run ${run}: the voice at 0.8 s`).toBeGreaterThan(LOUD);
      expect(level(x, 1.52, 1.58), `run ${run}: the second click at 1.5 s`).toBeGreaterThan(LOUD);
    }
    // And the sound starts with the clip: as a burn writes it, its first timestamp is zero.
    const first = execFileSync('ffmpeg', ['-v', 'error', '-i', lateVoice, ...m.inputs, '-filter_complex', m.graph, '-map', '[aout]', '-t', '2', '-f', 'framecrc', '-'],
      { maxBuffer: 1 << 25, timeout: STUCK_MS }).toString().split('\n').find((l) => /^\d/.test(l))!;
    expect(first.split(',')[2]!.trim(), 'first timestamp').toBe('0');
  }, 30000);

  it('keeps a hole in the voice as silence: what follows it stays in place, and so do the sounds', () => {
    // The voice says its tone at 0.2 s and at 1.8 s, and its track skips from 0.51 s to 1.51 s.
    // Read sample after sample, the second tone came a second early and the clip ended at half its length.
    const cues = [{ kind: 'click', atMs: 700, gain: 0.5 }, { kind: 'click', atMs: 1300, gain: 0.5 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    for (let run = 0; run < 4; run++) {
      const x = mixed(m, ['-i', holedVoice]);
      expect(x.length, `run ${run}: length`).toBe(96000);
      expect(level(x, 0.22, 0.28), `run ${run}: the voice before the hole`).toBeGreaterThan(LOUD);
      expect(level(x, 0.72, 0.78), `run ${run}: a click inside the hole`).toBeGreaterThan(LOUD);
      expect(level(x, 0.85, 1.25), `run ${run}: silence in the hole`).toBeLessThan(0.001);
      expect(level(x, 1.32, 1.38), `run ${run}: the second click`).toBeGreaterThan(LOUD);
      expect(level(x, 1.82, 1.88), `run ${run}: the voice after the hole`).toBeGreaterThan(LOUD);
    }
  }, 30000);

  it('treats a voice that starts after the clip has ended as no voice at all', () => {
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'tone', atMs: 1000, gain: 0.5 }];
    const bytes = (x: Float32Array) => Buffer.from(x.buffer, x.byteOffset, x.byteLength);
    const alone = mixed(sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 0, voice: null })!);
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    for (let run = 0; run < 4; run++) {
      const x = mixed(m, ['-i', farVoice]);
      expect(x.length, `run ${run}: length`).toBe(96000);
      expect(bytes(x).equals(bytes(alone)), `run ${run}: the same sound as without a voice`).toBe(true);
    }
  }, 30000);

  it('leaves a voice that is in place untouched, sample for sample', () => {
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'tone', atMs: 1000, gain: 0.5 }];
    const bytes = (x: Float32Array) => Buffer.from(x.buffer, x.byteOffset, x.byteLength);
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    // Timestamps rounded to a millisecond wobble by a few samples: that is not a hole.
    const plain = mixed(m, ['-i', said]);
    expect(level(plain, 0.02, 0.15), 'the voice is in the mix').toBeGreaterThan(LOUD);
    expect(bytes(mixed(m, ['-i', saidRounded])).equals(bytes(plain)), 'rounded timestamps').toBe(true);
    // A burn that starts partway in, from audio at another sample rate: the same bytes as a mix
    // that does not put the voice on the clock at all. (Converted after the cut a seek makes,
    // which is where a filter placed before the format would do it, the voice lands a fraction
    // of a sample off and every byte differs.)
    const from = sfxMix(cues, files, { fromMs: 500, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    const before = { ...from, graph: from.graph.replace(`${ON_FILE_CLOCK},`, '') };
    expect(before.graph).not.toBe(from.graph);
    const seek = ['-ss', '0.5', '-i', said44];
    const untouched = mixed(before, seek);
    expect(untouched.length).toBe(96000);
    expect(level(untouched, 0.2, 0.3), 'the voice is in the mix').toBeGreaterThan(LOUD); // it speaks from 0.67 s to 0.83 s of its file
    expect(bytes(mixed(from, seek)).equals(bytes(untouched)), 'a seek into 44.1 kHz audio').toBe(true);
  }, 30000);

  it('counts samples exactly: no clip comes out a sample long or a few milliseconds short', () => {
    // Sample counts such as 48048 were stamped one low by a rebuilt clock, and the limiter then
    // moved everything after them by 5 ms.
    const one = sfxMix([{ kind: 'tone', atMs: 1001, gain: 0.5 }], files, { fromMs: 0, durMs: 1010, firstInput: 0, voice: null })!;
    expect(mixed(one).length).toBe(48480);
    const many = Array.from({ length: 24 }, (_, i) => ({ kind: i % 3 ? 'click' : 'tone', atMs: 300 + i * 1601, gain: 0.5 }));
    const long = sfxMix(many, files, { fromMs: 0, durMs: 40000, firstInput: 0, voice: null, stem: true })!;
    expect(mixed(long).length).toBe(1920000);
  }, 30000);

  it('gives every mix a first input that outlasts the clip', () => {
    const cues = [{ kind: 'click', atMs: 100, gain: 0.5 }, { kind: 'tone', atMs: 1000, gain: 0.5 }];
    const m = sfxMix(cues, files, { fromMs: 0, durMs: 2000, firstInput: 1, voice: '0:a:0' })!;
    expect(m.graph).toMatch(/anullsrc=[^;]*atrim=duration=18\.000\[clock\]/); // the clip plus the longest tail
    expect(m.graph).toContain('[clock][s0_0d][s1_0d]amix=inputs=3:normalize=0:duration=longest,afade=t=out');
    // The voice is put on the file's clock, the one the sounds are timed on: after its format,
    // so that ffmpeg converts the sample rate where it did before, ahead of the cut a seek makes.
    // Then it is padded past the cut, and padding that came without a timestamp is stamped.
    const voice = `[0:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,${ON_FILE_CLOCK},apad=whole_dur=3.000,asetpts='if(isnan(PTS),round(N/SR/TB),PTS)'[voice];`;
    expect(m.graph.startsWith(voice)).toBe(true);
    expect(m.graph.slice(voice.length)).not.toContain('asetpts='); // no clock is rebuilt for the sounds or the mix
  });
});

describe('the user\'s own sound folder', () => {
  it('is found in ~/.config/cinecap/sfx or named by CINECAP_SFX_DIR, and only when it holds sounds', () => {
    const home = temp('home-');
    expect(personalSfxDir({}, home)).toBeUndefined();
    const own = join(home, '.config', 'cinecap', 'sfx');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'README.txt'), '');
    expect(personalSfxDir({}, home)).toBeUndefined(); // a folder without sounds changes nothing
    writeFileSync(join(own, 'type.wav'), '');
    expect(personalSfxDir({}, home)).toBe(own);
    // Another config home that holds no sounds does not hide the folder in ~/.config; one that does wins.
    let xdg = temp('xdg-');
    expect(personalSfxDir({ XDG_CONFIG_HOME: xdg }, home)).toBe(own);
    mkdirSync(join(xdg, 'cinecap', 'sfx'), { recursive: true });
    writeFileSync(join(xdg, 'cinecap', 'sfx', '01 Click.ogg'), ''); // no sound name can be read from this
    expect(personalSfxDir({ XDG_CONFIG_HOME: xdg }, home)).toBe(own);
    writeFileSync(join(xdg, 'cinecap', 'sfx', 'shutter.ogg'), '');
    expect(personalSfxDir({ XDG_CONFIG_HOME: xdg }, home)).toBe(join(xdg, 'cinecap', 'sfx'));
    xdg = temp('xdg-');
    expect(personalSfxDir({ CINECAP_SFX_DIR: 'builtin' }, home)).toBeUndefined();
    expect(personalSfxDir({ CINECAP_SFX_DIR: '' }, home)).toBeUndefined();
    expect(personalSfxDir({ CINECAP_SFX_DIR: own }, temp('other-'))).toBe(own);
    expect(() => personalSfxDir({ CINECAP_SFX_DIR: xdg }, home)).toThrow(/no sound files/);
  });

  it('replaces the built-in sounds for a plain sfx, says so once, and never for a named folder', () => {
    const own = temp('own-');
    writeFileSync(join(own, 'type.wav'), '');
    writeFileSync(join(own, 'shutter.wav'), '');
    const told: string[] = [];
    try {
      useSfxDir(own, (text) => told.push(text));
      expect(Object.keys(sfxFiles()).sort()).toEqual(['shutter', 'type']);
      expect(sfxFiles().type).toEqual([[join(own, 'type.wav')]]);
      expect(told).toEqual([`your own folder: ${own} (2 files)`]);
      expect(Object.keys(sfxFiles(bundledSfxDir()))).toContain('pop');
      // A folder given as a function is looked up once, and only when a plain sfx needs it.
      let asked = 0;
      useSfxDir(() => (asked++, own));
      expect(Object.keys(sfxFiles(bundledSfxDir()))).toContain('pop');
      expect(asked).toBe(0);
      sfxFiles();
      sfxFiles();
      expect(asked).toBe(1);
      useSfxDir(() => { throw new Error('CINECAP_SFX_DIR has no sound files'); });
      expect(Object.keys(sfxFiles(bundledSfxDir()))).toContain('pop'); // a named folder is never stopped by it
      expect(() => sfxFiles()).toThrow(/no sound files/);
    } finally {
      useSfxDir(undefined);
    }
    expect(Object.keys(sfxFiles())).toContain('pop'); // the library default is the built-in folder
  });
});

describe('sound direction', () => {
  const levels = { voiceDb: 0, momentary: [] };
  const kit = new Set(Object.keys(sfxFiles(bundledSfxDir())));
  const families = new Set([...kit].map((k) => k.split('.')[0]!));
  const plan = (t: Timeline) => arrangeSound(t, sfxCues(t, families), kit, levels);
  const clip = (text: string) => {
    const t = timeline([
      group(0, [word(500, { text })]),
      group(1, [word(5700, { text: 'another' })]),
      group(2, [word(9450, { text: 'word.' })]),
    ], undefined);
    t.video.durationMs = 10000;
    return t;
  };

  it('uses the opening meaning, alternates takes and leaves picture timing alone', () => {
    const q = clip('Why?');
    const original = structuredClone(q);
    const first = plan(q);
    const opening = (cues: typeof first) => cues.find((c) => c.kind.startsWith('open'))!.kind;
    expect(opening(first)).toMatch(/^open\.(air|hush|pulse)$/);
    expect(opening(plan(clip('50%')))).toMatch(/^open\.(ratchet|machine|twice)$/);
    expect(plan(q)).toEqual(first);
    expect(q).toEqual(original);
    q.style.soundTake = 1;
    expect(opening(plan(q))).not.toBe(opening(first));
    expect(q.groups).toEqual(original.groups);
  });

  it('opens with a rise that has time to climb before its word', () => {
    const t = clip('50%');
    const land = plan(t).find((c) => c.kind.startsWith('open'))!.atMs;
    const climbs = { 'open.machine': land + 900, 'open.twice': land + 80, 'open.ratchet': land };
    const kinds = new Set<string>();
    for (let take = 0; take < 40; take++) {
      t.style.soundTake = take;
      const open = arrangeSound(t, sfxCues(t, families), kit, levels, climbs).find((c) => c.kind.startsWith('open'))!;
      kinds.add(open.kind);
    }
    expect(kinds).not.toContain('open.machine');
    expect(kinds).not.toContain('open.twice');
    expect(kinds).toContain('open.ratchet');
    expect(kinds.size).toBeGreaterThan(5); // still a different opening per take
    // Nothing fits: keep the choice and let the mixer hold it back, rather than open on silence.
    const all = Object.fromEntries([...kit].map((k) => [k, 60000]));
    expect(arrangeSound(t, sfxCues(t, families), kit, levels, all).some((c) => c.kind.startsWith('open'))).toBe(true);
  });

  it('finds the closest recipe for a word directed with a name this kit does not have', () => {
    const files = sfxFiles(bundledSfxDir());
    expect(recipeFor(files, 'open.air')).toBe('open.air');
    // Every name the 0.3.0 kit had must still play in a saved timeline.
    for (const k of ['close', 'close.ring', 'close.shut', 'count', 'glitch', 'glitch.reverse', 'hit', 'hit.snap', 'lift',
      'lift.roll', 'open', 'open.air', 'open.bloom', 'open.hush', 'open.machine', 'open.pulse', 'open.ratchet', 'open.stomp',
      'open.swell', 'open.twice', 'pop', 'resolve', 'resolve.felt', 'suspend', 'text', 'text.felt', 'text.paper', 'type',
      'type.reel', 'whoosh', 'whoosh.soft', 'typeline', 'cash']) {
      const kind = recipeFor(files, k);
      expect(files[kind], k).toBeDefined();
      expect(kind.split('.')[0]).toBe(k.split('.')[0]);
    }
    expect(recipeFor(files, 'laser')).toBe('laser');
    expect(recipeFor(files, 'constructor')).toBe('constructor');
  });

  it('keeps the opening when it lands late, as for a speaker who starts after four seconds', () => {
    const t = timeline([group(0, [word(6000, { text: 'Hello' })]), group(1, [word(7200, { text: 'everyone.' })]),
      group(2, [word(12000, { text: 'welcome.' })])], undefined);
    t.video.durationMs = 14000;
    const open = plan(t).filter((c) => c.kind.startsWith('open'));
    expect(open).toHaveLength(1);
    expect(open[0]!.atMs).toBeGreaterThanOrEqual(4000);
  });

  it('keeps the wider arrangement at its own density when the tactile one cannot apply', () => {
    const t = timeline(Array.from({ length: 40 }, (_, i) =>
      group(i, [word(500 + i * 900, { text: ['people', 'but', 'the', 'money', 'story.'][i % 5]!, tier: i % 2 ? 'normal' : 'key' })])), undefined);
    t.video.durationMs = 38000;
    const run = (names: Set<string>, style: Partial<StyleOptions>) => {
      const edit = { ...t, style: { ...t.style, ...style } } as Timeline;
      return arrangeSound(edit, sfxCues(edit, new Set([...names].map((k) => k.split('.')[0]!))), names, levels);
    };
    // A folder in the old layout has no keys or shutters to play.
    const old = new Set(['whoosh', 'glitch', 'hit', 'pop', 'open', 'close']);
    expect(run(old, {})).toEqual(run(old, { sfxPalette: 'cinematic' }));
    expect(run(kit, { sfxText: false })).toEqual(run(kit, { sfxText: false, sfxPalette: 'cinematic' }));
    expect(run(kit, {}).length).toBeGreaterThan(run(kit, { sfxPalette: 'cinematic' }).length);
  });

  it('treats a directed word named like an object method as an unknown sound', () => {
    const t = clip('Why?');
    t.groups[0]!.words[0]!.sound = 'constructor';
    t.style.sfxText = false;
    expect(sfxCues(t, new Set(['text'])).map((c) => [c.kind, c.gain])).toEqual([['constructor', 1]]);
  });

  it('ships every sound the default arrangement asks for', () => {
    // A kit without these still plays, but thinner: the director skips the roles it cannot fill.
    for (const k of ['type', 'typeline', 'text', 'text.lock', 'text.solid', 'shutter', 'text.cam', 'shutter.stop',
      'hit', 'hit.clasp', 'hit.press', 'hit.ring', 'whoosh.slice', 'open.swell', 'texture.rotor']) expect(kit, k).toContain(k);
  });

  it('plays mostly keys, taps and shutters by default, with one rise at the start', () => {
    const t = timeline(Array.from({ length: 60 }, (_, i) =>
      group(i, [word(500 + i * 900, { text: ['people', 'but', 'the', 'money', 'story.'][i % 5]!, tier: i % 2 ? 'normal' : 'key' })])), undefined);
    t.video.durationMs = 56000;
    const full = plan(t);
    for (const density of [1, 2.6]) {
      t.style.sfxDensity = density;
      const cues = plan(t);
      if (density === 2.6) expect(cues).toEqual(full); // the plain command is the full design
      else expect(cues.length).toBeLessThan(full.length);
      expect(cues.length).toBeGreaterThan(8);
      expect(cues.every((c) => kit.has(c.kind))).toBe(true);
      expect(cues.filter((c) => /^(text|type|typeline|shutter)(\.|$)/.test(c.kind)).length).toBeGreaterThan(cues.length * 0.7);
      expect(cues.filter((c) => c.kind.startsWith('open')).length).toBe(1);
      expect(cues.filter((c) => c.atMs >= 4000 && /^(lift|open|suspend|tension)/.test(c.kind))).toEqual([]);
      // Several different contacts, not one tick on a loop.
      expect(new Set(cues.map((c) => c.kind)).size).toBeGreaterThan(5);
    }
  });

  it('reads named variants as distinct recipes, including separate layers and numbered takes', () => {
    const d = temp('sfx-');
    for (const n of ['open.pulse.wav', 'open.pulse-low.wav', 'open.pulse.2.wav', 'open.hush.wav']) writeFileSync(join(d, n), '');
    const files = sfxFiles(d);
    expect(files['open.pulse']).toEqual([[join(d, 'open.pulse.wav'), join(d, 'open.pulse-low.wav')], [join(d, 'open.pulse.2.wav')]]);
    expect(files['open.hush']).toEqual([[join(d, 'open.hush.wav')]]);
  });

  it('does not replay an explicit sound or typing across two placements of one caption', () => {
    const t = clip('Why?');
    const g = t.groups[0]!;
    g.animationStartMs = g.startMs;
    g.animationEndMs = g.endMs;
    t.groups.splice(1, 0, { ...g, startMs: 650, id: 10 });
    expect(sfxCues(t, new Set(['type'])).filter((c) => c.atMs < 1000)).toHaveLength(1);
    g.words[0]!.sound = 'open.hush';
    t.style.sfxText = false;
    expect(plan(t).map((c) => c.kind)).toEqual(['open.hush']);
  });

  it('leaves a quiet phrase unscored and omits the closing hit on an unfinished thought', () => {
    const t = clip('Why?');
    const ticks = [{ atMs: 5660, kind: 'text', gain: 0.3 }];
    const names = new Set(['text']);
    expect(arrangeSound(t, ticks, names, levels)).toHaveLength(1);
    expect(arrangeSound(t, ticks, names, { voiceDb: 0, momentary: Array(100).fill(-36) })).toHaveLength(0);
    t.groups[2]!.words[0]!.text = 'and';
    expect(plan(t).some((c) => c.kind.startsWith('close'))).toBe(false);
  });

  it('keeps the opening on the absolute clock when rendering a range', () => {
    const m = sfxMix([{ atMs: 100, kind: 'open.air', gain: 1 }], { 'open.air': [['air.wav']] },
      { fromMs: 2200, durMs: 1000, firstInput: 1, voice: null, info: { 'air.wav': { peakMs: 600, durationMs: 2000, gain: 1 } } });
    expect(m).toBeNull();
  });

  it('meters stereo power without cancellation and bounds impulse gain', () => {
    const x = new Float32Array(9600);
    x[4800] = 1;
    x[4801] = -1;
    const { gain } = soundInfo(x, 48000, 2);
    expect(gain).toBeGreaterThan(0);
    expect(gain).toBeLessThanOrEqual(0.55);
  });
});

describe('automatic foley', () => {
  const kit = new Set(['shutter', 'shutter.stop', 'texture.rotor', 'hit', 'hit.boom', 'lift',
    'text', 'text.lock', 'hit.press', 'whoosh.reverse', 'count', 'cash', 'texture.drift']);
  function speech(text: string, spacing = 350) {
    const words = text.split(' ').map((text, i) => word(500 + i * spacing, { text }));
    const t = timeline(words.map((w, i) => group(i, [w])), undefined);
    t.video.durationMs = words.at(-1)!.endMs + 300;
    t.style.sfxPalette = 'cinematic';
    return t;
  }
  const plan = (t: Timeline, names = kit, momentary: number[] = []) =>
    arrangeSound(t, sfxCues(t, names), names, { voiceDb: 0, momentary });

  it('follows three clauses across captions, accelerating only inside the last clause', () => {
    const t = speech('each new city each new street each new shop in town.');
    const result = plan(t);
    expect(result.filter(c => c.reason === 'list').map(c => c.atMs)).toEqual([460, 1510, 2560]);
    const times = result.filter(c => c.reason === 'list build').map(c => c.atMs);
    expect(times.length).toBeGreaterThan(2);
    const gaps = times.slice(1).map((x, i) => x - times[i]!);
    expect(gaps.at(-1)!).toBeLessThan(gaps[0]!);
    expect(times.at(-1)!).toBeLessThan(t.groups.at(-1)!.words[0]!.endMs);
    expect(result.filter(c => c.reason === 'list release').map(c => c.kind)).toEqual(['texture.rotor', 'shutter.stop']);
    expect(plan(t)).toEqual(result);
    t.style.sfxText = false;
    expect(plan(t).some(c => c.kind.startsWith('shutter'))).toBe(false);
  });

  it('reserves shutter sequences for rhythmic lists, not hesitations or ordinary captions', () => {
    for (const t of [speech('each each each one'), speech('first stop second stop third stop', 2000),
      speech('So we drove home together after our long walk.')]) {
      expect(plan(t).some(c => c.kind.startsWith('shutter'))).toBe(false);
    }
    expect(plan(speech('camera')).some(c => c.kind === 'shutter')).toBe(true);
  });

  it('uses the actual word across a change in caption grouping and respects the local kit', () => {
    const t = speech('we face a crisis today');
    const regrouped = { ...t, groups: [group(0, t.groups.flatMap(g => g.words))] };
    for (const edit of [t, regrouped]) {
      const danger = plan(edit).filter(c => c.reason === 'danger');
      expect(danger.map(c => c.kind)).toEqual(['lift', 'hit', 'hit.boom']);
      expect(danger.map(c => c.atMs)).toEqual([1510, 1545, 1640]);
      expect(plan(edit, new Set(['hit'])).map(c => c.kind)).toEqual(['hit']);
      expect(plan(edit, kit, Array(30).fill(-39)).some(c => c.reason)).toBe(false);
    }
  });

  it('keeps dramatic stacks off negated risks and separates phrases across stops', () => {
    const t = speech('no danger. Black. Hole. Aucun risque.');
    expect(plan(t).filter(c => c.reason === 'danger' || c.reason === 'uncertainty')).toEqual([]);
  });

  it('caps a short click after cue gain and stereo balance, even in a preview', () => {
    const impulse = new Float32Array(4800);
    impulse[100] = 1;
    const info = soundInfo(impulse, 48000, 2);
    const cues = [{ kind: 'shutter', gain: 0.35, atMs: 1200, pan: 0.25, reason: 'list' }];
    const files = { shutter: [['snap.wav']] };
    const opts = { fromMs: 1000, durMs: 600, info: { 'snap.wav': info } };
    const [play] = soundPlays(cues, files, opts);
    expect(play!.startMs).toBe(200 - info.peakMs);
    expect(play!.gain).toBeGreaterThan(info.gain * cues[0]!.gain);
    expect(play!.gain * Math.sqrt(1.25)).toBeCloseTo(0.4);
    const mix = sfxMix(cues, files, { ...opts, firstInput: 0, voice: null });
    expect(mix!.graph).toContain('pan=stereo');
  });

  it('adds detail without changing the original cues or exceeding the target', () => {
    const t = speech('every single day brings new ideas and different directions for every creative person out there', 650);
    const normal = plan(t);
    expect(normal.length).toBeGreaterThan(0);
    t.style.sfxDensity = 1;
    expect(plan(t)).toEqual(normal);
    t.style.sfxDensity = 2.5;
    const rich = plan(t);
    expect(rich.length).toBeGreaterThan(normal.length);
    expect(rich.length).toBeLessThanOrEqual(Math.round(normal.length * 2.5));
    expect(rich).toEqual(expect.arrayContaining(normal));
    expect(plan(t)).toEqual(rich);
    expect(rich.every(c => kit.has(c.kind))).toBe(true);
    expect(rich.map(c => c.atMs)).toEqual(rich.map(c => c.atMs).sort((a, b) => a - b));
    t.style.sfxDensity = 3.1;
    expect(() => plan(t)).toThrow(/sfxDensity/);
  });

  it('keeps added layers from echoing nearby sounds even with a small kit', () => {
    const t = speech('but never again. but never again. but never again. but never again.', 820);
    const names = new Set(['hit', 'whoosh', 'whoosh.soft', 'text', 'open']);
    const base = plan(t, names);
    t.style.sfxDensity = 3;
    const cues = plan(t, names);
    expect(cues.length).toBeGreaterThan(base.length);
    for (const c of cues) {
      if (base.some(b => b.kind === c.kind && b.atMs === c.atMs)) continue;
      expect(cues.some(b => b !== c && b.kind === c.kind && Math.abs(b.atMs - c.atMs) < 3900)).toBe(false);
    }
  });

  it('reserves swells for the opening in the tactile palette and respects manual sound', () => {
    const names = new Set([...kit, 'type', 'typeline', 'text.solid', 'text.cam', 'open.swell', 'whoosh.slice']);
    const t = speech('every single day brings new ideas but never enough time. '.repeat(12).trim(), 500);
    t.style.sfxDensity = 2.6;
    t.style.sfxPalette = 'tactile';
    const cues = plan(t, names);
    expect(cues.filter(c => /^(text|type|shutter)/.test(c.kind)).length).toBeGreaterThan(cues.length * .7);
    expect(cues.some(c => c.kind === 'shutter')).toBe(true);
    expect(cues.filter(c => c.kind.startsWith('open')).length).toBeLessThanOrEqual(1);
    expect(cues.filter(c => c.kind.startsWith('whoosh')).length).toBeLessThanOrEqual(1);
    expect(cues.filter(c => c.atMs >= 4000 && /^(lift|open|suspend)/.test(c.kind))).toHaveLength(0);
    t.groups[1]!.words[0]!.sound = 'lift';
    // The directed timeline already contains the optional text layer.
    // The palette must preserve the entire editor-selected mix.
    expect(plan(t, names)).toEqual(sfxCues(t, names));
    expect(plan(t, names).some(c => c.kind === 'lift')).toBe(true);
  });

  it('respects quiet moments, disabled text and manual sounds at maximum density', () => {
    const t = speech('we face danger but every new story keeps moving slowly today', 650);
    t.style.sfxDensity = 3;
    t.style.sfxText = false;
    const quiet = Array(100).fill(-38);
    quiet.fill(-16, 0, 22);
    const cues = plan(t, kit, quiet);
    expect(cues.some(c => /^(text|shutter|type)/.test(c.kind))).toBe(false);
    expect(cues.filter(c => c.reason).every(c => c.atMs < 2200)).toBe(true);
    t.groups[2]!.words[0]!.sound = 'cash';
    expect(plan(t).map(c => c.kind)).toEqual(['cash']);
  });

  it('allows manual direction to override a full automatic stack', () => {
    const t = speech('we unlock a door');
    expect(plan(t).filter(c => c.reason).map(c => c.kind)).toEqual(['text.lock', 'hit.press']);
    t.groups[1]!.words[0]!.sound = 'cash';
    t.style.sfxText = false;
    expect(plan(t).map(c => c.kind)).toEqual(['cash']);
  });

  it('distinguishes price, quantity, risk and a closing question', () => {
    const t = speech('le prix des livres 30 euros avec un risque pour nous pourquoi le faire maintenant?');
    const reasons = plan(t).map(c => c.reason);
    expect(reasons).toContain('money');
    expect(reasons).toContain('quantity');
    expect(reasons).toContain('uncertainty');
    expect(reasons).toContain('question turn');
    expect(reasons).toContain('question landing');
  });
});
