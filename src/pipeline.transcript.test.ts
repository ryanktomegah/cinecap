// OWNER: Speech team (the transcript / --fix part of the pipeline).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { captionVideo, getTranscript } from './pipeline.js';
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

// A whole caption run on a two-second clip (a JPEG picture in Matroska), its transcript from a file.
const listed = (what: string) => String(spawnSync('ffmpeg', ['-hide_banner', what]).stdout ?? '');
const canCaption = /\smjpeg\s/.test(listed('-encoders')) && /\smatroska\s/.test(listed('-muxers'))
  && spawnSync('ffprobe', ['-version']).status === 0; // the picture is probed
describe.skipIf(!canCaption)('a caption run', () => {
  it('hands what the transcript\'s times count from on to the timeline, and claims nothing for a subtitle file', async () => {
    // The sound mix places the voice by the timeline's clock. Without it, a video whose sound
    // starts late gets its words on the picture's time and its voice mixed as it comes.
    const dir = mkdtempSync(join(tmpdir(), 'cinecap-caption-'));
    const cacheBefore = process.env.CINECAP_CACHE_DIR;
    process.env.CINECAP_CACHE_DIR = join(dir, 'cache'); // the scene is cached: not in the user's folder
    try {
      const video = join(dir, 'v.mkv');
      const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=320x240:r=25:d=2', '-f', 'lavfi', '-i', 'sine=f=300:d=2',
        '-c:v', 'mjpeg', '-c:a', 'pcm_s16le', video]);
      expect(made.status).toBe(0);
      const words = [{ text: 'Hello', startMs: 200, endMs: 600, confidence: 1 }, { text: 'there.', startMs: 700, endMs: 1200, confidence: 1 }];
      writeFileSync(join(dir, 't.json'), formatTranscriptJson({ language: 'en', source: 'whisper.cpp', clock: 'picture', words }));
      writeFileSync(join(dir, 'plain.json'), formatTranscriptJson({ language: 'en', source: 'whisper.cpp', words }));
      writeFileSync(join(dir, 't.srt'), '1\n00:00:00,200 --> 00:00:01,200\nHello there.\n');
      const avoid = { text: false, objects: false, salient: false };
      const timeline = async (transcript: string) => (await captionVideo({ input: video, transcript: join(dir, transcript), avoid })).timeline;
      const timed = await timeline('t.json');
      expect(timed.groups.length).toBeGreaterThan(0);
      expect(timed.clock).toBe('picture');
      expect(JSON.parse(JSON.stringify(timed)).clock, 'and it is in the timeline as saved').toBe('picture');
      expect(await timeline('plain.json'), 'a transcript that does not say').not.toHaveProperty('clock');
      expect(await timeline('t.srt'), 'a subtitle file').not.toHaveProperty('clock');
    } finally {
      if (cacheBefore === undefined) delete process.env.CINECAP_CACHE_DIR;
      else process.env.CINECAP_CACHE_DIR = cacheBefore;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
