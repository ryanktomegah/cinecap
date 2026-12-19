import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from './core/types.js';
import { behindSpans, mergePartial, mergeStyle } from './pipeline.js';
import { PRESETS } from './presets.js';

describe('style merging', () => {
  it('keeps per-caption overrides partial (no defaults leak in)', () => {
    const t = mergePartial(PRESETS.headline!.treatments!.punch, undefined);
    expect(Object.keys(t).sort()).toEqual(['font2', 'keyDecoration', 'typeScale']);
    expect(t.typeScale).toEqual({ key: { size: 2.1, weight: 900 } });
  });
  it('lets user flags win over a treatment', () => {
    const t = mergePartial(PRESETS.headline!.treatments!.punch, { font2: 'Besley' });
    expect(t.font2).toBe('Besley');
  });
  it('deep-merges typeScale tiers over the preset', () => {
    const s = mergeStyle(PRESETS.float!.style, { typeScale: { key: { size: 3, weight: 800 } } });
    expect(s.typeScale!.minor).toEqual({ size: 1, weight: 400 });
    expect(s.typeScale!.key).toEqual({ size: 3, weight: 800 });
    expect(s.shadow.blur).toBe(18);
    expect(s.stroke).toEqual(DEFAULT_STYLE.stroke);
  });
});

describe('behindSpans', () => {
  const w = (startMs: number, depth?: 'behind') => ({ startMs, endMs: startMs + 300, depth }) as never;
  it('starts at the first possibly-behind word, minus lead, and ends with the caption', () => {
    const spans = behindSpans({
      groups: [
        { startMs: 1000, endMs: 4000, words: [w(1000), w(2000, 'behind'), w(3000, 'behind')] },
        { startMs: 5000, endMs: 6000, words: [w(5000)] },
        { startMs: 100, endMs: 900, words: [w(100, 'behind')] },
      ],
    } as never);
    expect(spans).toEqual([
      { fromMs: 1800, toMs: 4000 },
      { fromMs: 0, toMs: 900 },
    ]);
  });
});
