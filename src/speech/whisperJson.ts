// OWNER: Speech team. Turns whisper.cpp `-ojf` (full JSON) output into display words. Pure.

/** A word straight out of whisper, before energy refinement. endMs null = unknown (DTW gives onsets only). */
export interface RawWord {
  text: string;
  startMs: number;
  endMs: number | null;
  confidence: number | null;
  /**
   * DTW time of the punctuation attached to the end of this word (",", "."), when DTW is on. After
   * a pause, DTW can hand the next word's real onset to this punctuation token and land the next
   * word itself one word late; refinement uses it as a second anchor.
   */
  punctMs?: number;
}

export interface WhisperJsonToken {
  text: string;
  offsets?: { from: number; to: number };
  id?: number;
  p?: number;
  /** DTW token time in centiseconds (10 ms units); -1 when DTW was not computed. */
  t_dtw?: number;
}

export interface WhisperJsonFull {
  result?: { language?: string };
  transcription?: Array<{ offsets?: { from: number; to: number }; text?: string; tokens?: WhisperJsonToken[] }>;
}

const SPECIAL = /^(\[_[A-Z]+_?\d*\]|<\|[^|]*\|>|\[_.*\])$/;
const PUNCT_ONLY = /^[\p{P}\p{S}]+$/u;
const OPENING = /^[«“‘(\[{¿¡$€£]+$/u;
const DASH_ONLY = /^[-–—]+$/;

/**
 * Assemble whisper tokens into words.
 * - A token with a leading space starts a new word; otherwise it continues the current one
 *   (" L" + "ove" + "lace" → "Lovelace", " l" + "'" + "inge" → "l'inge").
 * - A standalone punctuation token attaches to the previous word (" ?" in French → "soir?"),
 *   except opening marks (« “ ( ¿ and a spaced straight quote) which prefix the next word.
 * - Special tokens ([_BEG_], [_TT_123], <|en|>) are dropped; punctuation token times are ignored.
 * - Bracketed non-speech annotations ("[Musique]", "(applause)", "♪") are dropped.
 */
export function parseWhisperJson(json: WhisperJsonFull, opts: { useDtw: boolean }): { language: string | null; words: RawWord[] } {
  const language = json.result?.language ?? null;
  const words: Array<RawWord & { ps: number[] }> = [];
  let cur: (RawWord & { ps: number[] }) | null = null;
  let pendingPrefix = '';
  /** An opening mark with a leading space was seen: the next token starts a new word. */
  let openPending = false;
  let lastTime = 0;

  for (const seg of json.transcription ?? []) {
    for (const tok of seg.tokens ?? []) {
      const raw = tok.text ?? '';
      const body = raw.trim();
      if (!body || SPECIAL.test(body)) continue;
      const leading = /^\s/.test(raw);
      const punct = PUNCT_ONLY.test(body);
      const time = tokenStart(tok, opts.useDtw);
      const end = tokenEnd(tok);
      if (time != null && !punct) lastTime = time;

      if (punct) {
        if (leading && DASH_ONLY.test(body)) continue; // spoken dash, not part of a word
        const opening = leading && (OPENING.test(body) || body === '"' || body === "'");
        if (opening || !cur) {
          pendingPrefix += body;
          if (opening) openPending = true;
        } else {
          cur.text += body;
          if (opts.useDtw && time != null) cur.punctMs = time;
        }
        continue;
      }
      if (leading || !cur || openPending) {
        cur = { text: pendingPrefix + body, startMs: time ?? lastTime, endMs: opts.useDtw ? null : end, confidence: null, ps: [] };
        pendingPrefix = '';
        openPending = false;
        words.push(cur);
      } else {
        cur.text += pendingPrefix + body;
        pendingPrefix = '';
        if (!opts.useDtw && end != null) cur.endMs = end;
      }
      if (typeof tok.p === 'number') cur.ps.push(tok.p);
    }
  }
  if (pendingPrefix && cur) cur.text += pendingPrefix;

  return {
    language,
    words: mergeDigitGroups(dropAnnotations(words)).map(({ ps, ...w }) => ({
      ...w,
      confidence: ps.length ? round3(ps.reduce((a, b) => a + b, 0) / ps.length) : null,
    })),
  };
}

function tokenStart(tok: WhisperJsonToken, useDtw: boolean): number | null {
  if (useDtw && typeof tok.t_dtw === 'number' && tok.t_dtw >= 0) return tok.t_dtw * 10;
  return tok.offsets ? tok.offsets.from : null;
}

function tokenEnd(tok: WhisperJsonToken): number | null {
  return tok.offsets ? tok.offsets.to : null;
}

/** True when a whisper JSON has usable DTW times (whisper silently disables DTW in some configs). */
export function hasDtw(json: WhisperJsonFull): boolean {
  for (const seg of json.transcription ?? []) for (const t of seg.tokens ?? []) if (typeof t.t_dtw === 'number' && t.t_dtw >= 0) return true;
  return false;
}

function dropAnnotations<T extends { text: string }>(words: T[]): T[] {
  const out: T[] = [];
  let depth = 0;
  for (const w of words) {
    const t = w.text;
    if (/^[♪♫*]+$/.test(t) || /^♪.*♪$/.test(t)) continue;
    const opens = /^[\[(]/.test(t);
    if (depth === 0 && !opens) {
      out.push(w);
      continue;
    }
    if (opens) depth++;
    if (/[\])][\p{P}]*$/u.test(t)) depth = Math.max(0, depth - 1);
  }
  return out;
}

/**
 * French (and other locales) write thousands with a space: whisper emits "10 000" as two tokens
 * " 10" + " 000". Join them into one word with a no-break space so the number stays whole.
 */
export function mergeDigitGroups<T extends { text: string; endMs: number | null; ps?: number[]; punctMs?: number }>(words: T[]): T[] {
  const out: T[] = [];
  for (const w of words) {
    const prev = out[out.length - 1];
    if (prev && /^[$€£]?\d{1,3}(?:\u00A0\d{3})*$/.test(prev.text) && /^\d{3}(?:[.,]\d+)?[\p{P}\p{S}]*$/u.test(w.text)) {
      prev.text += `\u00A0${w.text}`;
      if (w.endMs != null) prev.endMs = w.endMs;
      if (prev.ps && w.ps) prev.ps.push(...w.ps);
      if (w.punctMs != null) prev.punctMs = w.punctMs;
      else delete prev.punctMs;
      continue;
    }
    out.push(w);
  }
  return out;
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}
