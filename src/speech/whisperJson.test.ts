import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hasDtw, mergeDigitGroups, parseWhisperJson, type WhisperJsonFull } from './whisperJson.js';

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('../../test/speech/whisper-cpp-full.json', import.meta.url)), 'utf8')) as WhisperJsonFull;

describe('parseWhisperJson', () => {
  const dtw = parseWhisperJson(fixture, { useDtw: true });

  it('reports the detected language', () => {
    expect(dtw.language).toBe('fr');
  });

  it('merges sub-word tokens, attaches punctuation, keeps opening quotes on the next word', () => {
    expect(dtw.words.map((w) => w.text)).toEqual(['On', 'sort', 'ce', 'soir?', 'Elle', 'répond', '"J\'ai', 'l\'linge"', 'à', '10 000', 'francs.', 'Fin.']);
  });

  it('drops special tokens and bracketed annotations', () => {
    expect(dtw.words.some((w) => w.text.includes('Musique') || w.text.includes('[_'))).toBe(false);
  });

  it('uses DTW onsets (centiseconds → ms) and leaves ends to refinement', () => {
    expect(dtw.words[0]).toMatchObject({ text: 'On', startMs: 120, endMs: null });
    expect(dtw.words[3]).toMatchObject({ text: 'soir?', startMs: 600 });
  });

  it('keeps the DTW time of attached punctuation (a second onset anchor)', () => {
    const json: WhisperJsonFull = {
      transcription: [{ tokens: [
        { text: ' right', t_dtw: 52 },
        { text: ',', t_dtw: 110 },
        { text: ' when', t_dtw: 174 },
      ] }],
    };
    const words = parseWhisperJson(json, { useDtw: true }).words;
    expect(words[0]).toMatchObject({ text: 'right,', startMs: 520, punctMs: 1100 });
    expect(words[1]!.punctMs).toBeUndefined();
    expect(parseWhisperJson(json, { useDtw: false }).words[0]!.punctMs).toBeUndefined();
  });

  it('falls back to legacy token offsets with ends when DTW is off', () => {
    const legacy = parseWhisperJson(fixture, { useDtw: false });
    expect(legacy.words[3]).toMatchObject({ text: 'soir?', startMs: 500, endMs: 700 });
  });

  it('averages token probabilities into word confidence', () => {
    expect(dtw.words[3]!.confidence).toBe(0.8);
  });

  it('detects whether DTW times are present', () => {
    expect(hasDtw(fixture)).toBe(true);
    expect(hasDtw({ transcription: [{ tokens: [{ text: ' a', t_dtw: -1 }] }] })).toBe(false);
  });

  it('copes with an empty transcription', () => {
    expect(parseWhisperJson({}, { useDtw: true })).toEqual({ language: null, words: [] });
  });
});

describe('mergeDigitGroups', () => {
  const w = (text: string) => ({ text, endMs: null });
  it('joins thousands groups with a no-break space', () => {
    expect(mergeDigitGroups([w('1'), w('000'), w('000'), w('francs')]).map((x) => x.text)).toEqual(['1 000 000', 'francs']);
    expect(mergeDigitGroups([w('4'), w('500,')]).map((x) => x.text)).toEqual(['4 500,']);
  });
  it('leaves separate numbers and words alone', () => {
    expect(mergeDigitGroups([w('1.6%'), w('000')]).map((x) => x.text)).toEqual(['1.6%', '000']);
    expect(mergeDigitGroups([w('2024'), w('100')]).map((x) => x.text)).toEqual(['2024', '100']);
  });
});
