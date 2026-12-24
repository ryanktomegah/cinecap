import { describe, expect, it } from 'vitest';
import type { Word } from '../core/types.js';
import { applyFixes, fillTimes, formatTranscriptJson, parseFix, transcriptText, wordKey } from './edit.js';
import { parseTranscriptJson } from './load.js';

/** Words laid end to end: [text, startMs, endMs]. */
const W = (...rows: Array<[string, number, number]>): Word[] =>
  rows.map(([text, startMs, endMs]) => ({ text, startMs, endMs, confidence: 0.9 }));
const texts = (ws: Word[]) => ws.map((w) => w.text);
const times = (ws: Word[]) => ws.map((w) => [w.text, w.startMs, w.endMs]);

const SENTENCE = W(
  ['We', 0, 200],
  ['moved', 200, 500],
  ['to', 500, 600],
  ['Akme', 600, 1000],
  ['Corp,', 1000, 1400],
  ['and', 1600, 1800],
  ['the', 1800, 1900],
  ['bakers', 1900, 2300],
  ['loved', 2300, 2600],
  ['it.', 2600, 2900],
);

describe('parseFix', () => {
  it('splits on the first "=" and trims', () => {
    expect(parseFix(' Akme Corp = Acme Co ')).toEqual({ from: 'Akme Corp', to: 'Acme Co' });
    expect(parseFix('a=b=c')).toEqual({ from: 'a', to: 'b=c' });
    expect(parseFix('Akme=>Acme')).toEqual({ from: 'Akme', to: 'Acme' });
    expect(parseFix('um, well=')).toEqual({ from: 'um, well', to: '' });
  });
  it('rejects a spec without "=" or with nothing to match', () => {
    expect(() => parseFix('Akme')).toThrow(/wrong=right/);
    expect(() => parseFix('...=x')).toThrow(/letter or digit/);
  });
});

describe('wordKey', () => {
  it('keeps letters and digits of any script, drops case and punctuation', () => {
    expect(wordKey('«Élan,»')).toBe('élan');
    expect(wordKey("don't")).toBe('dont');
    expect(wordKey('10 000')).toBe('10000');
    expect(wordKey('—')).toBe('');
  });
});

describe('applyFixes', () => {
  it('replaces one word in place, keeping its time and the punctuation the fix left out', () => {
    const { words, report } = applyFixes(SENTENCE, [parseFix('corp=Company')]);
    expect(report[0]!.matches).toBe(1);
    expect(times(words)[4]).toEqual(['Company,', 1000, 1400]);
    // every other word untouched
    expect(times(words).filter((_, k) => k !== 4)).toEqual(times(SENTENCE).filter((_, k) => k !== 4));
  });

  it('matches across case, punctuation and word splits', () => {
    expect(applyFixes(SENTENCE, [parseFix('akme corp=Acme')]).words.map((w) => w.text)).toContain('Acme,');
    expect(applyFixes(SENTENCE, [parseFix('AkmeCorp=Acme')]).report[0]!.matches).toBe(1);
    expect(applyFixes(SENTENCE, [parseFix('Ak-me Corp.=Acme')]).report[0]!.matches).toBe(1);
  });

  it('matches whole words only', () => {
    expect(applyFixes(SENTENCE, [parseFix('Akm=Acme')]).report[0]!.matches).toBe(0);
    expect(applyFixes(SENTENCE, [parseFix('bake=cook')]).report[0]!.matches).toBe(0);
  });

  it('spreads a span over more words by letter count, keeping its start and end', () => {
    const { words } = applyFixes(SENTENCE, [parseFix('Akme Corp=the Acme Company')]);
    expect(texts(words).slice(3, 6)).toEqual(['the', 'Acme', 'Company,']);
    const span = words.slice(3, 6);
    expect(span[0]!.startMs).toBe(600);
    expect(span[2]!.endMs).toBe(1400);
    // 3 : 4 : 7 letters of 800 ms
    expect(span.map((w) => w.endMs - w.startMs)).toEqual([171, 229, 400]);
    expect(texts(words).length).toBe(SENTENCE.length + 1);
  });

  it('can shrink a span to fewer words', () => {
    const { words } = applyFixes(SENTENCE, [parseFix('and the bakers=cooks')]);
    expect(times(words).slice(5, 6)).toEqual([['cooks', 1600, 2300]]);
    expect(words.length).toBe(SENTENCE.length - 2);
    // a word the fix keeps keeps its own time; the dropped words' time stays empty
    const kept = applyFixes(SENTENCE, [parseFix('and the bakers=bakers')]).words;
    expect(times(kept).slice(4, 6)).toEqual([
      ['Corp,', 1000, 1400],
      ['bakers', 1900, 2300],
    ]);
  });

  it('keeps the timing of context words that the fix leaves unchanged', () => {
    const { words } = applyFixes(SENTENCE, [parseFix('the bakers loved=the cooks loved')]);
    expect(times(words).slice(6, 9)).toEqual([
      ['the', 1800, 1900],
      ['cooks', 1900, 2300],
      ['loved', 2300, 2600],
    ]);
  });

  it('keeps the time of an unchanged word inside the fix', () => {
    // "and the bakers" → "with the cooks": "the" stays where it was said
    const { words } = applyFixes(SENTENCE, [parseFix('Corp, and the bakers=Corp, with the cooks')]);
    expect(times(words).slice(4, 8)).toEqual([
      ['Corp,', 1000, 1400],
      ['with', 1600, 1800],
      ['the', 1800, 1900],
      ['cooks', 1900, 2300],
    ]);
  });

  it('places a pure insertion between its unchanged neighbours', () => {
    // "bakers loved" → "bakers really loved": no pause between them, so "really" shares
    // the time of "bakers" (its start stays) and "loved" keeps its own time.
    const { words } = applyFixes(SENTENCE, [parseFix('bakers loved=bakers really loved')]);
    expect(times(words).slice(7, 10)).toEqual([
      ['bakers', 1900, 2100],
      ['really', 2100, 2300],
      ['loved', 2300, 2600],
    ]);
  });

  it('puts an insertion into a pause when there is room', () => {
    // 200 ms pause after "Corp,"
    const { words } = applyFixes(SENTENCE, [parseFix('Corp, and=Corp, yes and')]);
    expect(times(words).slice(4, 7)).toEqual([
      ['Corp,', 1000, 1400],
      ['yes', 1400, 1600],
      ['and', 1600, 1800],
    ]);
  });

  it('deletes words with an empty right side and leaves the rest alone', () => {
    const { words } = applyFixes(SENTENCE, [parseFix('the=')]);
    expect(texts(words)).not.toContain('the');
    expect(words.find((w) => w.text === 'bakers')).toMatchObject({ startMs: 1900, endMs: 2300 });
  });

  it('replaces every occurrence, left to right, and reports the count', () => {
    const ws = W(['go', 0, 200], ['go', 200, 400], ['go', 400, 600]);
    const { words, report } = applyFixes(ws, [parseFix('go go=went')]);
    expect(texts(words)).toEqual(['went', 'go']);
    expect(report[0]!.matches).toBe(1);
    expect(applyFixes(ws, [parseFix('go=went')]).report[0]!.matches).toBe(3);
  });

  it('does not re-match its own output, and applies fixes in order', () => {
    const { words, report } = applyFixes(SENTENCE, [parseFix('Akme=Akme Akme'), parseFix('Akme Akme Corp=Acme')]);
    expect(report.map((r) => r.matches)).toEqual([1, 1]);
    expect(texts(words)).toContain('Acme,');
  });

  it('keeps a sentence-start capital when the fix is written in lower case', () => {
    const ws = W(['Akme', 0, 300], ['works.', 300, 700], ['Then', 900, 1100], ['akme', 1100, 1400], ['rests.', 1400, 1800]);
    const { words } = applyFixes(ws, [parseFix('akme=acme')]);
    expect(texts(words)).toEqual(['Acme', 'works.', 'Then', 'acme', 'rests.']);
  });

  it('leaves the words untouched when nothing matches', () => {
    const { words, report } = applyFixes(SENTENCE, [parseFix('nowhere=here')]);
    expect(report[0]!.matches).toBe(0);
    expect(words).toEqual(SENTENCE);
  });
});

describe('fillTimes', () => {
  it('keeps timed words exactly and shares a tight gap with the previous word', () => {
    const out = fillTimes([
      { text: 'the', startMs: 0, endMs: 200 },
      { text: 'blue' },
      { text: 'kettle', startMs: 200, endMs: 700 },
    ]);
    expect(times(out)).toEqual([
      ['the', 0, 86],
      ['blue', 86, 200],
      ['kettle', 200, 700],
    ]);
  });

  it('uses a pause when there is room, at most 400 ms per new word', () => {
    const out = fillTimes([
      { text: 'first', startMs: 0, endMs: 400 },
      { text: 'then' },
      { text: 'later', startMs: 2000, endMs: 2400 },
    ]);
    expect(times(out)[1]).toEqual(['then', 400, 800]);
  });

  it('places words before the first and after the last timed word', () => {
    const out = fillTimes([{ text: 'so' }, { text: 'ready', startMs: 1000, endMs: 1400 }, { text: 'now' }]);
    expect(times(out)).toEqual([
      ['so', 600, 1000],
      ['ready', 1000, 1400],
      ['now', 1400, 1800],
    ]);
  });

  it('splits a word holding spaces, or neighbours sharing one copied time, by letters', () => {
    expect(times(fillTimes([{ text: 'end to end', startMs: 0, endMs: 800 }]))).toEqual([
      ['end', 0, 300],
      ['to', 300, 500],
      ['end', 500, 800],
    ]);
    const copied = fillTimes([
      { text: 'ice', startMs: 100, endMs: 500 },
      { text: 'cream', startMs: 100, endMs: 500 },
    ]);
    expect(times(copied)).toEqual([
      ['ice', 100, 250],
      ['cream', 250, 500],
    ]);
  });

  it('gives an open-ended word the time until the next word', () => {
    const out = fillTimes([
      { text: 'open', startMs: 0 },
      { text: 'door', startMs: 500, endMs: 800 },
    ]);
    expect(times(out)[0]).toEqual(['open', 0, 500]);
  });

  it('refuses a transcript with no times at all', () => {
    expect(() => fillTimes([{ text: 'nothing' }, { text: 'timed' }])).toThrow(/No word/);
  });
});

describe('transcript round trip', () => {
  const t = { language: 'en', source: 'whisper.cpp', words: SENTENCE, meta: { model: 'small' } };

  it('prints the word texts joined by spaces, a line per sentence', () => {
    expect(transcriptText(W(['Hi', 0, 1], ['there.', 1, 2], ['Next', 2, 3], ['one', 3, 4]))).toBe('Hi there.\nNext one');
  });

  it('writes one word per line and loads back unchanged', () => {
    const json = formatTranscriptJson(t);
    expect(json.split('\n').filter((l) => l.includes('"startMs"')).length).toBe(SENTENCE.length);
    const back = parseTranscriptJson(json);
    expect(back.words).toEqual(SENTENCE);
    expect(back.language).toBe('en');
    expect(back.meta).toEqual({ model: 'small' });
  });

  it('keeps what a transcript says its times count from, and claims nothing for one that does not say', () => {
    // The sound mix places the voice by this: lost on the way through a file, the sounds of a
    // video whose audio starts late would leave its voice.
    expect(parseTranscriptJson(formatTranscriptJson({ ...t, clock: 'picture' })).clock).toBe('picture');
    expect(formatTranscriptJson(t)).not.toContain('"clock"');
    expect(parseTranscriptJson(formatTranscriptJson(t)).clock).toBeUndefined();
    const other = formatTranscriptJson({ ...t, clock: 'picture' }).replace('"picture"', '"track"');
    expect(parseTranscriptJson(other).clock).toBeUndefined();
  });

  it('keeps untouched timings when an edited file adds untimed words or splits one', () => {
    const data = JSON.parse(formatTranscriptJson(t)) as { words: Array<Record<string, unknown>> };
    data.words[3] = { ...data.words[3], text: 'Acme' }; // text edit keeps the time
    data.words.splice(8, 0, { text: 'really' }); // new word without times
    data.words[9] = { ...data.words[9], text: 'loved it' }; // one entry, two words
    const back = parseTranscriptJson(JSON.stringify(data));
    expect(texts(back.words)).toEqual(['We', 'moved', 'to', 'Acme', 'Corp,', 'and', 'the', 'bakers', 'really', 'loved', 'it', 'it.']);
    for (const k of [0, 1, 2, 3, 4, 5, 6]) expect(back.words[k]).toMatchObject({ startMs: SENTENCE[k]!.startMs, endMs: SENTENCE[k]!.endMs });
    expect(back.words[7]!.startMs).toBe(1900); // "bakers" keeps its start, shares its time
    expect(back.words[9]!.startMs).toBe(2300); // "loved" keeps its start
    expect(back.words[11]).toMatchObject({ startMs: 2600, endMs: 2900 });
  });

  it('is still told apart from ElevenLabs Scribe JSON', () => {
    const scribe = { language_code: 'eng', words: [{ text: 'hi', start: 0, end: 0.2, type: 'word' }] };
    expect(parseTranscriptJson(JSON.stringify(scribe)).source).not.toBe('whisper.cpp');
  });
});
