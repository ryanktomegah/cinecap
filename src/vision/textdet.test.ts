import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dbBoxes, defaultTextModelPath, mergeLines, TextDetector, textDetInput, trackTextRegions } from './textdet.js';
import { probeVideo } from './probe.js';
import { sampleFrames } from './frames.js';

describe('textDetInput', () => {
  it('pads to ×32, swaps to BGR and normalises with ImageNet mean/std', () => {
    const rgb = new Uint8Array([255, 0, 0]); // 1×1 red
    const { tensor, W, H } = textDetInput(rgb, 1, 1);
    expect([W, H]).toEqual([32, 32]);
    const plane = 32 * 32;
    expect(tensor[0]).toBeCloseTo((0 - 123.675) / 58.395, 4); // B
    expect(tensor[2 * plane]).toBeCloseTo((255 - 103.53) / 57.375, 4); // R
  });
});

describe('dbBoxes', () => {
  const W = 40;
  const H = 20;
  const map = (fill: (x: number, y: number) => number) => {
    const p = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p[y * W + x] = fill(x, y);
    return p;
  };

  it('finds a component, scores it and unclips it by area × 2 / perimeter', () => {
    const p = map((x, y) => (x >= 10 && x < 30 && y >= 8 && y < 12 ? 0.9 : 0));
    const b = dbBoxes(p, W, W, H);
    expect(b).toHaveLength(1);
    const d = (20 * 4 * 2) / (2 * 24);
    expect(b[0]!.x0).toBeCloseTo(10 - d, 5);
    expect(b[0]!.y0).toBeCloseTo(8 - d, 5);
    expect(b[0]!.x1).toBeCloseTo(30 + d, 5);
    expect(b[0]!.score).toBeCloseTo(0.9, 5);
  });

  it('drops weak and tiny components', () => {
    const weak = map((x, y) => (x >= 10 && x < 30 && y >= 8 && y < 12 ? 0.4 : 0));
    expect(dbBoxes(weak, W, W, H)).toHaveLength(0); // mean prob 0.4 < 0.5
    const tiny = map((x, y) => (x === 5 && y === 5 ? 1 : 0));
    expect(dbBoxes(tiny, W, W, H)).toHaveLength(0);
  });
});

describe('mergeLines', () => {
  it('joins stacked caption lines into one block but keeps distant text apart', () => {
    const lines = [
      { x: 0.1, y: 0.1, w: 0.7, h: 0.03, score: 0.99 },
      { x: 0.1, y: 0.135, w: 0.6, h: 0.03, score: 0.99 },
      { x: 0.1, y: 0.17, w: 0.2, h: 0.03, score: 0.99 },
      { x: 0.8, y: 0.8, w: 0.1, h: 0.02, score: 0.9 },
    ];
    const m = mergeLines(lines);
    expect(m).toHaveLength(2);
    const block = m.find((b) => b.y < 0.5)!;
    expect(block.y).toBeCloseTo(0.1, 5);
    expect(block.y + block.h).toBeCloseTo(0.2, 5);
  });
});

describe('trackTextRegions', () => {
  const cap = (y: number, w: number) => ({ x: 0.08, y, w, h: 0.12, score: 0.99 });

  it('links a burned caption whose text changes into one region with a time span', () => {
    const samples = [0, 500, 1000, 1500, 2000].map((t, i) => ({ tMs: t, blocks: [cap(0.12 + (i % 2) * 0.01, 0.7 + i * 0.02)] }));
    const r = trackTextRegions(samples, { intervalMs: 500 });
    expect(r).toHaveLength(1);
    expect(r[0]!.fromMs).toBe(0);
    expect(r[0]!.toMs).toBe(2250);
    expect(r[0]!.y).toBeCloseTo(0.12, 5);
    expect(r[0]!.y + r[0]!.h).toBeCloseTo(0.25, 5);
  });

  it('drops one-sample flickers and drifting (scene) text, bridges short gaps', () => {
    const flicker = [{ tMs: 0, blocks: [cap(0.5, 0.3)] }];
    expect(trackTextRegions(flicker, { intervalMs: 500 })).toHaveLength(0);
    const drifting = [0, 500, 1000, 1500].map((t, i) => ({ tMs: t, blocks: [{ x: 0.1 + i * 0.05, y: 0.3 + i * 0.05, w: 0.2, h: 0.1, score: 0.8 }] }));
    expect(trackTextRegions(drifting, { intervalMs: 500 })).toHaveLength(0);
    const gappy = [{ tMs: 0, blocks: [cap(0.1, 0.5)] }, { tMs: 500, blocks: [] }, { tMs: 1000, blocks: [] }, { tMs: 1500, blocks: [cap(0.1, 0.5)] }];
    expect(trackTextRegions(gappy, { intervalMs: 500 })).toHaveLength(1);
  });
});

const PORTRAIT = 'test/fixtures/talk-portrait-25s.mp4';
describe.skipIf(!existsSync(PORTRAIT) || !existsSync(defaultTextModelPath()))('PP-OCR on the portrait fixture', () => {
  it('finds the burned-in caption block at the top', async () => {
    const info = await probeVideo(PORTRAIT);
    const det = await TextDetector.create();
    let n = 0;
    for await (const f of sampleFrames(info, { intervalMs: 10000 })) {
      const top = (await det.detect(f.data, f.width, f.height)).filter((b) => b.y < 0.3);
      expect(top).toHaveLength(1);
      expect(top[0]!.y).toBeGreaterThan(0.08);
      expect(top[0]!.y + top[0]!.h).toBeLessThan(0.3);
      expect(top[0]!.w).toBeGreaterThan(0.5);
      n++;
    }
    await det.dispose();
    expect(n).toBeGreaterThanOrEqual(2);
  }, 60000);
});
