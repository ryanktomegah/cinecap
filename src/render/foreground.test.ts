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
