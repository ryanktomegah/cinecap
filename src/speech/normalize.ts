// OWNER: Speech team. Timing clean-up shared by every transcript source.
import type { Word } from '../core/types.js';

export const MIN_WORD_MS = 60;

/**
 * Make word timings safe for the rest of the pipeline:
 * - integer ms, non-negative, empty words dropped, text trimmed
 * - sorted by start (stable), so starts are monotonic
 * - every word at least `minMs` long when room allows (end may grow, never past the next start;
 *   when two words start almost together the next start is pushed so both get `minMs` if the
 *   second word has room to give)
 * - end ≤ next start (no overlaps)
 */
export function normalizeWords(input: Word[], minMs = MIN_WORD_MS): Word[] {
  const words: Word[] = input
    .map((w, i) => ({ w, i }))
    .filter(({ w }) => typeof w.text === 'string' && w.text.trim().length > 0)
    .map(({ w, i }) => {
      const startMs = Math.max(0, Math.round(Number.isFinite(w.startMs) ? w.startMs : 0));
      const endMs = Math.max(startMs, Math.round(Number.isFinite(w.endMs) ? w.endMs : startMs));
      return {
        i,
        w: {
          // keep no-break spaces (U+00A0, U+202F): they hold numbers like "10 000" together
          text: w.text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').replace(/[ \t\r\n]+/g, ' '),
          startMs,
          endMs,
          confidence: typeof w.confidence === 'number' && Number.isFinite(w.confidence) ? w.confidence : null,
        },
      };
    })
    .sort((a, b) => a.w.startMs - b.w.startMs || a.i - b.i)
    .map(({ w }) => w);

  for (let k = 0; k < words.length; k++) {
    const cur = words[k]!;
    const next = words[k + 1];
    if (cur.endMs - cur.startMs < minMs) cur.endMs = cur.startMs + minMs;
    if (!next) continue;
    if (next.startMs - cur.startMs < minMs) {
      // Squeezed: give `cur` its minimum by pushing `next` later, but only as far as `next` can
      // afford while keeping its own minimum (and never past the word after it).
      const after = words[k + 2];
      const nextEndCap = after ? Math.max(next.endMs, Math.min(after.startMs, next.startMs + minMs)) : Math.max(next.endMs, next.startMs + minMs);
      const pushed = Math.min(cur.startMs + minMs, Math.max(next.startMs, nextEndCap - minMs));
      next.startMs = Math.max(next.startMs, pushed);
      if (next.endMs < next.startMs) next.endMs = next.startMs;
    }
    if (cur.endMs > next.startMs) cur.endMs = next.startMs;
  }
  return words;
}
