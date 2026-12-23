// OWNER: Speech team. Video → 16 kHz WAV (ffmpeg) → whisper.cpp → word timings refined on the audio.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Transcript } from '../core/types.js';
import { DEFAULT_MODEL, defaultCacheDir, dtwPresetFor, ensureModel, isModelPath, stderrDownloadProgress, type ModelProgress } from './models.js';
import { verifySpeech } from './verify.js';
import { normalizeWords } from './normalize.js';
import { envelopeDb, findSilences, refineWithSilences, silenceThreshold, type RefineReport, type Silence } from './refine.js';
import { hasDtw, parseWhisperJson, type RawWord, type WhisperJsonFull } from './whisperJson.js';

/** Bump when flags or post-processing change so stale cached transcripts are not reused. */
export const PIPELINE_VERSION = 7;
const MAX_THREADS = 4;
const HASH_CHUNK = 4 * 1024 * 1024;

export interface WhisperOptions {
  /** whisper.cpp model name ("base", "small", "medium", "large-v3-turbo") or a path to a ggml .bin. Default "auto": Turbo (the quantized default, or the full one when installed). "verify": small checked against Turbo. */
  model?: string;
  /** Force a language ("en", "fr"); default auto-detect. */
  language?: string;
  /** Where models and transcripts are cached. Default ~/.cache/cinecap (or $CINECAP_CACHE_DIR). */
  cacheDir?: string;
  /** whisper threads, capped at 4. */
  threads?: number;
  /** 0..100 over the whole transcription (audio extraction, whisper, refinement). */
  onProgress?: (pct: number) => void;
  /** Model download progress; default prints to stderr. */
  onDownloadProgress?: (p: ModelProgress) => void;
  /** Skip the transcript cache (still writes the fresh result). */
  noCache?: boolean;
  /** whisper.cpp CLI binary. Default $CINECAP_WHISPER_BIN, else `whisper-cli` on PATH. */
  whisperBin?: string;
  /**
   * Vocabulary hint ("Acme, Lomé, SaaS") passed to whisper as its initial prompt (see vocabPrompt).
   * Part of the cache key. whisper keeps at most ~224 prompt tokens: a list of names, not prose.
   * Not carried into every 30 s window: on a 2-minute clip --carry-initial-prompt turned five
   * sentence-ending stops into commas (whisper copies the list's comma style), against two
   * without it. Names said late in a long video may need a --fix instead.
   */
  prompt?: string;
  /** Receives diagnostics about the run (also stored in `Transcript.meta`). */
  onReport?: (r: TranscribeReport) => void;
}

export interface TranscribeReport extends RefineReport {
  model: string;
  dtw: string | null;
  cached: boolean;
  audioMs: number;
}

// One whisper process at a time per Node process: whisper uses most of the machine's RAM/CPU.
let queue: Promise<unknown> = Promise.resolve();
function serialised<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

export async function transcribe(videoPath: string, opts: WhisperOptions = {}): Promise<Transcript> {
  if (!existsSync(videoPath)) throw new Error(`Input not found: ${videoPath}`);
  const requested = opts.model ?? 'auto';
  const cache = opts.cacheDir ?? defaultCacheDir();
  const installed = (name: string) => existsSync(join(cache, 'models', 'ggml-' + name + '.bin'));
  if (requested === 'verify') {
    // Two models, spliced where the second is clearly surer (see verify.ts).
    const turbo = ['large-v3-turbo', DEFAULT_MODEL].find(installed) ?? DEFAULT_MODEL;
    const primary = await transcribe(videoPath, { ...opts, model: 'small', onProgress: pct => opts.onProgress?.(pct / 2) });
    const alternate = await transcribe(videoPath, { ...opts, model: turbo,
      onReport: undefined, onProgress: pct => opts.onProgress?.(50 + pct / 2) });
    return verifySpeech(primary, alternate);
  }
  // auto: the full-precision Turbo when the user already has it, else the default (quantized Turbo).
  const model = requested === 'auto' ? (installed('large-v3-turbo') ? 'large-v3-turbo' : DEFAULT_MODEL) : requested;
  const cacheDir = opts.cacheDir ?? defaultCacheDir();
  const language = opts.language ?? 'auto';
  const progress = opts.onProgress ?? (() => {});

  const modelId = isModelPath(model) ? `${basename(model)}:${(await stat(model)).size}` : model;
  const prompt = vocabPrompt(opts.prompt);
  const key = await cacheKey(videoPath, [modelId, language, prompt, `v${PIPELINE_VERSION}`]);
  const cacheFile = join(cacheDir, 'transcripts', `${key}.json`);
  if (!opts.noCache && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as { transcript: Transcript; report: TranscribeReport };
      progress(100);
      const report = { ...cached.report, cached: true };
      opts.onReport?.(report);
      return { ...cached.transcript, meta: { ...report } };
    } catch {
      // corrupt cache entry: fall through and redo it
    }
  }

  const modelPath = await ensureModel(model, cacheDir, opts.onDownloadProgress ?? stderrDownloadProgress(model));
  const dtw = dtwPresetFor(model);

  return serialised(async () => {
    const work = await mkdtemp(join(tmpdir(), 'cinecap-speech-'));
    try {
      const wav = join(work, 'audio.wav');
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', videoPath, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]).catch((e: Error) => {
        throw new Error(`ffmpeg could not extract audio from ${videoPath} (does it have an audio track?): ${e.message}`);
      });
      progress(5);

      const { pcm, sampleRate } = await readWav(wav);
      const audioMs = Math.round((pcm.length / sampleRate) * 1000);
      const db = envelopeDb(pcm, sampleRate);
      const thresholdDb = silenceThreshold(db);
      const silences = findSilences(db, thresholdDb);
      const dips = findSilences(db, thresholdDb, 40).filter((d) => d.endMs - d.startMs < 120);

      // whisper hears words best when it writes text only (no timestamp tokens): asked for both at
      // once, small wrote "strange raining" for "strength training" and Turbo dropped capitals and
      // stops. So the text is decoded alone and DTW times the tokens. Text-only decoding moves in
      // blind 30 s steps, which would cut a word in two: the audio is cut at pauses instead, and
      // each piece is primed with the end of the one before, as whisper does for itself.
      const cuts = planChunks(silences, audioMs, dips);
      const bin = opts.whisperBin ?? process.env.CINECAP_WHISPER_BIN ?? 'whisper-cli';
      const threads = String(Math.max(1, Math.min(MAX_THREADS, opts.threads ?? MAX_THREADS)));
      const decode = async (file: string, lang: string, primer: string, done: number, share: number) => {
        const outBase = `${file}.out`;
        const args = ['-m', modelPath, '-f', file, '-l', lang, '-t', threads, '-ojf', '-of', outBase, '-pp', '-np', '-nt'];
        // DTW token timestamps need flash attention off (whisper.cpp disables DTW otherwise).
        if (dtw) args.push('--dtw', dtw, '-nfa');
        if (primer) args.push('--prompt', primer);
        await run(bin, args, (line) => {
          const m = /progress\s*=\s*(\d+)%/.exec(line);
          if (m) progress(5 + Math.round((done + (Number(m[1]) / 100) * share) * 90));
        }).catch((e: Error) => {
          throw new Error(`whisper.cpp failed (${bin}). Install it with \`brew install whisper-cpp\` or set CINECAP_WHISPER_BIN. ${e.message}`);
        });
        const json = JSON.parse(await readFile(`${outBase}.json`, 'utf8')) as WhisperJsonFull;
        const timed = dtw != null && hasDtw(json);
        return { ...parseWhisperJson(json, { useDtw: timed }), timed };
      };

      const rawWords: RawWord[] = [];
      let spoken = language;
      let detected: string | null = null;
      let useDtw = dtw != null;
      let tail = '';
      for (let i = 0; i + 1 < cuts.length; i++) {
        const [from, to] = [cuts[i]!, cuts[i + 1]!];
        const whole = cuts.length === 2;
        const file = whole ? wav : join(work, `piece-${i}.wav`);
        if (!whole) await writeFile(file, wavBytes(pcm.subarray(Math.round((from * sampleRate) / 1000), Math.round((to * sampleRate) / 1000)), sampleRate));
        const [done, share] = [from / audioMs, (to - from) / audioMs];
        let piece = await decode(file, spoken, joinPrompt(prompt, tail), done, share);
        if (!detected && piece.language) detected = piece.language;
        if (language === 'auto' && detected) spoken = detected;
        // whisper sometimes answers a hesitant opening in lower case with no punctuation at all. A
        // few punctuated words in the same language as a primer bring its usual style back.
        const seed = STYLE_SEED[(detected ?? spoken).slice(0, 2)];
        if (seed && unpunctuated(piece.words)) {
          const again = await decode(file, spoken, joinPrompt(prompt, seed), done, share);
          const ratio = again.words.length / Math.max(1, piece.words.length);
          if (!unpunctuated(again.words) && ratio > 0.7 && ratio < 1.3 && !echoes(again.words, seed)) piece = again;
        }
        useDtw &&= piece.timed;
        for (const w of piece.words) {
          rawWords.push({ ...w, startMs: w.startMs + from, endMs: w.endMs == null ? null : w.endMs + from, ...(w.punctMs == null ? {} : { punctMs: w.punctMs + from }) });
        }
        tail = piece.words.slice(-PRIMER_WORDS).map((w) => w.text).join(' ');
      }
      const parsed = { language: detected, words: rawWords };

      const refined = refineWithSilences(parsed.words, silences, audioMs, { dips });
      const words = normalizeWords(refined.words);

      const transcript: Transcript = {
        language: parsed.language ?? (language === 'auto' ? 'und' : language),
        words,
        source: 'whisper.cpp',
      };
      const report: TranscribeReport = {
        ...refined.report,
        thresholdDb: Math.round(thresholdDb * 10) / 10,
        model: modelId,
        dtw: useDtw ? dtw : null,
        cached: false,
        audioMs,
      };
      transcript.meta = { ...report };
      await mkdir(join(cacheDir, 'transcripts'), { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ transcript, report }));
      await rename(tmp, cacheFile);
      progress(100);
      opts.onReport?.(report);
      return transcript;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
}

/** A piece of audio whisper decodes in one go: under its 30 s window, cut where nobody speaks. */
export const CHUNK = { maxMs: 28000, minMs: 14000 };
/** Words of the previous piece given to the next as its primer. */
const PRIMER_WORDS = 28;

/**
 * Where to cut the audio into pieces of at most CHUNK.maxMs: the cut times, from 0 to audioMs.
 * Each cut sits in the middle of the longest pause in the allowed window, so no word is split and
 * the cut most often falls between sentences. With no pause there it uses the longest short dip,
 * and only then a blind cut.
 */
export function planChunks(silences: Silence[], audioMs: number, dips: Silence[] = []): number[] {
  const cuts = [0];
  const longest = (list: Silence[], lo: number, hi: number) =>
    list.filter((x) => x.startMs >= lo && x.endMs <= hi).sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs))[0];
  while (audioMs - cuts[cuts.length - 1]! > CHUNK.maxMs + 1500) {
    const from = cuts[cuts.length - 1]!;
    const [lo, hi] = [from + CHUNK.minMs, from + CHUNK.maxMs];
    const gap = longest(silences, lo, hi) ?? longest(dips, lo, hi) ?? longest(silences, from + 4000, hi);
    cuts.push(gap ? Math.round((gap.startMs + gap.endMs) / 2) : hi);
  }
  cuts.push(audioMs);
  return cuts;
}

/** A few punctuated words per language: the style whisper should write in. */
const STYLE_SEED: Record<string, string> = {
  en: 'Okay. So, here is the thing: it works, doesn’t it? Yes.',
  fr: 'D’accord. Alors, voilà : ça marche, n’est-ce pas ? Oui.',
  es: 'Vale. Entonces, la cosa es así: funciona, ¿verdad? Sí.',
  pt: 'Certo. Então, é o seguinte: funciona, não é? Sim.',
  de: 'Okay. Also, die Sache ist die: Es funktioniert, oder? Ja.',
  it: 'Va bene. Allora, il punto è questo: funziona, vero? Sì.',
};

/** True when a stretch of speech long enough to need punctuation has none. */
export function unpunctuated(words: Array<{ text: string }>): boolean {
  if (words.length < 12) return false;
  return !words.some((w) => /[.,!?…;:。、，]/u.test(w.text));
}

/** The primer came back as speech (whisper can repeat its prompt over a quiet opening). */
function echoes(words: Array<{ text: string }>, seed: string): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
  const head = norm(seed).split(' ').slice(0, 4).join(' ');
  return norm(words.map((w) => w.text).join(' ')).includes(head);
}

function joinPrompt(vocab: string, tail: string): string {
  return [vocab, tail].filter(Boolean).join(' ');
}

/** 16-bit mono WAV bytes for a slice of the audio. */
export function wavBytes(pcm: Int16Array, sampleRate: number): Buffer {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + pcm.length * 2, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(pcm.length * 2, 40);
  return Buffer.concat([head, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length * 2)]);
}

/**
 * The --vocab text as whisper's initial prompt. whisper copies the prompt's style: a bare "Acme"
 * gave a transcript with no punctuation at all, "Acme." kept it. So the list ends with a stop.
 */
export function vocabPrompt(vocab?: string): string {
  const t = (vocab ?? '').trim().replace(/\s+/g, ' ');
  if (!t) return '';
  return /[.!?…]["'»”’)\]]*$/.test(t) ? t : `${t}.`;
}

/** sha256 over size + first 4 MB + last 4 MB of the file + the given parts. */
export async function cacheKey(path: string, parts: string[]): Promise<string> {
  const h = createHash('sha256');
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    h.update(`size:${size}\n`);
    const head = Buffer.alloc(Math.min(HASH_CHUNK, size));
    await fh.read(head, 0, head.length, 0);
    h.update(head);
    if (size > HASH_CHUNK) {
      const tailLen = Math.min(HASH_CHUNK, size - HASH_CHUNK);
      const tail = Buffer.alloc(tailLen);
      await fh.read(tail, 0, tailLen, size - tailLen);
      h.update(tail);
    }
  } finally {
    await fh.close();
  }
  for (const p of parts) h.update(`\n${p}`);
  return h.digest('hex').slice(0, 32);
}

/** Minimal RIFF reader for 16-bit PCM (what we ask ffmpeg to write). */
export async function readWav(path: string): Promise<{ pcm: Int16Array; sampleRate: number }> {
  const buf = await readFile(path);
  return parseWav(buf);
}

export function parseWav(buf: Buffer): { pcm: Int16Array; sampleRate: number } {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a WAV file');
  let off = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bits = 16;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      if (bits !== 16) throw new Error(`Expected 16-bit PCM WAV, got ${bits}-bit`);
      if (size === 0xffffffff || body + size > buf.length) size = buf.length - body; // streamed header
      const frames = Math.floor(size / 2 / channels);
      const pcm = new Int16Array(frames);
      for (let i = 0; i < frames; i++) pcm[i] = buf.readInt16LE(body + i * 2 * channels);
      return { pcm, sampleRate };
    }
    off = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

function run(cmd: string, args: string[], onStderrLine?: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    let partial = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      tail = (tail + chunk).slice(-2000);
      if (!onStderrLine) return;
      partial += chunk;
      const lines = partial.split(/\r?\n|\r/);
      partial = lines.pop() ?? '';
      for (const l of lines) onStderrLine(l);
    });
    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${basename(cmd)} exited with code ${code}: ${tail.trim().split('\n').slice(-3).join(' | ')}`));
    });
  });
}
