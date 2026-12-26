import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HEARD, HEARD_HZ, clockOf, clockTime, frameReader, parseFrames, pictureOf, placed, soundClock, withSilences,
  type AudioFrame, type Silence,
} from './audio.js';

const steady = (silences: Silence[] = []) => ({ silences, unsteady: false });
const unsteady = (silences: Silence[] = []) => ({ silences, unsteady: true });

describe('the rule that puts a track in step with the picture, on frames', () => {
  const HZ = 16000;
  // Frames of 20 ms at 16 kHz (320 samples), each stamped by `at` (its number, and where it would follow on).
  const frames = (count: number, at: (i: number, following: number) => number): AudioFrame[] =>
    Array.from({ length: count }, (_, i) => ({ at: at(i, i * 320), samples: 320 }));
  // Frame 100 (2 s in) is stamped 1.5 s ahead, the next ones creep on from there until the
  // samples have caught up to `settle` samples behind the timestamps, which are true again from then.
  const stalled = (settle: number) => frames(300, (i, t) => i < 100 ? t : Math.max(t + settle, 32000 + 24000 + (i - 100) * 2));

  it('adds nothing to a track that is in place', () => {
    expect(clockOf(frames(100, (_, t) => t), HZ)).toEqual(steady());
    expect(clockOf(frames(100, (_, t) => t), HZ, { soundAfterS: 0, lengthS: 2 })).toEqual(steady());
    expect(clockOf([], HZ, { soundAfterS: 0.3 })).toEqual(steady());
  });

  it('adds the delay before a track that starts after the picture', () => {
    expect(clockOf(frames(100, (_, t) => t + 4800), HZ), 'by the listing\'s own first timestamp').toEqual(steady([{ before: 0, samples: 4800 }]));
    // A transport stream's sound, read alone, starts at zero: where it starts against the picture is told apart.
    expect(clockOf(frames(100, (_, t) => t), HZ, { soundAfterS: 0.3 })).toEqual(steady([{ before: 0, samples: 4800 }]));
    expect(clockOf(frames(100, (_, t) => t + 16000), HZ, { soundAfterS: 0.3 }), 'the listing\'s first timestamp no longer counts').toEqual(steady([{ before: 0, samples: 4800 }]));
    expect(clockOf(frames(100, (_, t) => t + 16000), HZ, { soundAfterS: 0 })).toEqual(steady());
    expect(clockOf(frames(100, (_, t) => t + 16000), HZ, { soundAfterS: null }), 'not told: the listing\'s own').toEqual(steady([{ before: 0, samples: 16000 }]));
    // A place between two samples (4800.32 and 4800.64 here) goes to the nearer one.
    expect(clockOf(frames(100, (_, t) => t), HZ, { soundAfterS: 0.30002 })).toEqual(steady([{ before: 0, samples: 4800 }]));
    expect(clockOf(frames(100, (_, t) => t), HZ, { soundAfterS: 0.30004 })).toEqual(steady([{ before: 0, samples: 4801 }]));
  });

  it('takes a track that starts a millisecond late for one in place', () => {
    expect(clockOf(frames(100, (_, t) => t + 16), HZ)).toEqual(steady());
    expect(clockOf(frames(100, (_, t) => t + 32), HZ)).toEqual(steady([{ before: 0, samples: 32 }]));
    expect(clockOf(frames(100, (_, t) => t), HZ, { soundAfterS: 0.001 })).toEqual(steady());
    expect(clockOf(frames(100, (_, t) => t), HZ, { soundAfterS: 0.002 })).toEqual(steady([{ before: 0, samples: 32 }]));
  });

  it('adds a hole where the timestamps skip a tenth of a second or more', () => {
    expect(clockOf(frames(200, (i, t) => t + (i >= 50 ? 1600 : 0)), HZ), 'a tenth exactly').toEqual(steady([{ before: 16000, samples: 1600 }]));
    expect(clockOf(frames(200, (i, t) => t + (i >= 50 ? 1599 : 0)), HZ), 'one sample under a tenth').toEqual(steady());
    expect(clockOf(frames(200, (i, t) => t + (i >= 50 ? 3200 : 0)), HZ)).toEqual(steady([{ before: 16000, samples: 3200 }]));
    expect(clockOf(frames(200, (i, t) => t + 4800 + (i >= 50 ? 3200 : 0)), HZ), 'after a late start')
      .toEqual(steady([{ before: 0, samples: 4800 }, { before: 16000, samples: 3200 }]));
    expect(clockOf(frames(200, (i, t) => t + (i >= 50 ? 3200 : 0) + (i >= 120 ? 16000 : 0)), HZ), 'two of them')
      .toEqual(steady([{ before: 16000, samples: 3200 }, { before: 38400, samples: 16000 }]));
    // A skip needs a tenth of a second of track after it to be believed by: nothing after the
    // last frames could take theirs back. Frames are 20 ms here.
    expect(clockOf(frames(200, (i, t) => t + (i >= 194 ? 3200 : 0)), HZ), '0.12 s of track after it').toEqual(steady([{ before: 62080, samples: 3200 }]));
    expect(clockOf(frames(200, (i, t) => t + (i >= 196 ? 3200 : 0)), HZ), '0.08 s of track after it').toEqual(unsteady());
    expect(clockOf(frames(200, (i, t) => t + (i === 199 ? 3200 : 0)), HZ), 'before the last frame').toEqual(unsteady());
  });

  it('leaves alone timestamps that run slow or fast against the samples', () => {
    // 40 s of a recorder 1% off: 0.4 s apart by the end, never a step of a tenth.
    expect(clockOf(frames(2000, (_, t) => Math.round(t * 0.99)), HZ), 'the samples run long').toEqual(steady());
    expect(clockOf(frames(2000, (_, t) => Math.round(t * 1.01)), HZ), 'the samples run short').toEqual(steady());
  });

  it('takes the picture\'s time up again at a hole after such a drift', () => {
    // Two seconds in, the samples are 20 ms (320 samples) off; then the timestamps skip a second.
    expect(clockOf(frames(300, (i, t) => Math.round(t * 0.99) + (i >= 100 ? 16000 : 0)), HZ), 'the skip less what the samples had run long')
      .toEqual(steady([{ before: 32000, samples: 16000 - 320 }]));
    expect(clockOf(frames(300, (i, t) => Math.round(t * 1.01) + (i >= 100 ? 16000 : 0)), HZ), 'the skip and what the samples had run short')
      .toEqual(steady([{ before: 32000, samples: 16000 + 320 }]));
  });

  it('leaves alone timestamps that wobble', () => {
    expect(clockOf(frames(201, (i, t) => t + (i % 2 ? 1280 : 0)), HZ), '80 ms forward and back, frame to frame').toEqual(steady());
    expect(clockOf(frames(200, (i, t) => t + Math.round(960 * Math.sin(i * 7))), HZ), '60 ms either way').toEqual(steady());
    // Each step forward is long enough for a hole, and each is taken back by the next frame.
    expect(clockOf(frames(201, (i, t) => t + (i % 2 ? 1920 : 0)), HZ), '120 ms forward and back, frame to frame').toEqual(unsteady());
  });

  it('adds nothing for one stray timestamp that the following frames take back', () => {
    // The build before took this for a hole of 1.5 s and played the rest of the voice late for good.
    expect(clockOf(stalled(0), HZ), 'the frames after it stalled until the samples caught up').toEqual(unsteady());
    expect(clockOf(frames(300, (i, t) => t + (i === 100 ? 24000 : 0)), HZ), 'the frame after it back in place').toEqual(unsteady());
    expect(clockOf(frames(300, (i, t) => t + 4800 + (i === 100 ? 24000 : 0)), HZ), 'in a track that starts late')
      .toEqual(unsteady([{ before: 0, samples: 4800 }]));
  });

  it('counts a skip only for what the following frames leave of it', () => {
    expect(clockOf(stalled(4800), HZ), '1.5 s that settles 0.3 s ahead').toEqual(unsteady([{ before: 32000, samples: 4800 }]));
    expect(clockOf(stalled(800), HZ), '1.5 s that settles 0.05 s ahead').toEqual(unsteady());
    expect(clockOf(stalled(1600), HZ), '1.5 s that settles a tenth ahead').toEqual(unsteady([{ before: 32000, samples: 1600 }]));
    expect(clockOf(stalled(1599), HZ), 'one sample under a tenth ahead').toEqual(unsteady());
    // What is taken back has to be a tenth of a second (or half the skip) to matter.
    expect(clockOf(stalled(24000 - 800), HZ), '1.5 s of which 0.05 s is taken back').toEqual(steady([{ before: 32000, samples: 24000 }]));
    expect(clockOf(stalled(24000 - 2400), HZ), '1.5 s of which 0.15 s is taken back').toEqual(unsteady([{ before: 32000, samples: 24000 - 2400 }]));
  });

  it('believes a skip once the timestamps have stayed ahead for its own length and a second more', () => {
    // Half a second skipped two seconds in, and taken back whole `after` frames of 20 ms later:
    // the skip is watched for 1.5 s.
    const back = (after: number) => frames(400, (i, t) => t + (i >= 100 && i < 100 + after ? 8000 : 0));
    expect(clockOf(back(70), HZ), 'taken back 1.4 s on').toEqual(unsteady());
    // The silence is in by then. The step back is not followed, only marked.
    expect(clockOf(back(80), HZ), 'taken back 1.6 s on').toEqual(unsteady([{ before: 32000, samples: 8000 }]));
  });

  it('does not follow timestamps that step back', () => {
    expect(clockOf(frames(200, (i, t) => t - (i >= 50 ? 8000 : 0)), HZ), 'half a second back').toEqual(unsteady());
    // Coming forward again by as much is not a hole: the samples are where they were.
    expect(clockOf(frames(200, (i, t) => t - (i >= 50 && i < 100 ? 8000 : 0)), HZ), 'back for a second, then forward again').toEqual(unsteady());
    expect(clockOf(frames(200, (i, t) => t - (i >= 50 ? 800 : 0)), HZ), '50 ms back').toEqual(steady());
    expect(clockOf(frames(200, (i, t) => t - (i >= 50 ? 1600 : 0)), HZ), 'a tenth of a second back').toEqual(unsteady());
    expect(clockOf(frames(200, (i, t) => t - (i >= 50 ? 1599 : 0)), HZ), 'one sample under a tenth back').toEqual(steady());
    // Five steps of 50 ms have the timestamps 0.25 s ahead of the samples, none of them a hole.
    // A tenth back from there leaves them ahead still, and is no hole either.
    const crept = frames(200, (i, t) => t + 800 * Math.min(5, Math.max(0, i - 49)) - (i >= 100 ? 1600 : 0));
    expect(clockOf(crept.slice(0, 100), HZ), 'ahead by small steps').toEqual(steady());
    expect(clockOf(crept, HZ), 'then a tenth back, still ahead').toEqual(unsteady());
  });

  it('does not believe a first frame stamped late when the next ones take it back', () => {
    // Under a tenth of a second not believed leaves the track steady: a seek by its timestamps lands that near.
    expect(clockOf(frames(200, (i, t) => t + (i === 0 ? 288 : 0)), HZ), '18 ms, all of it taken back').toEqual(steady());
    // Of a start under 0.2 s late, half has to be taken back to matter.
    expect(clockOf(frames(200, (i, t) => t + (i === 0 ? 320 : 192)), HZ), '20 ms, of which 8 ms is taken back').toEqual(steady([{ before: 0, samples: 320 }]));
    expect(clockOf(frames(200, (i, t) => t + (i === 0 ? 320 : 128)), HZ), '20 ms, of which 12 ms is taken back').toEqual(steady());
    expect(clockOf(frames(200, (i, t) => t + (i === 0 ? 4800 : 4000)), HZ), '0.3 s, of which 0.05 s is taken back').toEqual(steady([{ before: 0, samples: 4800 }]));
    expect(clockOf(frames(200, (i, t) => t + (i === 0 ? 4800 : 2400)), HZ), '0.3 s, of which 0.15 s is taken back').toEqual(unsteady([{ before: 0, samples: 2400 }]));
  });

  it('adds nothing before sound that starts before the picture, and keeps a later hole whole', () => {
    expect(clockOf(frames(200, (_, t) => t), HZ, { soundAfterS: -0.2 })).toEqual(steady());
    // Such sound is where time starts, and the picture is held until its turn (picture.ts): what
    // the timestamps leave out is what is missing, no more and no less.
    expect(clockOf(frames(200, (i, t) => t + (i >= 100 ? 8000 : 0)), HZ, { soundAfterS: -0.2 })).toEqual(steady([{ before: 32000, samples: 8000 }]));
    expect(clockOf(frames(200, (i, t) => t + (i >= 100 ? 2400 : 0)), HZ, { soundAfterS: -0.2 }), 'one shorter than that').toEqual(steady([{ before: 32000, samples: 2400 }]));
  });

  it('takes timestamps that ask for silence past the end of the picture for damage', () => {
    // Two seconds of sound with ten seconds skipped after the first: the silence would end at 11 s.
    const skips = frames(100, (i, t) => t + (i >= 50 ? 160000 : 0));
    const hole = [{ before: 16000, samples: 160000 }];
    expect(clockOf(skips, HZ, { lengthS: 9.9 }), 'more than a second past the end').toEqual(unsteady());
    expect(clockOf(skips, HZ, { lengthS: 10 }), 'a second past the end').toEqual(steady(hole));
    expect(clockOf(skips, HZ, { lengthS: 60 })).toEqual(steady(hole));
    expect(clockOf(skips, HZ), 'a picture of unknown length').toEqual(steady(hole));
    const late = frames(300, (_, t) => t + 480000);
    expect(clockOf(late, HZ, { lengthS: 36 }), 'sound that starts 30 s into a picture of 36 s').toEqual(steady([{ before: 0, samples: 480000 }]));
    expect(clockOf(late, HZ, { lengthS: 6 }), '30 s into a picture of 6 s').toEqual(unsteady());
    // Only that silence is left out, and whatever follows it: the ones before it stand.
    const lead = [{ before: 0, samples: 4800 }];
    expect(clockOf(frames(200, (i, t) => t + 4800 + (i >= 50 ? 160000 : 0)), HZ, { lengthS: 4 }), 'a late start before it stands').toEqual(unsteady(lead));
    expect(clockOf(frames(300, (i, t) => t + 4800 + (i >= 50 ? 160000 : 0) + (i >= 200 ? 8000 : 0)), HZ, { lengthS: 4 }), 'nothing after it is looked at').toEqual(unsteady(lead));
    // Sound that outlasts its picture and skips in that tail: no picture there to be in step with.
    expect(clockOf(frames(300, (i, t) => t + 4800 + (i >= 200 ? 8000 : 0)), HZ, { lengthS: 2 }), 'a hole after the picture has ended').toEqual(unsteady(lead));
    // The silences before it move a silence's end: 0.3 s before the track puts this one's at 11.3 s.
    const lateToo = frames(100, (i, t) => t + 4800 + (i >= 50 ? 160000 : 0));
    expect(clockOf(lateToo, HZ, { lengthS: 10.2 }), '1.1 s past the end, with the late start').toEqual(unsteady(lead));
    expect(clockOf(lateToo, HZ, { lengthS: 10.4 }), '0.9 s past the end').toEqual(steady([{ before: 0, samples: 4800 }, { before: 16000, samples: 160000 }]));
  });

  it('takes more than three hours of silence, or more than 2000 holes, for damage', () => {
    const hours = (s: number) => frames(100, (i, t) => t + (i >= 50 ? s * HZ : 0));
    expect(clockOf(hours(3 * 3600), HZ)).toEqual(steady([{ before: 16000, samples: 3 * 3600 * HZ }]));
    expect(clockOf(hours(3 * 3600 + 1), HZ)).toEqual(unsteady());
    // A tenth of a second skipped before each of 2000 frames, then ten frames that follow on.
    const holes = clockOf(frames(2011, (i, t) => t + Math.min(i, 2000) * 1600), HZ);
    expect(holes.unsteady).toBe(false);
    expect(holes.silences).toHaveLength(2000);
    expect(holes.silences.at(-1)).toEqual({ before: 2000 * 320, samples: 1600 });
    expect(clockOf(frames(2012, (i, t) => t + Math.min(i, 2001) * 1600), HZ)).toEqual(unsteady());
  });

  it('puts the silences into the samples', () => {
    const pcm = Int16Array.from([1, 2, 3, 4, 5]);
    expect(withSilences(pcm, [])).toBe(pcm);
    expect([...withSilences(pcm, [{ before: 0, samples: 2 }, { before: 3, samples: 1 }])]).toEqual([0, 0, 1, 2, 3, 0, 4, 5]);
    expect([...withSilences(pcm, [{ before: 5, samples: 2 }])]).toEqual([1, 2, 3, 4, 5, 0, 0]);
    expect([...withSilences(pcm, [{ before: 2, samples: 1 }, { before: 2, samples: 1 }])]).toEqual([1, 2, 0, 0, 3, 4, 5]);
  });
});

describe('the rule that puts a track in step with the picture, at its edges', () => {
  const HZ = 16000;
  const frames = (count: number, at: (i: number, following: number) => number): AudioFrame[] =>
    Array.from({ length: count }, (_, i) => ({ at: at(i, i * 320), samples: 320 }));

  it('counts a skip for what is left once a tenth of a second of it is taken back', () => {
    // 1.5 s skipped 2 s in, and the frames after it stamped a tenth of a second less: 1.4 s is left.
    expect(clockOf(frames(300, (i, t) => t + (i === 100 ? 24000 : i > 100 ? 22400 : 0)), HZ)).toEqual(unsteady([{ before: 32000, samples: 22400 }]));
    expect(clockOf(frames(300, (i, t) => t + (i === 100 ? 24000 : i > 100 ? 22401 : 0)), HZ), 'one sample less taken back').toEqual(steady([{ before: 32000, samples: 24000 }]));
  });

  it('believes a late start however short the track', () => {
    // Four frames, 0.08 s of track: a skip inside a track needs a tenth of a second after it, a start does not.
    expect(clockOf(frames(4, (_, t) => t + 4800), HZ)).toEqual(steady([{ before: 0, samples: 4800 }]));
  });

  it('stops following timestamps built to be watched to the end of the track at every frame', () => {
    // A track 0.3 s late, each frame then an hour further ahead than the last, all of it taken
    // back by the last frame: every skip is watched to the end, 60,000 times over. Followed all
    // the way, that gives the late start and nothing else, after 3.5 s (a file of an hour would
    // take minutes). Past seven hours of track watched the timestamps are not followed at all,
    // the late start included: measured 20 ms.
    const n = 60000;
    const climbing = frames(n, (i, t) => 4800 + (i === n - 1 ? t : t + i * 3600 * HZ));
    const from = performance.now();
    expect(clockOf(climbing, HZ)).toEqual(unsteady());
    expect(performance.now() - from).toBeLessThan(1000);
    // Sparse sound is not that: 1900 stretches of 20 ms with two seconds left out between them
    // keep their holes (all but the last few, which have under a tenth of a second after them).
    const sparse = clockOf(Array.from({ length: 1900 }, (_, i) => ({ at: i * (320 + 32000), samples: 320 })), HZ);
    expect(sparse.silences.length).toBeGreaterThan(1890); // 1895
    expect(sparse.silences[0]).toEqual({ before: 320, samples: 32000 });
  });

  it('counts a skip that settles a tenth of a second ahead, and not one that settles a sample less', () => {
    expect(clockOf(frames(300, (i, t) => t + (i === 100 ? 24000 : i > 100 ? 1600 : 0)), HZ)).toEqual(unsteady([{ before: 32000, samples: 1600 }]));
    expect(clockOf(frames(300, (i, t) => t + (i === 100 ? 24000 : i > 100 ? 1599 : 0)), HZ)).toEqual(unsteady());
  });

  it('reads the length Matroska tags a track with', () => {
    expect(clockTime('00:00:04.000000000')).toBe(4);
    expect(clockTime('01:10:00.500000000')).toBe(4200.5);
    expect(clockTime(' 00:01:02.25 ')).toBe(62.25);
    for (const junk of [undefined, '', 'N/A', '4.0', '00:04', '00:00:04.0 or so']) expect(clockTime(junk), String(junk)).toBeNaN();
  });
});

describe('ffmpeg\'s frame listing, read', () => {
  it('counts frames in whole samples', () => {
    // 576 ticks of 1/16000 s are 576 samples at 16 kHz. Counted as seconds first they came to
    // 576.0000000000001, and the frames of an MP3 track at 16 kHz never added up to its samples.
    const listing = ['#tb 0: 1/16000', ...Array.from({ length: 114 }, (_, i) => `0, ${i * 576}, ${i * 576}, 576, 1152, 0x00000000`)].join('\n');
    const read = parseFrames(listing, 16000);
    expect(read).toHaveLength(114);
    expect(read.every((f) => Number.isInteger(f.samples) && Number.isInteger(f.at))).toBe(true);
    expect(read.reduce((n, f) => n + f.samples, 0)).toBe(114 * 576);
    expect(parseFrames('#tb 0: 1/1000\n0, 46, 46, 23, 0, 0x00000000', 48000), 'at another rate than the listing\'s').toEqual([{ at: 2208, samples: 1104 }]);
  });

  /** framecrc writes this for a frame without a timestamp. */
  const NONE = '-9223372036854775808';
  // Stream, dts, pts, duration, size, checksum. The picture's packets come in decoding order.
  const LISTING = [
    '#software: Lavf62.3.100',
    '#tb 0: 1/16000',
    '#media_type 0: audio',
    '#codec_id 0: pcm_s16le',
    '#sample_rate 0: 16000',
    '#channel_layout_name 0: mono',
    '#tb 1: 1/90000',
    '#media_type 1: video',
    '0,       4800,       4800,      325,      650, 0x00000000',
    '1,      23400,      30600,     3600,      900, 0x11111111',
    '0,       5125,       5125,      341,      682, 0x1234abcd',
    '1,      27000,      27000,     3600,      900, 0x22222222',
    '0,       5466,       5466,      341,      682, 0x89abcdef',
    '',
  ].join('\n');
  const FRAMES = [{ at: 4800, samples: 325 }, { at: 5125, samples: 341 }, { at: 5466, samples: 341 }];
  const read = (pieces: string[]) => {
    const reader = frameReader(HEARD_HZ);
    pieces.forEach((piece) => reader.push(piece));
    return reader.done();
  };

  it('gives the frames of the first stream in samples, whatever its time base', () => {
    expect(parseFrames(LISTING, 16000)).toEqual(FRAMES);
    expect(parseFrames(LISTING.replace('#tb 0: 1/16000', '#tb 0: 1/1000'), 16000)[0]).toEqual({ at: 76800, samples: 5200 });
    expect(parseFrames(LISTING.replace('#tb 0: 1/16000', '#tb 0: 1/8000'), 16000)[1]).toEqual({ at: 10250, samples: 682 });
    // A frame is as long as its duration says, not its bytes: 160 samples of 8 kHz stereo here.
    expect(parseFrames('#tb 0: 1/8000\n0, 800, 800, 160, 640, 0x00000000\n', 16000)).toEqual([{ at: 1600, samples: 320 }]);
    expect(parseFrames('', 16000)).toEqual([]);
  });

  it('says where each stream starts, in seconds, each by its own time base', () => {
    const listing = read([LISTING]);
    expect(listing.frames).toEqual(FRAMES);
    expect(listing.first(0)).toBeCloseTo(0.3, 9);
    // The earliest timestamp shown, not the first one listed (0.34 s) nor a decoding time (0.26 s).
    expect(listing.first(1)).toBeCloseTo(0.3, 9);
    expect(listing.first(2), 'a stream the listing does not have').toBeNull();
  });

  it('lets a frame without a timestamp follow on from the one before', () => {
    const listing = read([['#tb 0: 1/16000', `0, ${NONE}, ${NONE}, 320, 640, 0x00000000`, '0, 5120, 5120, 320, 640, 0x00000000',
      `0, ${NONE}, ${NONE}, 341, 682, 0x00000000`, `0, ${NONE}, ${NONE}, 341, 682, 0x00000000`, '0, 9600, 9600, 325, 650, 0x00000000'].join('\n')]);
    // Two in a row: the second follows on from the first of them.
    expect(listing.frames).toEqual([{ at: 0, samples: 320 }, { at: 5120, samples: 320 }, { at: 5440, samples: 341 }, { at: 5781, samples: 341 }, { at: 9600, samples: 325 }]);
    expect(listing.first(0), 'such a frame is not where the stream starts').toBeCloseTo(0.32, 9);
    expect(read([`0, ${NONE}, ${NONE}, 320, 640, 0x00000000`]).first(0)).toBeNull();
  });

  it('reads a listing that comes in pieces, with either line ending, to its last line', () => {
    const whole = read([LISTING]);
    for (const text of [LISTING, LISTING.replaceAll('\n', '\r\n'), LISTING.trimEnd()]) {
      const one = read([...text]); // a character at a time
      expect(one.frames).toEqual(FRAMES);
      expect([one.first(0), one.first(1), one.first(2)]).toEqual([whole.first(0), whole.first(1), null]);
      const cut = read([text.slice(0, 301), text.slice(301, 302), text.slice(302)]); // inside a frame's line
      expect(cut.frames).toEqual(FRAMES);
    }
  });

  it('passes over lines that are not frames', () => {
    const junk = ['hello', '0,abc', '0, 1, x, 2', '0, 1, 2', 'x, 4800, 4800, 325, 650, 0x00000000', '#tb x: 1/2', '\r', ' ', '[matroska @ 0x7f8] Invalid data, 1, 2, 3'];
    const lines = LISTING.split('\n');
    const listing = read([lines.flatMap((line, i) => [line, junk[i % junk.length]!]).join('\n')]);
    expect(listing.frames).toEqual(FRAMES);
    expect(listing.first(1)).toBeCloseTo(0.3, 9);
  });
});

const STUCK_MS = 20000;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const hasFfprobe = spawnSync('ffprobe', ['-version']).status === 0;
const lists = new Map<string, string>();
/** Whether this ffmpeg has all of those, by its own list of them: a small build leaves some out. */
const has = (kind: 'encoders' | 'muxers' | 'bsfs', ...names: string[]) => {
  if (!hasFfmpeg) return false;
  if (!lists.has(kind)) lists.set(kind, spawnSync('ffmpeg', ['-hide_banner', `-${kind}`], { encoding: 'utf8' }).stdout ?? '');
  return names.every((name) => new RegExp(`^\\s*(\\S+\\s+)?${name}(\\s|$)`, 'm').test(lists.get(kind)!));
};
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { maxBuffer: 1 << 26, timeout: STUCK_MS });
/** A folder for a block's fixtures, made before its tests and removed after them. */
const folder = () => {
  let dir = '';
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'cinecap-clock-')); });
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  return (name: string) => join(dir, name);
};
/** A file's first audio track as the listing a clock is made from. */
const heard = (file: string) => parseFrames(ffmpeg('-i', file, ...HEARD, '-f', 'framecrc', '-').toString(), HEARD_HZ);
/** Where a listing's timestamps leave the count of its samples: each step, in samples. */
const steps = (frames: AudioFrame[]) => frames.flatMap((f, i) => {
  const step = i ? Math.round(f.at - frames[i - 1]!.at - frames[i - 1]!.samples) : 0;
  return step ? [step] : [];
});
// Two seconds of picture, 25 frames a second.
const PICTURE = ['-f', 'lavfi', '-i', 'color=s=16x16:r=25:d=2'];
const sound = (seconds: number, rate = 48000) => ['-f', 'lavfi', '-i', `anoisesrc=d=${seconds}:c=pink:a=0.3:r=${rate}:seed=5`];

describe.skipIf(!hasFfmpeg)('the filters that put a track in step, run for real', () => {
  const at = folder();
  let voice = '';
  let plain = new Int16Array();
  // The track is cut into frames of 1024 samples like a decoder's: a silence goes in between frames.
  const FRAMES = 'asetnsamples=n=1024:p=0';
  const chain = (filter: string, stamps: string) => [FRAMES, ...(stamps ? [`asetpts='${stamps}'`] : []), ...(filter ? [filter] : [])].join(',');
  /** The voice with its timestamps changed by `stamps` (an asetpts expression), then through `filter`: its samples. */
  const through = (filter: string, stamps = '') => {
    const pcm = ffmpeg('-i', voice, '-af', chain(filter, stamps), '-f', 's16le', '-');
    return new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  };
  /** The same, as the frames that come out with their timestamps. */
  const stamped = (filter: string, stamps = '') => parseFrames(ffmpeg('-i', voice, '-af', chain(filter, stamps), '-c:a', 'pcm_s16le', '-f', 'framecrc', '-').toString(), 48000);
  const same = (a: Int16Array, b: Int16Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  /** Silences are counted at 16 kHz; the track here is at 48 kHz. */
  const at48 = (silences: Silence[]) => silences.map((s) => ({ before: s.before * 3, samples: s.samples * 3 }));
  // On frame boundaries of the 48 kHz track: 16384 * 3 is 48 frames of 1024.
  const LEAD = { before: 0, samples: 4800 };
  const HOLE = { before: 16384, samples: 16000 };
  beforeAll(() => {
    // Three seconds of noise, 144000 samples, mono so the samples compare one to one.
    voice = at('voice.wav');
    ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=d=3:c=pink:a=0.3:r=48000:seed=3', '-ac', '1', '-c:a', 'pcm_s16le', voice);
    plain = through('');
  }, 30000);

  it('puts silences in exactly where the rule in code puts them', () => {
    expect(plain.length).toBe(144000);
    expect(plain.filter((v) => v !== 0).length, 'the track itself is never silent for long').toBeGreaterThan(140000); // 143964
    const cases: Record<string, Silence[]> = {
      'before the track': [LEAD],
      'a millisecond and a bit before the track': [{ before: 0, samples: 17 }],
      'in a hole': [HOLE],
      'before the track and in a hole': [LEAD, HOLE],
      'in two holes': [{ before: 8192, samples: 1600 }, { before: 16384, samples: 1707 }],
    };
    for (const [what, silences] of Object.entries(cases)) {
      const out = through(placed(silences, 48000));
      expect(out.length, what).toBe(144000 + 3 * silences.reduce((n, s) => n + s.samples, 0));
      expect(same(out, withSilences(plain, at48(silences))), what).toBe(true);
    }
  }, STUCK_MS);

  it('leaves a track that needs none as it came', () => {
    expect(same(through(placed([], 48000)), plain)).toBe(true);
  }, STUCK_MS);

  it('puts the same silence into every channel', () => {
    // A mix reads the voice in stereo. Two channels that differ, their samples in turn: left, right.
    const stereo = 'pan=stereo|c0=c0|c1=0.5*c0';
    const both = through(stereo);
    expect(both.length).toBe(288000);
    const whole = withSilences(both, at48([LEAD, HOLE]).map((s) => ({ before: s.before * 2, samples: s.samples * 2 })));
    const out = through(`${stereo},${placed([LEAD, HOLE], 48000)}`);
    expect(out.length).toBe(whole.length);
    expect(same(out, whole)).toBe(true);
    // And in a window that starts inside the silence before the track.
    const cut = through(`${stereo},${placed([LEAD, HOLE], 48000, { fromS: 0.1, toS: 1 })}`);
    expect(cut.length).toBe(86400);
    expect(same(cut, whole.subarray(9600, 96000))).toBe(true);
  }, STUCK_MS);

  it('goes by the count of the samples, not by the timestamps the track came with', () => {
    // The track's own timestamps are what the silences were worked out from: they are not followed a second time.
    const want = withSilences(plain, at48([LEAD, HOLE]));
    for (const stamps of ['PTS+0.3/TB+gte(N,49152)*1/TB', 'PTS*0.95', 'PTS-gte(N,49152)*0.5/TB', 'NAN']) {
      expect(same(through(placed([LEAD, HOLE], 48000), stamps), want), stamps).toBe(true);
      expect(same(through(placed([], 48000), stamps), plain), stamps).toBe(true);
    }
    // Nor by the ticks they were counted in.
    expect(same(through(`asettb=1/90000,${placed([LEAD, HOLE], 48000)}`), want), 'timestamps in ticks of 1/90000 s').toBe(true);
  }, STUCK_MS);

  it('puts a silence in at the frame that starts where it belongs', () => {
    // A count made on the 16 kHz listing can fall a little off the 48 kHz frame it means.
    const hole = (before: number) => through(placed([{ before, samples: 16000 }], 48000));
    const atFrame = (n: number) => withSilences(plain, [{ before: n * 1024, samples: 48000 }]);
    expect(same(hole(16384 + 48), atFrame(48)), '3 ms after the frame starts').toBe(true);
    expect(same(hole(16384 - 48), atFrame(48)), '3 ms before').toBe(true);
    expect(same(hole(16384 + 160), atFrame(49)), '10 ms after: the frame after it').toBe(true);
  }, STUCK_MS);

  it('gives only a window of it, from zero', () => {
    // 0.3 s of silence, 1.024 s of the track, a second of silence, the rest: 4.3 s in all.
    const whole = withSilences(plain, at48([LEAD, HOLE]));
    const windows: Record<string, [number, number]> = {
      'from the start': [0, 1],
      'from inside the silence before the track': [0.1, 1],
      'from where the track starts': [0.3, 1.2],
      'from inside the track, mid-frame': [0.5, 1],
      'from inside the hole': [1.5, 2.5],
      'from after the hole': [2.5, 3.5],
      'past the end of the track': [4, 5],
      'all of it and more': [0, 10],
    };
    for (const [what, [fromS, toS]] of Object.entries(windows)) {
      const want = whole.subarray(fromS * 48000, toS * 48000);
      const out = through(placed([LEAD, HOLE], 48000, { fromS, toS }));
      expect(out.length, what).toBe(want.length);
      expect(same(out, want), what).toBe(true);
    }
    expect(same(through(placed([], 48000, { fromS: 0.5, toS: 1 })), plain.subarray(24000, 48000)), 'of a track that needs no silence').toBe(true);
  }, STUCK_MS);

  it('gives the window of a track that starts minutes in', () => {
    const out = through(placed([{ before: 0, samples: 100 * 16000 }], 48000, { fromS: 99.9, toS: 100.5 }));
    expect(out.length).toBe(28800);
    expect(out.subarray(0, 4800).every((v) => v === 0)).toBe(true);
    expect(same(out.subarray(4800), plain.subarray(0, 24000))).toBe(true);
  }, STUCK_MS);

  it('takes as many holes as the rule allows', () => {
    // Written as one sum in a row, ffmpeg gave up at the 99th hole and no mix could be made.
    for (const count of [98, 99, 300, 2000]) {
      const holes = Array.from({ length: count }, (_, j) => ({ before: 1024 + Math.floor((j * 44000) / count), samples: 160 }));
      const out = through(placed(holes, 48000));
      expect(out.length, `${count} holes of 10 ms`).toBe(144000 + count * 480);
      expect(same(out.subarray(0, 2048), plain.subarray(0, 2048)), `${count} holes: the track before the first of them`).toBe(true);
    }
  }, STUCK_MS * 2);

  it('gives no audio, and no error, for a window after the track has ended', () => {
    expect(through(placed([LEAD, HOLE], 48000, { fromS: 5, toS: 6 })).length).toBe(0);
    expect(through(placed([], 48000, { fromS: 3, toS: 4 })).length).toBe(0);
  }, STUCK_MS);

  it('gives a window that ends in a silence its audio in place, and at most leaves the silence at its end to the mix', () => {
    const whole = withSilences(plain, at48([LEAD, HOLE]));
    // The hole runs from 1.324 s to 2.324 s: 49152 samples of the track come before it.
    const out = through(placed([LEAD, HOLE], 48000, { fromS: 0.1, toS: 1.5 }));
    expect(out.length).toBeGreaterThanOrEqual(9600 + 49152);
    expect(out.length).toBeLessThanOrEqual(67200);
    expect(same(out, whole.subarray(4800, 4800 + out.length))).toBe(true);
    // Inside the silence before the track there is nothing but silence to give.
    const lead = through(placed([LEAD, HOLE], 48000, { fromS: 0.05, toS: 0.25 }));
    expect(lead.every((v) => v === 0)).toBe(true);
  }, STUCK_MS);

  it('hears a track in mono at 16 kHz, whatever it holds', () => {
    // One second of stereo at 48 kHz.
    const stereo = at('stereo.wav');
    ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=d=1:c=pink:a=0.3:r=48000:seed=4', '-ac', '2', '-c:a', 'pcm_s16le', stereo);
    expect(ffmpeg('-i', stereo, ...HEARD, '-f', 's16le', '-').byteLength).toBe(2 * HEARD_HZ);
    expect(Math.round(heard(stereo).reduce((n, f) => n + f.samples, 0))).toBe(HEARD_HZ);
  }, STUCK_MS);

  it('cannot place a file without a picture against one, and takes its sound by its own timestamps', async () => {
    expect((await pictureOf(voice)).soundAfterS).toBeNull();
    expect(await soundClock(voice)).toEqual(steady());
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mjpeg', 'pcm_s16le') && has('muxers', 'matroska')))('the sound of a Matroska file against its picture', () => {
  const at = folder();
  const made = (name: string, ...args: string[]) => { ffmpeg(...args, '-c:v', 'mjpeg', '-c:a', 'pcm_s16le', at(name)); return at(name); };
  let [inPlace, late, pictureLate, holed, twoTracks] = ['', '', '', '', ''];
  beforeAll(() => {
    inPlace = made('in-place.mkv', ...PICTURE, ...sound(2));
    late = made('late.mkv', ...PICTURE, '-itsoffset', '0.3', ...sound(1.7));
    // The picture's frames sit 40 ms apart: 0.32 s is eight of them.
    pictureLate = made('picture-late.mkv', '-itsoffset', '0.32', ...PICTURE, ...sound(2.32));
    // Sound at the listing's own rate, so its frames are the file's: half a second is skipped
    // from the first frame at or after 1 s (16 frames of 1024 in).
    holed = made('holed.mkv', ...PICTURE, ...sound(1.5, 16000), '-af', "asetpts='PTS+gte(T,1)*0.5/TB'");
    // Two audio tracks: the first in place, the second 0.3 s late, in stereo and marked as the
    // one to play, so it is the one ffmpeg takes when it is not told which.
    twoTracks = made('two-tracks.mkv', ...PICTURE, ...sound(2), '-itsoffset', '0.3', ...sound(1.7), '-map', '0:v', '-map', '1:a', '-map', '2:a',
      '-ac:a:1', '2', '-disposition:a:0', '0', '-disposition:a:1', 'default');
  }, 30000);

  it('says how long after the picture the sound starts', async () => {
    expect((await pictureOf(inPlace)).soundAfterS).toBeCloseTo(0, 2);
    expect((await pictureOf(late)).soundAfterS).toBeCloseTo(0.3, 2); // 0.300
    expect((await pictureOf(pictureLate)).soundAfterS, 'a picture that starts after the sound').toBeCloseTo(-0.32, 2); // -0.320
  }, STUCK_MS);

  it('adds the delay before sound that starts late, and nothing when it is the picture that does', async () => {
    expect(await soundClock(inPlace)).toEqual(steady());
    const clock = await soundClock(late);
    expect(clock.unsteady).toBe(false);
    expect(clock.silences).toHaveLength(1);
    expect(clock.silences[0]!.before).toBe(0);
    expect(Math.abs(clock.silences[0]!.samples - 4800)).toBeLessThanOrEqual(32); // 4800
    expect(await soundClock(pictureLate)).toEqual(steady());
  }, STUCK_MS);

  it('goes by the first audio track, the one a mix reads', async () => {
    const picked = parseFrames(ffmpeg('-i', twoTracks, '-vn', '-ac', '1', '-ar', String(HEARD_HZ), '-c:a', 'pcm_s16le', '-f', 'framecrc', '-').toString(), HEARD_HZ);
    expect(Math.abs(picked[0]!.at - 4800), 'the file as made: left to itself ffmpeg takes the late track').toBeLessThanOrEqual(32); // 4800
    expect(heard(twoTracks)[0]!.at).toBe(0);
    expect((await pictureOf(twoTracks)).soundAfterS).toBeCloseTo(0, 2);
    expect(await soundClock(twoTracks)).toEqual(steady());
  }, STUCK_MS);

  it('places a picture that starts between two frames of its own rate to the millisecond', async () => {
    // 51 ms after the sound, at 25 frames a second: counted in frames it came to 40 ms. (The
    // picture is copied in at its offset: encoded there, it would be made on the frames' grid.)
    ffmpeg(...PICTURE, '-c:v', 'mjpeg', at('picture.mkv'));
    ffmpeg('-itsoffset', '0.051', '-i', at('picture.mkv'), ...sound(2), '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', at('picture-late.mkv'));
    const after = (await pictureOf(at('picture-late.mkv'))).soundAfterS!;
    expect(after).toBeGreaterThan(-0.053); // -0.051
    expect(after).toBeLessThan(-0.049);
  }, STUCK_MS);

  it.skipIf(!hasFfprobe)('takes the picture\'s length from the tag Matroska keeps it in, and the file\'s where there is none', async () => {
    // Two seconds of picture under four of sound. Matroska writes no length for a track, only a tag.
    const longSound = [...PICTURE, ...sound(4)];
    expect((await pictureOf(made('long-sound.mkv', ...longSound))).lengthS).toBeCloseTo(2, 1); // 2.000
    // NUT has neither: the file's length stands in, and the check against damage is only as good as that.
    if (has('muxers', 'nut')) {
      ffmpeg(...longSound, '-c:v', 'mjpeg', '-c:a', 'pcm_s16le', at('long-sound.nut'));
      const length = (await pictureOf(at('long-sound.nut'))).lengthS!;
      expect(length).toBeGreaterThan(3.5); // 3.99
      expect(length).toBeLessThan(4.5);
    }
  }, STUCK_MS);

  it('finds a hole in a real file', async () => {
    expect(steps(heard(holed)), 'the file as made').toEqual([8000]);
    expect(await soundClock(holed)).toEqual(steady([{ before: 16384, samples: 8000 }]));
  }, STUCK_MS);

  it('takes the frames it is given, and does not read the audio again', async () => {
    const file = at('given.mkv');
    copyFileSync(inPlace, file);
    // Not this file's frames: half a second skipped after the first second.
    const frames = Array.from({ length: 100 }, (_, i) => ({ at: i * 320 + (i >= 50 ? 8000 : 0), samples: 320 }));
    const clock = await soundClock(file, { frames });
    expect(clock).toEqual(steady([{ before: 16000, samples: 8000 }]));
    // One answer for a file: who asks next gets that one, with or without frames.
    expect(await soundClock(file)).toBe(clock);
    expect(await soundClock(file, { frames: [] })).toBe(clock);
    // A file that has changed is read anew.
    const before = new Date(Date.now() - 60000);
    utimesSync(file, before, before);
    expect(await soundClock(file)).toEqual(steady());
  }, STUCK_MS);

  it('places the frames it is given by the picture', async () => {
    const file = at('given-late.mkv');
    copyFileSync(late, file);
    // A listing that starts at zero, as a transport stream's does: the place comes from the file.
    const frames = Array.from({ length: 100 }, (_, i) => ({ at: i * 320, samples: 320 }));
    const clock = await soundClock(file, { frames });
    expect(clock.silences).toHaveLength(1);
    expect(Math.abs(clock.silences[0]!.samples - 4800)).toBeLessThanOrEqual(32); // 4800
  }, STUCK_MS);

  it('does not keep an answer it could not get', async () => {
    const file = at('asked-twice.mkv');
    copyFileSync(late, file);
    await expect(soundClock(file, { ffmpeg: at('no-such-ffmpeg') })).rejects.toThrow();
    expect((await soundClock(file)).silences).toHaveLength(1);
  }, STUCK_MS);

  it('refuses a file that has no audio, each time it is asked', async () => {
    const file = at('no-sound.mkv');
    ffmpeg(...PICTURE, '-c:v', 'mjpeg', file);
    await expect(soundClock(file)).rejects.toThrow(/exited with code/);
    await expect(soundClock(file)).rejects.toThrow(/exited with code/);
    await expect(soundClock(at('not-there.mkv'))).rejects.toThrow();
    expect((await pictureOf(file)).soundAfterS).toBeNull();
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mjpeg', 'pcm_s16le') && has('muxers', 'matroska') && has('bsfs', 'setts')))('a file with one stray timestamp', () => {
  const at = folder();
  let [clean, stray] = ['', ''];
  beforeAll(() => {
    clean = at('clean.mkv');
    stray = at('stray.mkv');
    ffmpeg('-f', 'lavfi', '-i', 'color=s=16x16:r=25:d=4', ...sound(4, 16000), '-c:v', 'mjpeg', '-c:a', 'pcm_s16le', clean);
    // The audio packet at 1.024 s is stamped 1.5 s ahead and the ones after it creep on from
    // there until the samples have caught up, at 2.5 s: what one bad stamp looks like once a
    // remux has kept the timestamps rising.
    ffmpeg('-i', clean, '-c', 'copy', '-bsf:a', "setts=ts='if(between(TS*TB,1,2.4999),2.5/TB+floor((TS*TB-1)*100),TS)'", stray);
  }, 30000);

  it('adds nothing for it, and does not trust the timestamps', async () => {
    const jumps = steps(heard(stray));
    expect(Math.max(...jumps), 'the file as made: one step far ahead').toBeGreaterThan(16000); // 23648
    expect(jumps.filter((s) => s > 0)).toHaveLength(1);
    expect(jumps.reduce((n, s) => n + s, 0), 'all of it taken back').toBe(0);
    expect(await soundClock(stray)).toEqual(unsteady());
    expect(await soundClock(clean)).toEqual(steady());
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mjpeg', 'pcm_s16le') && has('muxers', 'mov') && hasFfprobe))('the length of a picture', () => {
  const at = folder();
  const made = (name: string, ...args: string[]) => { ffmpeg(...args, '-c:v', 'mjpeg', '-c:a', 'pcm_s16le', at(name)); return at(name); };
  let [longSound, damaged, late] = ['', '', ''];
  beforeAll(() => {
    longSound = made('long-sound.mov', ...PICTURE, ...sound(4));
    // QuickTime keeps a late start: ten seconds into a picture of two is damage, 0.3 s is not.
    damaged = made('damaged.mov', ...PICTURE, '-itsoffset', '10', ...sound(1));
    late = made('late.mov', ...PICTURE, '-itsoffset', '0.3', ...sound(1));
  }, 30000);

  it('is the picture\'s own, not that of a longer audio track', async () => {
    const picture = await pictureOf(longSound);
    expect(picture.lengthS).toBeCloseTo(2, 1); // 2.000
    expect(picture.soundAfterS).toBeCloseTo(0, 2);
  }, STUCK_MS);

  it('bounds the silence a file\'s timestamps can ask for', async () => {
    expect((await pictureOf(damaged)).soundAfterS).toBeCloseTo(10, 1); // 10.000
    expect(await soundClock(damaged)).toEqual(unsteady());
    const clock = await soundClock(late);
    expect(clock.unsteady).toBe(false);
    expect(clock.silences).toHaveLength(1);
    expect(Math.abs(clock.silences[0]!.samples - 4800)).toBeLessThanOrEqual(32); // 4800
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mjpeg', 'aac') && has('muxers', 'mp4')))('the sound of an MP4 file against its picture', () => {
  const at = folder();
  const made = (name: string, ...args: string[]) => { ffmpeg(...args, '-c:v', 'mjpeg', '-c:a', 'aac', at(name)); return at(name); };
  let [inPlace, late] = ['', ''];
  beforeAll(() => {
    inPlace = made('in-place.mp4', ...PICTURE, ...sound(2));
    late = made('late.mp4', ...PICTURE, '-itsoffset', '0.3', ...sound(1.7));
  }, 30000);

  it('says how long after the picture the sound starts', async () => {
    // The encoder's own lead-in of 21 ms comes off the 0.3 s.
    const after = (await pictureOf(late)).soundAfterS!;
    expect(after).toBeGreaterThan(0.24); // 0.278
    expect(after).toBeLessThan(0.32);
    expect(Math.abs((await pictureOf(inPlace)).soundAfterS!)).toBeLessThan(0.03); // 0
    const clock = await soundClock(late);
    expect(clock.unsteady).toBe(false);
    expect(clock.silences).toEqual([{ before: 0, samples: Math.round(after * HEARD_HZ) }]);
    expect(await soundClock(inPlace)).toEqual(steady());
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mpeg2video', 'mp2') && has('muxers', 'mpegts')))('the sound of a transport stream against its picture', () => {
  const at = folder();
  const made = (name: string, ...args: string[]) => { ffmpeg(...args, '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpegts', at(name)); return at(name); };
  let [inPlace, late] = ['', ''];
  beforeAll(() => {
    inPlace = made('in-place.ts', ...PICTURE, ...sound(2));
    late = made('late.ts', ...PICTURE, '-itsoffset', '0.3', ...sound(1.7));
  }, 30000);

  it('finds a late start that the sound read alone does not show', async () => {
    // Read without the picture, a transport stream's time starts with its sound.
    const alone = heard(late);
    expect(alone[0]!.at).toBe(0);
    expect(clockOf(alone, HEARD_HZ)).toEqual(steady());
    // The picture's first frame is shown one frame (40 ms) after the stream starts.
    const after = (await pictureOf(late)).soundAfterS!;
    expect(after).toBeGreaterThan(0.2); // 0.290
    expect(after).toBeLessThan(0.36);
    const clock = await soundClock(late);
    expect(clock.unsteady).toBe(false);
    expect(clock.silences).toEqual([{ before: 0, samples: Math.round(after * HEARD_HZ) }]);
    expect(Math.abs((await pictureOf(inPlace)).soundAfterS!)).toBeLessThan(0.06); // -0.010
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mpeg4', 'aac') && has('muxers', 'mp4')))('a clip cut out of a longer one without re-encoding', () => {
  const at = folder();

  it('takes the picture from its first frame shown, not from the packets kept before the cut', async () => {
    // A keyframe every two seconds, cut at 1.3 s: the file keeps the picture's packets from the
    // keyframe at 0 s, stamped before the cut and never shown. Taken for the picture's start,
    // they put 1.3 s of silence before a track that is in place.
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=25:d=6', ...sound(6), '-c:v', 'mpeg4', '-g', '50', '-c:a', 'aac', at('long.mp4'));
    ffmpeg('-ss', '1.3', '-i', at('long.mp4'), '-c', 'copy', at('cut.mp4'));
    const packets = frameReader(1);
    packets.push(ffmpeg('-i', at('cut.mp4'), '-map', '0:v:0', '-c', 'copy', '-frames:v', '48', '-f', 'framecrc', '-').toString());
    expect(packets.done().first(0), 'the file as made: its first picture packet is stamped before zero').toBeLessThan(-1); // -1.32
    expect(Math.abs((await pictureOf(at('cut.mp4'))).soundAfterS!)).toBeLessThan(0.1); // 0
    expect(await soundClock(at('cut.mp4'))).toEqual(steady());
  }, STUCK_MS);
});

// The two other containers the fix is said to hold in, each with the sound 0.3 s after the picture.
describe.skipIf(!(has('encoders', 'libvpx', 'libopus') && has('muxers', 'webm')))('the sound of a WebM file against its picture', () => {
  const at = folder();
  it('says how long after the picture the sound starts', async () => {
    ffmpeg(...PICTURE, '-itsoffset', '0.3', ...sound(1.7), '-c:v', 'libvpx', '-c:a', 'libopus', at('late.webm'));
    const after = (await pictureOf(at('late.webm'))).soundAfterS!;
    expect(after).toBeGreaterThan(0.26); // 0.301
    expect(after).toBeLessThan(0.34);
    expect((await soundClock(at('late.webm'))).silences).toEqual([{ before: 0, samples: Math.round(after * HEARD_HZ) }]);
  }, STUCK_MS);
});

describe.skipIf(!(has('encoders', 'mpeg2video', 'mp2') && has('muxers', 'vob')))('the sound of an MPEG program stream against its picture', () => {
  const at = folder();
  it('says how long after the picture the sound starts, which the sound read alone does not', async () => {
    ffmpeg(...PICTURE, '-itsoffset', '0.3', ...sound(1.7), '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'vob', at('late.mpg'));
    expect(heard(at('late.mpg'))[0]!.at, 'read alone, the sound starts at zero').toBe(0);
    const after = (await pictureOf(at('late.mpg'))).soundAfterS!;
    expect(after).toBeGreaterThan(0.26); // 0.29
    expect(after).toBeLessThan(0.34);
    expect((await soundClock(at('late.mpg'))).silences).toEqual([{ before: 0, samples: Math.round(after * HEARD_HZ) }]);
  }, STUCK_MS);
});

// A stand-in for ffmpeg (a shell script): what pictureOf makes of its listings and its exit.
describe.skipIf(process.platform === 'win32')('where the sound starts against the picture, from what ffmpeg lists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cinecap-listed-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const standIn = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
    return join(dir, name);
  };
  const SOUND = "printf '#tb 0: 1/16000\\n0, 7659, 7659, 325, 650, 0x00000000\\n'";
  const SHOWN = "printf '#tb 0: 1/90000\\n0, 90000, 90000, 3000, 6, 0x00000000\\n' >&3";

  it('takes both first frames for an answer though ffmpeg then ends in an error', async () => {
    // A few damaged picture packets ahead of the first good frame: ffmpeg lists both frames and
    // exits 69. The sound is 0.479 s in and the first frame shown a second in.
    const after = (await pictureOf('no-such-file', { ffmpeg: standIn('late-error', `${SOUND}\n${SHOWN}\nexit 69`), ffprobe: 'no-such-ffprobe' })).soundAfterS!;
    expect(after).toBeCloseTo(7659 / 16000 - 1, 6);
  });

  it('cannot tell when either is missing', async () => {
    expect((await pictureOf('no-such-file', { ffmpeg: standIn('no-picture', `${SOUND}\nexit 0`), ffprobe: 'no-such-ffprobe' })).soundAfterS).toBeNull();
    expect((await pictureOf('no-such-file', { ffmpeg: standIn('no-sound', `${SHOWN}\nexit 0`), ffprobe: 'no-such-ffprobe' })).soundAfterS).toBeNull();
    expect((await pictureOf('no-such-file', { ffmpeg: join(dir, 'no-such-ffmpeg'), ffprobe: 'no-such-ffprobe' })), 'no ffmpeg at all').toMatchObject({ soundAfterS: null, lengthS: null });
  });
});
