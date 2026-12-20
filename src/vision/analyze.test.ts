import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeScene, cacheKey, spreadIndices } from './analyze.js';
import { hexToOklab, toLch } from './color.js';
import { probeVideo } from './index.js';
import { sampleFrames } from './frames.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('spreadIndices', () => {
  it('spreads deterministically and skips the first/last 3 %', () => {
    const s = [...spreadIndices(100, 12)];
    expect(s).toHaveLength(12);
    expect(Math.min(...s)).toBe(3);
    expect(Math.max(...s)).toBe(96);
    expect([...spreadIndices(5, 12)]).toEqual([0, 1, 2, 3, 4]);
  });
});

describe.skipIf(!hasFfmpeg)('analyzeScene on a synthetic clip', () => {
  let dir = '';
  let clip = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinecap-vision-'));
    clip = join(dir, 'purple-gold.mp4');
    // 1.5 s purple, then 1.5 s gold, 320×240 @ 25 fps, with a silent audio track.
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x4a2370:s=320x240:r=25:d=1.5',
      '-f', 'lavfi', '-i', 'color=c=0xe0a030:s=320x240:r=25:d=1.5',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-map', '2:a', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip,
    ]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('probes size, fps, duration and audio', async () => {
    const v = await probeVideo(clip);
    expect(v).toMatchObject({ width: 320, height: 240, fps: 25, hasAudio: true });
    expect(Math.abs(v.durationMs - 3000)).toBeLessThan(100);
  });

  it('finds the cut, two dominant swatches, no faces; caches by content', async () => {
    const cacheDir = join(dir, 'cache');
    const progress: number[] = [];
    const a = await analyzeScene(clip, { cacheDir, onProgress: (p) => progress.push(p) });
    expect(a.cuts).toHaveLength(1);
    expect(Math.abs(a.cuts[0]! - 1500)).toBeLessThanOrEqual(80);
    expect(a.faces.length).toBeGreaterThanOrEqual(11);
    expect(a.faces.every((s) => s.faces.length === 0)).toBe(true);
    expect(a.faces[1]!.tMs).toBe(100);
    expect(a.palette.slice(0, 2).reduce((x, s) => x + s.weight, 0)).toBeGreaterThan(0.95);
    const hues = a.palette.slice(0, 2).map((s) => toLch(hexToOklab(s.hex)).h).sort((p, q) => p - q);
    expect(hues[0]).toBeGreaterThan(60); // gold
    expect(hues[0]).toBeLessThan(90);
    expect(hues[1]).toBeGreaterThan(290); // purple
    expect(toLch(hexToOklab(a.baseColor)).L).toBeGreaterThanOrEqual(0.93);
    expect(a.accentColor).not.toBeNull();
    expect(progress[progress.length - 1]).toBe(1);
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1]!)).toBe(true);

    expect(readdirSync(cacheDir).filter((f) => f.endsWith('.json'))).toHaveLength(1);
    const b = await analyzeScene(clip, { cacheDir });
    expect(b).toEqual(a);
    // Different options → different key.
    expect(await cacheKey(clip, { faceEveryMs: 250 })).not.toBe(await cacheKey(clip, { faceEveryMs: 500 }));
  }, 60000);

  it('never assigns a frame from after the cut to an earlier sample time', async () => {
    const video = await probeVideo(clip);
    // At 25 fps the 1.5 s first clip has 38 frames, so the gold shot begins at 1520 ms.
    const samples = new Map<number, Uint8Array>();
    for await (const frame of sampleFrames(video, { intervalMs: 100, maxSide: 64, causal: true })) {
      if (frame.tMs === 1500 || frame.tMs === 1600) samples.set(frame.tMs, frame.data);
    }
    expect(samples.get(1500)![2]).toBeGreaterThan(samples.get(1500)![0]!); // purple
    expect(samples.get(1600)![0]).toBeGreaterThan(samples.get(1600)![2]!); // gold
  });

  it('is deterministic across uncached runs', async () => {
    const a = await analyzeScene(clip, { noCache: true });
    const b = await analyzeScene(clip, { noCache: true });
    expect(b).toEqual(a);
  }, 60000);
});
