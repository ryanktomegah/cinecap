import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHUNK, HESITATION, cacheKey, parseWav, planChunks, speechHoles, transcribe, unpunctuated, vocabPrompt, wavBytes } from './transcribe.js';

const dir = mkdtempSync(join(tmpdir(), 'cinecap-transcribe-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** No run of ffmpeg or of a whole transcription here takes a second: past this it is stuck. */
const STUCK_MS = 20000;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
/** Whether this ffmpeg has all of these. A stripped-down build has lavfi and WAV and little else. */
function ffmpegHas(list: '-encoders' | '-muxers' | '-bsfs', ...names: string[]): boolean {
  if (!hasFfmpeg) return false;
  const listed = spawnSync('ffmpeg', ['-hide_banner', list], { encoding: 'utf8' }).stdout ?? '';
  // "V....D mjpeg  MJPEG", "E  matroska  Matroska", "setts": the name is the first or second word
  const lines = listed.split('\n').map((l) => l.trim().split(/\s+/).slice(0, 2));
  return names.every((name) => lines.some((l) => l.includes(name)));
}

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

/** A 16 kHz mono WAV of a 200 Hz tone that peaks at `peak` of 32767. Made here: no ffmpeg needed. */
function toneWav(seconds: number, peak: number): Buffer {
  return wav(Array.from({ length: Math.round(seconds * 16000) }, (_, i) => Math.round(peak * Math.sin((2 * Math.PI * 200 * i) / 16000))), 16000, false);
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

  // ffmpeg reads the audio before whisper is asked anything: without it there is nothing to show.
  it.skipIf(!hasFfmpeg)('passes --vocab to whisper as its initial prompt', async () => {
    // A stand-in whisper-cli that records its arguments and fails, so nothing is cached.
    const argsFile = join(dir, 'whisper-args.txt');
    const bin = join(dir, 'fake-whisper.sh');
    writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${argsFile}'\nexit 3\n`);
    chmodSync(bin, 0o755);
    const model = join(dir, 'fake-model.bin');
    writeFileSync(model, 'x');
    // 0.2 s of a tone. Not silence: audio with nothing recorded in it is not given to whisper.
    const audio = join(dir, 'said.wav');
    writeFileSync(audio, toneWav(0.2, 8000));
    const opts = { model, whisperBin: bin, cacheDir: join(dir, 'cache'), onDownloadProgress: () => {} };
    await expect(transcribe(audio, { ...opts, prompt: 'Acme, SaaS' })).rejects.toThrow(/exited with code 3/);
    const args = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.slice(args.indexOf('--prompt'), args.indexOf('--prompt') + 2)).toEqual(['--prompt', 'Acme, SaaS.']);
    expect(args).not.toContain('--carry-initial-prompt');
    rmSync(argsFile);
    await expect(transcribe(audio, opts)).rejects.toThrow(/exited with code 3/);
    expect(readFileSync(argsFile, 'utf8')).not.toMatch(/--prompt|--carry-initial-prompt/);
  }, STUCK_MS);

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

// A video's audio track does not always start with the picture (a screen recording, a clip cut
// out of a longer one) and can leave a stretch out. A burn starts at the picture's first frame,
// so the words have to be counted from there too. What the tests below share:

const heard = join(dir, 'heard.wav');
const pieces = join(dir, 'pieces');
const runs = join(dir, 'whisper-runs.txt');
const listens = join(dir, 'whisper-that-listens.sh');
const clockModel = join(dir, 'clock-model.bin');
{
  // A stand-in whisper-cli: keeps a copy of each piece of audio it is given (the last one as
  // heard.wav too), counts its runs, answers with no words.
  const none = '{"result":{"language":"en"},"transcription":[]}';
  mkdirSync(pieces);
  writeFileSync(listens, `#!/bin/sh
f=''; of=''
while [ $# -gt 0 ]; do
  case "$1" in
    -f) f="$2"; shift;;
    -of) of="$2"; shift;;
    *.wav) printf '%s' '${none}' > "$1.json";;
  esac
  shift
done
echo ran >> '${runs}'
n=0; while read -r _; do n=$((n + 1)); done < '${runs}'
if [ -n "$f" ]; then cp "$f" '${heard}'; cp "$f" '${pieces}'/$n.wav; fi
if [ -n "$of" ]; then printf '%s' '${none}' > "$of.json"; fi
`);
  chmodSync(listens, 0o755);
  writeFileSync(clockModel, 'x');
}
const options = (cache: string) => ({ model: clockModel, whisperBin: listens, cacheDir: join(dir, cache), onDownloadProgress: () => {} });
const whisperRuns = () => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').length : 0);

/** Audio as 16 kHz mono samples: its length, the loudest sample of a stretch, where a tone starts. */
function samplesOf(file: string) {
  const { pcm, sampleRate } = parseWav(readFileSync(file));
  expect(sampleRate).toBe(16000);
  const loud = (fromS: number, toS: number) => {
    let peak = 0;
    for (let i = Math.round(fromS * sampleRate); i < Math.round(toS * sampleRate); i++) peak = Math.max(peak, Math.abs(pcm[i] ?? 0));
    return peak;
  };
  /** Seconds to the first sample over 2000 at or after `afterS`. The fixtures' tones reach 11000 and more. */
  const toneAt = (afterS = 0) => pcm.findIndex((x, i) => i >= afterS * sampleRate && Math.abs(x) > 2000) / sampleRate;
  return { pcm, seconds: pcm.length / sampleRate, loud, toneAt };
}
/** What the stand-in whisper was given last. */
const listened = () => samplesOf(heard);

/** The first audio track as ffmpeg alone decodes it for whisper: nothing added, nothing moved. */
function plainDecode(file: string): Buffer {
  // stderr is kept for the error should it fail, not shown: ffmpeg remarks on the odd timestamps
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', '-'],
    { maxBuffer: 1 << 26, timeout: STUCK_MS, stdio: ['ignore', 'pipe', 'pipe'] });
}
const bytes = (pcm: Int16Array) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length * 2);

const entry = (cache: string) => {
  const folder = join(dir, cache, 'transcripts');
  const names = readdirSync(folder).filter((n) => n.endsWith('.json'));
  expect(names).toHaveLength(1);
  return join(folder, names[0]!);
};
type Entry = { clock?: string; transcript: { clock?: string; words: unknown[] } };
const stored = (cache: string) => JSON.parse(readFileSync(entry(cache), 'utf8')) as Entry;
/**
 * Makes a cache entry look like one written before transcripts said what their times count from,
 * with a word to know it by. A new entry says so inside its transcript, and nowhere else.
 */
function age(cache: string): Entry {
  const e = stored(cache);
  expect(e.transcript.clock).toBe('picture');
  expect(e).not.toHaveProperty('clock');
  delete e.transcript.clock;
  e.transcript.words = [{ text: 'kept', startMs: 100, endMs: 300, confidence: null }];
  writeFileSync(entry(cache), JSON.stringify(e));
  return e;
}
/** That entry as it is once kept: all of it, with what its times count from said in the transcript. */
const marked = (old: Entry): Entry => ({ ...old, transcript: { ...old.transcript, clock: 'picture' } });

let copies = 0;
/**
 * The same video as a later run finds it. A process keeps what it learned of a file's audio, so
 * within one process only a copy is a file not yet looked at. The cache goes by content: the
 * copy has the same entry.
 */
function unseen(video: string): string {
  const copy = join(dir, `unseen-${copies++}-${basename(video)}`);
  copyFileSync(video, copy);
  return copy;
}

const nowhere = join(dir, 'path-with-nothing');
const watched = join(dir, 'path-that-tells');
const lookups = join(dir, 'ffmpeg-asked.txt');
{
  // Two stand-ins for the PATH: a folder with no ffmpeg in it, and one whose ffmpeg and ffprobe
  // only note that they were asked, and fail.
  mkdirSync(nowhere);
  mkdirSync(watched);
  for (const name of ['ffmpeg', 'ffprobe']) {
    writeFileSync(join(watched, name), `#!/bin/sh\necho ${name} >> '${lookups}'\nexit 1\n`);
    chmodSync(join(watched, name), 0o755);
  }
}
const lookedWith = () => (existsSync(lookups) ? readFileSync(lookups, 'utf8').trim().split('\n') : []);

const noted = join(dir, 'path-that-notes');
const shortens = join(dir, 'path-that-shortens');
const ffmpegRuns = join(dir, 'ffmpeg-runs.txt');
const shortened = join(dir, 'listings-shortened.txt');
if (hasFfmpeg) {
  // Two stand-ins that go ahead of the real ffmpeg on the PATH and hand their work to it. One
  // notes the arguments of each run first. The other takes the last frame off a listing of frames
  // that the run wrote to a file, so that the listing and the samples no longer add up.
  const real = (spawnSync('/bin/sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).stdout ?? '').trim();
  mkdirSync(noted);
  writeFileSync(join(noted, 'ffmpeg'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${ffmpegRuns}'\nexec '${real}' "$@"\n`);
  mkdirSync(shortens);
  writeFileSync(join(shortens, 'ffmpeg'), `#!/bin/sh
'${real}' "$@" || exit $?
a=''; b=''
for x in "$@"; do
  if [ "x$a" = x-f ] && [ "x$b" = xframecrc ] && [ -f "$x" ]; then
    sed '$d' "$x" > "$x.cut" && mv "$x.cut" "$x" && echo "$x" >> '${shortened}'
  fi
  a="$b"; b="$x"
done
`);
  for (const folder of [noted, shortens]) chmodSync(join(folder, 'ffmpeg'), 0o755);
}
/** The arguments of each run the noting stand-in was asked for, a run a line. */
const ffmpegAsked = () => (existsSync(ffmpegRuns) ? readFileSync(ffmpegRuns, 'utf8').trim().split('\n') : []);
const listingsShortened = () => (existsSync(shortened) ? readFileSync(shortened, 'utf8').trim().split('\n').length : 0);
/** Runs with that folder as the whole PATH. Tests of one file run one after the other. */
async function withPath<T>(folder: string, fn: () => Promise<T>): Promise<T> {
  const path = process.env.PATH;
  process.env.PATH = folder;
  try {
    return await fn();
  } finally {
    process.env.PATH = path;
  }
}
/** Runs with the stand-in ffmpeg of that folder ahead of the real tools. */
const ahead = <T>(folder: string, fn: () => Promise<T>) => withPath(`${folder}${delimiter}${process.env.PATH ?? ''}`, fn);
/** As root no folder can be shut against writing, and those tests would show nothing. */
const root = process.getuid?.() === 0;

// Needs ffmpeg only to read WAV files, which the tests write themselves.
describe.skipIf(!hasFfmpeg)('a transcript of a sound file', () => {
  const said = join(dir, 'tone.wav');
  const nothing = join(dir, 'nothing.wav');
  const faint = join(dir, 'faint.wav');
  beforeAll(() => {
    writeFileSync(said, toneWav(1, 8000));
    writeFileSync(nothing, wav(new Array<number>(16000).fill(0), 16000, false));
    // Peaks at 8 of 32767, which is -72 dB: far under any voice, 18 dB over nothing at all.
    writeFileSync(faint, toneWav(1, 8));
  });

  it('gives whisper a sound file as it is', async () => {
    const before = whisperRuns();
    const t = await transcribe(said, options('cache-said'));
    expect(whisperRuns()).toBe(before + 1);
    expect(bytes(listened().pcm).equals(bytes(samplesOf(said).pcm)), 'sample for sample the file').toBe(true);
    expect(t).toMatchObject({ clock: 'picture', words: [], meta: { audioMs: 1000, cached: false } });
  }, STUCK_MS);

  it('does not run whisper on audio with nothing recorded in it', async () => {
    const before = whisperRuns();
    const t = await transcribe(nothing, options('cache-nothing'));
    expect(whisperRuns(), 'whisper is not run').toBe(before);
    expect(t.words).toEqual([]);
    expect(t.meta).toMatchObject({ audioMs: 1000 });
  }, STUCK_MS);

  it('still gives whisper a recording that is only very quiet', async () => {
    const before = whisperRuns();
    await transcribe(faint, options('cache-faint'));
    expect(whisperRuns()).toBe(before + 1);
  }, STUCK_MS);

  it('keeps a transcript cached before the clock was recorded, says so in the entry, and does not look again', async () => {
    const o = options('cache-sound-kept');
    await transcribe(said, o);
    const before = whisperRuns();
    const old = age('cache-sound-kept');
    const again = await transcribe(unseen(said), o);
    expect(again).toMatchObject({ clock: 'picture', words: [{ text: 'kept' }], meta: { cached: true } });
    expect(whisperRuns(), 'whisper is not asked again').toBe(before);
    expect(stored('cache-sound-kept'), 'the entry as it was, and what its times count from').toEqual(marked(old));
    // The next run goes by what the entry says: ffmpeg is not asked about the audio.
    const asked = lookedWith().length;
    const third = await withPath(watched, () => transcribe(unseen(said), o));
    expect(third).toMatchObject({ clock: 'picture', words: [{ text: 'kept' }], meta: { cached: true } });
    expect(lookedWith().length, 'neither ffmpeg nor ffprobe is run').toBe(asked);
    expect(whisperRuns()).toBe(before);
  }, STUCK_MS);

  it.skipIf(root)('serves a kept transcript when its cache entry cannot be rewritten', async () => {
    const o = options('cache-kept-shut');
    await transcribe(said, o);
    const before = whisperRuns();
    age('cache-kept-shut');
    const file = entry('cache-kept-shut');
    const old = readFileSync(file, 'utf8');
    chmodSync(join(dir, 'cache-kept-shut', 'transcripts'), 0o555);
    try {
      const t = await transcribe(unseen(said), o);
      expect(t).toMatchObject({ clock: 'picture', words: [{ text: 'kept' }], meta: { cached: true } });
      expect(whisperRuns(), 'whisper is not asked again').toBe(before);
      expect(readFileSync(file, 'utf8'), 'the entry could not be written').toBe(old);
    } finally {
      chmodSync(join(dir, 'cache-kept-shut', 'transcripts'), 0o755);
    }
  }, STUCK_MS);

  it.skipIf(root)('returns the transcript when the cache folder cannot be written', async () => {
    const folder = join(dir, 'cache-shut');
    mkdirSync(folder);
    chmodSync(folder, 0o555);
    try {
      const before = whisperRuns();
      const t = await transcribe(said, options('cache-shut'));
      expect(t).toMatchObject({ clock: 'picture', words: [], meta: { audioMs: 1000, cached: false } });
      expect(whisperRuns()).toBe(before + 1);
      expect(readdirSync(folder), 'nothing could be written').toEqual([]);
    } finally {
      chmodSync(folder, 0o755);
    }
  }, STUCK_MS);
});

/** ffmpeg inputs: a small blank picture, and a voice that says a 200 Hz tone when `when` holds. */
const picture = (seconds: number, fps = 25) => ['-f', 'lavfi', '-i', `color=s=16x16:r=${fps}:d=${seconds}`];
const voice = (when: string, seconds: number, cut = '') => ['-f', 'lavfi', '-i', `aevalsrc='0.5*sin(2*PI*200*t)*(${when})':s=48000:d=${seconds}${cut}`];
const make = (file: string, ...args: string[]) => {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, file], { timeout: STUCK_MS });
};

// These fixtures are Matroska with a JPEG picture and uncompressed stereo sound. The tones come
// out of the mix to mono at 11585 of 32767; every check for a tone asks for 5000.
const hasMatroska = ffmpegHas('-encoders', 'mjpeg') && ffmpegHas('-muxers', 'matroska');
describe.skipIf(!hasMatroska)('the clock of a transcript', () => {
  const MKV = ['-c:v', 'mjpeg', '-c:a', 'pcm_s16le', '-ac', '2'];
  const inPlace = join(dir, 'in-place.mkv');
  const late = join(dir, 'late.mkv');
  const holed = join(dir, 'holed.mkv');
  const longHole = join(dir, 'long-hole.mkv');
  // Made here and not in the block's body: that body runs even when the block is skipped.
  beforeAll(() => {
    // Two seconds of picture, and a voice track of 1.5 s with its tone half a second into it.
    // The track starts with the picture, or 0.3 s, 40 ms, 60 ms after it.
    for (const [file, lateS] of [[inPlace, 0], [late, 0.3], [join(dir, 'late-40.mkv'), 0.04], [join(dir, 'late-60.mkv'), 0.06]] as const) {
      make(file, ...picture(2), ...(lateS ? ['-itsoffset', String(lateS)] : []), ...voice('between(t,0.5,0.6)', 1.5), ...MKV);
    }
    // A voice that says its tone at 0.2 s and at 1.8 s, with the stretch from 0.5 s to 1.5 s left out.
    make(holed, ...picture(2), ...voice('between(t,0.2,0.3)+between(t,1.8,1.9)', 2, ",aselect='not(between(t,0.5,1.5))'"), ...MKV);
    // 70 s of picture under a tone that never stops, with the minute from 5 s to 65 s left out.
    make(longHole, ...picture(70, 5), ...voice('1', 70, ",aselect='not(between(t,5,65))'"), ...MKV);
  }, STUCK_MS * 2);

  it('gives whisper the audio where the picture has it, with silence before a voice that starts late', async () => {
    const before = whisperRuns();
    const t = await transcribe(late, options('cache-late'));
    expect(whisperRuns(), 'whisper is asked once').toBe(before + 1);
    const { seconds, loud, toneAt } = listened();
    // 0.3 s of nothing, then the 1.5 s track: its tone is 0.8 s into the picture.
    expect(seconds).toBeCloseTo(1.8, 2);
    expect(t.meta).toMatchObject({ audioMs: 1800 });
    expect(loud(0, 0.3), 'before the track starts').toBe(0);
    expect(loud(0.5, 0.6), 'where the track alone would put its tone').toBeLessThan(50);
    expect(loud(0.82, 0.88), 'the tone where the picture has it').toBeGreaterThan(5000);
    // measured 0.8002 s; read as it comes the track has it at 0.5 s
    expect(Math.abs(toneAt() - 0.8), `the tone starts at ${toneAt()} s`).toBeLessThan(0.02);
    expect(t.clock, 'the transcript says what its times count from').toBe('picture');
  }, STUCK_MS);

  it('keeps a hole in the audio as silence, so the words after it stay where the picture has them', async () => {
    const before = whisperRuns();
    const t = await transcribe(holed, options('cache-holed'));
    expect(whisperRuns(), 'whisper is asked once').toBe(before + 1);
    const { seconds, loud, toneAt } = listened();
    expect(seconds).toBeCloseTo(2, 2);
    expect(t.meta).toMatchObject({ audioMs: 2000 });
    expect(loud(0.22, 0.28), 'the tone before the hole').toBeGreaterThan(5000);
    expect(loud(0.52, 1.5), 'the hole').toBe(0);
    expect(loud(1.82, 1.88), 'the tone after the hole, where the picture has it').toBeGreaterThan(5000);
    // measured 1.8002 s; with the hole closed up it would start at 0.8 s
    expect(Math.abs(toneAt(1) - 1.8), `the second tone starts at ${toneAt(1)} s`).toBeLessThan(0.02);
    expect(t.clock).toBe('picture');
  }, STUCK_MS);

  it('does not give whisper the pieces of a long hole, where nothing was recorded', async () => {
    const before = whisperRuns();
    const t = await transcribe(longHole, options('cache-long-hole'));
    const audioMs = (t.meta as { audioMs: number }).audioMs;
    expect(Math.abs(audioMs - 70000), `${audioMs} ms of audio`).toBeLessThan(50);
    // Cut every 28 s, the 70 s make three pieces, and the middle one lies inside the hole.
    expect(whisperRuns() - before, 'whisper is asked for the two pieces with sound').toBe(2);
    for (let n = before + 1; n <= before + 2; n++) expect(samplesOf(join(pieces, `${n}.wav`)).loud(0, 30), `piece ${n} has the tone in it`).toBeGreaterThan(5000);
    // The hole begins where the track stops. Measured: the first piece sounds until 5.012 s. A
    // frame of the track is 21 ms: with one put on the wrong side of the hole the piece would
    // sound until 4.991 s or 5.034 s.
    const first = samplesOf(join(pieces, `${before + 1}.wav`));
    expect(first.loud(4.995, 5.005), 'the tone up to the hole').toBeGreaterThan(5000);
    expect(first.loud(5.02, first.seconds), 'the first piece once the hole has begun').toBe(0);
    // The last piece ends with the audio: counted back from there, the tone comes back at 65 s (measured 65.002).
    const last = listened();
    expect(Math.abs(audioMs / 1000 - last.seconds + last.toneAt() - 65)).toBeLessThan(0.05);
  }, STUCK_MS);

  it('reads the audio of a video to its end once', async () => {
    // Decoding an hour of audio takes seconds: the samples and where the file's clock has them
    // come out of one run. The other run stops at the first frames (where the sound starts
    // against the picture). A copy, because a file already looked at is not looked at again.
    const asked = ffmpegAsked().length;
    const t = await ahead(noted, () => transcribe(unseen(late), options('cache-once')));
    expect(t).toMatchObject({ clock: 'picture', meta: { audioMs: 1800, cached: false } });
    const runs = ffmpegAsked().slice(asked);
    expect(runs.filter((args) => !args.includes('-frames:a 1')), 'runs that read the audio to its end').toHaveLength(1);
  }, STUCK_MS);

  it('uses the audio as it came, and does not claim the clock of the picture, when the listing and the samples do not add up', async () => {
    // One run of ffmpeg writes both, so they do add up. Here a stand-in takes a frame off the listing.
    const cut = listingsShortened();
    const before = whisperRuns();
    const o = options('cache-short');
    const t = await ahead(shortens, () => transcribe(unseen(late), o));
    expect(listingsShortened(), 'listings the stand-in ffmpeg shortened').toBe(cut + 1);
    expect(whisperRuns()).toBe(before + 1);
    expect(bytes(listened().pcm).equals(plainDecode(late)), 'byte for byte what ffmpeg alone decodes').toBe(true);
    expect(t.meta).toMatchObject({ audioMs: 1500, cached: false });
    expect(t, 'nothing says these times count from the picture').not.toHaveProperty('clock');
    expect(stored('cache-short').transcript, 'nor does the entry').not.toHaveProperty('clock');
    expect(stored('cache-short'), 'which says it was made of the audio as it came').toMatchObject({ asItCame: true });
    // The next run uses it as it is. Hearing the video again would end the same way, on every run.
    const next = await transcribe(unseen(late), o);
    expect(next, 'still no claim').not.toHaveProperty('clock');
    expect(next.meta).toMatchObject({ audioMs: 1500, cached: true });
    expect(whisperRuns(), 'whisper is not asked again').toBe(before + 1);
  }, STUCK_MS);

  it.each([['in place', 'in-place.mkv', 1500], ['40 ms after its place', 'late-40.mkv', 1540]])(
    'keeps a transcript cached before the clock was recorded when the audio is %s', async (_, name, audioMs) => {
      const cache = `cache-kept-${name}`;
      const o = options(cache);
      // A new transcript has the track's 1.5 s, after the 40 ms where it starts late. Old words
      // are those 40 ms out at the most, and are kept.
      expect((await transcribe(join(dir, name), o)).meta).toMatchObject({ audioMs, cached: false });
      // Its times are within 50 ms of an earlier version's: one entry, under the name that version reads.
      expect(basename(entry(cache)), 'the entry an earlier version reads').not.toContain('.picture.');
      const before = whisperRuns();
      const old = age(cache);
      const again = await transcribe(unseen(join(dir, name)), o);
      expect(again.words.map((w) => w.text)).toEqual(['kept']);
      expect(again).toMatchObject({ clock: 'picture', meta: { cached: true } });
      expect(whisperRuns(), 'whisper is not asked again').toBe(before);
      // and the entry, the same otherwise, now says what its times count from, so the audio is not looked at a second time
      expect(stored(cache)).toEqual(marked(old));
      const asked = lookedWith().length;
      const third = await withPath(watched, () => transcribe(unseen(join(dir, name)), o));
      expect(third).toMatchObject({ clock: 'picture', words: [{ text: 'kept' }], meta: { cached: true } });
      expect(lookedWith().length, 'neither ffmpeg nor ffprobe is run').toBe(asked);
    }, STUCK_MS);

  it.each([['a voice that starts 0.3 s late', 'late.mkv', 1800], ['a voice that starts 60 ms late', 'late-60.mkv', 1560], ['audio with a hole in it', 'holed.mkv', 2000]])(
    'hears a video again when its cached words count from the first sample of %s', async (_, name, audioMs) => {
      const cache = `cache-redone-${name}`;
      const o = options(cache);
      await transcribe(join(dir, name), o);
      const before = whisperRuns();
      age(cache);
      const again = await transcribe(unseen(join(dir, name)), o);
      expect(again.words, 'the old words are not served').toEqual([]);
      expect(again).toMatchObject({ clock: 'picture', meta: { cached: false, audioMs } });
      expect(whisperRuns(), 'whisper is asked again').toBe(before + 1);
      // Its times are more than 50 ms from an earlier version's: kept under a name that version does not read.
      expect(basename(entry(cache)), 'an entry of its own').toMatch(/\.picture\.json$/);
      expect(stored(cache)).toMatchObject({ transcript: { clock: 'picture', words: [] } });
    }, STUCK_MS);

  it('keeps the words of a late video beside the entry an earlier version reads, not in its place', async () => {
    // An earlier version takes any entry under the video's key, and mixes the voice as it
    // comes: these words, 0.3 s later than its own, would be out of step with it.
    const o = options('cache-beside');
    await transcribe(late, o);
    const folder = join(dir, 'cache-beside', 'transcripts');
    const [mine] = readdirSync(folder);
    expect(mine).toMatch(/\.picture\.json$/);
    const theirs = mine!.replace('.picture.json', '.json');
    const old = JSON.stringify({ transcript: { language: 'en', source: 'whisper.cpp', words: [{ text: 'old', startMs: 100, endMs: 300, confidence: null }] },
      report: { model: 'm', dtw: null, cached: false, audioMs: 1500 } });
    writeFileSync(join(folder, theirs), old);
    const before = whisperRuns();
    const again = await transcribe(late, o);
    expect(again).toMatchObject({ clock: 'picture', words: [], meta: { cached: true, audioMs: 1800 } });
    expect(whisperRuns(), 'whisper is not run again').toBe(before);
    expect(readFileSync(join(folder, theirs), 'utf8'), 'the earlier version\'s entry is as it was').toBe(old);
    // With only that entry there, the video is heard again, and the entry still stands.
    rmSync(join(folder, mine!));
    const heardAgain = await transcribe(late, o);
    expect(heardAgain).toMatchObject({ clock: 'picture', words: [], meta: { cached: false, audioMs: 1800 } });
    expect(whisperRuns()).toBe(before + 1);
    expect(readFileSync(join(folder, theirs), 'utf8')).toBe(old);
    expect(readdirSync(folder).sort()).toEqual([theirs, mine].sort());
  }, STUCK_MS);

  it('serves the transcript of a late video from the cache the next time', async () => {
    const o = options('cache-late-twice');
    const first = await transcribe(late, o);
    expect(first.meta).toMatchObject({ cached: false });
    const before = whisperRuns();
    const again = await transcribe(late, o);
    expect(whisperRuns(), 'whisper is not run again').toBe(before);
    expect(again).toMatchObject({ clock: 'picture', words: [], meta: { cached: true, audioMs: 1800 } });
  }, STUCK_MS);

  it('serves the cached words as they are when there is no ffmpeg to look at the audio with', async () => {
    const o = options('cache-unseen');
    await transcribe(late, o);
    const before = whisperRuns();
    age('cache-unseen');
    const blind = await withPath(nowhere, () => transcribe(unseen(late), o));
    expect(blind).toMatchObject({ words: [{ text: 'kept' }], meta: { cached: true } });
    expect(blind, 'nothing says these times count from the picture').not.toHaveProperty('clock');
    expect(whisperRuns()).toBe(before);
    expect(stored('cache-unseen').transcript, 'the entry is left as it was').not.toHaveProperty('clock');
    // so the question is still open the next time, and with ffmpeg back the video is heard again
    const seen = await transcribe(unseen(late), o);
    expect(seen).toMatchObject({ clock: 'picture', words: [], meta: { cached: false } });
    expect(whisperRuns()).toBe(before + 1);
  }, STUCK_MS);

  it.skipIf(root)('returns the new transcript of a late video when its old cache entry cannot be replaced', async () => {
    const o = options('cache-locked');
    await transcribe(late, o);
    const before = whisperRuns();
    age('cache-locked');
    const file = entry('cache-locked');
    const old = readFileSync(file, 'utf8');
    chmodSync(join(dir, 'cache-locked', 'transcripts'), 0o555);
    try {
      const t = await transcribe(unseen(late), o);
      expect(t).toMatchObject({ clock: 'picture', words: [], meta: { cached: false, audioMs: 1800 } });
      expect(whisperRuns()).toBe(before + 1);
      expect(readFileSync(file, 'utf8'), 'the entry could not be written').toBe(old);
    } finally {
      chmodSync(join(dir, 'cache-locked', 'transcripts'), 0o755);
    }
  }, STUCK_MS);
});

// MPEG-TS counts its time from the earliest track that is read. Read alone, as the transcriber
// reads it, the sound of such a file starts at zero wherever it is against the picture.
const hasTs = ffmpegHas('-encoders', 'aac', 'mpeg2video') && ffmpegHas('-muxers', 'mpegts');
describe.skipIf(!hasTs)('the clock of a transcript, in MPEG-TS', () => {
  const lateTs = join(dir, 'late.ts');
  const changing = join(dir, 'changing.ts');
  beforeAll(() => {
    // The late video again: 2 s of picture, a 1.5 s voice 0.3 s after it, its tone half a second in.
    make(lateTs, ...picture(2), '-itsoffset', '0.3', ...voice('between(t,0.5,0.6)', 1.5), '-c:v', 'mpeg2video', '-c:a', 'aac', '-ac', '2', '-f', 'mpegts');
    // Two seconds of stereo at 48 kHz, then two of mono at 44.1 kHz, in one stream: ffmpeg builds
    // its filters anew at the change. One tone all the way through.
    const part = (name: string, rate: number, channels: number) => {
      make(join(dir, name), '-f', 'lavfi', '-i', `aevalsrc='0.5*sin(2*PI*300*t)':s=${rate}:d=2`, '-ac', String(channels), '-c:a', 'aac', '-f', 'mpegts');
      return readFileSync(join(dir, name));
    };
    writeFileSync(changing, Buffer.concat([part('one.ts', 48000, 2), part('two.ts', 44100, 1)]));
  }, STUCK_MS * 2);

  it('puts in the silence before a voice that starts after the picture', async () => {
    const before = whisperRuns();
    const t = await transcribe(lateTs, options('cache-late-ts'));
    expect(whisperRuns(), 'whisper is asked once').toBe(before + 1);
    const { pcm, seconds, loud, toneAt } = listened();
    // Measured: 0.279 s put in (AAC's own start-up takes the rest of the 0.3 s), 1.815 s in all.
    const lead = seconds - plainDecode(lateTs).length / 2 / 16000;
    expect(lead, 'silence put in').toBeGreaterThan(0.2);
    expect(lead, 'silence put in').toBeLessThan(0.35);
    expect(loud(0, 0.2), 'before the track starts').toBe(0);
    // measured 0 and 11601
    expect(loud(0.56, 0.6), 'where the track alone would put its tone').toBeLessThan(500);
    expect(loud(0.82, 0.88), 'the tone where the picture has it').toBeGreaterThan(5000);
    // measured 0.8002 s; read alone the track has it at 0.52 s
    expect(Math.abs(toneAt() - 0.8), `the tone starts at ${toneAt()} s`).toBeLessThan(0.04);
    expect(t).toMatchObject({ clock: 'picture', meta: { audioMs: Math.round(pcm.length / 16) } });
  }, STUCK_MS);

  it('adds nothing when the audio only changes format partway', async () => {
    // Read through a filter that fills gaps, this audio came out two seconds longer: built anew
    // at the change, the filter took the two seconds so far for a late start.
    const before = whisperRuns();
    const t = await transcribe(changing, options('cache-changing'));
    expect(whisperRuns(), 'whisper is asked once').toBe(before + 1);
    const { pcm, seconds, loud } = listened();
    expect(bytes(pcm).equals(plainDecode(changing)), 'byte for byte what ffmpeg alone decodes').toBe(true);
    expect(t.clock).toBe('picture');
    // measured 4.069 s: the two parts and AAC's start-up twice
    expect(seconds).toBeGreaterThan(3.95);
    expect(seconds).toBeLessThan(4.2);
    // No 50 ms of it is without the tone, before the change (at 2.02 s), across it or after.
    // Measured: 11590 at the least in the first part, 15983 in the second. The first and last
    // tenth of a second are left out: an encoder starts up and runs out there.
    const quiet: string[] = [];
    for (let s = 0.1; s + 0.05 <= seconds - 0.1; s += 0.05) if (loud(s, s + 0.05) < 5000) quiet.push(s.toFixed(2));
    expect(quiet, '50 ms stretches without the tone, by their start in seconds').toEqual([]);
    expect(loud(1.5, 1.95), 'before the change').toBeGreaterThan(5000);
    expect(loud(2.1, 2.55), 'after the change').toBeGreaterThan(5000);
  }, STUCK_MS);
});

// Timestamps a file should not have, written with the setts bitstream filter over a clean file:
// four seconds of picture, a voice with its tone at 0.5 s and at 3 s.
// The picture's length, which those timestamps are judged against, is read with ffprobe.
const hasSetts = hasMatroska && ffmpegHas('-encoders', 'aac') && ffmpegHas('-muxers', 'mp4') && ffmpegHas('-bsfs', 'setts')
  && spawnSync('ffprobe', ['-version']).status === 0;
describe.skipIf(!hasSetts)('timestamps that are not believed', () => {
  const stray = join(dir, 'stray.mkv');
  const skipping = join(dir, 'skipping.mp4');
  const skippingMkv = join(dir, 'skipping.mkv');
  beforeAll(() => {
    const said = [...picture(4), ...voice('between(t,0.5,0.6)+between(t,3,3.1)', 4), '-c:v', 'mjpeg', '-ac', '2'];
    make(join(dir, 'clean.mkv'), ...said, '-c:a', 'pcm_s16le');
    // One packet at 0.42 s is stamped half a second ahead, and the ones after it wait there until
    // the samples have caught up: what a muxer makes of a single stray timestamp.
    make(stray, '-i', join(dir, 'clean.mkv'), '-c', 'copy', '-bsf:a', "setts=ts='if(between(TS*TB,0.42,0.9199),0.92/TB+floor((TS*TB-0.42)*10),TS)'");
    // From two seconds on every timestamp is a minute ahead. MP4, because it writes down how long
    // the picture runs; AAC, because MP4 keeps no timestamp per packet of uncompressed sound.
    make(join(dir, 'clean.mp4'), ...said, '-c:a', 'aac');
    make(skipping, '-i', join(dir, 'clean.mp4'), '-c', 'copy', '-bsf:a', "setts=ts='if(gte(TS*TB,2),TS+60/TB,TS)'");
    // Matroska writes down no length per track, only a tag with it, and the file's own length
    // is stretched to 64 s by the skipping track itself.
    make(skippingMkv, '-i', join(dir, 'clean.mkv'), '-c', 'copy', '-bsf:a', "setts=ts='if(gte(TS*TB,2),TS+60/TB,TS)'");
  }, STUCK_MS * 2);

  it('adds nothing for one timestamp that runs ahead and is taken back', async () => {
    const before = whisperRuns();
    const t = await transcribe(stray, options('cache-stray'));
    const { pcm } = listened();
    expect(bytes(pcm).equals(plainDecode(stray)), 'byte for byte what ffmpeg alone decodes').toBe(true);
    expect(t.meta).toMatchObject({ audioMs: 4000 });
    expect(whisperRuns()).toBe(before + 1);
    // Its times count from the picture all the same: the sound mix goes by that to read the track
    // by the count of its samples, as the words were.
    expect(t.clock).toBe('picture');
    // An earlier version's words for it are right too, and are kept: nothing was added.
    age('cache-stray');
    const again = await transcribe(unseen(stray), options('cache-stray'));
    expect(again.words.map((w) => w.text)).toEqual(['kept']);
    expect(again).toMatchObject({ clock: 'picture', meta: { cached: true } });
    expect(whisperRuns(), 'whisper is not asked again').toBe(before + 1);
  }, STUCK_MS);

  it('adds nothing when the timestamps ask for silence past the end of the picture', async () => {
    const before = whisperRuns();
    const t = await transcribe(skipping, options('cache-skipping'));
    const { pcm, seconds } = listened();
    expect(bytes(pcm).equals(plainDecode(skipping)), 'byte for byte what ffmpeg alone decodes').toBe(true);
    // measured 4.011 s; with the minute believed it is 64 s, in three pieces
    expect(seconds).toBeGreaterThan(3.9);
    expect(seconds).toBeLessThan(4.2);
    expect(t.meta).toMatchObject({ audioMs: Math.round(pcm.length / 16) });
    expect(whisperRuns() - before, 'whisper is asked once, for the whole of it').toBe(1);
    expect(t.clock).toBe('picture');
  }, STUCK_MS);

  it('adds nothing when the timestamps of a Matroska file ask for silence past the end of the picture', async () => {
    const before = whisperRuns();
    const t = await transcribe(skippingMkv, options('cache-skipping-mkv'));
    const { pcm, seconds } = listened();
    expect(bytes(pcm).equals(plainDecode(skippingMkv)), 'byte for byte what ffmpeg alone decodes').toBe(true);
    // measured 4.000 s; with the minute believed it is 64 s
    expect(seconds).toBeGreaterThan(3.9);
    expect(seconds).toBeLessThan(4.2);
    expect(whisperRuns() - before, 'whisper is asked once, for the whole of it').toBe(1);
    expect(t.clock).toBe('picture');
  }, STUCK_MS);
});

// MP3 at 16 kHz comes in frames of 576 samples: counted as seconds, 576.0000000000001 each, and
// the frames never added up to the samples. The audio was then used as it came, and the video
// heard again on every run.
const hasMp3 = ffmpegHas('-encoders', 'mjpeg') && ffmpegHas('-encoders', 'libmp3lame') && ffmpegHas('-muxers', 'mov');
describe.skipIf(!hasMp3)('a track in frames of 576 samples', () => {
  const lateMp3 = join(dir, 'late-mp3.mov');
  beforeAll(() => {
    make(lateMp3, ...picture(3), '-itsoffset', '0.7', ...voice('between(t,0.5,0.6)', 2), '-c:v', 'mjpeg', '-c:a', 'libmp3lame', '-ar', '16000', '-ac', '1');
  }, STUCK_MS);

  it('is put in step with the picture like any other, and served from the cache the next time', async () => {
    const o = options('cache-mp3');
    const before = whisperRuns();
    const t = await transcribe(lateMp3, o);
    expect(t.clock).toBe('picture');
    const { seconds } = listened();
    // measured 2.72 s: 0.63 s of silence, then the track with the lead-in its encoder gives it
    expect(seconds).toBeGreaterThan(2.4);
    expect(seconds).toBeLessThan(3.0);
    const again = await transcribe(lateMp3, o);
    expect(again).toMatchObject({ clock: 'picture', meta: { cached: true } });
    expect(whisperRuns(), 'whisper is asked once').toBe(before + 1);
  }, STUCK_MS);
});
