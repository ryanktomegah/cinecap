import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTimeline } from '../../test/render/fixtures.js';
import { createCanvas } from '@napi-rs/canvas';
import type { MatteSource } from '../core/types.js';
import type { GhostPlan } from './contrast.js';
import type { DepthPlan } from './depth.js';
import { captionBounds, drawFrame } from './draw.js';
import { measureSource } from './sfx.js';
import { auditionSound, ffmpegArgs, fpsRational, hasHardwareProRes, renderVideo, type RenderStats } from './encode.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

// Vision's openMattes, as renderVideo imports it lazily when the timeline carries `mattes`.
const vision = vi.hoisted(() => ({ openMattes: null as unknown }));
vi.mock('../vision/index.js', async () => {
  const actual = await import('../vision/matte.js');
  return {
    // Synthetic testsrc2 has no person. Exercise real cache I/O and worker reads
    // while replacing only the neural network with a deterministic empty mask.
    computeMattes: (input: string, spans: Parameters<typeof actual.computeMattes>[1]) =>
      actual.computeMattes(input, spans, { maxSide: 128, cacheDir: join(input, '..', 'masks'),
        infer: async (_, w, h) => new Float32Array(w * h) }),
    get openMattes() { return vision.openMattes === null ? actual.openMattes : vision.openMattes; },
  };
});

describe('fpsRational', () => {
  it('keeps NTSC rates exact', () => {
    expect(fpsRational(29.97)).toBe('30000/1001');
    expect(fpsRational(23.976)).toBe('24000/1001');
    expect(fpsRational(30)).toBe('30');
    expect(fpsRational(25)).toBe('25');
  });
});

describe.skipIf(!hasFfmpeg)('renderVideo (ffmpeg, synthetic 2 s clip)', () => {
  let dir = '';
  let src = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinecap-encode-'));
    src = join(dir, 'src.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x568:rate=30:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src,
    ]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const timeline = () =>
    buildTimeline(
      [
        { startMs: 200, endMs: 1200, words: [['hello', 'normal', 200, 600, 0], ['world', 'key', 600, 1000, 1]] },
        { startMs: 1200, endMs: 1900, words: [['again', 'normal', 1200, 1600, 0]] },
      ],
      { video: { path: src, width: 320, height: 568, fps: 30, durationMs: 2000, hasAudio: true }, family: 'Helvetica' },
    );

  const probe = (file: string) =>
    JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height:format=duration', '-of', 'json', file], {
        encoding: 'utf8',
      }),
    ) as { streams: { codec_type: string; codec_name: string; pix_fmt?: string; width?: number }[]; format: { duration: string } };

  it('burns captions into H.264 yuv420p and keeps the audio', async () => {
    const out = join(dir, 'burn.mp4');
    const progress: number[] = [];
    let stats: RenderStats | undefined;
    await renderVideo(timeline(), { output: out, mode: 'burn', onProgress: (p) => progress.push(p), onStats: (s) => (stats = s) });
    const p = probe(out);
    const v = p.streams.find((s) => s.codec_type === 'video');
    expect(v?.codec_name).toBe('h264');
    expect(v?.pix_fmt).toBe('yuv420p');
    expect(p.streams.find((s) => s.codec_type === 'audio')?.codec_name).toBe('aac');
    expect(Number(p.format.duration)).toBeGreaterThan(1.9);
    expect(progress.at(-1)).toBe(1);
    expect(progress.every((x, i) => i === 0 || x >= progress[i - 1]!)).toBe(true);
    expect(stats?.frames).toBe(60);
    expect(stats!.emptyFrames).toBeGreaterThan(0); // before 200 ms and after 1900 ms
    expect(stats!.reusedFrames).toBe(0); // a still caption can cover a moving subject
  });

  it('meters a real source and renders the chosen take in burn, WAV and overlay modes', async () => {
    const t = timeline();
    t.style.sfx = true;
    t.style.soundTake = 2;
    const meter = await measureSource('ffmpeg', src);
    expect(meter.voiceDb).toBeGreaterThan(2);
    expect(meter.momentary.length).toBeGreaterThanOrEqual(19);
    const wav = join(dir, 'listen.wav');
    expect((await auditionSound(t, wav)).length).toBeGreaterThan(0);
    expect(Number(probe(wav).format.duration)).toBeCloseTo(2, 2);
    const burn = join(dir, 'sound.mp4');
    await renderVideo(t, { output: burn, mode: 'burn' });
    expect(probe(burn).streams.find((s) => s.codec_type === 'audio')?.codec_name).toBe('aac');
    // Direct a single short tick so the last 200 ms are known to be empty.
    // Automatic hooks can still have a reverb tail here.
    t.groups[0]!.words[1]!.sound = 'text';
    t.style.sfxText = false;
    await renderVideo(t, { output: join(dir, 'sound.mov'), mode: 'overlay' });
    const stem = join(dir, 'sound.sound.wav');
    expect(Number(probe(stem).format.duration)).toBeCloseTo(2, 2);
    const tail = (path: string) => execFileSync('ffmpeg', ['-v', 'error', '-ss', '1.8', '-i', path, '-f', 's16le', '-']);
    const tick = execFileSync('ffmpeg', ['-v', 'error', '-ss', '0.45', '-i', stem, '-t', '0.4', '-f', 's16le', '-']);
    expect(tick.some((v) => v !== 0)).toBe(true);
    expect(tail(stem).some((v) => v !== 0)).toBe(false);
    expect(tail(wav).some((v) => v !== 0)).toBe(true);
  }, 15000);

  it('preserves variable-rate phone footage frame timestamps without dropping or duplicating frames', async () => {
    const variable = join(dir, 'variable.mp4');
    const out = join(dir, 'variable-burn.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=160x284:r=30:d=2',
      '-vf', "select='not(eq(mod(n,4),1))'", '-fps_mode', 'vfr', '-enc_time_base', 'filter', '-c:v', 'libx264', variable]);
    const timestamps = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file], { encoding: 'utf8' })).frames
      .map((f: { best_effort_timestamp_time: string }) => Number(f.best_effort_timestamp_time));
    const video = { path: variable, width: 160, height: 284, fps: 22.5, durationMs: 2000, hasAudio: false };
    const tl = buildTimeline([{ startMs: 0, endMs: 2000, words: [['hello', 'normal', 0, 1000, 0]] }], { video });
    await renderVideo(tl, { output: out, mode: 'burn' });
    const expected = timestamps(variable);
    const actual = timestamps(out);
    expect(actual).toHaveLength(expected.length);
    actual.forEach((t: number, i: number) => expect(t).toBeCloseTo(expected[i], 3));
  });

  it('writes a ProRes 4444 overlay with alpha, trimmed', async () => {
    const out = join(dir, 'overlay.mov');
    await renderVideo(timeline(), { output: out, mode: 'overlay', fromMs: 500, toMs: 1500 });
    const p = probe(out);
    const v = p.streams[0]!;
    expect(v.codec_name).toBe('prores');
    expect(v.pix_fmt).toMatch(/^yuva444p1[02]le$/);
    expect(Number(p.format.duration)).toBeCloseTo(1, 1);
  });

  it('depth: behind words are cut out of the overlay alpha by the matte; no frame reuse while cut', async () => {
    const base = timeline();
    const tl = { ...base, groups: base.groups.map((g) => ({ ...g, words: g.words.map((w) => ({ ...w, depth: 'behind' as const })) })) };
    const g = tl.groups[0]!;
    const w = g.words[1]!; // "world"
    const edgeX = Math.round(w.x + w.width / 2);
    // Person = everything left of edgeX, at ¼ resolution (80×142), 1 px ramp.
    const mw = 80;
    const mh = 142;
    const buf = new Uint8Array(mw * mh);
    for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) buf[y * mw + x] = Math.round(255 * Math.min(1, Math.max(0, (edgeX * mw) / 320 - x)));
    const mattes: MatteSource = { width: mw, height: mh, at: () => buf, close() {} };
    const out = join(dir, 'depth.mov');
    let stats: RenderStats | undefined;
    let plan: DepthPlan | undefined;
    await renderVideo(tl, { output: out, mode: 'overlay', fromMs: 900, toMs: 1100, mattes, onStats: (s) => (stats = s), onDepthPlan: (p) => (plan = p) });
    expect(plan?.words[`${g.id}:${w.index}`]?.decision).toBe('behind');
    // A stale draft with both global and per-group depth disabled must still mask every word.
    const forced = { ...base, style: { ...base.style, depth: 'off' as const },
      groups: base.groups.map(g => ({ ...g, style: { ...g.style, depth: 'off' as const } })) };
    await renderVideo(forced, { output: out, mode: 'overlay', fromMs: 900, toMs: 1100, mattes, onStats: (s) => (stats = s), onDepthPlan: (p) => (plan = p) });
    expect(plan?.words[`${g.id}:${w.index}`]?.decision).toBe('behind');
    expect(stats!.reusedFrames).toBe(0);
    const rgba = execFileSync('ffmpeg', ['-v', 'error', '-ss', '0.1', '-i', out, '-frames:v', '1', '-vf', 'format=rgba', '-f', 'rawvideo', '-']);
    const ref = createCanvas(320, 568);
    drawFrame(ref.getContext('2d'), tl, 1000);
    const d = ref.getContext('2d').getImageData(0, 0, 320, 568).data;
    const y = Math.round(w.y - w.ascent * 0.35);
    let left = 0;
    let right = 0;
    for (let x = Math.ceil(w.x); x < w.x + w.width; x++) {
      const i = (y * 320 + x) * 4 + 3;
      if (d[i]! < 230) continue;
      if (x < edgeX - 6) {
        left++;
        expect(rgba[i]!).toBeLessThan(10);
      } else if (x > edgeX + 6) {
        right++;
        expect(rgba[i]!).toBeGreaterThan(200);
      }
    }
    expect(left).toBeGreaterThan(2);
    expect(right).toBeGreaterThan(2);
  });

  it('depth: opens timeline.mattes with vision openMattes (and closes it), or fails loudly', async () => {
    const base = timeline();
    const tl = { ...base, groups: base.groups.map((g) => ({ ...g, words: g.words.map((w) => ({ ...w, depth: 'behind' as const })) })) };
    const ref = { path: join(dir, 'x.mattes'), width: 80, height: 142, fps: 15, spans: [{ fromMs: 0, toMs: 2000 }] };
    const close = vi.fn();
    const at = vi.fn(() => new Uint8Array(80 * 142));
    const open = vi.fn(() => ({ width: 80, height: 142, at, close }));
    vision.openMattes = open;
    let plan: DepthPlan | undefined;
    await renderVideo({ ...tl, mattes: ref }, { output: join(dir, 'm.mp4'), mode: 'burn', toMs: 600, onDepthPlan: (p) => (plan = p) });
    expect(open).toHaveBeenCalledWith(ref);
    expect(at).toHaveBeenCalled();
    expect(Object.values(plan!.words).every((d) => d.decision === 'behind')).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    // Passed-in sources are the caller's: not closed.
    const mine = { width: 80, height: 142, at, close: vi.fn() };
    await renderVideo({ ...tl, mattes: ref }, { output: join(dir, 'm.mp4'), mode: 'burn', toMs: 300, mattes: mine });
    expect(mine.close).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    // No reader: a clear error, not a silent all-front render.
    vision.openMattes = undefined;
    await expect(renderVideo({ ...tl, mattes: ref }, { output: join(dir, 'm.mp4'), mode: 'burn', toMs: 300 })).rejects.toThrow(/person mattes.*openMattes is missing/);
    vision.openMattes = null;
  });

  it('writes a VP9 alpha .webm overlay', async () => {
    const out = join(dir, 'overlay.webm');
    await renderVideo(timeline(), { output: out, mode: 'overlay', toMs: 600 });
    expect(probe(out).streams[0]?.codec_name).toBe('vp9');
  });

  // renderVideo pipes straight RGBA (getImageData): [255,128,0,128] is orange at 50 %. Runs the
  // exact argument lists renderVideo uses, with one solid raw frame on stdin.
  const solid = Buffer.from(Array.from({ length: 64 * 64 }, () => [255, 128, 0, 128]).flat());
  const runArgs = (args: string[]) => {
    const r = spawnSync('ffmpeg', args, { input: Buffer.concat([solid, solid, solid]) });
    if (r.status !== 0) throw new Error(String(r.stderr));
  };
  const pixel = (file: string, fmt: 'rgba' | 'rgb24') =>
    [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `format=${fmt},crop=1:1:32:32`, '-f', 'rawvideo', '-'])];
  const solidTl = (path: string) =>
    buildTimeline([], { video: { path, width: 64, height: 64, fps: 30, durationMs: 100, hasAudio: false } });

  it.skipIf(process.platform !== 'darwin')('hardware ProRes is used only where its colours and alpha are right', async () => {
    // The probe's contract: when it says yes for a size, a straight 50 % orange survives at that size.
    let checked = 0;
    for (const [w, h] of [[64, 64], [1280, 720]] as const) {
      if (!(await hasHardwareProRes('ffmpeg', w, h))) continue;
      checked++;
      const frame = Buffer.from(Array.from({ length: w * h }, () => [255, 128, 0, 128]).flat());
      const out = join(dir, `alpha-hw-${w}.mov`);
      const tl = buildTimeline([], { video: { path: src, width: w, height: h, fps: 30, durationMs: 100, hasAudio: false } });
      const r = spawnSync('ffmpeg', ffmpegArgs(tl, { output: out, mode: 'overlay', crf: 18, preset: 'medium', fromMs: 0, durMs: 100, audio: 'none', matrix: 'bt709', proresHw: true }), {
        input: Buffer.concat([frame, frame, frame]),
      });
      if (r.status !== 0) throw new Error(String(r.stderr));
      const [rr, g, b, a] = pixel(out, 'rgba');
      expect(Math.abs(rr! - 255)).toBeLessThanOrEqual(3);
      expect(Math.abs(g! - 128)).toBeLessThanOrEqual(3);
      expect(b!).toBeLessThanOrEqual(3);
      expect(Math.abs(a! - 128)).toBeLessThanOrEqual(2);
    }
    if (checked === 0) return; // no hardware ProRes in this ffmpeg: prores_ks everywhere
    // renderVideo picks it for HD overlays, and "software" opts out.
    const hd = buildTimeline([{ startMs: 0, endMs: 300, words: [['hello', 'normal', 0, 200, 0]] }], {
      video: { path: src, width: 1280, height: 720, fps: 30, durationMs: 300, hasAudio: false },
      family: 'Helvetica',
    });
    let stats: RenderStats | undefined;
    await renderVideo(hd, { output: join(dir, 'hw.mov'), mode: 'overlay', onStats: (s) => (stats = s) });
    expect(stats?.encoder).toBe('prores_videotoolbox');
    await renderVideo(hd, { output: join(dir, 'sw.mov'), mode: 'overlay', encoder: 'software', onStats: (s) => (stats = s) });
    expect(stats?.encoder).toBe('prores_ks');
    // Below 720 px of height the system encoder uses the SD matrix: the probe keeps prores_ks.
    await renderVideo(timeline(), { output: join(dir, 'small.mov'), mode: 'overlay', toMs: 300, onStats: (s) => (stats = s) });
    expect(stats?.encoder).toBe('prores_ks');
  });

  it('overlay output carries straight alpha (no dark fringes in editors)', () => {
    const out = join(dir, 'alpha.mov');
    runArgs(ffmpegArgs(solidTl(src), { output: out, mode: 'overlay', crf: 18, preset: 'medium', fromMs: 0, durMs: 100, audio: 'none', matrix: 'bt709' }));
    const [r, g, b, a] = pixel(out, 'rgba');
    expect(Math.abs(r! - 255)).toBeLessThanOrEqual(3);
    expect(Math.abs(g! - 128)).toBeLessThanOrEqual(3);
    expect(b!).toBeLessThanOrEqual(3);
    expect(Math.abs(a! - 128)).toBeLessThanOrEqual(2);
  });

  it('burn composites straight pixels correctly (50 % orange over black)', () => {
    const black = join(dir, 'black.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=64x64:r=30:d=0.2', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', black]);
    const out = join(dir, 'alpha-burn.mp4');
    runArgs(ffmpegArgs(solidTl(black), { output: out, mode: 'burn', crf: 0, preset: 'ultrafast', fromMs: 0, durMs: 100, audio: 'none', matrix: 'bt709' }));
    const [r, g, b] = pixel(out, 'rgb24');
    expect(Math.abs(r! - 128)).toBeLessThanOrEqual(4);
    expect(Math.abs(g! - 64)).toBeLessThanOrEqual(4);
    expect(b!).toBeLessThanOrEqual(4);
  });

  // The encoder pipes only the caption rectangle: it must land at its place, and every pixel
  // outside it must be the untouched source (burn) or transparent (overlay).
  const box = { x: 16, y: 16, w: 32, h: 32 };
  const solidBox = Buffer.from(Array.from({ length: box.w * box.h }, () => [255, 128, 0, 128]).flat());
  const runBox = (args: string[]) => {
    const r = spawnSync('ffmpeg', args, { input: Buffer.concat([solidBox, solidBox, solidBox]) });
    if (r.status !== 0) throw new Error(String(r.stderr));
  };
  const pixelAt = (file: string, fmt: 'rgba' | 'rgb24', x: number, y: number) =>
    [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `format=${fmt},crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-'])];

  it('burn with a caption rectangle: whole-frame look inside (±1), source bytes outside', () => {
    const tagged = join(dir, 'bt709.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=30:d=0.2', '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-c:v', 'libx264', '-crf', '0', tagged]);
    const run = (out: string, input: Buffer, b?: typeof box) => {
      const r = spawnSync('ffmpeg', ffmpegArgs(solidTl(tagged), { output: out, mode: 'burn', crf: 0, preset: 'ultrafast', fromMs: 0, durMs: 100, audio: 'none', matrix: 'bt709', box: b }), {
        input: Buffer.concat([input, input, input]),
      });
      if (r.status !== 0) throw new Error(String(r.stderr));
    };
    const full = Buffer.alloc(64 * 64 * 4); // the same caption as a whole transparent frame
    for (let y = 0; y < box.h; y++) solidBox.copy(full, ((box.y + y) * 64 + box.x) * 4, y * box.w * 4, (y + 1) * box.w * 4);
    run(join(dir, 'box-burn.mp4'), solidBox, box);
    run(join(dir, 'full-burn.mp4'), full);
    const luma = (f: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    const [viaBox, viaFull, source] = [luma(join(dir, 'box-burn.mp4')), luma(join(dir, 'full-burn.mp4')), luma(tagged)];
    let inside = 0;
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++) {
        const i = y * 64 + x;
        if (x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h) {
          expect(Math.abs(viaBox[i]! - viaFull[i]!)).toBeLessThanOrEqual(1); // swscale rounding on a narrower row
          if (viaBox[i] !== source[i]) inside++;
        } else expect(viaBox[i]).toBe(source[i]); // the whole-frame path moved these by up to 7 levels
      }
    expect(inside).toBeGreaterThan(900); // the caption is there
  });

  it('overlay with a caption rectangle: padded back to the full frame, transparent outside', () => {
    const out = join(dir, 'box-alpha.mov');
    runBox(ffmpegArgs(solidTl(src), { output: out, mode: 'overlay', crf: 18, preset: 'medium', fromMs: 0, durMs: 100, audio: 'none', matrix: 'bt709', box }));
    expect(probe(out).streams[0]?.width).toBe(64);
    const [r, g, , a] = pixelAt(out, 'rgba', 32, 32);
    expect(Math.abs(r! - 255)).toBeLessThanOrEqual(3);
    expect(Math.abs(g! - 128)).toBeLessThanOrEqual(3);
    expect(Math.abs(a! - 128)).toBeLessThanOrEqual(2);
    expect(pixelAt(out, 'rgba', 4, 4)[3]).toBe(0);
    expect(pixelAt(out, 'rgba', 60, 60)[3]).toBe(0);
  });

  it('untagged HD source: colours kept (read as the BT.709 it is tagged with, not as 601)', async () => {
    const hd = join(dir, 'untagged-hd.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=0.5', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '0', hd]);
    const space = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=color_space', '-of', 'csv=p=0', hd], { encoding: 'utf8' }).trim();
    expect(['', 'unknown']).toContain(space);
    const tl = buildTimeline([{ startMs: 0, endMs: 500, words: [['hello', 'normal', 0, 400, 0]] }], {
      video: { path: hd, width: 1280, height: 720, fps: 30, durationMs: 500, hasAudio: false },
      family: 'Helvetica',
    });
    const out = join(dir, 'untagged-out.mp4');
    await renderVideo(tl, { output: out, mode: 'burn', crf: 0, preset: 'ultrafast' });
    const b = captionBounds(tl)!;
    // The raw Y plane (no -pix_fmt conversion: that would treat the tagged and untagged files differently).
    const luma = (f: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-frames:v', '1', '-c:v', 'rawvideo', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
    const [o, s0] = [luma(out), luma(hd)];
    let outside = 0;
    let moved = 0;
    for (let y = 0; y < 720; y += 3)
      for (let x = 0; x < 1280; x += 3) {
        if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) continue;
        outside++;
        if (o[y * 1280 + x] !== s0[y * 1280 + x]) moved++;
      }
    expect(outside).toBeGreaterThan(10000);
    expect(moved).toBe(0); // a 601/709 mix-up moves most of them by 1–7 levels
  });

  it('draw workers produce the same frames as the main thread, in order', async () => {
    const frames = async (drawThreads: number) => {
      const out = join(dir, `threads-${drawThreads}.mp4`);
      let stats: RenderStats | undefined;
      await renderVideo(timeline(), { output: out, mode: 'burn', crf: 0, preset: 'ultrafast', drawThreads, onStats: (s) => (stats = s) });
      expect(stats?.drawThreads).toBe(drawThreads); // really ran on workers (no silent fallback)
      return execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 1 << 28 });
    };
    const [main, pooled] = [await frames(0), await frames(3)];
    expect(main.length).toBeGreaterThan(0);
    expect(pooled.equals(main)).toBe(true);
  }, 60000);

  it('dim words over a bright source: readability floor planned, same frames on workers, off = as before', async () => {
    const bright = join(dir, 'bright.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xe0e0e0:size=320x568:rate=30:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', bright]);
    const tl = () => {
      const t = timeline();
      return {
        ...t,
        video: { ...t.video, path: bright, hasAudio: false },
        style: { ...t.style, animation: 'float' as const, upcoming: 'ghost' as const, shadow: { enabled: true, color: '#000000', blur: 18, opacity: 0.35 } },
      };
    };
    const frames = async (drawThreads: number, ghostFloor = true) => {
      const out = join(dir, `ghost-${drawThreads}-${ghostFloor}.mp4`);
      let plan: GhostPlan | undefined;
      await renderVideo(tl(), { output: out, mode: 'burn', crf: 0, preset: 'ultrafast', drawThreads, ghostFloor, onGhostPlan: (p) => (plan = p) });
      return { px: execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 1 << 28 }), plan };
    };
    const main = await frames(0);
    const pooled = await frames(2);
    const off = await frames(0, false);
    expect(Object.values(main.plan!.groups).some((g) => Object.values(g.words).some((w) => w.halo > 0 || w.opacity > 0.35))).toBe(true);
    expect(off.plan).toBeUndefined();
    expect(pooled.px.equals(main.px)).toBe(true);
    expect(off.px.equals(main.px)).toBe(false);
  }, 60000);

  it('abort stops drawing and kills ffmpeg', async () => {
    const ac = new AbortController();
    const t0 = performance.now();
    const run = renderVideo(timeline(), { output: join(dir, 'abort.mp4'), mode: 'burn', signal: ac.signal, onProgress: (p) => p > 0.2 && ac.abort() });
    await expect(run).rejects.toThrow(/aborted/);
    expect(performance.now() - t0).toBeLessThan(10000);
  });

  it('abort with draw workers: rejects promptly, ffmpeg and workers gone', async () => {
    const ac = new AbortController();
    const t0 = performance.now();
    const before = process.getActiveResourcesInfo().filter((r) => r === 'MessagePort' || r === 'Worker').length;
    const run = renderVideo(timeline(), {
      output: join(dir, 'abort-pool.mp4'),
      mode: 'burn',
      drawThreads: 3,
      signal: ac.signal,
      onProgress: (p) => p > 0.2 && ac.abort(),
    });
    await expect(run).rejects.toThrow(/aborted/);
    expect(performance.now() - t0).toBeLessThan(10000);
    await new Promise((r) => setTimeout(r, 300));
    const after = process.getActiveResourcesInfo().filter((r) => r === 'MessagePort' || r === 'Worker').length;
    expect(after).toBeLessThanOrEqual(before); // no worker left holding the process open
  }, 20000);

  it('surfaces ffmpeg errors with its stderr', async () => {
    const tl = timeline();
    tl.video.path = join(dir, 'does-not-exist.mp4');
    const empty = { width: 1, height: 1, at: () => new Uint8Array(1), close() {} };
    await expect(renderVideo(tl, { output: join(dir, 'x.mp4'), mode: 'burn', mattes: empty })).rejects.toThrow(/ffmpeg exited with code/);
  });

  it('rejects unsupported overlay containers and empty ranges', async () => {
    await expect(renderVideo(timeline(), { output: join(dir, 'x.mp4'), mode: 'overlay' })).rejects.toThrow(/\.mov.*\.webm/);
    await expect(renderVideo(timeline(), { output: join(dir, 'x.mp4'), mode: 'burn', fromMs: 1500, toMs: 1000 })).rejects.toThrow(/Empty render range/);
  });
});

describe('ffmpegArgs', () => {
  const tl = buildTimeline([], { video: { path: '/v.mp4', width: 720, height: 1280, fps: 29.97, durationMs: 1000, hasAudio: true } });
  it('burn: seeks the source, composites in RGB, H.264 CRF + faststart, maps audio', () => {
    const a = ffmpegArgs(tl, { output: 'o.mp4', mode: 'burn', crf: 18, preset: 'medium', fromMs: 2000, durMs: 1000, audio: 'aac', matrix: 'bt709' });
    const s = a.join(' ');
    expect(s).toContain('-ss 2.000 -i /v.mp4');
    expect(s).toContain('-framerate 30000/1001 -i pipe:0');
    expect(s).toContain('overlay=0:0:format=gbrp');
    expect(s).toContain('-crf 18');
    expect(s).toContain('+faststart');
    expect(s).toContain('-c:a aac');
    expect(s).toContain('-fps_mode vfr -enc_time_base filter');
  });
  it('overlay: ProRes 4444 for .mov, VP9 alpha for .webm, straight alpha', () => {
    const mov = ffmpegArgs(tl, { output: 'o.mov', mode: 'overlay', crf: 18, preset: 'medium', fromMs: 0, durMs: 1000, audio: 'none', matrix: 'bt709' }).join(' ');
    expect(mov).toContain('prores_ks -profile:v 4 -pix_fmt yuva444p10le');
    expect(mov).toContain('alpha_mode=straight');
    expect(mov).not.toContain('unpremultiply'); // frames arrive straight (getImageData)
    const hw = ffmpegArgs(tl, { output: 'o.mov', mode: 'overlay', crf: 18, preset: 'medium', fromMs: 0, durMs: 1000, audio: 'none', matrix: 'bt709', proresHw: true }).join(' ');
    expect(hw).toContain('prores_videotoolbox -profile:v 4444 -pix_fmt bgra');
    const webm = ffmpegArgs(tl, { output: 'o.webm', mode: 'overlay', crf: 18, preset: 'medium', fromMs: 0, durMs: 1000, audio: 'none', matrix: 'bt709' }).join(' ');
    expect(webm).toContain('libvpx-vp9 -pix_fmt yuva420p');
  });
});
