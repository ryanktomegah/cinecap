import { describe, expect, it } from 'vitest';
import { gridSize, meanSaliency, normalizeMap, poolMap, rescaleGrid, saliencyPerShot, salientBoxes } from './saliency.js';

describe('saliency grid', () => {
  it('sizes the grid to the frame (32 on the long side)', () => {
    expect(gridSize(1920, 1080)).toEqual({ cols: 32, rows: 18 });
    expect(gridSize(1080, 1920)).toEqual({ cols: 18, rows: 32 });
  });
  it('min-max normalises, a flat map stays 0', () => {
    expect([...normalizeMap(Float32Array.from([2, 4, 6]))]).toEqual([0, 0.5, 1]);
    expect([...normalizeMap(Float32Array.from([3, 3]))]).toEqual([0, 0]);
  });
  it('pools cell means and zeroes cells inside people', () => {
    const size = 8;
    const map = new Float32Array(size * size).fill(1);
    const g = poolMap(map, size, 4, 2, [{ x: 0, y: 0, w: 0.5, h: 1 }]);
    expect(g).toEqual([0, 0, 255, 255, 0, 0, 255, 255]);
  });
  it('rescales to the strongest non-person thing, or to nothing under the floor', () => {
    expect(rescaleGrid([0, 20, 40])).toEqual([0, 128, 255]);
    expect(rescaleGrid([0, 10, 20])).toEqual([0, 0, 0]); // max 20 < 0.1 × 255
  });
  it('averages keyframes per shot and finds blobs as boxes', () => {
    const a = { tMs: 100, cols: 4, rows: 2, data: [255, 255, 0, 0, 255, 255, 0, 0] };
    const b = { tMs: 900, cols: 4, rows: 2, data: [255, 0, 0, 0, 255, 0, 0, 0] };
    const c = { tMs: 1500, cols: 4, rows: 2, data: [0, 0, 0, 255, 0, 0, 0, 0] };
    const shots = saliencyPerShot([a, b, c], [1000], 2000);
    expect(shots.map((s) => [s.fromMs, s.toMs])).toEqual([[0, 1000], [1000, 2000]]);
    expect(shots[0]!.data).toEqual([255, 128, 0, 0, 255, 128, 0, 0]);
    expect(salientBoxes(shots[0]!)).toEqual([{ x: 0, y: 0, w: 0.5, h: 1 }]);
    expect(salientBoxes(shots[1]!)).toEqual([{ x: 0.75, y: 0, w: 0.25, h: 0.5 }]);
    expect(meanSaliency(shots[0]!, { x: 0, y: 0, w: 0.25, h: 1 })).toBeCloseTo(1);
  });
});
