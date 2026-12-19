import { describe, expect, it } from 'vitest';
import { envelopeDb, findSilences, refineWithSilences, silenceThreshold } from './refine.js';
import type { RawWord } from './whisperJson.js';

const SR = 16000;

/** Synthetic audio: low room noise, with 220 Hz "speech" bursts at the given [startMs, endMs). */
function synth(totalMs: number, bursts: Array<[number, number]>, speechAmp = 0.3, noiseAmp = 0.002): Int16Array {
  const n = Math.round((totalMs / 1000) * SR);
  const pcm = new Int16Array(n);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
  for (let i = 0; i < n; i++) {
    const t = (i / SR) * 1000;
    const on = bursts.some(([a, b]) => t >= a && t < b);
    const v = rnd() * noiseAmp + (on ? Math.sin((2 * Math.PI * 220 * i) / SR) * speechAmp : 0);
    pcm[i] = Math.round(Math.max(-1, Math.min(1, v)) * 32767);
  }
  return pcm;
}

describe('energy envelope and silences', () => {
  it('finds the pauses between bursts', () => {
    const pcm = synth(3000, [[200, 900], [1400, 2000], [2100, 2700]]);
    const db = envelopeDb(pcm, SR);
    expect(db.length).toBe(300);
    const thr = silenceThreshold(db);
    const sil = findSilences(db, thr, 120);
    expect(sil).toEqual([
      { startMs: 0, endMs: 200 },
      { startMs: 900, endMs: 1400 },
      { startMs: 2700, endMs: 3000 },
    ]); // the 100 ms gap at 2000–2100 is shorter than the minimum
  });

  it('threshold sits between room tone and speech for quiet and loud recordings', () => {
    for (const amp of [0.02, 0.9]) {
      const db = envelopeDb(synth(2000, [[500, 1500]], amp), SR);
      const thr = silenceThreshold(db);
      expect(thr).toBeGreaterThan(20 * Math.log10(0.002));
      expect(thr).toBeLessThan(20 * Math.log10(amp));
    }
  });
});

describe('refineWithSilences', () => {
  const raw = (text: string, startMs: number): RawWord => ({ text, startMs, endMs: null, confidence: null });

  it('snaps late DTW onsets to the end of the preceding pause and ends words at pauses', () => {
    // speech: [200,900) "hello world", pause, [1400,2000) "again now"
    const silences = [
      { startMs: 0, endMs: 200 },
      { startMs: 900, endMs: 1400 },
    ];
    const words = [raw('hello', 300), raw('world', 600), raw('again', 1520), raw('now', 1800)];
    const { words: out, report } = refineWithSilences(words, silences, 2100);
    expect(out[0]!.startMs).toBe(200);
    expect(out[1]!.endMs).toBe(900);
    expect(out[2]!.startMs).toBe(1400);
    expect(report.snappedOnsets).toBe(2);
    expect(report.onsetBiasMs).toBe(0); // fewer than 3 measurements: no global correction
  });

  it('measures DTW lateness and shifts the other onsets by it', () => {
    const silences = [
      { startMs: 0, endMs: 1000 },
      { startMs: 2000, endMs: 3000 },
      { startMs: 4000, endMs: 5000 },
    ];
    const words = [raw('a', 1100), raw('b', 1500), raw('c', 3100), raw('d', 5100), raw('e', 5600)];
    const { words: out, report } = refineWithSilences(words, silences, 6000);
    expect(report.onsetBiasMs).toBe(100);
    expect(out.map((w) => w.startMs)).toEqual([1000, 1400, 3000, 5000, 5500]);
  });

  it('moves an onset that whisper placed inside a long pause to the pause end', () => {
    const { words: out } = refineWithSilences([raw('a', 100), raw('b', 800), raw('c', 1500)], [{ startMs: 500, endMs: 1000 }], 2000);
    expect(out[1]!.startMs).toBe(1000);
    expect(out[0]!.endMs).toBe(500);
  });

  it('ignores short dips inside words', () => {
    const { words: out } = refineWithSilences([raw('house', 1000), raw('holds', 1300)], [{ startMs: 1250, endMs: 1360 }], 2000);
    expect(out[1]!.startMs).toBe(1300);
  });

  it('caps word length when nothing else tells us', () => {
    const { words: out } = refineWithSilences([raw('a', 0), raw('b', 5000)], [], 6000);
    expect(out[0]!.endMs).toBe(1400);
  });

  it('after a pause, a word DTW landed one word late snaps back via its comma\'s DTW time', () => {
    // "right, [pause 670–1080] when we": DTW gave the comma 1100 (the real onset of "when") and "when" 1740
    const words: RawWord[] = [raw('well', 100), { ...raw('right,', 400), punctMs: 1100 }, raw('when', 1740), raw('we', 1920), raw('start', 2280)];
    const silences = [{ startMs: 670, endMs: 1080 }];
    const { words: out, report } = refineWithSilences(words, silences, 3000);
    expect(out[2]!.startMs).toBe(1080);
    expect(out[1]!.endMs).toBe(670);
    expect(report.onsetBiasMs).toBe(0); // the 660 ms shift is not counted as DTW lateness
    // without the comma anchor the pause is too far back (> 400 ms) to be this word's
    const plain = words.map(({ punctMs, ...w }) => w);
    expect(refineWithSilences(plain, silences, 3000).words[2]!.startMs).toBe(1740);
  });

  it('a punctuation anchor never reaches past the previous word', () => {
    // the comma's DTW sits before the previous word's own onset: ignored
    const words: RawWord[] = [{ ...raw('right,', 1000), punctMs: 900 }, raw('when', 1740)];
    expect(refineWithSilences(words, [{ startMs: 600, endMs: 950 }], 3000).words[1]!.startMs).toBe(1740);
  });

  describe('sentence ends', () => {
    // "it works. Then": the boundary after "works." fell inside speech; a short dip follows it
    const words = [raw('it', 1000), raw('works.', 1300), raw('Then', 1750), raw('we', 2200)];
    const dips = [{ startMs: 1880, endMs: 1960 }];

    it('move the boundary forward to the next dip, so the last word keeps its tail', () => {
      const { words: out } = refineWithSilences(words, [], 3000, { dips });
      expect(out[1]!.endMs).toBe(1880);
      expect(out[2]!.startMs).toBe(1960);
    });

    it('only after ". ? !", only forward, and only within the lookahead', () => {
      const comma = words.map((w, i) => (i === 1 ? { ...w, text: 'works,' } : w));
      expect(refineWithSilences(comma, [], 3000, { dips }).words[2]!.startMs).toBe(1750);
      expect(refineWithSilences(words, [], 3000, { dips: [{ startMs: 1600, endMs: 1680 }] }).words[2]!.startMs).toBe(1750);
      expect(refineWithSilences(words, [], 3000, { dips: [{ startMs: 2100, endMs: 2180 }] }).words[2]!.startMs).toBe(1750);
      expect(refineWithSilences(words, [], 3000).words[2]!.startMs).toBe(1750); // no dips given
    });

    it('leave the next word room to be spoken', () => {
      const tight = words.map((w, i) => (i === 3 ? { ...w, startMs: 2000 } : w));
      expect(refineWithSilences(tight, [], 3000, { dips }).words[2]!.startMs).toBe(1750);
    });
  });
});
