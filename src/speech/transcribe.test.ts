import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cacheKey, parseWav, transcribe, vocabPrompt } from './transcribe.js';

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
    expect(t.meta).toMatchObject({ model: 'small', dtw: 'small' });
    t.words.forEach((w, i) => {
      expect(w.endMs - w.startMs).toBeGreaterThanOrEqual(60);
      const next = t.words[i + 1];
      if (next) expect(w.endMs).toBeLessThanOrEqual(next.startMs);
    });
  }, 300_000);
});
