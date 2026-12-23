import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CHUNK, HESITATION, cacheKey, parseWav, planChunks, speechHoles, transcribe, unpunctuated, vocabPrompt, wavBytes } from './transcribe.js';

const dir = mkdtempSync(join(tmpdir(), 'cinecap-transcribe-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function wav(samples: number[], sampleRate = 16000, extraChunk = true): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * 2, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);
  const list = extraChunk ? Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc\0')]) : Buffer.alloc(0);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 'ascii');
  dataHdr.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), fmt, list, dataHdr, data]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe('parseWav', () => {
  it('reads 16-bit PCM, skipping odd-sized extra chunks', () => {
    const { pcm, sampleRate } = parseWav(wav([0, 1000, -1000, 32767]));
    expect(sampleRate).toBe(16000);
    expect([...pcm]).toEqual([0, 1000, -1000, 32767]);
  });
  it('rejects non-WAV input', () => {
    expect(() => parseWav(Buffer.from('not a wav file at all'))).toThrow(/WAV/);
  });
});

describe('cacheKey', () => {
  it('depends on content, size and options', async () => {
    const a = join(dir, 'a.bin');
    const b = join(dir, 'b.bin');
    writeFileSync(a, Buffer.alloc(9 * 1024 * 1024, 1));
    const buf = Buffer.alloc(9 * 1024 * 1024, 1);
    buf[buf.length - 1] = 2; // differs only in the tail
    writeFileSync(b, buf);
    const ka = await cacheKey(a, ['small', 'auto']);
    expect(ka).toMatch(/^[0-9a-f]{32}$/);
    expect(await cacheKey(a, ['small', 'auto'])).toBe(ka);
    expect(await cacheKey(b, ['small', 'auto'])).not.toBe(ka);
    expect(await cacheKey(a, ['small', 'fr'])).not.toBe(ka);
  });
});

describe('vocabPrompt', () => {
  it('ends the list with a stop so whisper keeps punctuating', () => {
    expect(vocabPrompt('Acme')).toBe('Acme.');
    expect(vocabPrompt('  Acme,  Lomé \n SaaS ')).toBe('Acme, Lomé SaaS.');
    expect(vocabPrompt('Acme, SaaS.')).toBe('Acme, SaaS.');
    expect(vocabPrompt('Is it Acme?')).toBe('Is it Acme?');
    expect(vocabPrompt('')).toBe('');
    expect(vocabPrompt(undefined)).toBe('');
  });
});

describe('planChunks', () => {
  const pause = (startMs: number, ms: number) => ({ startMs, endMs: startMs + ms });
  it('leaves a clip that fits one window whole', () => {
    expect(planChunks([pause(9000, 500)], 27000)).toEqual([0, 27000]);
    expect(planChunks([], CHUNK.maxMs + 1000)).toEqual([0, CHUNK.maxMs + 1000]);
  });
  it('cuts in the middle of the longest pause in reach, never past the window', () => {
    const cuts = planChunks([pause(15000, 300), pause(21000, 1000), pause(26000, 400), pause(47000, 600)], 60000);
    expect(cuts).toEqual([0, 21500, 47300, 60000]);
    for (let i = 1; i < cuts.length; i++) expect(cuts[i]! - cuts[i - 1]!).toBeLessThanOrEqual(CHUNK.maxMs + 1500);
  });
  it('falls back to a short dip, then to an early pause, then to a blind cut', () => {
    expect(planChunks([], 60000, [pause(20000, 80)])[1]).toBe(20040);
    expect(planChunks([pause(6000, 400)], 60000)[1]).toBe(6200);
    expect(planChunks([], 60000)[1]).toBe(CHUNK.maxMs);
  });
});

describe('unpunctuated', () => {
  const words = (t: string) => t.split(' ').map((text) => ({ text }));
  it('spots a long stretch with no punctuation at all', () => {
    expect(unpunctuated(words('when do you struggle for meaning um maybe when things are going really well'))).toBe(true);
    expect(unpunctuated(words('When do you struggle for meaning? Maybe when things are going really well.'))).toBe(false);
    expect(unpunctuated(words('just a few words'))).toBe(false);
  });
});

describe('speechHoles', () => {
  // 10 ms frames: -20 dB while speaking, -55 dB room tone
  const env = (spans: Array<[number, number]>, ms = 6000) => {
    const db = new Float32Array(ms / 10).fill(-55);
    for (const [a, b] of spans) for (let f = a / 10; f < b / 10; f++) db[f] = -20;
    return db;
  };
  const word = (startMs: number, endMs: number) => ({ startMs, endMs });

  it('finds speech that got no word: a missed opening and a missed stretch in the middle', () => {
    const db = env([[300, 1100], [2000, 3000], [3400, 4200], [4600, 5400]]);
    const holes = speechHoles(db, [word(2000, 2400), word(2450, 3000), word(4600, 5000), word(5050, 5400)]);
    expect(holes).toEqual([{ startMs: 300, endMs: 1100 }, { startMs: 3400, endMs: 4200 }]);
  });

  it('finds nothing when every stretch of speech has its words', () => {
    const db = env([[500, 1500], [2500, 3500]]);
    expect(speechHoles(db, [word(500, 900), word(950, 1500), word(2500, 3000), word(3050, 3500)])).toEqual([]);
  });

  it('is not fooled by room tone, a short click, or the edges of a word', () => {
    const db = env([[1000, 2000]]);
    for (let f = 300; f < 310; f++) db[f] = -20; // a 100 ms click
    for (let f = 400; f < 480; f++) db[f] = -44; // louder room tone, still far under the voice
    expect(speechHoles(db, [word(1080, 1900)])).toEqual([]); // DTW ran 80 ms late and ended early
  });

  it('bridges a short dip inside one stretch of speech', () => {
    const db = env([[300, 700], [760, 1200], [3000, 4000]]);
    expect(speechHoles(db, [word(3000, 4000)])).toEqual([{ startMs: 300, endMs: 1200 }]);
  });
});

describe('hesitation sounds', () => {
  it('are told from words', () => {
    for (const t of ['um', 'uh', 'Uhh', 'er', 'hmm', 'mhm', 'euh', 'eh', 'äh', 'ähm']) expect(HESITATION.test(t), t).toBe(true);
    for (const t of ['you', 'know', 'yeah', 'I', 'so', 'and', 'her', 'ham', 'aha', 'the', 'hum']) expect(HESITATION.test(t), t).toBe(false);
  });
});

describe('wavBytes', () => {
  it('writes a WAV that parseWav reads back', () => {
    const { pcm, sampleRate } = parseWav(wavBytes(Int16Array.from([0, 5, -5, 32767]), 16000));
    expect(sampleRate).toBe(16000);
    expect([...pcm]).toEqual([0, 5, -5, 32767]);
  });
});

describe('transcribe', () => {
  it('fails clearly on a missing file', async () => {
    await expect(transcribe(join(dir, 'missing.mp4'))).rejects.toThrow(/not found/);
  });

  it('passes --vocab to whisper as its initial prompt', async () => {
    // A stand-in whisper-cli that records its arguments and fails, so nothing is cached.
    const argsFile = join(dir, 'whisper-args.txt');
    const bin = join(dir, 'fake-whisper.sh');
    writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${argsFile}'\nexit 3\n`);
    chmodSync(bin, 0o755);
    const model = join(dir, 'fake-model.bin');
    writeFileSync(model, 'x');
    // 0.2 s of 16 kHz mono silence
    const pcm = Buffer.alloc(6400);
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 0x80, 0x3e, 0, 0, 0, 0x7d, 0, 0, 2, 0, 16, 0]), Buffer.from('data'), Buffer.alloc(4), pcm]);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt32LE(pcm.length, 40);
    const audio = join(dir, 'silence.wav');
    writeFileSync(audio, wav);
    const opts = { model, whisperBin: bin, cacheDir: join(dir, 'cache'), onDownloadProgress: () => {} };
    await expect(transcribe(audio, { ...opts, prompt: 'Acme, SaaS' })).rejects.toThrow(/exited with code 3/);
    const args = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.slice(args.indexOf('--prompt'), args.indexOf('--prompt') + 2)).toEqual(['--prompt', 'Acme, SaaS.']);
    expect(args).not.toContain('--carry-initial-prompt');
    rmSync(argsFile);
    await expect(transcribe(audio, opts)).rejects.toThrow(/exited with code 3/);
    expect(readFileSync(argsFile, 'utf8')).not.toMatch(/--prompt|--carry-initial-prompt/);
  });

  // Real whisper.cpp run: opt-in (needs whisper-cli, ffmpeg, the model and the private fixture).
  const fixture = fileURLToPath(new URL('../../test/fixtures/talk-portrait-25s.mp4', import.meta.url));
  const e2e = process.env.CINECAP_SPEECH_E2E === '1' && existsSync(fixture);
  it.skipIf(!e2e)('transcribes the English fixture with monotonic word times', async () => {
    const t = await transcribe(fixture, { cacheDir: process.env.CINECAP_CACHE_DIR });
    expect(t.language).toBe('en');
    expect(t.words.length).toBeGreaterThan(50);
    expect(t.meta).toMatchObject({ model: 'large-v3-turbo-q5_0', dtw: 'large.v3.turbo' });
    t.words.forEach((w, i) => {
      expect(w.endMs - w.startMs).toBeGreaterThanOrEqual(60);
      const next = t.words[i + 1];
      if (next) expect(w.endMs).toBeLessThanOrEqual(next.startMs);
    });
  }, 300_000);
});
