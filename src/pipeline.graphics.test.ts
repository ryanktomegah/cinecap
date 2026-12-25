import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { captionVideo } from './pipeline.js';

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

it.skipIf(!ffmpeg)('places a mixed look above an unlabelled chart and honours avoidance opt-outs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cinecap-chart-'));
  const input = join(dir, 'slide.mp4'), transcript = join(dir, 'speech.json');
  vi.stubEnv('CINECAP_CACHE_DIR', dir);
  try {
    const bars = [24, 88, 152, 216, 280].map(x => `drawbox=x=${x}:y=96:w=24:h=88:color=blue:t=fill`);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=320x192:r=25:d=1.2',
      '-vf', bars.join(','), '-c:v', 'libx264', input]);
    writeFileSync(transcript, JSON.stringify({ language: 'en', source: 'whisper.cpp',
      words: [{ text: 'Growth', startMs: 100, endMs: 1050, confidence: 1 }] }));
    const job = { input, transcript, mix: [{ preset: 'film', fromMs: 0, toMs: 1200 }] };
    const { timeline } = await captionVideo(job);
    const g = timeline.groups[0]!;
    expect(g.surface).toBe('light');
    expect(g.bbox.y + g.bbox.h).toBeLessThan(96);
    expect(g.words[0]!.text.toLowerCase()).toBe('growth');
    expect(g.words[0]!.depth).toBe('behind');
    const off = await captionVideo({ ...job, avoid: { text: false, objects: false, salient: false } });
    expect(off.scene.graphics).toBeUndefined();
    expect(off.timeline.groups[0]!.surface).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
