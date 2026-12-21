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
// and picked best-first, none within MIN_GAP_MS of one already picked. Sounds are mixed as loud as
// the voice's peaks (SFX_LEVEL) and an optional music bed fills the pauses (BED_LUFS, ducked).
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

/**
 * Two sounds never start closer than this. The reference podcast edit: ~8 marked moments in its
 * first 25 s, then one every 5-10 s, over a constant music bed.
 */
export const MIN_GAP_MS = 2500;
/**
 * Level of the sounds. Files are levelled by their loudest 50 ms (about -12 dBFS, high-passed: a
 * phone speaker plays nothing under ~200 Hz). In the reference, a sound peaks 8-12 dB over the
 * moment around it, as loud as the voice's own peaks: present, not tucked under.
 */
export const SFX_LEVEL = 2;
/** A whoosh starts a little before the bar moves, so its swell meets the motion. */
const WHOOSH_LEAD_MS = 40;
const GAIN: Record<SfxKind, number> = { whoosh: 1, glitch: 0.45, hit: 1, pop: 0.8 };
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
      // Directed words (own fx) sound only when they carry an effect; otherwise key words do.
      if (w.fx ? w.fx.length === 0 : w.tier !== 'key') continue;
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

/** Music bed loudness before ducking (the voice of a typical clip sits near -16 LUFS). */
export const BED_LUFS = -18;

/**
 * ffmpeg pieces that mix the cues, the music bed and the voice (when `voice` names its input
 * label) into [aout]. `firstInput` is the index the first added input will get.
 *
 * The bed loops for the whole clip, fades in and out, and is ducked under the voice by a
 * sidechain compressor keyed on it: it dips while someone speaks and swells back in the pauses,
 * as in the reference edits (bed ~7 dB under the voice in the gaps).
 */
export function sfxMix(
  cues: SfxCue[],
  files: Partial<Record<SfxKind, string>>,
  o: { fromMs: number; durMs: number; firstInput: number; voice: string | null; music?: string; voiceKeyOnly?: boolean },
): { inputs: string[]; graph: string } | null {
  const live = cues
    .map((c) => ({ ...c, at: c.atMs - o.fromMs }))
    .filter((c) => files[c.kind] && c.at >= 0 && c.at < o.durMs);
  if (live.length === 0 && !o.music) return null;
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
  const voice: string[] = [];
  const mixIns: string[] = [];
  if (o.voice) {
    // voiceKeyOnly (overlay stems): the voice only drives the ducking; it is not in the mix.
    if (o.voiceKeyOnly) {
      if (o.music) voice.push(`[${o.voice}]${fmt}[vkey]`);
    } else {
      voice.push(`[${o.voice}]${fmt}${o.music ? ',asplit=2[voice][vkey]' : '[voice]'}`);
      mixIns.push('[voice]');
    }
  }
  if (o.music) {
    const dur = o.durMs / 1000;
    const fadeOut = Math.min(1.5, dur / 4);
    inputs.push('-stream_loop', '-1', '-i', o.music);
    const bed =
      `[${o.firstInput + kinds.length}:a]${fmt},atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS,` +
      // High-pass first: the bed's bass muddies the voice and a phone cannot play it anyway; its
      // level is then set on what is heard.
      `highpass=f=120:poles=2,loudnorm=I=${BED_LUFS}:TP=-4:LRA=11,${fmt},` +
      `afade=t=in:d=0.6,afade=t=out:st=${(dur - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`;
    if (o.voice) {
      parts.push(`${bed}[bed0]`);
      parts.push('[bed0][vkey]sidechaincompress=threshold=0.02:ratio=5:attack=20:release=450:knee=4[bed]');
    } else parts.push(`${bed}[bed]`);
    mixIns.push('[bed]');
  }
  const ins = mixIns.concat(labels);
  // normalize=0: amix would otherwise divide every input (the voice too) by the input count.
  const mix = `${ins.join('')}amix=inputs=${ins.length}:normalize=0:duration=longest:dropout_transition=0,alimiter=limit=0.85:level=false[aout]`;
  return { inputs, graph: [...voice, ...parts, mix].join(';') };
}
