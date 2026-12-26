import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from './core/types.js';
import { behindSpans, clipGroups, mergeFlashPages, mergePartial, mergeStyle } from './pipeline.js';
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
  it('covers all visible words including groups without legacy depth flags', () => {
    const spans = behindSpans({
      groups: [
        { startMs: 1000, endMs: 4000, words: [w(1000), w(2000, 'behind'), w(3000, 'behind')] },
        { startMs: 5000, endMs: 6000, words: [w(5000)] },
        { startMs: 100, endMs: 900, words: [w(100, 'behind')] },
      ],
    } as never);
    expect(spans).toEqual([
      { fromMs: 800, toMs: 4000 },
      { fromMs: 4800, toMs: 6000 },
      { fromMs: 0, toMs: 900 },
    ]);
  });
});


it('clamps the final caption to the source video without extending the cue', () => {
  const groups = [{ id: 0, startMs: 100, endMs: 2600, words: [] }];
  expect(clipGroups(groups, 2000)[0]).toMatchObject({ startMs: 100, endMs: 2000 });
  expect(groups[0]!.endMs).toBe(2600);
  expect(clipGroups([{ id: 1, startMs: 2100, endMs: 2600, words: [] }], 2000)).toEqual([]);
});

it('does not matte the entire original caption when a visual slice starts much later', () => {
  const spans = behindSpans({ groups: [{ startMs: 2000, endMs: 3000, words: [{ startMs: 1000, depth: 'behind' }] }] } as never);
  expect(spans).toEqual([{ fromMs: 1800, toMs: 3000 }]);
});

describe('looks menu', () => {
  it('every look says what it is and what it suits, in a line a person can read', () => {
    for (const [name, p] of Object.entries(PRESETS)) {
      expect(p.use.length, name).toBeGreaterThan(8);
      expect(p.use.length, name).toBeLessThan(60);
      expect(p.description.length, name).toBeGreaterThan(30);
    }
  });
  it('every block look has a rest style and a density', () => {
    for (const [name, p] of Object.entries(PRESETS)) {
      if (!p.style.lockup) continue;
      expect(p.rest?.lockup, name).toBe('none');
      expect(p.rest?.plain, name).toBe(true);
      expect(p.style.lockupDensity, name).toBeGreaterThan(0);
    }
  });
});

it('keeps both sides of a zero-length look change and the matching next style', () => {
  const word = (text: string, startMs: number) => ({ text, startMs, endMs: startMs + 40,
    confidence: .99, tier: 'normal' as const });
  const pages = [
    { id: 1, startMs: 500, endMs: 500, words: [word('We', 500), word('should', 540)] },
    { id: 2, startMs: 500, endMs: 780, words: [word('all', 580)] },
    { id: 3, startMs: 800, endMs: 1200, words: [word('stay', 800)] },
  ];
  const looks = [PRESETS.headline!, PRESETS.hero!, PRESETS.headline!];
  mergeFlashPages(pages, looks);
  expect(pages.map(g => g.words.map(w => w.text))).toEqual([['We', 'should', 'all'], ['stay']]);
  expect(looks).toEqual([PRESETS.hero, PRESETS.headline]);
  expect(pages[0]!.endMs).toBe(780);
});
