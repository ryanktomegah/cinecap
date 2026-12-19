import { describe, expect, it } from 'vitest';
import { toSrt, toVtt } from './export.js';
import type { CaptionGroup } from './types.js';

const groups: CaptionGroup[] = [
  {
    id: 0,
    startMs: 1240,
    endMs: 2100,
    words: [
      { text: 'a', startMs: 1240, endMs: 1300, confidence: null, tier: 'minor' },
      { text: 'large', startMs: 1300, endMs: 1650, confidence: null, tier: 'key' },
    ],
  },
  {
    id: 1,
    startMs: 3_723_004,
    endMs: 3_724_000,
    words: [{ text: 'model.', startMs: 3_723_004, endMs: 3_723_800, confidence: 0.9, tier: 'key' }],
  },
];

describe('sidecar export', () => {
  it('writes numbered SRT cues with comma milliseconds', () => {
    expect(toSrt(groups)).toBe(
      '1\n00:00:01,240 --> 00:00:02,100\na large\n\n2\n01:02:03,004 --> 01:02:04,000\nmodel.\n',
    );
  });

  it('writes WebVTT with per-word timestamps after the first word', () => {
    const vtt = toVtt(groups);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vtt).toContain('00:00:01.240 --> 00:00:02.100\na <00:00:01.300>large');
  });
});
