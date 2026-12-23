import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Word } from '../core/types.js';
import { coreOf } from '../speech/text.js';

const FEELINGS = ['curiosity', 'warmth', 'playfulness', 'awe', 'suspense', 'urgency', 'sadness', 'relief', 'hope', 'neutral'] as const;
export type Feeling = typeof FEELINGS[number];
// The closed set of picture labels a story file may carry.
const pictures = new Map([
  ['a quiet personal interview or heartfelt conversation', 'interview'],
  ['a fast action scene or competitive sport', 'action'],
  ['a screen recording of an app or digital technology', 'screen'],
  ['a playful colorful cartoon or comedy', 'comedy'],
  ['a studio product advertisement or a machine', 'product'],
  ['a live performance or a celebration', 'live'],
] as const);
type Picture = typeof pictures extends Map<infer K, unknown> ? K : never;
export interface Passage {
  picture?: ReturnType<typeof pictures.get>;
  motion?: number;
  startMs: number;
  endMs: number;
  feeling: Feeling;
  quiet: boolean;
  focusMs?: number;
}

// Accept timing and a closed vocabulary only. Never interpret generated prose as style or code.
export function passages(data: unknown, durationMs: number, words: Word[]): Passage[] {
  const plan = data as { duration?: number; story?: { beats?: unknown[] } };
  if (!plan || typeof plan.duration !== 'number' || !Number.isFinite(plan.duration) ||
      Math.abs(plan.duration * 1000 - durationMs) > 150 || !Array.isArray(plan.story?.beats) || !plan.story.beats.length) {
    throw new Error('Expected a story JSON with beats from the same edit.');
  }
  let last = 0;
  return plan.story.beats.map((raw) => {
    const b = raw as Record<string, unknown>;
    if (!b || typeof b.start !== 'number' || typeof b.end !== 'number' ||
        !Number.isFinite(b.start) || !Number.isFinite(b.end) || b.start < last || b.end <= b.start ||
        b.end * 1000 > durationMs + 150 || !FEELINGS.includes(b.feeling as Feeling)) {
      throw new Error('Invalid or overlapping visual story beats.');
    }
    last = b.end;
    const startMs = Math.round(b.start * 1000), endMs = Math.round(b.end * 1000);
    const focus = typeof b.focus === 'string' ? coreOf(b.focus) : '';
    const at = typeof b.at === 'number' ? b.at * 1000 : NaN;
    const word = b.anchor === 'spoken word' && focus && b.gesture !== 'none'
      ? words.find((w) => w.startMs >= startMs && w.startMs < endMs &&
          Math.abs(w.startMs - at) <= 100 && coreOf(w.text) === focus && (w.confidence ?? 1) >= 0.55)
      : undefined;
    const picture = pictures.get(b.picture as Picture);
    // a passage to leave alone; older story files wrote this as music: 'bare'
    const quiet = b.quiet === true || b.music === 'bare';
    return { ...(picture && { picture }),
      ...(typeof b.motion === 'number' && b.motion >= 0 && b.motion <= 255 && { motion: b.motion }),
      startMs, endMs, feeling: b.feeling as Feeling, quiet,
      ...(word && !quiet ? { focusMs: word.startMs } : {}) };
  });
}

/** The story a person supplies for this edit; `auto` and `off` leave the director to its rules. */
export async function readStory(source: string, _input: string, durationMs: number, words: Word[],
  _log: (stage: string, detail: string) => void): Promise<Passage[]> {
  if (source === 'off' || source === 'auto') return [];
  return passages(JSON.parse(await readFile(resolve(source), 'utf8')), durationMs, words);
}
