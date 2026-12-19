import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeYunet, defaultModelPath, FaceDetector, iou, letterboxBgr, nms, YUNET_INPUT, YUNET_STRIDES } from './yunet.js';
import { probeVideo } from './probe.js';
import { sampleFrames } from './frames.js';

function emptyOutputs(): Record<string, Float32Array> {
  const o: Record<string, Float32Array> = {};
  for (const s of YUNET_STRIDES) {
    const n = (YUNET_INPUT / s) ** 2;
    o[`cls_${s}`] = new Float32Array(n);
    o[`obj_${s}`] = new Float32Array(n);
    o[`bbox_${s}`] = new Float32Array(n * 4);
    o[`kps_${s}`] = new Float32Array(n * 10);
  }
  return o;
}

describe('decodeYunet', () => {
  it('decodes a planted detection at a known stride/row/col', () => {
    const o = emptyOutputs();
    const s = 16;
    const cols = YUNET_INPUT / s;
    const r = 10;
    const c = 7;
    const idx = r * cols + c;
    o[`cls_${s}`]![idx] = 0.9;
    o[`obj_${s}`]![idx] = 0.9;
    o[`bbox_${s}`]!.set([0.5, 0.25, Math.log(4), Math.log(5)], idx * 4); // w = 4·16, h = 5·16
    o[`kps_${s}`]!.set([0.1, 0.2, 0, 0, 0, 0, 0, 0, 0, 0], idx * 10);
    const dets = decodeYunet(o, 0.6);
    expect(dets).toHaveLength(1);
    const d = dets[0]!;
    expect(d.score).toBeCloseTo(0.9, 5); // sqrt(0.9 × 0.9)
    expect(d.w).toBeCloseTo(64, 4);
    expect(d.h).toBeCloseTo(80, 4);
    expect(d.x + d.w / 2).toBeCloseTo((c + 0.5) * s, 4);
    expect(d.y + d.h / 2).toBeCloseTo((r + 0.25) * s, 4);
    expect(d.kps[0]![0]).toBeCloseTo((c + 0.1) * s, 4);
    expect(d.kps[0]![1]).toBeCloseTo((r + 0.2) * s, 4);
  });

  it('applies the score threshold to sqrt(cls·obj) with clamping', () => {
    const o = emptyOutputs();
    o.cls_8![0] = 1.4; // clamped to 1
    o.obj_8![0] = 0.25; // sqrt(1·0.25) = 0.5 < 0.6
    expect(decodeYunet(o, 0.6)).toHaveLength(0);
    expect(decodeYunet(o, 0.45)).toHaveLength(1);
  });
});

describe('nms', () => {
  it('keeps the best of overlapping boxes and disjoint ones', () => {
    const a = { x: 0, y: 0, w: 10, h: 10, score: 0.9 };
    const b = { x: 1, y: 1, w: 10, h: 10, score: 0.8 };
    const c = { x: 50, y: 50, w: 10, h: 10, score: 0.7 };
    expect(iou(a, b)).toBeGreaterThan(0.3);
    expect(nms([b, c, a], 0.3)).toEqual([a, c]);
  });
});

describe('letterboxBgr', () => {
  it('scales the long side to 640, swaps to BGR planes and pads with 0', () => {
    const w = 4;
    const h = 8;
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) rgb.set([200, 100, 50], i * 3);
    const { tensor, scale } = letterboxBgr(rgb, w, h);
    expect(scale).toBe(80);
    const plane = 640 * 640;
    expect(tensor[0]).toBeCloseTo(50); // B
    expect(tensor[plane]).toBeCloseTo(100); // G
    expect(tensor[2 * plane]).toBeCloseTo(200); // R
    expect(tensor[639]).toBe(0); // right padding (content is 320 wide)
  });
});

const PORTRAIT = 'test/fixtures/talk-portrait-25s.mp4';
describe.skipIf(!existsSync(PORTRAIT) || !existsSync(defaultModelPath()))('YuNet on the portrait fixture', () => {
  it('finds one face over the speaker in the lower-middle of the frame', async () => {
    const info = await probeVideo(PORTRAIT);
    const det = await FaceDetector.create();
    let checked = 0;
    for await (const f of sampleFrames(info, { intervalMs: 6000 })) {
      const faces = await det.detect(f.data, f.width, f.height);
      expect(faces).toHaveLength(1);
      const face = faces[0]!;
      expect(face.score).toBeGreaterThan(0.85);
      expect(face.x + face.w / 2).toBeGreaterThan(0.4);
      expect(face.x + face.w / 2).toBeLessThan(0.75);
      expect(face.y).toBeGreaterThan(0.4); // below the burned-in text at the top
      expect(face.h).toBeGreaterThan(0.18);
      checked++;
    }
    await det.dispose();
    expect(checked).toBeGreaterThanOrEqual(4);
  }, 60000);
});
