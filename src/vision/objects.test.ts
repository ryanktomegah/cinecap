import { describe, expect, it } from 'vitest';
import { COCO_LABELS, decodeNanodet, nanodetInput, NANODET_INPUT, NANODET_REG_MAX, NANODET_STRIDES, nms, obstaclesOf, trackObjects, type Detection } from './objects.js';

const NC = COCO_LABELS.length;
const BINS = NANODET_REG_MAX + 1;
/** Empty heads for all strides. */
function heads() {
  const cls = NANODET_STRIDES.map((s) => new Float32Array((NANODET_INPUT / s) ** 2 * NC));
  const reg = NANODET_STRIDES.map((s) => new Float32Array((NANODET_INPUT / s) ** 2 * 4 * BINS));
  return { cls, reg };
}
/** One-hot (peaked) distribution: every side at `bin`. */
function setCell(h: ReturnType<typeof heads>, level: number, cx: number, cy: number, label: string, p: number, bins: number[]) {
  const n = NANODET_INPUT / NANODET_STRIDES[level]!;
  const cell = cy * n + cx;
  h.cls[level]![cell * NC + COCO_LABELS.indexOf(label as (typeof COCO_LABELS)[number])] = p;
  bins.forEach((b, side) => {
    for (let j = 0; j < BINS; j++) h.reg[level]![cell * 4 * BINS + side * BINS + j] = j === b ? 20 : 0;
  });
}
const det = (label: string, x: number, y: number, w: number, h: number, score = 0.6): Detection => ({ label, cls: COCO_LABELS.indexOf(label as never), x, y, w, h, score });

describe('decodeNanodet', () => {
  it('decodes class, score and the distance distribution × stride around the cell centre', () => {
    const h = heads();
    // Stride 8, cell (10, 5): centre (83.5, 43.5); sides l,t,r,b at bins 2,1,3,4 → 16, 8, 24, 32 px.
    setCell(h, 0, 10, 5, 'cell phone', 0.9, [2, 1, 3, 4]);
    const out = decodeNanodet(h.cls, h.reg, NC, 0.3);
    expect(out).toHaveLength(1);
    const d = out[0]!;
    expect(d.label).toBe('cell phone');
    expect(d.score).toBeCloseTo(0.9);
    expect(d.x).toBeCloseTo(83.5 - 16, 3);
    expect(d.y).toBeCloseTo(43.5 - 8, 3);
    expect(d.w).toBeCloseTo(16 + 24, 3);
    expect(d.h).toBeCloseTo(8 + 32, 3);
  });
  it('uses the expectation of the softmax, scales by stride and clips to the input', () => {
    const h = heads();
    // Stride 32, cell (0, 0): centre (15.5, 15.5); left side split between bins 2 and 4 → 3 × 32.
    setCell(h, 2, 0, 0, 'bottle', 0.7, [0, 0, 1, 1]);
    const o = 0 * 4 * BINS;
    for (let j = 0; j < BINS; j++) h.reg[2]![o + j] = j === 2 || j === 4 ? 20 : 0;
    const d = decodeNanodet(h.cls, h.reg, NC, 0.3)[0]!;
    expect(d.x).toBe(0); // 15.5 - 96 clipped
    expect(d.x + d.w).toBeCloseTo(15.5 + 32, 3);
  });
  it('drops cells under the threshold', () => {
    const h = heads();
    setCell(h, 1, 3, 3, 'cup', 0.2, [1, 1, 1, 1]);
    expect(decodeNanodet(h.cls, h.reg, NC, 0.3)).toHaveLength(0);
  });
});

describe('nms and input', () => {
  it('keeps the best of overlapping boxes, class-agnostic', () => {
    const kept = nms([det('cup', 0, 0, 10, 10, 0.5), det('bottle', 1, 1, 10, 10, 0.8), det('cup', 50, 50, 10, 10, 0.4)], 0.6);
    expect(kept.map((k) => k.label)).toEqual(['bottle', 'cup']);
  });
  it('letterboxes into normalised BGR with the padding at 0', () => {
    const rgb = new Uint8Array(4 * 2 * 3).fill(0);
    for (let i = 0; i < 8; i++) rgb.set([123.675, 116.28, 103.53].map(Math.round), i * 3); // ≈ the mean
    const { tensor, scale } = nanodetInput(rgb, 4, 2);
    expect(scale).toBeCloseTo(NANODET_INPUT / 4);
    expect(Math.abs(tensor[0]!)).toBeLessThan(0.02); // a mean-coloured pixel ≈ 0
    expect(tensor[(NANODET_INPUT - 1) * NANODET_INPUT]).toBe(0); // bottom padding
  });
});

describe('obstaclesOf', () => {
  it('drops people, room furniture and seats; keeps props', () => {
    const out = obstaclesOf([det('person', 0, 0, 0.3, 0.8), det('couch', 0, 0.6, 0.4, 0.3), det('chair', 0.8, 0.7, 0.2, 0.3), det('chair', 0.5, 0.5, 0.05, 0.1), det('cell phone', 0.7, 0.4, 0.2, 0.5)]);
    expect(out.map((d) => d.label)).toEqual(['chair', 'cell phone']);
  });
  it('a bookshelf (3+ books) is the room; a single book is a prop', () => {
    const shelf = [0, 0.05, 0.1].map((x) => det('book', x, 0.1, 0.03, 0.2));
    expect(obstaclesOf(shelf)).toHaveLength(0);
    expect(obstaclesOf([det('book', 0.5, 0.5, 0.1, 0.1)])).toHaveLength(1);
  });
});

describe('trackObjects', () => {
  it('unions an object over its shot, needs presence and a peak score, and splits at cuts', () => {
    const samples = [0, 1000, 2000, 3000].map((t) => ({
      tMs: t,
      objects: [det('cell phone', 0.7 + t / 1e5, 0.4, 0.2, 0.5, t === 1000 ? 0.52 : 0.33), ...(t === 2000 ? [det('cup', 0.1, 0.1, 0.05, 0.1, 0.9)] : [])],
    }));
    const out = trackObjects(samples, [], 4000);
    expect(out).toHaveLength(1); // the cup is a one-off (1 of 4 keyframes)
    const p = out[0]!;
    expect(p.label).toBe('cell phone');
    expect(p.x).toBeCloseTo(0.7, 4);
    expect(p.x + p.w).toBeCloseTo(0.93, 4); // union of the drifting boxes
    expect([p.fromMs, p.toMs]).toEqual([0, 4000]);
    // Never above 0.4: a persistent background guess.
    const weak = samples.map((s) => ({ tMs: s.tMs, objects: [det('tv', 0.75, 0.23, 0.1, 0.16, 0.38)] }));
    expect(trackObjects(weak, [], 4000)).toHaveLength(0);
    // A cut makes two shots, each with its own region.
    expect(trackObjects(samples.map((s) => ({ tMs: s.tMs, objects: [det('bottle', 0.5, 0.1, 0.03, 0.1, 0.5)] })), [2000], 4000).map((o) => [o.fromMs, o.toMs])).toEqual([[0, 2000], [2000, 4000]]);
  });
});
