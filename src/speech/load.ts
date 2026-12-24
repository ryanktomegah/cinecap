// OWNER: Speech team. Import existing transcripts: SRT, WebVTT, cinecap JSON, WhisperX JSON,
// ElevenLabs Scribe JSON. Parsing is pure (string in, Transcript out); loadTranscript reads the file.
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Transcript, Word } from '../core/types.js';
import { fillTimes, type LooseWord } from './edit.js';
import { normalizeWords } from './normalize.js';

export async function loadTranscript(path: string): Promise<Transcript> {
  const text = (await readFile(path, 'utf8')).replace(/^﻿/, '');
  const ext = extname(path).toLowerCase();
  if (ext === '.srt') return parseSrt(text);
  if (ext === '.vtt') return parseVtt(text);
  if (ext === '.json') return parseTranscriptJson(text);
  // unknown extension: sniff
  const head = text.trimStart();
  if (head.startsWith('WEBVTT')) return parseVtt(text);
  if (head.startsWith('{') || head.startsWith('[')) return parseTranscriptJson(text);
  if (/-->/.test(text)) return parseSrt(text);
  throw new Error(`Unrecognised transcript format: ${path} (expected .srt, .vtt or .json)`);
}

// ─────────────── SRT / VTT ───────────────

interface Cue {
  startMs: number;
  endMs: number;
  text: string;
}

/** "00:01:02,345", "01:02.345", "1:02:03.4" → ms */
export function parseTimestamp(ts: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(ts.trim());
  if (!m) throw new Error(`Bad timestamp: ${ts}`);
  const [, h, mi, s, frac] = m;
  const ms = frac ? Number(frac.padEnd(3, '0')) : 0;
  return ((Number(h ?? 0) * 60 + Number(mi)) * 60 + Number(s)) * 1000 + ms;
}

const TIMING = /^\s*((?:\d+:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d+:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)/;

function parseCues(text: string): Cue[] {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const ti = lines.findIndex((l) => TIMING.test(l));
    if (ti < 0) continue;
    const m = TIMING.exec(lines[ti]!)!;
    const body = lines.slice(ti + 1).join(' ');
    cues.push({ startMs: parseTimestamp(m[1]!), endMs: parseTimestamp(m[2]!), text: body });
  }
  return cues;
}

/** Strip markup: <i>, <c.x>, <v Speaker>, {\an8}, and inline VTT timestamps. */
function cleanCueText(s: string): string {
  return s
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Split cue text into words. When the cue carries VTT inline timestamps (<00:00:01.200>) they
 * time the following words; otherwise words share the cue time by character length.
 */
export function cueToWords(cue: Cue): Word[] {
  // inline timestamps (YouTube-style karaoke VTT)
  const parts = cue.text.split(/<((?:\d+:)?\d{1,2}:\d{1,2}[.,]\d{1,3})>/);
  if (parts.length > 1) {
    const words: Word[] = [];
    let t = cue.startMs;
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        t = parseTimestamp(parts[i]!);
        continue;
      }
      const ws = cleanCueText(parts[i]!).split(' ').filter(Boolean);
      const nextT = i + 1 < parts.length ? parseTimestamp(parts[i + 1]!) : cue.endMs;
      words.push(...spread(ws, t, Math.max(t, nextT)));
    }
    return words;
  }
  const ws = cleanCueText(cue.text).split(' ').filter(Boolean);
  return spread(ws, cue.startMs, cue.endMs);
}

/** Share [start, end] between words in proportion to their length (+1 for the gap). */
function spread(ws: string[], start: number, end: number): Word[] {
  const total = ws.reduce((a, w) => a + w.length + 1, 0);
  let acc = 0;
  return ws.map((w) => {
    const s = start + ((end - start) * acc) / total;
    acc += w.length + 1;
    const e = start + ((end - start) * acc) / total;
    return { text: w, startMs: Math.round(s), endMs: Math.round(e), confidence: null };
  });
}

export function parseSrt(text: string): Transcript {
  return { language: 'und', words: normalizeWords(parseCues(text).flatMap(cueToWords)), source: 'srt' };
}

export function parseVtt(text: string): Transcript {
  const lang = /^Language:\s*([\w-]+)/m.exec(text)?.[1] ?? 'und';
  // drop NOTE/STYLE/REGION blocks (they never contain a timing line, so parseCues skips them)
  return { language: lang, words: normalizeWords(parseCues(text).flatMap(cueToWords)), source: 'vtt' };
}

// ─────────────── JSON flavours ───────────────

type Json = Record<string, unknown>;
const isObj = (x: unknown): x is Json => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

export function parseTranscriptJson(text: string): Transcript {
  const data: unknown = JSON.parse(text);
  // cinecap JSON: tagged by `cinecap transcribe`, or any word list using startMs. Only some words
  // need a time: an agent may add {"text": "…"} entries, which fillTimes places.
  if (isObj(data) && Array.isArray(data.words) && (data.format === 'cinecap-transcript' || data.words.some((w) => isObj(w) && 'startMs' in w))) {
    return fromCinecap(data);
  }
  if (isObj(data) && Array.isArray(data.segments)) return fromWhisperX(data);
  if (isObj(data) && Array.isArray(data.words)) return fromScribe(data);
  if (isObj(data) && Array.isArray(data.transcription)) throw new Error('This is raw whisper.cpp JSON; run cinecap on the video instead, or export WhisperX/cinecap JSON.');
  throw new Error('Unrecognised transcript JSON (expected cinecap, WhisperX or ElevenLabs Scribe)');
}

function fromCinecap(d: Json): Transcript {
  // Edited by hand or by an agent: untouched words keep their times, new or split words are
  // placed between them (see fillTimes) before the usual clean-up.
  const loose: LooseWord[] = (d.words as unknown[]).filter(isObj).map((w) => ({
    text: String(w.text ?? ''),
    startMs: num(w.startMs),
    endMs: num(w.endMs),
    confidence: num(w.confidence),
  }));
  const t: Transcript = { language: typeof d.language === 'string' ? d.language : 'und', words: normalizeWords(fillTimes(loose)), source: typeof d.source === 'string' ? d.source : 'json' };
  if (d.clock === 'picture') t.clock = 'picture';
  if (isObj(d.meta)) t.meta = d.meta;
  return t;
}

/** WhisperX: segments[].words[] with {word, start, end, score}; numerals may lack start/end. */
function fromWhisperX(d: Json): Transcript {
  const raw: Array<{ text: string; start: number | null; end: number | null; conf: number | null }> = [];
  for (const seg of d.segments as unknown[]) {
    if (!isObj(seg)) continue;
    const segStart = num(seg.start);
    const segEnd = num(seg.end);
    if (Array.isArray(seg.words) && seg.words.length > 0) {
      const ws = seg.words.filter(isObj);
      ws.forEach((w, k) => {
        raw.push({
          text: String(w.word ?? w.text ?? '').trim(),
          start: num(w.start) ?? (k === 0 ? segStart : null),
          end: num(w.end) ?? (k === ws.length - 1 ? segEnd : null),
          conf: num(w.score) ?? num(w.probability),
        });
      });
    } else if (typeof seg.text === 'string' && segStart != null && segEnd != null) {
      // segment without word timings: spread like a subtitle cue
      for (const w of cueToWords({ startMs: segStart * 1000, endMs: segEnd * 1000, text: seg.text }))
        raw.push({ text: w.text, start: w.startMs / 1000, end: w.endMs / 1000, conf: null });
    }
  }
  fillMissingTimes(raw);
  const words = raw.map((w) => ({ text: w.text, startMs: (w.start ?? 0) * 1000, endMs: (w.end ?? w.start ?? 0) * 1000, confidence: w.conf }));
  return { language: typeof d.language === 'string' ? d.language : 'und', words: normalizeWords(words), source: 'whisperx' };
}

/** ElevenLabs Scribe: words[] with {text, start, end, type: word|spacing|audio_event}, seconds. */
function fromScribe(d: Json): Transcript {
  const raw: Array<{ text: string; start: number | null; end: number | null; conf: number | null }> = [];
  for (const w of d.words as unknown[]) {
    if (!isObj(w)) continue;
    const type = typeof w.type === 'string' ? w.type : 'word';
    if (type === 'spacing' || type === 'audio_event') continue;
    const t = String(w.text ?? '').trim();
    if (!t) continue;
    const lp = num(w.logprob);
    const entry = { text: t, start: num(w.start), end: num(w.end), conf: lp != null ? Math.round(Math.exp(lp) * 1000) / 1000 : null };
    // Scribe may emit punctuation as its own "word": glue it to the previous word
    const prev = raw[raw.length - 1];
    if (prev && /^[\p{P}]+$/u.test(t) && !/^[«“(¿¡]/u.test(t)) prev.text += t;
    else raw.push(entry);
  }
  fillMissingTimes(raw);
  const code = typeof d.language_code === 'string' ? d.language_code : typeof d.language === 'string' ? d.language : 'und';
  const lang = ISO3[code.toLowerCase()] ?? code;
  const words = raw.map((w) => ({ text: w.text, startMs: (w.start ?? 0) * 1000, endMs: (w.end ?? w.start ?? 0) * 1000, confidence: w.conf }));
  return { language: lang, words: normalizeWords(words), source: 'elevenlabs' };
}

/** Scribe reports ISO 639-3 codes; the rest of cinecap uses 2-letter codes. */
const ISO3: Record<string, string> = { eng: 'en', fra: 'fr', spa: 'es', deu: 'de', ger: 'de', por: 'pt', ita: 'it', nld: 'nl', ara: 'ar', ewe: 'ee' };

/** Interpolate missing start/end (seconds) from neighbours. */
function fillMissingTimes(raw: Array<{ start: number | null; end: number | null }>): void {
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i]!;
    if (w.start == null) {
      w.start = i > 0 ? (raw[i - 1]!.end ?? raw[i - 1]!.start) : null;
    }
    if (w.end == null) {
      let k = i + 1;
      while (k < raw.length && raw[k]!.start == null) k++;
      const nextStart = k < raw.length ? raw[k]!.start : null;
      if (nextStart != null && w.start != null) {
        // share the gap evenly between this word and the untimed words up to the next timed one
        w.end = w.start + (nextStart - w.start) / (k - i);
      } else w.end = w.start;
    }
  }
  // words still missing a start (leading untimed): take the first known time
  const firstKnown = raw.find((w) => w.start != null)?.start ?? 0;
  for (const w of raw) {
    if (w.start == null) w.start = firstKnown;
    if (w.end == null) w.end = w.start;
  }
}
