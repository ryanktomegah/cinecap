/**
 * Where the picture is bright, per shot: light captions read poorly over a bright window or a
 * white wall, so placement prefers the darker parts of a shot (and dark captions the lighter ones).
 *
 * Each sampled frame is pooled into a coarse grid; a cell holds the p90 luma of its pixels (bright
 * stripes such as window mullions or book spines decide legibility, not the cell's average). Per
 * shot, each cell keeps the p75 over time, so a passing flash does not move a caption and a light
 * that stays on does.
 */
import type { Box, BrightnessMap } from '../core/types.js';

export interface BrightnessSample {
  tMs: number;
  cols: number;
  rows: number;
  /** p90 luma 0..255 per cell, row-major. */
  data: Uint8Array;
}

/** p90 luma (Rec. 709 weights on the encoded values, 0..255) per cell of a cols × rows grid. */
export function brightnessCells(rgb: Uint8Array, width: number, height: number, cols: number, rows: number): Uint8Array {
  const hist = new Uint32Array(cols * rows * 64); // 64 bins of 4 levels: plenty for a p90
  const count = new Uint32Array(cols * rows);
  const step = Math.max(1, Math.floor(Math.min(width, height) / 180)); // ~180 px on the short side
  for (let y = 0; y < height; y += step) {
    const r = Math.min(rows - 1, Math.floor((y * rows) / height));
    for (let x = 0; x < width; x += step) {
      const c = Math.min(cols - 1, Math.floor((x * cols) / width));
      const i = (y * width + x) * 3;
      const l = 0.2126 * rgb[i]! + 0.7152 * rgb[i + 1]! + 0.0722 * rgb[i + 2]!;
      const k = r * cols + c;
      hist[k * 64 + Math.min(63, l >> 2)]!++;
      count[k]!++;
    }
  }
  const out = new Uint8Array(cols * rows);
  for (let k = 0; k < out.length; k++) {
    const want = 0.9 * count[k]!;
    let acc = 0;
    let b = 0;
    for (; b < 64; b++) {
      acc += hist[k * 64 + b]!;
      if (acc >= want) break;
    }
    out[k] = Math.min(255, b * 4 + 2);
  }
  return out;
}

/** One map per shot: each cell's p75 over the shot's samples. */
export function brightnessPerShot(samples: BrightnessSample[], cuts: number[], durationMs: number): BrightnessMap[] {
  const bounds = [0, ...cuts.filter((c) => c > 0 && c < durationMs).sort((a, b) => a - b), durationMs];
  const out: BrightnessMap[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s0 = bounds[i]!;
    const s1 = bounds[i + 1]!;
    const inShot = samples.filter((s) => s.tMs >= s0 && s.tMs < s1);
    if (!inShot.length) continue;
    const { cols, rows } = inShot[0]!;
    const data: number[] = [];
    for (let k = 0; k < cols * rows; k++) {
      const v = inShot.map((s) => s.data[k] ?? 0).sort((a, b) => a - b);
      data.push(v[Math.floor(0.75 * (v.length - 1))]!);
    }
    out.push({ fromMs: s0, toMs: s1, cols, rows, data });
  }
  return out;
}

/** Mean brightness (0..1) of the map under a normalised box (cells weighted by overlap). */
export function meanBrightness(map: BrightnessMap, b: Box): number {
  let s = 0;
  let n = 0;
  const c0 = Math.max(0, Math.floor(b.x * map.cols));
  const c1 = Math.min(map.cols, Math.ceil((b.x + b.w) * map.cols));
  const r0 = Math.max(0, Math.floor(b.y * map.rows));
  const r1 = Math.min(map.rows, Math.ceil((b.y + b.h) * map.rows));
  for (let r = r0; r < r1; r++) {
    const oy = Math.min((r + 1) / map.rows, b.y + b.h) - Math.max(r / map.rows, b.y);
    for (let c = c0; c < c1; c++) {
      const ox = Math.min((c + 1) / map.cols, b.x + b.w) - Math.max(c / map.cols, b.x);
      const w = Math.max(0, ox) * Math.max(0, oy);
      s += w * map.data[r * map.cols + c]!;
      n += w;
    }
  }
  return n > 0 ? s / n / 255 : 0;
}
