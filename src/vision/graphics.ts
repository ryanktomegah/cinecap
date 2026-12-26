import type { Box, GraphicSample, LaidOutGroup, Region, TextRegion, Timeline } from '../core/types.js';
import { trackTextRegions, type TextSample } from './textdet.js';
import { OBJECT_HARD_MAX_AREA } from './regions.js';
import type { RgbFrame } from './frames.js';

// Sample the same decoded frames as OCR. The dominant flat colour is the paper
// of a slide or a card. A bar, a plot line, a photo inset or a panel edge breaks
// that colour even when there is no readable label there.
export function graphicSample(frame: RgbFrame, lines: Box[], intervalMs: number): GraphicSample | undefined {
  const { data, width, height, tMs } = frame;
  const hist = new Uint32Array(4096);
  let peak = 0, color = 0;
  for (let i = 0; i < data.length; i += 9) {
    const bin = (data[i]! >> 4) * 256 + (data[i + 1]! >> 4) * 16 + (data[i + 2]! >> 4);
    const n = ++hist[bin]!;
    if (n > peak) { peak = n; color = bin; }
  }
  if (peak < width * height / 3 * .22) return;
  const red = (color >> 8) * 16 + 8, green = ((color >> 4) & 15) * 16 + 8, blue = (color & 15) * 16 + 8;
  const cols = Math.max(1, Math.round(width / 8)), rows = Math.max(1, Math.round(height / 8));
  const free = Buffer.alloc(Math.ceil(rows * cols / 8));
  let count = 0;
  for (let y = 0; y < rows; y++) {
    cell: for (let x = 0; x < cols; x++) {
      for (let r = Math.floor(y * height / rows); r < Math.floor((y + 1) * height / rows); r++) {
        for (let c = Math.floor(x * width / cols); c < Math.floor((x + 1) * width / cols); c++) {
          const i = (r * width + c) * 3;
          if (Math.abs(data[i]! - red) > 24 || Math.abs(data[i + 1]! - green) > 24 ||
              Math.abs(data[i + 2]! - blue) > 24) continue cell;
        }
      }
      const k = y * cols + x;
      free[k >> 3]! |= 1 << (k & 7);
      count++;
    }
  }
  if (count < .15 * cols * rows) return;
  // Without labels, require repeated marks on a mostly flat background.
  // This also catches unlabelled bar charts without treating a blank wall
  // or a single face against a plain studio backdrop as a graphic.
  if (lines.length < 3) {
    if (count < .5 * rows * cols) return;
    let patterned = 0;
    for (let y = 0; y < rows; y++) {
      let marks = 0, blank = false;
      for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        const next = !!(free[i >> 3]! & (1 << (i & 7)));
        if (blank && !next) marks++;
        blank = next;
      }
      if (marks >= 3) patterned++;
    }
    if (patterned < .1 * rows) return;
  }
  return { fromMs: Math.max(0, tMs - intervalMs / 2), toMs: tMs + intervalMs / 2, cols, rows,
    light: .21 * red + .72 * green + .07 * blue > 146, free: free.toString('base64') };
}

/** Find a single block of clear space throughout a caption. A histogram of
 * consecutive free cells gives every maximal rectangle in one pass. */
export function clearRegion(bounds: Box, avoid: Box[], samples: GraphicSample[] = []): Region | undefined {
  const cols = samples[0]?.cols ?? 80, rows = samples[0]?.rows ?? 60;
  const free = new Uint8Array(cols * rows).fill(1);
  for (const s of samples) {
    if (s.cols !== cols || s.rows !== rows || s.light !== samples[0]!.light) return;
    const bits = Buffer.from(s.free, 'base64');
    for (let i = 0; i < free.length; i++) free[i]! &= (bits[i >> 3]! >> (i & 7)) & 1;
  }
  for (const b of avoid) {
    const left = Math.max(0, Math.floor(b.x * cols)), right = Math.min(cols, Math.ceil((b.x + b.w) * cols));
    if (right <= left) continue;
    for (let j = Math.max(0, Math.floor(b.y * rows)); j < Math.min(rows, Math.ceil((b.y + b.h) * rows)); j++)
      free.fill(0, j * cols + left, j * cols + right);
  }
  const heights = new Int32Array(cols + 1);
  const l = Math.ceil(bounds.x * cols), r = Math.floor((bounds.x + bounds.w) * cols);
  let best = 0, result: Region | undefined;
  for (let y = Math.ceil(bounds.y * rows); y < Math.floor((bounds.y + bounds.h) * rows); y++) {
    const stack: number[] = [];
    for (let x = l; x <= r; x++) {
      heights[x] = x < r && free[y * cols + x] ? heights[x]! + 1 : 0;
      while (stack.length && heights[stack.at(-1)!]! > heights[x]!) {
        const high = heights[stack.pop()!]!;
        const left = (stack.at(-1) ?? l - 1) + 1;
        const w = (x - left) / cols, h = high / rows;
        // Very tall slivers and thin rules are poor places for a phrase.
        const score = Math.min(w, 3.6 * h) * Math.min(h, .95 * w);
        if (w < .16 || h < .07 || score <= best) continue;
        best = score;
        result = { x: left / cols, y: (y + 1 - high) / rows, w, h, align: 'center', vAlign: 'middle' };
      }
      stack.push(x);
    }
  }
  return result;
}

/** Small picture labels need breathing room around the lettering, especially
 * on lower thirds where the printed name sits inside a larger plate. */
export function activeObstacles(obstacles: Timeline['obstacles'], g: Pick<LaidOutGroup, 'startMs' | 'endMs'>): Box[] {
  const live = (b: TextRegion) => b.fromMs < g.endMs && b.toMs > g.startMs;
  const text = (obstacles?.text ?? []).filter(live);
  const products = (obstacles?.objects ?? []).filter(b => live(b) && b.w * b.h <= OBJECT_HARD_MAX_AREA);
  return [...text, ...products, ...(obstacles?.dividers ?? []).filter(live)].map(b => {
    const pad = b.h < 1 && b.w < 1 && b.y > .65 && b.h < .12 && b.w > 1.5 * b.h ? .02 : .01;
    return { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
  });
}

/** A strong straight discontinuity across nearly a full frame is a likely
 * panel seam. Track repeated detections before treating it as a boundary. */
export function panelEdges({ width, height, data }: RgbFrame): Array<Box & { score: number }> {
  const edges: Array<Box & { score: number }> = [];
  function scan(vertical: boolean, across: number, along: number) {
    const step = vertical ? 3 : width * 3;
    const stride = vertical ? width * 3 : 3;
    let last = -Infinity;
    for (let p = Math.max(1, Math.ceil(across * .06)); p < Math.min(across - 1, across * .94); p++) {
      let hits = 0;
      for (let q = 0; q < along; q += 2) {
        const a = (p - 1) * step + q * stride, b = a + 2 * step;
        if (Math.abs(data[a]! - data[b]!) >= 28 || Math.abs(data[a + 1]! - data[b + 1]!) >= 28 ||
            Math.abs(data[a + 2]! - data[b + 2]!) >= 28) hits++;
      }
      const score = hits / Math.ceil(along / 2);
      if (score < .8 || p - last <= 3) continue;
      last = p;
      const start = (p - 1) / across, span = 3 / across;
      edges.push(vertical ? { x: start, y: 0, w: span, h: 1, score } : { x: 0, y: start, w: 1, h: span, score });
    }
  }
  scan(true, width, height);
  scan(false, height, width);
  return edges;
}

/** Perpendicular seams intersect at the panel corners. Joining their tracks
 * would turn a two-by-two grid into a single full-screen obstacle. */
export function trackDividers(samples: TextSample[], intervalMs: number): TextRegion[] {
  const tracks = (vertical: boolean) => trackTextRegions(samples.map(({ tMs, blocks }) => ({
    tMs, blocks: blocks.filter(b => (b.h > b.w) === vertical),
  })), { intervalMs, maxGapMs: 0 });
  return [...tracks(true), ...tracks(false)];
}
