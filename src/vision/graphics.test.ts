import { describe, expect, it } from 'vitest';
import { activeObstacles, clearRegion, graphicSample, panelEdges, trackDividers } from './graphics.js';
import { mergeLines, trackTextRegions } from './textdet.js';
import type { Box } from '../core/types.js';

const whole = { x: 0, y: 0, w: 1, h: 1 };
function slide(bg = 245, width = 320, height = 192) {
  const data = new Uint8Array(3 * width * height).fill(bg);
  const fill = (x: number, y: number, w: number, h: number, color = 42) => {
    for (let j = y; j < y + h; j++) data.fill(color, 3 * (j * width + x), 3 * (j * width + x + w));
  };
  return { data, width, height, index: 0, tMs: 500, fill };
}
const label = { x: .1, y: .1, w: .12, h: .04, score: .97 };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

describe('space on graphics', () => {
  it('keeps staggered labels separate while retaining a confident brief nameplate', () => {
    const labels = [0, 1, 2].map(i => ({ ...label, x: .1 + i * .13, y: .1 + i * .04 }));
    expect(mergeLines(labels)).toHaveLength(3);
    const boxes = trackTextRegions([{ tMs: 500, blocks: [label, { ...label, y: .8, score: .6 }] }],
      { intervalMs: 500, singleScore: .95 });
    expect(boxes).toEqual([{ ...label, fromMs: 250, toMs: 750 }]);
  });

  it('fits above moving bars even without OCR and rejects a blank wall', () => {
    const f = slide();
    expect(graphicSample(f, [], 500)).toBeUndefined();
    for (let x = 16; x < 300; x += 48) f.fill(x, 120, 24, 64);
    const a = graphicSample(f, [], 500)!;
    f.fill(160, 80, 24, 40);
    const b = graphicSample(f, [], 500)!;
    const slot = clearRegion(whole, [], [a, b])!;
    expect(a.light).toBe(true);
    expect(slot.w).toBe(1);
    expect(slot.y + slot.h).toBeLessThanOrEqual(80 / 192);
    expect(slot.h).toBeGreaterThan(.35);
    expect(clearRegion(whole, [], [a, { ...b, light: false }])).toBeUndefined();
  });

  it('uses the space below a portrait post without crossing its inset, face or UI', () => {
    const f = slide(0, 192, 320);
    for (let y = 16; y < 192; y += 24) f.fill(8, y, 176, Math.min(12, 192 - y), 240);
    f.fill(128, 192, 64, 128, 190);
    const sample = graphicSample(f, [label, label, label], 500)!;
    const face = { x: 0, y: .6, w: .15, h: .4 };
    const slot = clearRegion({ x: .06, y: .08, w: .82, h: .76 }, [face], [sample])!;
    expect(sample.light).toBe(false);
    expect(slot.y).toBeGreaterThanOrEqual(.6);
    expect(slot.y + slot.h).toBeLessThanOrEqual(.84);
    expect(slot.x + slot.w).toBeLessThanOrEqual(2 / 3);
    expect(overlaps(slot, face)).toBe(false);
    expect(clearRegion(whole, [whole], [sample])).toBeUndefined();
  });

  it('finds split-screen seams in either orientation and ignores short strokes', () => {
    const f = slide();
    f.fill(64, 0, 256, 192);
    f.fill(0, 96, 320, 96, 145);
    expect(panelEdges(f)).toHaveLength(1);
    expect(panelEdges(f)[0]!.w).toBe(1);
    f.fill(64, 0, 256, 192);
    const edge = panelEdges(f)[0]!;
    expect(edge.h).toBe(1);
    expect(edge.x).toBeCloseTo(.2, 1);
  });

  it('keeps a four-person grid open when the first frame only shows the horizontal seam', () => {
    const horizontal = { ...whole, y: .495, h: .01, score: .9 };
    const vertical = { ...whole, x: .495, w: .01, score: .9 };
    const dividers = trackDividers([
      { tMs: 0, blocks: [horizontal] },
      { tMs: 500, blocks: [vertical, horizontal] },
      { tMs: 1000, blocks: [vertical, horizontal] },
    ], 500);
    expect(dividers).toHaveLength(2);
    expect(clearRegion(whole, dividers)?.w).toBeGreaterThan(.45);
    expect(clearRegion(whole, dividers)?.h).toBeGreaterThan(.45);
  });

  it('protects timed labels and products only while visible, including a late entrance', () => {
    const name = { ...label, y: .81, fromMs: 800, toMs: 1200 };
    const phone = { ...name, x: .4, label: 'cell phone' };
    const scene = { text: [name], objects: [phone, { ...phone, ...whole }] };
    expect(activeObstacles(scene, { startMs: 0, endMs: 800 })).toEqual([]);
    const boxes = activeObstacles(scene, { startMs: 780, endMs: 900 });
    expect(boxes).toHaveLength(2);
    expect(boxes[0]!.w).toBeGreaterThan(name.w);
    expect(activeObstacles(scene, { startMs: 1200, endMs: 1400 })).toEqual([]);
  });
});
