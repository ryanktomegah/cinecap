import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTimeline } from '../../test/render/fixtures.js';
import { sampleBackdrop } from '../render/backdrop.js';
import { ffmpegArgs, renderVideo } from '../render/encode.js';
import { bundledSfxDir } from '../render/sfx.js';
import { detectCuts } from '../vision/cuts.js';
import { sampleFrames, sampleSpan, type RgbFrame } from '../vision/frames.js';
import { probeVideo } from '../vision/probe.js';
import { believedLead, clockOf } from './audio.js';
import { heldPicture, leadKey, pictureLead } from './picture.js';

// Every burn masks the speaker. There is nobody here: an empty mask, in place of the network.
vi.mock('../vision/index.js', async () => {
  const actual = await import('../vision/matte.js');
  return {
    computeMattes: (input: string, spans: Parameters<typeof actual.computeMattes>[1]) =>
      actual.computeMattes(input, spans, { maxSide: 64, cacheDir: join(input, '..', 'masks'), infer: async (_, w, h) => new Float32Array(w * h) }),
    openMattes: actual.openMattes,
  };
});

const listed = (what: string) => String(spawnSync('ffmpeg', ['-hide_banner', what]).stdout ?? '');
const can = /\slibx264\s/.test(listed('-encoders')) && /\saac\s/.test(listed('-encoders'))
  && ['mp4', 'matroska', 'mpegts'].every((m) => new RegExp(`\\s${m}\\s`).test(listed('-muxers')))
  && spawnSync('ffprobe', ['-version']).status === 0;
const FPS = 25;
const FRAME = 1 / FPS;

describe('the filters that hold a picture until its time', () => {
  it('only starts the picture at zero when there is nothing to hold', () => {
    expect(heldPicture(0, 30)).toBe('setpts=PTS-STARTPTS');
  });

  it('asks ffmpeg for exactly the same burn when there is nothing to hold', () => {
    const t = buildTimeline([{ startMs: 0, endMs: 900, words: [['a', 'key', 0, 900, 0]] }], { video: { path: 'v.mp4', width: 320, height: 240, fps: 30, durationMs: 1000, hasAudio: true } });
    const o = { output: 'o.mp4', mode: 'burn', crf: 18, preset: 'fast', fromMs: 0, durMs: 1000, audio: 'aac', matrix: 'bt709' } as const;
    expect(ffmpegArgs(t, { ...o, leadS: 0 })).toEqual(ffmpegArgs(t, o));
  });

  it('counts a hole in full when the sound starts first', () => {
    // The sound is where time starts, so half a second left out of it is half a second of silence.
    const frames = Array.from({ length: 200 }, (_, i) => ({ at: i * 320 + (i >= 100 ? 8000 : 0), samples: 320 }));
    expect(clockOf(frames, 16000, { soundAfterS: -0.6, lengthS: 4 }).silences).toEqual([{ before: 32000, samples: 8000 }]);
  });
});

describe('a sound stamped far ahead of its picture', () => {
  it('is not believed, by the picture or by the sound', () => {
    // Four frames, then the rest 45 s on, where the picture is: the first stamps are damage.
    const frames = Array.from({ length: 200 }, (_, i) => ({ at: i * 1024 + (i >= 4 ? 45 * 16000 : 0), samples: 1024 }));
    for (const lengthS of [40, 1040, null]) {
      expect(believedLead({ soundAfterS: -45, lengthS })).toBe(0);
      const added = clockOf(frames, 16000, { soundAfterS: -45, lengthS }).silences.reduce((n, s) => n + s.samples, 0);
      expect(added, `picture of ${lengthS} s`).toBeLessThan(16000);
    }
    expect(believedLead({ soundAfterS: -1.8, lengthS: 40 })).toBe(1.8);
    expect(believedLead({ soundAfterS: 0.3, lengthS: 40 })).toBe(0);
  });
});

// A white flash and a beep both 5 s into a source, which is then cut 3.4 s in without
// re-encoding: the cut keeps the sound from there, and its picture starts 0.59 s later.
describe.skipIf(!can)('a clip whose picture starts after its sound', () => {
  let dir = '';
  const KINDS = ['mp4', 'mkv', 'ts'] as const;
  const file = (kind: string) => join(dir, `cut.${kind}`);
  const ff = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinecap-picture-'));
    ff('-f', 'lavfi', '-i', `color=black:s=160x120:r=${FPS}:d=8,drawbox=enable='between(t,5,5.2)':color=white:t=fill`,
      '-f', 'lavfi', '-i', "sine=f=1000:d=8:r=48000,volume='between(t,5,5.2)':eval=frame",
      '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'src.mp4'));
    for (const k of KINDS) ff('-i', join(dir, 'src.mp4'), '-ss', '3.4', '-c', 'copy', file(k));
  }, 30000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Times of a file's frames, and how bright a corner no caption reaches is in each. */
  const shown = (path: string) => {
    const log = spawnSync('ffmpeg', ['-hide_banner', '-i', path, '-map', '0:v:0', '-vf', 'crop=16:16:0:0,showinfo', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stderr;
    return [...log.matchAll(/pts_time:\s*([\d.]+).*?mean:\[(\d+)/g)].map((m) => ({ t: Number(m[1]), y: Number(m[2]) }));
  };
  const flashOf = (path: string) => shown(path).find((f) => f.y > 120)!.t;
  const beepOf = (path: string) => {
    const x = new Float32Array(new Uint8Array(ff('-i', path, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-')).buffer);
    return x.findIndex((v) => Math.abs(v) > 0.03) / 48000;
  };
  const timeline = async (kind: string) => buildTimeline([{ startMs: 80, endMs: 1200, words: [['held', 'key', 80, 500, 0]] }], { video: await probeVideo(file(kind)), family: 'Helvetica' });

  it.each(KINDS)('burns the flash with its beep, whole and from any start time (%s)', async (kind) => {
    expect(await pictureLead(file(kind), FPS)).toBeCloseTo(0.587, 2);
    await Promise.all(([[0, false], [0, true], [300, false], [1000, false]] as const).map(async ([fromMs, sfx]) => {
      const t = await timeline(kind);
      if (sfx) Object.assign(t.style, { sfx: bundledSfxDir(), sfxDb: -24 });
      const out = join(dir, `burn-${kind}-${fromMs}-${sfx}.mp4`);
      await renderVideo(t, { output: out, mode: 'burn', fromMs });
      const frames = shown(out);
      const what = `${kind} from ${fromMs}${sfx ? ' with sounds' : ''}`;
      // A seek into a transport stream lands on the keyframe after the time asked for (here the
      // flash itself, 0.6 s on). That frame is what there is to hold: it goes out at its time.
      const landsLate = kind === 'ts' && fromMs === 1000;
      if (landsLate) expect(frames.filter((f) => f.y > 120).at(-1)!.t, `${what}: the flash ends`).toBeCloseTo(0.76, 1);
      else expect(Math.abs(flashOf(out) - (1.587 - fromMs / 1000)), `${what}: the flash`).toBeLessThan(FRAME); // 0 to 0.027
      if (!sfx && !landsLate) expect(Math.abs(flashOf(out) - beepOf(out)), `${what}: flash against beep`).toBeLessThan(fromMs > 587 ? 1.5 * FRAME : FRAME); // 0.013; a start between two frames adds its part of one
      expect(frames[0]!.t, `${what}: a picture from the start`).toBeLessThan(0.001);
      const gaps = frames.slice(1).map((f, i) => f.t - frames[i]!.t);
      expect(Math.max(...gaps), `${what}: no gap in the picture`).toBeLessThan(2 * FRAME + 0.001);
      expect(Math.min(...gaps), `${what}: frames in order`).toBeGreaterThan(0);
    }));
  }, 60000);

  it('shows the captions that come while the picture is held', async () => {
    const out = join(dir, 'held.mp4');
    await renderVideo(await timeline('mp4'), { output: out, mode: 'burn' });
    // Half a second in, before the picture's own first frame: the picture is black, the caption is not.
    const px = ff('-i', out, '-vf', "select='gte(t,0.4)'", '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-');
    expect(Math.max(...px)).toBeGreaterThan(150);
  }, 60000);

  it.each(KINDS)('is read by faces, masks and cuts at the times it is burned at (%s)', async (kind) => {
    const v = await probeVideo(file(kind));
    const bright = (f: RgbFrame) => f.data.reduce((n, x) => n + x, 0) / f.data.length > 120;
    const first = async (frames: AsyncIterable<RgbFrame>) => { for await (const f of frames) if (bright(f)) return f.tMs / 1000; return NaN; };
    const near = (t: number, what: string) => expect(Math.abs(t - 1.6), `${kind}, ${what}: ${t}`).toBeLessThan(FRAME + 0.001);
    near(await first(sampleFrames(v, { intervalMs: 40, maxSide: 32 })), 'faces');
    for (const fromMs of [0, 300, 1000]) {
      near(await first(sampleSpan(v, { fromMs, toMs: 2500, fps: FPS, width: 16, height: 12 })), `masks from ${fromMs}`);
    }
    near((await detectCuts(file(kind), v.durationMs, { threshold: 0.1, minShotMs: 40, fps: FPS }))[0]! / 1000, 'cuts');
    // The backdrop is asked by the time a word waits: bright under one that waits in the flash.
    const { video } = await timeline(kind);
    const t = buildTimeline([{ startMs: 1640, endMs: 1740, words: [['x', 'key', 1640, 1740, 0]] }], { video });
    const [under] = Object.values(await sampleBackdrop('ffmpeg', file(kind), t, { spoken: true, fps: 25 }));
    expect(under!.fill, `${kind}, backdrop`).toBeGreaterThan(0.5);
  }, 60000);

  it.each([['with sound', 25, true], ['without sound', 25, false], ['with 20 s between keyframes', 500, true]])(
    'reads a long transport stream at the right place (%s)', async (what, gop, sound) => {
      // Flashes of one frame at 13 s and 26.4 s, both past the reach of one step back.
      const long = join(dir, `long-${gop}-${sound}.ts`);
      ff('-f', 'lavfi', '-i', `color=black:s=64x48:r=${FPS}:d=30,drawbox=enable='between(t,12.99,13.03)+between(t,26.39,26.43)':color=white:t=fill`,
        ...(sound ? ['-f', 'lavfi', '-i', 'sine=d=30', '-c:a', 'aac'] : []),
        '-c:v', 'libx264', '-g', String(gop), '-sc_threshold', '0', '-pix_fmt', 'yuv420p', long);
      const v = await probeVideo(long);
      for (const at of [13, 26.4]) {
        const seen: number[] = [];
        for await (const f of sampleSpan(v, { fromMs: at * 1000 - 520, toMs: at * 1000 + 400, fps: FPS, width: 16, height: 12 })) if (f.data[0]! > 120) seen.push(f.tMs);
        expect(seen.length, `${what}, ${at} s: seen once`).toBe(1);
        expect(Math.abs(seen[0]! - at * 1000), `${what}, ${at} s: ${seen[0]}`).toBeLessThanOrEqual(41);
      }
    }, 60000);

  it('keys what is cached of such a video apart, and of no other', async () => {
    expect(await leadKey(file('mp4'), () => FPS)).toEqual({ picture: 587 });
    expect(await leadKey(join(dir, 'src.mp4'), () => FPS)).toEqual({});
    // The 21 ms an AAC track leads by in Matroska and MPEG-TS is under a frame: masks are kept.
    ff('-i', join(dir, 'src.mp4'), '-c', 'copy', join(dir, 'src.ts'));
    expect(await leadKey(join(dir, 'src.ts'), () => FPS)).toEqual({});
    expect(await pictureLead(join(dir, 'src.mp4'), FPS)).toBe(0);
    expect(await pictureLead(join(dir, 'src.mp4'), FPS, 1.234)).toBe(0);
  }, 30000);
});
