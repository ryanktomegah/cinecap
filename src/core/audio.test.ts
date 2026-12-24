import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ON_FILE_CLOCK, parseFrames, silencesOnFileClock, withSilences, type AudioFrame } from './audio.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('audio on the file\'s clock, run for real', () => {
  const STUCK_MS = 20000;
  let dir = '';
  let voice = '';
  // Three seconds of noise, 144000 samples a channel, cut into frames of 1024 like a decoder's.
  const FRAMES = 'asetnsamples=n=1024:p=0';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinecap-clock-'));
    voice = join(dir, 'voice.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=3:c=pink:a=0.3:r=48000:seed=3', '-ac', '2', voice], { timeout: STUCK_MS });
  }, 30000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  /** The voice with its timestamps changed by `stamps` (an asetpts expression), then through `filter`: mono samples. */
  const through = (filter: string, stamps = '') => {
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', voice, '-af', [FRAMES, ...(stamps ? [`asetpts='${stamps}'`] : []), ...(filter ? [filter] : [])].join(','),
      '-ac', '1', '-f', 's16le', '-'], { maxBuffer: 1 << 25, timeout: STUCK_MS });
    return new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1);
  };
  const same = (a: Int16Array, b: Int16Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  const silent = (x: Int16Array, from: number, to: number) => x.subarray(from, to).every((v) => v === 0);

  it('adds silence before a track that starts late, and where its timestamps skip ahead', () => {
    const plain = through('');
    expect(plain.length).toBe(144000);
    const late = through(ON_FILE_CLOCK, 'PTS+0.3/TB');
    expect(late.length).toBe(144000 + 14400);
    expect(silent(late, 0, 14400)).toBe(true);
    expect(same(late.subarray(14400), plain), 'then the whole track').toBe(true);
    // From its first frame at or after 1 s (sample 48128) the track is stamped a second later.
    const holed = through(ON_FILE_CLOCK, 'PTS+gte(T,1)*1/TB');
    expect(holed.length).toBe(144000 + 48000);
    expect(same(holed.subarray(0, 48128), plain.subarray(0, 48128)), 'up to the hole').toBe(true);
    expect(silent(holed, 48128, 96128), 'a second of silence').toBe(true);
    expect(same(holed.subarray(96128), plain.subarray(48128)), 'then the rest').toBe(true);
    const both = through(ON_FILE_CLOCK, 'PTS+0.3/TB+gte(T,1)*1/TB');
    expect(both.length).toBe(144000 + 14400 + 48000);
  }, 30000);

  it('leaves a track that is in place as it came, sample for sample', () => {
    expect(same(through(ON_FILE_CLOCK), through(''))).toBe(true);
  }, 30000);

  it('never drops or stretches a sample, whatever the timestamps do', () => {
    // A recorder whose clock drifts stamps its samples slow or fast; some containers round every
    // stamp; some frames carry none. aresample=async=1 alone cuts 4813 samples out of the first
    // of these and half a second out of the one that falls back.
    const plain = through('');
    const odd: Record<string, string> = {
      'the samples run 5% long': 'PTS*0.95',
      'the samples run 5% short': 'PTS*1.05',
      'the samples run 0.5% long': 'PTS*0.995',
      'timestamps wobble by 60 ms': 'PTS+0.06/TB*sin(N*7)',
      'timestamps fall back half a second': 'PTS-gte(T,1)*0.5/TB',
      'a skip too short to be a hole': 'PTS+gte(T,1)*0.05/TB',
      'no timestamps at all': 'NAN',
      'no timestamp on one frame in five': 'if(eq(mod(N/1024,5),3),NAN,PTS)',
    };
    for (const [what, stamps] of Object.entries(odd)) expect(same(through(ON_FILE_CLOCK, stamps), plain), what).toBe(true);
    expect(through('aresample=async=1:first_pts=0', 'PTS*0.95').length, 'the standard filter alone does cut').toBeLessThan(144000);
  }, 30000);

  it('takes the file\'s time up again at a hole, after timestamps that ran slow', () => {
    // Stamped 1% slow for two seconds (20 ms behind the samples by then), then a second ahead.
    const x = through(ON_FILE_CLOCK, 'PTS*0.99+gte(T,2)*1/TB');
    const plain = through('');
    const at = 96256; // the first frame at or after 2 s
    const added = x.length - plain.length;
    expect(added).toBeGreaterThan(48000 - 1100);
    expect(added).toBeLessThan(48000 - 800); // the second, less what the samples were ahead by
    expect(same(x.subarray(0, at), plain.subarray(0, at))).toBe(true);
    expect(silent(x, at, at + added)).toBe(true);
    expect(same(x.subarray(at + added), plain.subarray(at))).toBe(true);
  }, 30000);

  it('trims what comes before the file\'s zero', () => {
    const early = through(ON_FILE_CLOCK, 'PTS-0.02/TB');
    expect(same(early, through('').subarray(960))).toBe(true);
  }, 30000);

  it('gives the same audio by the rule in code as by the filter', () => {
    // The words are placed by the rule in code, the voice of a mix by the filter: they must agree.
    const plain = through('');
    const listed = (stamps: string) => parseFrames(execFileSync('ffmpeg', ['-v', 'error', '-i', voice, '-af', `${FRAMES},asetpts='${stamps}'`,
      '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'framecrc', '-'], { maxBuffer: 1 << 25, timeout: STUCK_MS }).toString(), 48000);
    for (const stamps of ['PTS', 'PTS+0.3/TB', 'PTS+gte(T,1)*1/TB', 'PTS+0.3/TB+gte(T,1)*1/TB', 'PTS*0.99+gte(T,2)*1/TB', 'PTS*0.95', 'PTS*1.05', 'PTS+gte(T,1)*0.05/TB']) {
      const frames = listed(stamps);
      expect(frames.reduce((n, f) => n + f.samples, 0), stamps).toBe(144000);
      expect(same(withSilences(plain, silencesOnFileClock(frames, 48000)), through(ON_FILE_CLOCK, stamps)), stamps).toBe(true);
    }
  }, 30000);
});

describe('the rule that puts audio on the file\'s clock, on frames', () => {
  // Frames of 1024 samples at 48 kHz, each stamped by `at` (its number, and where it would follow on).
  const frames = (count: number, at: (i: number, following: number) => number): AudioFrame[] =>
    Array.from({ length: count }, (_, i) => ({ at: at(i, i * 1024), samples: 1024 }));

  it('adds nothing to a track that is in place', () => {
    expect(silencesOnFileClock(frames(100, (_, t) => t), 48000)).toEqual([]);
    expect(silencesOnFileClock([], 48000)).toEqual([]);
    expect(silencesOnFileClock(frames(100, (_, t) => t + 40), 48000), 'under a millisecond late').toEqual([]);
  });

  it('adds the delay before a track that starts late', () => {
    expect(silencesOnFileClock(frames(100, (_, t) => t + 14400), 48000)).toEqual([{ before: 0, samples: 14400 }]);
  });

  it('adds a hole where the timestamps skip a tenth of a second or more, and only there', () => {
    expect(silencesOnFileClock(frames(100, (i, t) => t + (i >= 50 ? 48000 : 0)), 48000)).toEqual([{ before: 51200, samples: 48000 }]);
    expect(silencesOnFileClock(frames(100, (i, t) => t + (i >= 50 ? 4799 : 0)), 48000), 'just under a tenth').toEqual([]);
    expect(silencesOnFileClock(frames(100, (i, t) => t + 14400 + (i >= 50 ? 48000 : 0)), 48000))
      .toEqual([{ before: 0, samples: 14400 }, { before: 51200, samples: 48000 }]);
  });

  it('leaves alone timestamps that drift, wobble or fall back', () => {
    expect(silencesOnFileClock(frames(2000, (_, t) => Math.round(t * 0.9958)), 48000), 'samples run long').toEqual([]);
    expect(silencesOnFileClock(frames(2000, (_, t) => Math.round(t * 1.0042)), 48000), 'samples run short').toEqual([]);
    expect(silencesOnFileClock(frames(200, (i, t) => t + Math.round(2880 * Math.sin(i * 7))), 48000).filter((s) => s.before > 0), 'wobble').toEqual([]);
    expect(silencesOnFileClock(frames(100, (i, t) => t - (i >= 50 ? 24000 : 0)), 48000), 'half a second back').toEqual([]);
  });

  it('takes the file\'s time up again at a hole: the skip less what the samples were ahead by', () => {
    // Stamped 1% slow for 94 frames (962 samples behind by then), then a second ahead.
    const slow = frames(200, (i, t) => Math.round(t * 0.99) + (i >= 94 ? 48000 : 0));
    expect(silencesOnFileClock(slow, 48000)).toEqual([{ before: 94 * 1024, samples: Math.round(94 * 1024 * 0.99) + 48000 - 94 * 1024 }]);
  });

  it('puts the silences into the samples', () => {
    const pcm = Int16Array.from([1, 2, 3, 4, 5]);
    expect(withSilences(pcm, [])).toBe(pcm);
    expect([...withSilences(pcm, [{ before: 0, samples: 2 }, { before: 3, samples: 1 }])]).toEqual([0, 0, 1, 2, 3, 0, 4, 5]);
    expect([...withSilences(pcm, [{ before: 5, samples: 2 }])]).toEqual([1, 2, 3, 4, 5, 0, 0]);
  });

  it('reads ffmpeg\'s frame listing in samples, whatever its time base', () => {
    const listing = '#software: Lavf\n#tb 0: 1/16000\n#sample_rate 0: 16000\n0,       4800,       4800,      325,      650, 0x00000000\n0,       5125,       5125,      341,      682, 0x1234abcd\n';
    expect(parseFrames(listing, 16000)).toEqual([{ at: 4800, samples: 325 }, { at: 5125, samples: 341 }]);
    expect(parseFrames(listing.replace('1/16000', '1/1000'), 16000)[0]).toEqual({ at: 76800, samples: 5200 });
    expect(parseFrames('', 16000)).toEqual([]);
  });
});
