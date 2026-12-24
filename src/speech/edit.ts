// OWNER: Speech team. Transcript corrections that keep word timing, built for the user's AI agent
// (Claude Code, Codex…): it knows the names and jargon whisper got wrong, cinecap knows when each
// word was said. Three ways in, all pure:
// - applyFixes(words, fixes): phrase-level "wrong=right" replacement over the word stream
// - fillTimes(words): an edited transcript where some words lost (or never had) their times
// - formatTranscriptJson / transcriptText: what `cinecap transcribe` writes and prints
import type { Transcript, Word } from '../core/types.js';
import { normalizeWords } from './normalize.js';

export interface TranscriptFix {
  /** Words as the transcript has them. Case and punctuation do not matter. */
  from: string;
  /** What to show instead; may have more or fewer words, or be empty to delete the words. */
  to: string;
}

export interface FixReport {
  fix: TranscriptFix;
  /** How many places the fix replaced. */
  matches: number;
}

/** A word as an edited transcript may hold it: times are optional. */
export interface LooseWord {
  text: string;
  startMs?: number | null;
  endMs?: number | null;
  confidence?: number | null;
}

/** A new word gets at least this long when it is placed in a pause. */
const MIN_INSERT_MS = 120;
/** …and at most this long, so one new word never fills a two-second pause. */
const MAX_INSERT_MS = 400;
/** A word that has a start but no end lasts until the next word, at most this long. */
const MAX_OPEN_END_MS = 1000;

/** The letters and digits of a word, lower-cased: the part a fix matches on. */
export function wordKey(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Split on ordinary whitespace only: no-break spaces hold numbers like "10 000" together. */
function tokens(text: string): string[] {
  return text.split(/[ \t\r\n]+/).filter((t) => t.length > 0);
}

/** "Akme=Acme" → { from: "Akme", to: "Acme" }. Splits on the first "=" ("a=>b" also works). */
export function parseFix(spec: string): TranscriptFix {
  const at = spec.indexOf('=');
  if (at < 0) throw new Error(`--fix "${spec}": expected wrong=right, e.g. --fix "Akme=Acme"`);
  const from = spec.slice(0, at).trim();
  const to = spec.slice(at + 1).replace(/^>/, '').trim();
  if (!wordKey(from)) throw new Error(`--fix "${spec}": the part before "=" needs at least one letter or digit`);
  return { from, to };
}

const LEAD = /^[^\p{L}\p{N}]+/u;
const TRAIL = /[^\p{L}\p{N}]+$/u;
const leadOf = (t: string) => LEAD.exec(t)?.[0] ?? '';
const trailOf = (t: string) => TRAIL.exec(t)?.[0] ?? '';

/** Split [startMs, endMs] across words by their letter count (contiguous, integer ms). */
function spread(texts: string[], startMs: number, endMs: number, confidence: number | null = null): Word[] {
  const weights = texts.map((t) => Math.max(1, wordKey(t).length));
  const total = weights.reduce((a, b) => a + b, 0);
  const span = Math.max(0, endMs - startMs);
  let acc = 0;
  return texts.map((text, k) => {
    const s = startMs + Math.round((span * acc) / total);
    acc += weights[k]!;
    const e = k === texts.length - 1 ? endMs : startMs + Math.round((span * acc) / total);
    return { text, startMs: s, endMs: Math.max(s, e), confidence };
  });
}

/**
 * The new words for one matched span. Edge words the fix leaves alone (same letters) keep their
 * own timing, so context words can be written into a fix freely; the changed middle gets the
 * time of the words it replaces, split by letter count. A pure insertion (nothing in the middle
 * to replace) comes back untimed for fillTimes to place.
 */
function replaceSpan(old: Word[], fix: TranscriptFix): LooseWord[] {
  const fromTok = tokens(fix.from);
  const toTok = tokens(fix.to);
  if (toTok.length === 0) return [];

  // Punctuation the fix did not mention stays: "Akme," with Akme=Acme becomes "Acme,".
  const first = old[0]!.text;
  const last = old[old.length - 1]!.text;
  if (!leadOf(fromTok[0]!) && !leadOf(toTok[0]!)) toTok[0] = leadOf(first) + toTok[0]!;
  const z = toTok.length - 1;
  if (!trailOf(fromTok[fromTok.length - 1]!) && !trailOf(toTok[z]!)) toTok[z] = toTok[z]! + trailOf(last);
  // So does a sentence-start capital when the fix was written all lower-case.
  const lead = leadOf(toTok[0]!);
  const body = toTok[0]!.slice(lead.length);
  const oldBody = first.slice(leadOf(first).length);
  const fromBody = fromTok[0]!.slice(leadOf(fromTok[0]!).length);
  if (/^\p{Lu}/u.test(oldBody) && /^\p{Ll}/u.test(fromBody) && body === body.toLowerCase() && /^\p{Ll}/u.test(body)) {
    toTok[0] = lead + body[0]!.toUpperCase() + body.slice(1);
  }

  let p = 0;
  while (p < old.length && p < toTok.length && wordKey(old[p]!.text) && wordKey(old[p]!.text) === wordKey(toTok[p]!)) p++;
  let s = 0;
  while (
    s < old.length - p &&
    s < toTok.length - p &&
    wordKey(old[old.length - 1 - s]!.text) &&
    wordKey(old[old.length - 1 - s]!.text) === wordKey(toTok[toTok.length - 1 - s]!)
  ) s++;

  const out: LooseWord[] = [];
  for (let k = 0; k < p; k++) out.push({ ...old[k]!, text: toTok[k]! });
  out.push(...alignMiddle(old.slice(p, old.length - s), toTok.slice(p, toTok.length - s)));
  for (let k = s; k > 0; k--) out.push({ ...old[old.length - k]!, text: toTok[toTok.length - k]! });
  return out;
}

/**
 * Inside a fix, words that stay the same (same letters, same order: longest common subsequence)
 * keep their own time too; each changed stretch between them takes the time of the old words it
 * replaces. "and the bakers" → "with the cooks" keeps "the" where it was said.
 */
function alignMiddle(old: Word[], neu: string[]): LooseWord[] {
  const a = old.map((w) => wordKey(w.text));
  const b = neu.map(wordKey);
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] && a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: LooseWord[] = [];
  let i0 = 0;
  let j0 = 0;
  const flush = (i1: number, j1: number) => {
    const o = old.slice(i0, i1);
    const n = neu.slice(j0, j1);
    if (n.length && o.length) out.push(...spread(n, o[0]!.startMs, o[o.length - 1]!.endMs));
    else for (const text of n) out.push({ text, confidence: null });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] && a[i] === b[j]) {
      flush(i, j);
      out.push({ ...old[i]!, text: neu[j]! });
      i0 = ++i;
      j0 = ++j;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i++;
    else j++;
  }
  flush(a.length, b.length);
  return out;
}

/**
 * Apply "wrong=right" fixes, in order, to every place each one matches (left to right, no
 * overlaps). A match is a run of whole words whose letters and digits, joined, equal the fix's
 * left side: case and punctuation do not matter, and "Akme Corp" also matches "AkmeCorp" or
 * "Ak-me Corp." The right side keeps the run's start and end; see replaceSpan for the rest.
 */
export function applyFixes(words: Word[], fixes: TranscriptFix[]): { words: Word[]; report: FixReport[] } {
  let cur = words;
  const report: FixReport[] = [];
  for (const fix of fixes) {
    const target = wordKey(fix.from);
    const keys = cur.map((w) => wordKey(w.text));
    const out: LooseWord[] = [];
    let matches = 0;
    for (let i = 0; i < cur.length; ) {
      let end = -1;
      if (keys[i]) {
        let acc = '';
        for (let j = i; j < cur.length && acc.length < target.length; j++) {
          acc += keys[j]!;
          if (!target.startsWith(acc)) break;
          if (acc === target && keys[j]) end = j;
        }
      }
      if (end < 0) {
        out.push(cur[i]!);
        i++;
        continue;
      }
      out.push(...replaceSpan(cur.slice(i, end + 1), fix));
      matches++;
      i = end + 1;
    }
    report.push({ fix, matches });
    if (matches) cur = normalizeWords(fillTimes(out));
  }
  return { words: cur, report };
}

const isTime = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * Give every word of an edited transcript a time without moving the words that kept theirs:
 * - a word whose text holds spaces ("end to end") becomes separate words over its time;
 * - neighbours that share the very same start and end (a copied time) split it by letters;
 * - a word with a start but no end lasts until the next word (at most 1 s);
 * - words with no time are placed between their timed neighbours: in the pause between them
 *   when there is room (≥ 120 ms each, ≤ 400 ms each, right after the previous word), otherwise
 *   they share the previous word's time (its start stays). At the very start or end they go
 *   just before the first / after the last timed word.
 * Throws when no word has a time at all. Output is in input order; run normalizeWords after.
 */
export function fillTimes(input: LooseWord[]): Word[] {
  // 1. Expand multi-word entries; parts share the entry's time for step 2 to split.
  const items: LooseWord[] = [];
  for (const w of input) {
    for (const text of tokens(typeof w.text === 'string' ? w.text : '')) items.push({ ...w, text });
  }
  if (items.length === 0) return [];
  const start: Array<number | null> = items.map((w) => (isTime(w.startMs) ? w.startMs : null));
  if (start.every((s) => s == null)) {
    throw new Error('No word in this transcript has a time (startMs). Keep the times cinecap wrote; only new words may leave them out.');
  }
  const end: Array<number | null> = items.map((w, k) => (start[k] != null && isTime(w.endMs) ? Math.max(start[k]!, w.endMs) : null));
  const conf = items.map((w) => (isTime(w.confidence) ? w.confidence : null));

  // 2. Open ends: until the next timed start, at most MAX_OPEN_END_MS.
  for (let k = 0; k < items.length; k++) {
    if (start[k] == null || end[k] != null) continue;
    let next: number | null = null;
    for (let j = k + 1; j < items.length && next == null; j++) if (start[j] != null && start[j]! > start[k]!) next = start[j]!;
    end[k] = Math.min(next ?? start[k]! + 300, start[k]! + MAX_OPEN_END_MS);
  }

  const out: Array<Word | null> = items.map((w, k) =>
    start[k] == null ? null : { text: w.text, startMs: start[k]!, endMs: end[k]!, confidence: conf[k]! },
  );

  // 3. Runs sharing one copied time split it by letters.
  for (let k = 0; k < out.length; ) {
    const w = out[k];
    let j = k + 1;
    if (w) while (j < out.length && out[j] && out[j]!.startMs === w.startMs && out[j]!.endMs === w.endMs) j++;
    if (w && j - k > 1) {
      const parts = spread(out.slice(k, j).map((x) => x!.text), w.startMs, w.endMs);
      parts.forEach((p, m) => (out[k + m] = { ...p, confidence: out[k + m]!.confidence }));
    }
    k = w ? j : k + 1;
  }

  // 4. Untimed runs.
  for (let a = 0; a < out.length; ) {
    if (out[a]) {
      a++;
      continue;
    }
    let b = a;
    while (b + 1 < out.length && !out[b + 1]) b++;
    const texts = items.slice(a, b + 1).map((w) => w.text);
    const n = texts.length;
    const prev = a > 0 ? out[a - 1]! : null;
    const next = b + 1 < out.length ? out[b + 1]! : null;
    if (prev && next && next.startMs - prev.endMs < MIN_INSERT_MS * n) {
      // No room: share the previous word's time, keeping its start.
      const shared = spread([prev.text, ...texts], prev.startMs, Math.max(prev.endMs, next.startMs));
      out[a - 1] = { ...shared[0]!, confidence: prev.confidence };
      shared.slice(1).forEach((w, m) => (out[a + m] = w));
    } else if (prev) {
      const room = next ? next.startMs - prev.endMs : MAX_INSERT_MS * n;
      spread(texts, prev.endMs, prev.endMs + Math.min(room, MAX_INSERT_MS * n)).forEach((w, m) => (out[a + m] = w));
    } else if (next && next.startMs >= MIN_INSERT_MS * n) {
      const from = next.startMs - Math.min(next.startMs, MAX_INSERT_MS * n);
      spread(texts, from, next.startMs).forEach((w, m) => (out[a + m] = w));
    } else if (next) {
      // Words before a first word that starts at 0: share its time, keeping its end.
      const shared = spread([...texts, next.text], next.startMs, next.endMs);
      shared.slice(0, n).forEach((w, m) => (out[a + m] = w));
      out[b + 1] = { ...shared[n]!, confidence: next.confidence };
    }
    a = b + 1;
  }
  return out as Word[];
}

/**
 * The transcript as `cinecap transcribe` prints it: the stored word texts joined by spaces,
 * a line per sentence. A --fix's left side copied from here always matches.
 */
export function transcriptText(words: Word[]): string {
  const lines: string[] = [];
  let line: string[] = [];
  for (const w of words) {
    line.push(w.text);
    if (/[.!?…]["'»”’)\]]*$/.test(w.text)) {
      lines.push(line.join(' '));
      line = [];
    }
  }
  if (line.length) lines.push(line.join(' '));
  return lines.join('\n');
}

/**
 * Cinecap transcript JSON, one word per line so an agent can edit it by hand: change a word's
 * text and it keeps its time; add {"text": "…"} with no times and fillTimes places it.
 */
export function formatTranscriptJson(t: Transcript): string {
  const head: Record<string, unknown> = { format: 'cinecap-transcript', version: 1, language: t.language, source: t.source };
  if (t.clock) head.clock = t.clock;
  if (t.meta) head.meta = t.meta;
  const lines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const words = t.words.map(
    (w, k) =>
      `    {"text": ${JSON.stringify(w.text)}, "startMs": ${w.startMs}, "endMs": ${w.endMs}, "confidence": ${w.confidence == null ? 'null' : Number(w.confidence.toFixed(3))}}${k < t.words.length - 1 ? ',' : ''}`,
  );
  return `{\n${lines.join('\n')}\n  "words": [\n${words.join('\n')}\n  ]\n}\n`;
}
