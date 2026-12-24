// OWNER: Speech team. Video → 16 kHz WAV (ffmpeg) → whisper.cpp → word timings refined on the audio.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { HEARD, HEARD_HZ, frameReader, soundClock, withSilences, type AudioFrame } from '../core/audio.js';
import type { Transcript } from '../core/types.js';
import { DEFAULT_MODEL, defaultCacheDir, dtwPresetFor, ensureModel, isModelPath, stderrDownloadProgress, type ModelProgress } from './models.js';
import { verifySpeech } from './verify.js';
import { normalizeWords } from './normalize.js';
import { FRAME_MS, envelopeDb, findSilences, refineWithSilences, silenceThreshold, type RefineReport, type Silence } from './refine.js';
import { hasDtw, parseWhisperJson, type RawWord, type WhisperJsonFull } from './whisperJson.js';

/** Bump when flags or post-processing change so stale cached transcripts are not reused. */
export const PIPELINE_VERSION = 10;
const MAX_THREADS = 4;
const HASH_CHUNK = 4 * 1024 * 1024;
/**
 * What the times of a transcript are counted from: the picture's first frame (core/audio.ts). A
 * cached one made before transcripts said so counts from the first sample of the audio track
 * instead. The two agree unless the track starts after the picture or leaves a stretch out.
 */
const CLOCK = 'picture';
/** How far from its place a cached time may be and still be kept: under what a word's timing is good to. */
const CLOCK_SLACK_S = 0.05;
/** An envelope frame at or under this is digital silence: nothing was recorded there. */
const NOTHING_DB = -90;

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
  // A transcript whose times silence moved (by more than CLOCK_SLACK_S) is kept beside the
  // entry an earlier version reads, not in its place: that version mixes the voice as it comes,
  // and would put these words out of step with it.
  const movedFile = join(cacheDir, 'transcripts', `${key}.picture.json`);
  const entry = !opts.noCache && [movedFile, cacheFile].find((f) => existsSync(f));
  if (entry) {
    try {
      const cached = JSON.parse(await readFile(entry, 'utf8')) as { transcript: Transcript; report: TranscribeReport; asItCame?: boolean };
      // An entry from before transcripts said what their times count from is kept when both
      // counts agree for this file, and says so from then on. When that cannot be told (no
      // ffmpeg to look with), it is used as it always was, and asked again the next time. One
      // this version made without being able to put it in step is used as it is.
      const moved = cached.transcript.clock === CLOCK ? false : cached.asItCame ? null : await audioMoves(videoPath).catch(() => null);
      if (moved !== true) {
        const transcript: Transcript = moved === false ? { ...cached.transcript, clock: CLOCK } : cached.transcript;
        if (moved === false && cached.transcript.clock !== CLOCK) await store(entry, { ...cached, transcript }).catch(() => undefined);
        progress(100);
        const report = { ...cached.report, cached: true };
        opts.onReport?.(report);
        return { ...transcript, meta: { ...report } };
      }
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
      // The samples, and beside them where the file's clock has each frame of them.
      const stamps = join(work, 'frames.txt');
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', videoPath, ...HEARD, wav, ...HEARD, '-f', 'framecrc', stamps]).catch((e: Error) => {
        throw new Error(`ffmpeg could not extract audio from ${videoPath} (does it have an audio track?): ${e.message}`);
      });
      progress(5);

      // In step with the picture: a word's time is then the time of the picture it is said under.
      // The two files come from one decode; should they not add up, the audio is used as it
      // came, and the transcript does not claim the picture's clock.
      const read = await readWav(wav);
      const sampleRate = read.sampleRate;
      const frames = await framesOf(stamps);
      const inStep = sampleRate === HEARD_HZ && Math.abs(frames.reduce((n, f) => n + f.samples, 0) - read.pcm.length) < 0.5
        ? await soundClock(videoPath, { frames }).catch(() => null) : null;
      const pcm = withSilences(read.pcm, inStep?.silences ?? []);
      if (pcm !== read.pcm) await writeFile(wav, wavBytes(pcm, sampleRate));
      const audioMs = Math.round((pcm.length / sampleRate) * 1000);
      const db = envelopeDb(pcm, sampleRate);
      const thresholdDb = silenceThreshold(db);
      const silences = findSilences(db, thresholdDb);
      const dips = findSilences(db, thresholdDb, 40).filter((d) => d.endMs - d.startMs < 120);

      // whisper hears words best when it writes text only (no timestamp tokens): asked for both at
      // once, small misheard plain words and names, and Turbo dropped capitals and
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
        // Nothing was recorded here (a stretch the track leaves out, a muted take): nothing to hear.
        if (db.subarray(Math.floor(from / FRAME_MS), Math.ceil(to / FRAME_MS)).every((x) => x <= NOTHING_DB)) continue;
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
      // Every word: whisper tidies as it writes, and skips a hesitant opening or a false start.
      // Wherever the audio holds speech that got no word, that stretch is heard again on its own,
      // with a little audio either side for context, and the words timed inside it are put in.
      let recovered = 0;
      const holes = speechHoles(db, rawWords).slice(0, MAX_HOLES);
      if (holes.length) {
        const files: Array<{ file: string; from: number; hole: Silence }> = [];
        for (const [h, hole] of holes.entries()) {
          const from = Math.max(0, hole.startMs - HOLE_CONTEXT_MS);
          const to = Math.min(audioMs, hole.endMs + HOLE_CONTEXT_MS);
          const file = join(work, `hole-${h}.wav`);
          await writeFile(file, wavBytes(pcm.subarray(Math.round((from * sampleRate) / 1000), Math.round((to * sampleRate) / 1000)), sampleRate));
          files.push({ file, from, hole });
        }
        // One process for all of them (the model loads once). The primer is hesitant speech in the
        // speaker's language: whisper copies its primer's manner, and here the manner wanted is
        // "write every um and false start".
        const primer = joinPrompt(prompt, VERBATIM_SEED[(detected ?? spoken).slice(0, 2)] ?? '');
        const args = ['-m', modelPath, '-l', spoken, '-t', threads, '-ojf', '-np', '-nt'];
        if (dtw) args.push('--dtw', dtw, '-nfa');
        if (primer) args.push('--prompt', primer);
        const ran = await run(bin, [...args, ...files.map((f) => f.file)]).then(() => true, () => false);
        const core = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
        for (const { file, from, hole } of ran ? files : []) {
          let json: WhisperJsonFull;
          try {
            json = JSON.parse(await readFile(`${file}.json`, 'utf8')) as WhisperJsonFull;
          } catch {
            continue;
          }
          const heard = parseWhisperJson(json, { useDtw: dtw != null && hasDtw(json) });
          for (const w of heard.words) {
            const at = w.startMs + from;
            if (at < hole.startMs - HOLE_EDGE_MS || at > hole.endMs + HOLE_EDGE_MS) continue;
            if ((w.confidence ?? 1) < HOLE_MIN_CONFIDENCE) continue;
            // a hesitation sound is speech but not a word: nobody wants "um" set in type
            if (HESITATION.test(core(w.text))) continue;
            // the same word already written right there is the same utterance, heard twice
            if (rawWords.some((x) => Math.abs(x.startMs - at) < 450 && core(x.text) === core(w.text))) continue;
            rawWords.push({ ...w, startMs: at, endMs: w.endMs == null ? null : w.endMs + from, ...(w.punctMs == null ? {} : { punctMs: w.punctMs + from }) });
            recovered++;
          }
        }
      }
      if (recovered) rawWords.sort((a, b) => a.startMs - b.startMs);
      const parsed = { language: detected, words: rawWords };

      const refined = refineWithSilences(parsed.words, silences, audioMs, { dips });
      const words = normalizeWords(refined.words);

      const transcript: Transcript = {
        language: parsed.language ?? (language === 'auto' ? 'und' : language),
        words,
        source: 'whisper.cpp',
        ...(inStep ? { clock: CLOCK } : {}),
      };
      const report: TranscribeReport = {
        ...refined.report,
        thresholdDb: Math.round(thresholdDb * 10) / 10,
        model: modelId,
        dtw: useDtw ? dtw : null,
        cached: false,
        audioMs,
      };
      transcript.meta = { ...report, ...(recovered ? { recoveredWords: recovered } : {}) };
      // A cache that cannot be written costs the next run its time, not this one its transcript.
      const far = pcm.length - read.pcm.length > CLOCK_SLACK_S * sampleRate;
      await mkdir(join(cacheDir, 'transcripts'), { recursive: true })
        .then(() => store(far ? movedFile : cacheFile, { transcript, report, ...(inStep ? {} : { asItCame: true }) })).catch(() => undefined);
      progress(100);
      opts.onReport?.(report);
      return transcript;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
}

/** Writes a cache entry whole or not at all. */
async function store(cacheFile: string, entry: object): Promise<void> {
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(entry));
  await rename(tmp, cacheFile);
}

/**
 * Whether being in step with the picture moves any of this video's audio more than CLOCK_SLACK_S
 * from where the track alone puts it. One decode, about five seconds for an hour and a quarter
 * of audio, once per entry cached by an earlier version.
 */
async function audioMoves(videoPath: string): Promise<boolean> {
  const added = (await soundClock(videoPath)).silences.reduce((n, s) => n + s.samples, 0);
  return added > CLOCK_SLACK_S * HEARD_HZ;
}

/** The frames a framecrc listing file holds, read piece by piece. */
async function framesOf(listing: string): Promise<AudioFrame[]> {
  const reader = frameReader(HEARD_HZ);
  for await (const chunk of createReadStream(listing, 'utf8')) reader.push(chunk as string);
  return reader.done().frames;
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

/** Speech that got no word: how long it must be, how loud against the speaker, how much to hear again. */
export const HOLE_MS = 220;
const HOLE_BELOW_SPEECH_DB = 14;
const HOLE_CONTEXT_MS = 1600;
const HOLE_EDGE_MS = 180;
const HOLE_MIN_CONFIDENCE = 0.3;
const MAX_HOLES = 40;

/**
 * Stretches of the audio where someone is speaking and the transcript has no word. "Speaking" is
 * judged against this speaker: frames within HOLE_BELOW_SPEECH_DB of the level the transcribed
 * words reach, for HOLE_MS or more (a dip of under 100 ms does not end a stretch). Room tone,
 * breaths and quiet handling noise sit far below that and are not speech.
 */
export function speechHoles(db: Float32Array, words: Array<{ startMs: number; endMs: number | null }>): Silence[] {
  if (words.length === 0 || db.length === 0) return [];
  const covered = new Uint8Array(db.length);
  const levels: number[] = [];
  for (const w of words) {
    const a = Math.max(0, Math.floor(w.startMs / FRAME_MS));
    const b = Math.min(db.length - 1, Math.ceil((w.endMs ?? w.startMs + 260) / FRAME_MS));
    for (let f = a; f <= b; f++) {
      covered[f] = 1;
      levels.push(db[f]!);
    }
  }
  if (levels.length < 10) return [];
  levels.sort((x, y) => x - y);
  // the level speech reaches: its upper half, so pauses inside words' spans do not drag it down
  const speech = levels[Math.floor(levels.length * 0.75)]!;
  const loud = (f: number) => db[f]! >= speech - HOLE_BELOW_SPEECH_DB;
  // a word's own neighbourhood is spoken for: DTW times run a little early or late
  const pad = Math.round(140 / FRAME_MS);
  const near = (f: number) => {
    for (let k = Math.max(0, f - pad); k <= Math.min(db.length - 1, f + pad); k++) if (covered[k]) return true;
    return false;
  };
  const out: Silence[] = [];
  const dip = Math.round(100 / FRAME_MS);
  let start = -1;
  let last = -1;
  for (let f = 0; f <= db.length; f++) {
    const on = f < db.length && loud(f) && !near(f);
    if (on) {
      if (start < 0) start = f;
      last = f;
    } else if (start >= 0 && (f === db.length || f - last > dip)) {
      if ((last - start + 1) * FRAME_MS >= HOLE_MS) out.push({ startMs: start * FRAME_MS, endMs: (last + 1) * FRAME_MS });
      start = -1;
    }
  }
  return out;
}

/** Sounds of hesitation (um, uh, er, hmm, euh, äh): heard, never captioned. */
export const HESITATION = /^(u+h+m*|u+m+|e+r+m*|h+m+|m+h*m+|a+h+|e+u+h+|e+h+m*|ä+h+m*|hein)$/i;

/** Hesitant speech per language: the manner whisper should keep when a stretch is heard again. */
const VERBATIM_SEED: Record<string, string> = {
  en: 'Um, so, I, I think, uh, yeah, you know, I mean, like, well,',
  fr: 'Euh, donc, je, je pense, euh, ouais, tu vois, enfin, genre, bon,',
  es: 'Eh, pues, yo, yo creo, eh, sí, ya sabes, o sea, bueno,',
  pt: 'Hum, então, eu, eu acho, é, sim, sabe, quer dizer, tipo, bom,',
  de: 'Ähm, also, ich, ich denke, äh, ja, weißt du, ich meine, na ja,',
  it: 'Ehm, allora, io, io penso, eh, sì, sai, cioè, tipo, beh,',
};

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
