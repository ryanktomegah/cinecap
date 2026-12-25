import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../../test/render/fixtures.js';
import { foregroundSpans, foregroundTimeline, fitForeground } from './foreground.js';
import type { MatteSource } from '../core/types.js';

const video = { path: 'interview.mp4', width: 960, height: 540, fps: 30, durationMs: 1200, hasAudio: true };
function sample() {
  return buildTimeline([{ startMs: 200, endMs: 1100,
    words: [['into', 'normal', 200, 400, 0], ['different', 'normal', 400, 600, 1], ['professions', 'key', 600, 1000, 2]],
  }], { video });
}

describe('speaker protection', () => {
  it('upgrades old flat timelines, including overrides and normal words, without mutating them', () => {
    const t = sample();
    t.style.depth = 'off';
    const g = t.groups[0]!;
    g.style = { depth: 'off' };
    g.words[0]!.depth = 'front';
    g.animationStartMs = 80;
    g.animationEndMs = 1150;
    const locked = foregroundTimeline(t);
    expect(locked.style.depth).toBe('always');
    expect(locked.groups[0]!.style!.depth).toBe('always');
    expect(locked.groups[0]!.words.every(w => w.depth === 'behind')).toBe(true);
    expect(foregroundSpans(locked.groups)).toEqual([{ fromMs: 0, toMs: 1150 }]);
    expect(t.style.depth).toBe('off');
    expect(g.words[0]!.depth).toBe('front');
  });

  it('moves text into negative space and refuses to use a missing mask', () => {
    const g = sample().groups[0]!;
    const alpha = new Uint8Array(96 * 54);
    for (let row = 0; row < 54; row++) alpha.fill(255, row * 96 + 30, row * 96 + 66);
    const masks: MatteSource = { width: 96, height: 54, at: () => alpha, close() {} };
    const a = fitForeground(g, video, masks, [{ x: .32, y: 0, w: .36, h: 1 }]);
    expect(a.bbox.x >= 960 * .68 || a.bbox.x + a.bbox.w <= 960 * .32).toBe(true);
    expect(a.words.map(w => [w.text, w.startMs, w.endMs])).toEqual(g.words.map(w => [w.text, w.startMs, w.endMs]));
    expect(() => fitForeground(g, video, { ...masks, at: () => null })).toThrow(/Missing speaker matte/);
  });
});

describe('graphic clearance at final fit', () => {
  const blank: MatteSource = { width: 96, height: 54, at: () => new Uint8Array(96 * 54), close() {} };

  it('moves a caption away from a late nameplate with or without a speaker matte', () => {
    const t = sample(), g = t.groups[0]!;
    const y = (g.bbox.y + g.bbox.h / 2) / video.height;
    t.obstacles = { text: [{ x: 0, y: y - .04, w: 1, h: .08, score: .99, fromMs: 900, toMs: 1500 }] };
    const original = structuredClone(g);
    for (const masks of [undefined, blank]) {
      const fit = fitForeground(g, video, masks, [], true, true, t);
      expect(fit.bbox.y + fit.bbox.h <= (y - .04) * video.height || fit.bbox.y >= (y + .04) * video.height).toBe(true);
      expect(fit.words.map(w => [w.text, w.startMs])).toEqual(g.words.map(w => [w.text, w.startMs]));
    }
    expect(g).toEqual(original);
    t.style.position = 'top';
    expect(fitForeground(g, video, blank, [], false, true, t)).toBe(g);
  });

  it('keeps the final fit inside the chosen panel during a speaker tuck', () => {
    const t = foregroundTimeline(sample()), g = t.groups[0]!;
    g.surface = 'light';
    g.region = { x: .05, y: .1, w: .45, h: .6, align: 'center', vAlign: 'middle' };
    const alpha = new Uint8Array(96 * 54);
    for (let y = 0; y < 54; y++) alpha.fill(255, y * 96 + 38, (y + 1) * 96);
    const fit = fitForeground(g, video, { ...blank, at: () => alpha }, [], true, true, t);
    expect(fit.words).toHaveLength(3);
    expect(fit.words.every(w => w.depth === 'behind')).toBe(true);
    expect(fit.bbox.x).toBeGreaterThanOrEqual(video.width * .05);
    expect(fit.bbox.x + fit.bbox.w).toBeLessThanOrEqual(video.width * .5);
    expect(fit.bbox.y + fit.bbox.h).toBeLessThanOrEqual(video.height * .7);
  });

  it('does not return an overlapping original when every candidate is blocked', () => {
    const t = sample(), g = t.groups[0]!;
    t.obstacles = { text: [{ x: 0, y: 0, w: 1, h: 1, score: 1, fromMs: 0, toMs: 1200 }] };
    const fit = fitForeground(g, video, blank, [], true, true, t);
    expect(fit.words).toEqual([]);
    expect(g.words).toHaveLength(3);
  });
});
