// OWNER: Speech team. Energy-based refinement of whisper word times. Pure (works on a dB envelope).
//
// Why: whisper.cpp DTW gives one good time per token (≈ onset, typically 50–250 ms late) and no
// word ends; the legacy timestamp heuristic drifts by several hundred ms. The audio itself knows
// where the pauses are. We detect silences on a 10 ms RMS envelope and use them to (1) end words
// where the speaker actually stops, (2) snap word onsets after a pause to the real speech onset,
// and (3) measure DTW's lateness on those onsets and correct the remaining boundaries by it.
import type { Word } from '../core/types.js';
import type { RawWord } from './whisperJson.js';

export const FRAME_MS = 10;

export interface Silence {
  startMs: number;
  endMs: number;
}

export interface RefineReport {
  thresholdDb: number;
  silences: number;
  snappedOnsets: number;
  /** Median DTW lateness measured on onsets that follow a silence (ms, ≥ 0). */
  onsetBiasMs: number;
}

/**
 * 16-bit mono PCM → peak level per 10 ms frame, in dBFS. Peak (not RMS) separates quiet speech
 * from room tone better on close-mic phone footage, and matches how ffmpeg's silencedetect works.
 */
export function envelopeDb(pcm: Int16Array, sampleRate: number): Float32Array {
  const hop = Math.round((sampleRate * FRAME_MS) / 1000);
  const n = Math.floor(pcm.length / hop);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let peak = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) {
      const v = Math.abs(pcm[i]!);
      if (v > peak) peak = v;
    }
    out[f] = 20 * Math.log10(peak / 32768 + 1e-9);
  }
  return out;
}

function percentile(sorted: Float32Array, p: number): number {
  if (sorted.length === 0) return -120;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx]!;
}

/**
 * Silence threshold adapted to the recording, on the peak envelope: `fraction` of the way from
 * the room-tone floor (p10 of non-digital-silence frames) to loud speech (p95), at least 6 dB
 * above the floor. Tuned on a quiet phone recording (floor −53, speech −28 dBFS) and a loud
 * studio voice-over (floor −68, speech −5 dBFS); both land at the pauses ffmpeg's
 * silencedetect finds at −35 dB.
 */
export function silenceThreshold(db: Float32Array, fraction = 0.5): number {
  const live = Float32Array.from(db.filter((x) => x > -90)).sort();
  if (live.length < 10) return -60;
  const floor = percentile(live, 10);
  const loud = percentile(live, 95);
  return Math.max(floor + 6, floor + (loud - floor) * fraction);
}

/** Runs of frames below `thresholdDb` lasting at least `minMs`. */
export function findSilences(db: Float32Array, thresholdDb: number, minMs = 120): Silence[] {
  const out: Silence[] = [];
  let runStart = -1;
  for (let f = 0; f <= db.length; f++) {
    const quiet = f < db.length && db[f]! < thresholdDb;
    if (quiet && runStart < 0) runStart = f;
    if (!quiet && runStart >= 0) {
      if ((f - runStart) * FRAME_MS >= minMs) out.push({ startMs: runStart * FRAME_MS, endMs: f * FRAME_MS });
      runStart = -1;
    }
  }
  return out;
}

export interface RefineOptions {
  /**
   * How far before a DTW onset a silence may end and still be "the pause before this word". After
   * a punctuated word the window also reaches back to that punctuation's own DTW time: on hesitant
   * speech DTW can hand the next word's onset to the comma and land the word one word late (seen on
   * a podcast: the comma got the word's real onset, the word got the next word's, 660 ms later).
   */
  onsetLookbackMs?: number;
  /** How far after a DTW onset a silence may end (DTW is rarely early). */
  onsetLookaheadMs?: number;
  /** Upper bound on one word's duration when no silence tells us where it ends. */
  maxWordMs?: number;
  /**
   * Short sub-threshold dips (≥ 40 ms, shorter than a silence). Used only at sentence ends: when
   * the boundary after a "." / "?" / "!" word falls inside speech, it moves forward to the next
   * dip within `sentenceEndLookaheadMs`, so the sentence's last word keeps its tail on screen.
   */
  dips?: Silence[];
  sentenceEndLookaheadMs?: number;
}

/**
 * Turn whisper words (onsets, maybe ends) into final word timings using detected silences.
 * Words keep their order; the result still goes through normalizeWords afterwards.
 */
export function refineWithSilences(
  raw: RawWord[],
  silences: Silence[],
  audioMs: number,
  opts: RefineOptions = {},
): { words: Word[]; report: Omit<RefineReport, 'thresholdDb'> } {
  const lookback = opts.onsetLookbackMs ?? 400;
  const lookahead = opts.onsetLookaheadMs ?? 40;
  const maxWordMs = opts.maxWordMs ?? 1400;
  const starts = raw.map((w) => w.startMs);
  const snapped = new Array<boolean>(raw.length).fill(false);
  const ends: Array<number | null> = raw.map((w) => w.endMs);
  const biases: number[] = [];
  const forward = new Map<number, Silence>();

  // A silence "belongs" before word i when it ends near (or covers) word i's onset and starts
  // after the previous word's onset (so the previous word had time to be spoken).
  let si = 0;
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i]!.startMs;
    const prevStart = i > 0 ? starts[i - 1]! : -Infinity;
    const nextRawStart = i + 1 < raw.length ? raw[i + 1]!.startMs : audioMs;
    // the previous word's punctuation DTW time, when it falls before this onset, widens the window
    const punct = i > 0 ? raw[i - 1]!.punctMs : undefined;
    const reach = punct != null && punct < s && punct > prevStart ? Math.max(lookback, s - punct + 150) : lookback;
    while (si < silences.length && silences[si]!.endMs < s - lookback - 2000) si++;
    let best: Silence | null = null;
    for (let k = si; k < silences.length && silences[k]!.startMs <= s + lookahead; k++) {
      const sil = silences[k]!;
      if (sil.endMs < s - reach) continue;
      // Either the pause ends just before/at the onset, or whisper put the onset inside a real
      // pause (≥ 200 ms; a word cannot start in silence, so it starts where the silence ends).
      // Shorter dips covering the onset are often a stop consonant inside the word: leave those.
      const before = sil.endMs <= s + lookahead;
      const covers = sil.startMs <= s && s < sil.endMs && sil.endMs - sil.startMs >= 200;
      if (!before && !covers) continue;
      if (sil.startMs <= prevStart + 40) continue; // previous word would have no sound at all
      // moving the onset forward must leave the word room to be spoken before the next one
      if (covers && sil.endMs + 150 > nextRawStart) continue;
      if (!best || sil.endMs > best.endMs) best = sil; // the pause closest to the onset
    }
    if (!best) continue;
    // a punctuation-anchored snap is a one-word DTW shift, not its usual lateness: don't let it
    // skew the bias applied to every other word
    if (best.endMs >= s - lookback) biases.push(s - best.endMs);
    if (best.endMs > s) forward.set(i, best);
    starts[i] = best.endMs;
    snapped[i] = true;
  }

  const sortedBias = biases.filter((b) => b >= 0).sort((a, b) => a - b);
  const median = sortedBias.length >= 3 ? sortedBias[Math.floor(sortedBias.length / 2)]! : 0;
  const bias = Math.min(150, Math.max(0, median));
  // A late DTW marker can fall just inside the *start* of a long pause.
  // Undo a forward snap only when this recording's measured latency puts
  // the word back into voiced time, with room for both neighbouring words.
  for (const [i, pause] of forward) {
    if (i === 0 || pause.endMs - pause.startMs < 400 || raw[i]!.endMs !== null) continue;
    const corrected = raw[i]!.startMs - bias;
    if (corrected >= starts[i - 1]! + 60 && corrected <= pause.startMs - 60) {
      starts[i] = raw[i]!.startMs;
      snapped[i] = false;
    }
  }
  if (bias > 0) {
    for (let i = 0; i < raw.length; i++) {
      if (snapped[i]) continue;
      const floor = i > 0 ? starts[i - 1]! + 40 : 0;
      starts[i] = Math.max(floor, starts[i]! - bias);
    }
  }

  // A sentence-final word whose boundary with the next word lies inside speech: DTW/bias put the
  // boundary early or late, and the audio has a dip there (a sentence end almost always does).
  // Move the boundary forward to the first dip after it; only forward, so the sentence's last word
  // is never cut while it is still being said (a caption must not leave during its own word).
  const dips = opts.dips ?? [];
  const sentenceAhead = opts.sentenceEndLookaheadMs ?? 250;
  const inQuiet = (t: number) => [...dips, ...silences].some((d) => d.startMs <= t && t < d.endMs);
  for (let i = 0; i + 1 < raw.length && dips.length; i++) {
    if (!/[.!?…]["'»”’)\]]*$/.test(raw[i]!.text) || snapped[i + 1]) continue;
    const b = starts[i + 1]!;
    if (inQuiet(b)) continue;
    // a real silence between the two words already sets the end
    if (silences.some((x) => x.startMs > starts[i]! + 40 && x.startMs < b)) continue;
    const dip = dips.find((d) => d.startMs > b && d.startMs <= b + sentenceAhead);
    if (!dip) continue;
    const after = i + 2 < raw.length ? starts[i + 2]! : audioMs;
    if (dip.endMs + 120 > after) continue; // the next word still needs room to be spoken
    starts[i + 1] = dip.endMs;
    ends[i] = dip.startMs;
  }

  const words: Word[] = raw.map((w, i) => {
    const start = starts[i]!;
    const nextStart = i + 1 < raw.length ? starts[i + 1]! : audioMs;
    // A word ends where the next one starts, or earlier if the speaker pauses first. Whisper's
    // legacy token end (when present and not using DTW) may only shorten that.
    // Short dips (< 250 ms) inside a word are stop consonants, so prefer the first real pause;
    // with only short dips, the one right before the next word is the gap between words.
    const inGap = silences.filter((x) => x.startMs > start + 40 && x.startMs < nextStart);
    const sil = inGap.find((x) => x.endMs - x.startMs >= 250) ?? inGap[inGap.length - 1];
    let end = sil ? sil.startMs : nextStart;
    const given = ends[i];
    if (given != null && given > start + 40 && given < end) end = given;
    end = Math.min(end, start + maxWordMs, audioMs > start ? audioMs : end);
    return { text: w.text, startMs: start, endMs: Math.max(start, end), confidence: w.confidence };
  });

  return { words, report: { silences: silences.length, snappedOnsets: snapped.filter(Boolean).length, onsetBiasMs: bias } };
}
