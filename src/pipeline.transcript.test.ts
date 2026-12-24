// OWNER: Speech team (the transcript / --fix part of the pipeline).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTranscript } from './pipeline.js';
import { formatTranscriptJson } from './speech/index.js';

const fixture = fileURLToPath(new URL('../test/speech/cinecap.json', import.meta.url));

describe('getTranscript', () => {
  it('applies --fix to a loaded transcript, keeping the span timing, and records the fixes', async () => {
    const logs: string[] = [];
    const { transcript, fixes } = await getTranscript({
      input: 'unused.mp4',
      transcript: fixture,
      fixes: ['large language model=LLM'],
      log: (stage, detail) => logs.push(`${stage}: ${detail ?? ''}`),
    });
    expect(transcript.words.map((w) => [w.text, w.startMs, w.endMs])).toEqual([
      ['a', 1240, 1300],
      ['LLM.', 1300, 2100],
    ]);
    expect(fixes[0]!.matches).toBe(1);
    expect(transcript.meta).toMatchObject({ fixes: ['large language model=LLM'] });
    expect(logs.join('\n')).toMatch(/fix: large language model → LLM ×1/);
  });

  it('keeps what the transcript says its times count from through a fix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinecap-clock-'));
    try {
      const file = join(dir, 't.json');
      const words = [{ text: 'a', startMs: 0, endMs: 100, confidence: 1 }, { text: 'modle.', startMs: 100, endMs: 600, confidence: 1 }];
      writeFileSync(file, formatTranscriptJson({ language: 'en', source: 'whisper.cpp', clock: 'picture', words }));
      const plain = await getTranscript({ input: 'unused.mp4', transcript: file });
      const fixed = await getTranscript({ input: 'unused.mp4', transcript: file, fixes: ['modle=model'] });
      expect(plain.transcript.clock).toBe('picture');
      expect(fixed.transcript.clock).toBe('picture');
      expect(fixed.transcript.words[1]!.text).toBe('model.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips a fix the transcript file already lists as applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinecap-fix-'));
    try {
      const first = await getTranscript({ input: 'unused.mp4', transcript: fixture, fixes: ['large language model=LLM'] });
      const saved = join(dir, 'fixed.json');
      writeFileSync(saved, formatTranscriptJson(first.transcript));
      const logs: string[] = [];
      const again = await getTranscript({
        input: 'unused.mp4',
        transcript: saved,
        fixes: [' large language model = LLM ', 'a=one'],
        log: (s, d) => logs.push(`${s}: ${d}`),
      });
      expect(again.transcript.words.map((w) => w.text)).toEqual(['one', 'LLM.']);
      expect(again.transcript.meta).toMatchObject({ fixes: ['large language model=LLM', 'a=one'] });
      expect(logs.join('\n')).toMatch(/1 already applied/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when a fix matches nothing, and says how to copy the words', async () => {
    await expect(getTranscript({ input: 'unused.mp4', transcript: fixture, fixes: ['big model=LLM'] })).rejects.toThrow(
      /--fix "big model=LLM" matched nothing.*cinecap transcribe/,
    );
  });

  it('says --vocab is ignored when the transcript comes from a file', async () => {
    const logs: string[] = [];
    await getTranscript({ input: 'unused.mp4', transcript: fixture, vocab: 'Acme', log: (s, d) => logs.push(`${s}: ${d}`) });
    expect(logs.join('\n')).toMatch(/vocab: ignored/);
  });
});
