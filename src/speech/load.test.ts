import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cueToWords, loadTranscript, parseTimestamp, parseTranscriptJson } from './load.js';

const fx = (name: string) => fileURLToPath(new URL(`../../test/speech/${name}`, import.meta.url));

function checkMonotonic(words: Array<{ startMs: number; endMs: number }>) {
  words.forEach((w, i) => {
    expect(w.endMs).toBeGreaterThanOrEqual(w.startMs);
    const next = words[i + 1];
    if (next) expect(w.endMs).toBeLessThanOrEqual(next.startMs);
  });
}

describe('parseTimestamp', () => {
  it('reads SRT and VTT forms', () => {
    expect(parseTimestamp('00:01:02,345')).toBe(62_345);
    expect(parseTimestamp('01:02.5')).toBe(62_500);
    expect(parseTimestamp('1:00:00.000')).toBe(3_600_000);
  });
});

describe('loadTranscript', () => {
  it('SRT: strips markup and spreads words over the cue by length', async () => {
    const t = await loadTranscript(fx('sample.srt'));
    expect(t.source).toBe('srt');
    expect(t.words.map((w) => w.text)).toEqual(['Hello', 'big', 'world.', "It's", '1.6%', 'only!']);
    expect(t.words[0]!.startMs).toBe(1000);
    expect(t.words[2]!.endMs).toBe(2500);
    // "world." (6 chars) gets more time than "big" (3)
    expect(t.words[2]!.endMs - t.words[2]!.startMs).toBeGreaterThan(t.words[1]!.endMs - t.words[1]!.startMs);
    checkMonotonic(t.words);
  });

  it('VTT: header language, cue settings, voice tags and inline word timestamps', async () => {
    const t = await loadTranscript(fx('sample.vtt'));
    expect(t.language).toBe('fr');
    expect(t.source).toBe('vtt');
    expect(t.words.map((w) => w.text)).toEqual(['Bonjour', 'à', 'tous', 'On', 'sort', 'ce', 'soir', '?']);
    const sort = t.words.find((w) => w.text === 'sort')!;
    expect(sort.startMs).toBe(1900);
    expect(sort.endMs).toBe(2400);
    checkMonotonic(t.words);
  });

  it('cinecap JSON round-trips', async () => {
    const t = await loadTranscript(fx('cinecap.json'));
    expect(t).toMatchObject({ language: 'en', source: 'whisper.cpp' });
    expect(t.words.map((w) => w.text).join(' ')).toBe('a large language model.');
    expect(t.words[0]).toEqual({ text: 'a', startMs: 1240, endMs: 1300, confidence: 0.9 });
  });

  it('WhisperX JSON: word/start/end seconds, interpolates untimed numerals, spreads word-less segments', async () => {
    const t = await loadTranscript(fx('whisperx.json'));
    expect(t.source).toBe('whisperx');
    expect(t.words.map((w) => w.text)).toEqual(['It', 'costs', '15', 'dollars.', 'No', 'words', 'here']);
    const n = t.words[2]!;
    expect(n.startMs).toBe(1100);
    expect(n.endMs).toBeLessThanOrEqual(1800);
    expect(t.words[0]!.confidence).toBe(0.91);
    expect(t.words[4]!.startMs).toBe(3000);
    checkMonotonic(t.words);
  });

  it('ElevenLabs Scribe JSON: skips spacing and audio events, glues punctuation, maps fra → fr', async () => {
    const t = await loadTranscript(fx('scribe.json'));
    expect(t.source).toBe('elevenlabs');
    expect(t.language).toBe('fr');
    expect(t.words.map((w) => w.text)).toEqual(['Une', 'laveuse', 'vient', 'chez', 'vous.']);
    expect(t.words[1]!.startMs).toBe(320);
    expect(t.words[0]!.confidence).toBeCloseTo(0.951, 2);
    checkMonotonic(t.words);
  });

  it('rejects raw whisper.cpp JSON and unknown JSON with a helpful message', () => {
    expect(() => parseTranscriptJson('{"transcription":[]}')).toThrow(/whisper\.cpp/);
    expect(() => parseTranscriptJson('{"foo":1}')).toThrow(/Unrecognised/);
  });
});

describe('cueToWords', () => {
  it('returns nothing for an empty cue', () => {
    expect(cueToWords({ startMs: 0, endMs: 1000, text: '  <i></i> ' })).toEqual([]);
  });
});
