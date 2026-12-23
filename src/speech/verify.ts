import type { Transcript, Word } from '../core/types.js';
import { coreOf, endsSentence, hasDigit } from './text.js';

/** Align only shared words near the same time. Don't splice unanchored prefixes,
 * insertions or deletions into speech. Linear for time-ordered word streams. */
export function verifySpeech(primary: Transcript, alternate: Transcript): Transcript {
  const a = primary.words, b = alternate.words;
  if (primary.language !== alternate.language || !a.length || !b.length) return primary;
  const anchors: [number, number][] = [];
  let lo = 0;
  for (let i = 0; i < a.length; i++) {
    const w = a[i]!, key = coreOf(w.text);
    while (lo < b.length && b[lo]!.startMs < w.startMs - 220) lo++;
    if (!key) continue;
    let best = -1;
    for (let j = lo; j < b.length && b[j]!.startMs <= w.startMs + 220; j++) {
      if (coreOf(b[j]!.text) === key && (best < 0 ||
          Math.abs(b[j]!.startMs - w.startMs) < Math.abs(b[best]!.startMs - w.startMs))) best = j;
    }
    if (best >= 0) {
      anchors.push([i, best]);
      lo = best + 1;
    }
  }
  // A different decode of a noisy or multilingual passage is weak evidence.
  if (anchors.length < 0.55 * Math.max(a.length, b.length)) return primary;
  const spans: { start: number; end: number; from: Word[]; to: Word[] }[] = [];
  for (let k = 1; k < anchors.length; k++) {
    const [i, j] = anchors[k - 1]!, [u, v] = anchors[k]!;
    if (u - i < 2 || u - i > 4 || v - j < 2 || v - j > 4) continue;
    const from = a.slice(i + 1, u), to = b.slice(j + 1, v);
    const protectedWord = (w: Word) => w.confidence === null || hasDigit(w.text) ||
      /^(?:no|not|never|none|ne|non|pas|jamais|sans)$|n't$/i.test(coreOf(w.text));
    if ([...from, ...to].some(protectedWord) || from.slice(0, -1).some(w => endsSentence(w.text))) continue;
    if (Math.abs(from[0]!.startMs - to[0]!.startMs) > 180 ||
        Math.abs(from.at(-1)!.endMs - to.at(-1)!.endMs) > 180) continue;
    spans.push({ start: i + 1, end: u, from, to });
  }
  const out: Word[] = [];
  const changes: { atMs: number; before: string; after: string }[] = [];
  let cursor = 0;
  const phrase = (ws: Word[]) => ws.map(w => w.text).join(' ');
  const confidence = (ws: Word[]) => Math.min(...ws.map(w => w.confidence!));
  // Repeated, independently timed alternatives can disambiguate a split name.
  const support = new Map<string, number[]>();
  for (const { to } of spans) {
    if (to.length !== 1) continue;
    const key = coreOf(to[0]!.text);
    const votes = support.get(key) ?? [];
    votes.push(confidence(to));
    support.set(key, votes);
  }
  for (const { start, end, from, to } of spans) {
    const before = confidence(from), after = confidence(to);
    const votes = support.get(coreOf(to[0]!.text));
    const repeated = to.length === 1 && votes && votes.length >= 3 && votes.some(v => v >= 0.9)
      && before < 0.8 && after >= 0.5;
    if (!repeated && !(before < 0.78 && after >= 0.75 && after - before >= 0.12)) continue;
    if (from.some(w => w.confidence! > 0.92)) continue;
    const left = from[0]!.startMs, right = from.at(-1)!.endMs;
    const replacement = to.map(w => ({ ...w }));
    replacement[0]!.startMs = left;
    replacement.at(-1)!.endMs = right;
    if (replacement.some(w => w.endMs - w.startMs < 60)) continue;
    const punctuation = from.at(-1)!.text.match(/[.,!?…:;]+$/u)?.[0];
    if (punctuation) replacement.at(-1)!.text = replacement.at(-1)!.text.replace(/[.,!?…:;]+$/u, '') + punctuation;
    for (; cursor < start; cursor++) out.push(a[cursor]!);
    out.push(...replacement);
    cursor = end;
    changes.push({ atMs: left, before: phrase(from), after: phrase(replacement) });
  }
  return { ...primary, words: out.concat(a.slice(cursor)),
    meta: { ...primary.meta, verifier: alternate.meta?.model, changes } };
}
