import { describe, expect, it } from 'vitest';
import type { Word } from './core/types.js';
import { planSections, soundPeak, voicePeakDb } from './looks.js';

/** Sentences of five words, 300 ms a word, a 700 ms pause after each full stop. */
function speech(sentences: number): Word[] {
  const out: Word[] = [];
  let t = 500;
  for (let s = 0; s < sentences; s++) {
    for (let k = 0; k < 5; k++) {
      out.push({ text: k === 4 ? 'end.' : 'word', startMs: t, endMs: t + 280, confidence: 1 });
      t += 300;
    }
    t += 700;
  }
  return out;
}

describe('reel sections', () => {
  const words = speech(24); // about 53 s
  const duration = words[words.length - 1]!.endMs + 800;

  it('covers the whole video, in order', () => {
    const cuts = planSections(words, duration, 6);
    expect(cuts).toHaveLength(7);
    expect(cuts[0]).toBe(0);
    expect(cuts[cuts.length - 1]).toBe(duration);
    for (let i = 1; i < cuts.length; i++) expect(cuts[i]!).toBeGreaterThan(cuts[i - 1]!);
  });

  it('changes look in the pause after a sentence, never inside a phrase', () => {
    const cuts = planSections(words, duration, 6).slice(1, -1);
    for (const c of cuts) {
      const before = [...words].reverse().find((w) => w.endMs <= c)!;
      const after = words.find((w) => w.startMs >= c)!;
      expect(before.text).toBe('end.');
      expect(after.startMs - before.endMs).toBeGreaterThanOrEqual(700);
    }
  });

  it('gives the looks about equal shares', () => {
    const cuts = planSections(words, duration, 6);
    const spans = cuts.slice(1).map((c, i) => c - cuts[i]!).slice(1, -1);
    expect(Math.max(...spans) / Math.min(...spans)).toBeLessThan(1.6);
  });

  it('is one section when there is nothing to split', () => {
    expect(planSections(words.slice(0, 1), 3000, 5)).toEqual([0, 3000]);
    expect(planSections(words, duration, 1)).toEqual([0, duration]);
  });
});

describe('title sound', () => {
  it('finds where a sound is loudest and how loud', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr); // 1 s
    for (let i = 0; i < sr; i++) pcm[i] = 0.01 * Math.sin(i / 20);
    for (let i = Math.round(0.4 * sr); i < Math.round(0.45 * sr); i++) pcm[i] = 0.5 * Math.sin(i / 20);
    const { peakMs, peakDb } = soundPeak(pcm, sr);
    expect(Math.abs(peakMs - 425)).toBeLessThan(15);
    expect(peakDb).toBeCloseTo(-6, 0);
  });

  it('reads a voice level from its loud moments, not from one click', () => {
    const pcm = new Float32Array(80000).fill(0.02);
    for (let i = 0; i < 8000; i++) pcm[i * 10] = 0.2; // speech peaks
    pcm[5] = 1; // a single click
    expect(voicePeakDb(pcm)).toBeCloseTo(-14, 0);
  });
});
