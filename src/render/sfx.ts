// Sound design for key words (`style.sfx`). Each key word that gets an effect gets the matching
// sound, timed to the picture:
//
//   glitch → a short digital stutter as the word lands
//   bar    → a whoosh as the bar wipes away
//   invert → a low hit as the word lands
//   (a key word with no effect) → a soft pop as it lands
//
// Taste rules: in the reference edits a sound marks a moment (a punchline), it never chatters on
// every key word. So key words are ranked (sentence end > clause end > caption end > long word)
// and picked best-first, none within MIN_GAP_MS of one already picked; sounds sit under the voice
// (SFX_LEVEL).
//
// The sounds come from a folder holding whoosh, glitch, hit and pop (.wav/.mp3/.ogg/.m4a/.flac):
// the bundled assets/sfx (CC0, see its CREDITS.md) or the user's own. A kind with no file is
// skipped.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Timeline } from '../core/types.js';
import { groupStyle, wordAppearMs } from './animate.js';
import { barTimes, hasFx } from './fx.js';

export type SfxKind = 'whoosh' | 'glitch' | 'hit' | 'pop';
export const SFX_KINDS: readonly SfxKind[] = ['whoosh', 'glitch', 'hit', 'pop'];

export interface SfxCue {
  /** When the sound starts, in timeline ms. */
  atMs: number;
  kind: SfxKind;
  /** Linear gain, before SFX_LEVEL. */
  gain: number;
}

/** Two sounds never start closer than this (the reference edits: a few per minute). */
export const MIN_GAP_MS = 4000;
/** Overall level of the sounds under the voice (the bundled files are normalised to -16 LUFS). */
export const SFX_LEVEL = 0.7;
/** A whoosh starts a little before the bar moves, so its swell meets the motion. */
const WHOOSH_LEAD_MS = 40;
const GAIN: Record<SfxKind, number> = { whoosh: 0.8, glitch: 0.7, hit: 1, pop: 0.55 };
const EXT = ['.wav', '.ogg', '.mp3', '.m4a', '.flac'];

/** How much a key word reads as a punchline: where it falls in the sentence, then its length. */
function punch(text: string, lastInCaption: boolean): number {
  const t = text.trim();
  let p = 0;
  if (/[.!?…]["»”']?$/.test(t)) p += 3;
  else if (/[,;:—–]["»”']?$/.test(t)) p += 1;
  if (lastInCaption) p += 1;
  if (t.replace(/[^\p{L}\p{N}]/gu, '').length >= 7) p += 1;
  return p;
}

/** Sound cues for the timeline, sorted: the strongest key words, at least MIN_GAP_MS apart. */
export function sfxCues(timeline: Timeline): SfxCue[] {
  const all: Array<SfxCue & { rank: number }> = [];
  for (const g of timeline.groups) {
    const s = groupStyle(timeline.style, g);
    const lastKey = g.words.length - 1;
    for (const [i, w] of g.words.entries()) {
      if (w.tier !== 'key') continue;
      const appear = wordAppearMs(w, g);
      let cue: SfxCue;
      if (hasFx(s, w, 'glitch')) cue = { atMs: appear, kind: 'glitch', gain: GAIN.glitch };
      else if (hasFx(s, w, 'bar')) cue = { atMs: barTimes(w, g, s).leave - WHOOSH_LEAD_MS, kind: 'whoosh', gain: GAIN.whoosh };
      else if (hasFx(s, w, 'invert')) cue = { atMs: appear, kind: 'hit', gain: GAIN.hit };
      else cue = { atMs: appear, kind: 'pop', gain: GAIN.pop };
      all.push({ ...cue, rank: punch(w.text, i === lastKey) });
    }
  }
  // Best first (earlier wins a tie), then refuse anything too close to a sound already chosen.
  all.sort((a, b) => b.rank - a.rank || a.atMs - b.atMs);
  const kept: SfxCue[] = [];
  for (const { rank: _rank, ...c } of all) {
    if (kept.every((k) => Math.abs(k.atMs - c.atMs) >= MIN_GAP_MS)) kept.push({ ...c, atMs: Math.max(0, Math.round(c.atMs)) });
  }
  return kept.sort((a, b) => a.atMs - b.atMs);
}

/** Absolute path of the bundled assets/sfx folder (works from src/ under tsx and from dist/). */
export function bundledSfxDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'assets', 'sfx');
    if (existsSync(join(candidate, 'pop.ogg'))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('cinecap: bundled sounds folder (assets/sfx) not found');
}

/** The sound file for each kind found in `dir` (bundled when undefined). */
export function sfxFiles(dir?: string): Partial<Record<SfxKind, string>> {
  const root = dir ?? bundledSfxDir();
  if (!existsSync(root)) throw new Error(`Sound folder not found: ${root}`);
  const out: Partial<Record<SfxKind, string>> = {};
  for (const k of SFX_KINDS) {
    const f = EXT.map((e) => join(root, k + e)).find((p) => existsSync(p));
    if (f) out[k] = f;
  }
  if (Object.keys(out).length === 0) throw new Error(`No sounds in ${root}: expected whoosh, glitch, hit or pop (.wav/.ogg/.mp3/.m4a/.flac)`);
  return out;
}

/**
 * ffmpeg pieces that mix the cues (and the voice, when `voice` names its input label) into
 * [aout]. `firstInput` is the index the first sound input will get.
 */
export function sfxMix(
  cues: SfxCue[],
  files: Partial<Record<SfxKind, string>>,
  o: { fromMs: number; durMs: number; firstInput: number; voice: string | null },
): { inputs: string[]; graph: string } | null {
  const live = cues
    .map((c) => ({ ...c, at: c.atMs - o.fromMs }))
    .filter((c) => files[c.kind] && c.at >= 0 && c.at < o.durMs);
  if (live.length === 0) return null;
  const kinds = SFX_KINDS.filter((k) => live.some((c) => c.kind === k));
  const inputs = kinds.flatMap((k) => ['-i', files[k]!]);
  const fmt = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
  const parts: string[] = [];
  const labels: string[] = [];
  kinds.forEach((k, i) => {
    const mine = live.filter((c) => c.kind === k);
    const outs = mine.map((_, j) => `[${k}${j}]`);
    parts.push(`[${o.firstInput + i}:a]${fmt},asplit=${mine.length}${outs.join('')}`);
    mine.forEach((c, j) => {
      const label = `[${k}${j}d]`;
      parts.push(`[${k}${j}]adelay=${Math.round(c.at)}:all=1,volume=${(c.gain * SFX_LEVEL).toFixed(3)}${label}`);
      labels.push(label);
    });
  });
  const voice = o.voice ? [`[${o.voice}]${fmt}[voice]`] : [];
  const ins = (o.voice ? ['[voice]'] : []).concat(labels);
  // normalize=0: amix would otherwise divide every input (the voice too) by the input count.
  const mix = `${ins.join('')}amix=inputs=${ins.length}:normalize=0:duration=longest:dropout_transition=0,alimiter=limit=0.97[aout]`;
  return { inputs, graph: [...voice, ...parts, mix].join(';') };
}
