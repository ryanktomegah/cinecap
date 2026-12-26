import { beforeAll, expect, it } from 'vitest';
import type { CaptionGroup } from '../core/types.js';
import { registerFonts } from '../layout/index.js';
import { buildTimeline } from '../../test/render/fixtures.js';
import { fitCaption } from './readable.js';

beforeAll(() => { registerFonts(); });

const video = { path: 'panel.mp4', width: 1920, height: 1080, fps: 30, durationMs: 2000, hasAudio: true };
const source: CaptionGroup = {
  id: 1, startMs: 0, endMs: 2000,
  words: ['full', 'self-sufficiency', 'on', 'chip'].map((text, i) => ({
    text, confidence: .99, startMs: i * 500, endMs: i * 500 + 500, tier: i === 3 ? 'key' : 'normal',
  })),
};
function sample() {
  return buildTimeline([{ startMs: 0, endMs: 2000,
    words: source.words.map((w, i) => [w.text, w.tier, w.startMs, w.endMs, i]) }],
    { video, style: { position: 'auto', minText: .06 }, basePx: 21 });
}

it('reflows a tiny lockup inside the free strip below an on-screen post', () => {
  const t = sample(), g = t.groups[0]!;
  const region = { ...g.region, x: .14, y: .747, w: .543, h: .172 };
  const fit = fitCaption({ ...g, region, surface: 'dark' }, source, t, undefined, []);
  expect(fit.words.map(w => w.text)).toEqual(source.words.map(w => w.text));
  expect(Math.min(...fit.words.map(w => w.fontSizePx))).toBeGreaterThanOrEqual(43);
  expect(fit.bbox.y).toBeGreaterThanOrEqual(region.y * video.height);
  expect(fit.bbox.x + fit.bbox.w).toBeLessThanOrEqual((region.x + region.w) * video.width);
});

it('recovers a rejected layout between four faces without losing word timing or depth', () => {
  const t = sample(), g = t.groups[0]!;
  const faces = [.12, .64].flatMap(y => [.18, .71].map(x => ({ x, y, w: .11, h: .25 })));
  const fit = fitCaption({ ...g, words: [] }, source, t, undefined, faces);
  expect(fit.words.map(w => [w.text, w.startMs, w.endMs])).toEqual(source.words.map(w => [w.text, w.startMs, w.endMs]));
  expect(fit.words.every(w => w.depth === 'behind')).toBe(true);
  for (const face of faces) {
    const b = fit.bbox;
    expect(b.x + b.w <= face.x * video.width || b.x >= (face.x + face.w) * video.width ||
      b.y + b.h <= face.y * video.height || b.y >= (face.y + face.h) * video.height).toBe(true);
  }
});

it('keeps the reading floor when the matte favors a tiny gap', () => {
  const t = sample(), g = t.groups[0]!;
  const alpha = new Uint8Array(160 * 90).fill(255);
  for (let y = 45; y < 51; y++) alpha.fill(0, y * 160 + 52, y * 160 + 84);
  const fit = fitCaption(g, source, t, { width: 160, height: 90, at: () => alpha, close() {} }, []);
  expect(fit.words).toHaveLength(4);
  expect(Math.min(...fit.words.map(w => w.fontSizePx))).toBeGreaterThanOrEqual(.04 * video.height - .01);
});
