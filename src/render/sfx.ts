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
// skipped. Like an editor's timeline, a kind can be layered: `hit.wav` plus `hit-snap.wav`,
// `hit-2.wav`... all play together (extra layers a little lower).
//
// Each file is measured once (analyzeSounds): its loudest 50 ms sets its gain, so any folder mixes
// at the same level, and the moment of that peak is lined up with the picture's event (a whoosh
// that peaks 0.5 s in starts 0.5 s before the bar moves), as editors align sounds.

import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Timeline } from '../core/types.js';
import { groupStyle, wordAppearMs } from './animate.js';
import { barTimes, hasFx } from './fx.js';

export type SfxKind = 'whoosh' | 'glitch' | 'hit' | 'pop' | 'open' | 'close' | 'text' | 'type';
export const SFX_KINDS: readonly SfxKind[] = ['whoosh', 'glitch', 'hit', 'pop', 'open', 'close', 'text', 'type'];

export interface SfxCue {
  /** The picture's event (word lands, bar wipes), in timeline ms: each sound's peak lines up here. */
  atMs: number;
  /** A built-in kind, or a recipe a directed word names (word.sound). */
  kind: string;
  /** Plays from its start (not its peak) for this long, then fades: a typing run under a caption. */
  durMs?: number;
  /** Linear gain, before SFX_LEVEL. */
  gain: number;
}

/**
 * Two sounds never start closer than this. The reference podcast edit: ~8 marked moments in its
 * first 25 s, then one every 5-10 s, over a constant music bed.
 */
export const MIN_GAP_MS = 8000;
/**
 * Level of the sounds. Files are levelled by their loudest 50 ms (about -12 dBFS, high-passed: a
 * phone speaker plays nothing under ~200 Hz). In the reference, a sound peaks 8-12 dB over the
 * moment around it, as loud as the voice's own peaks: present, not tucked under.
 */
export const SFX_LEVEL = 1.2;
const GAIN: Record<SfxKind, number> & Record<string, number | undefined> = { whoosh: 1.3, glitch: 0.45, hit: 1, pop: 0.8, open: 1.1, close: 1.1, text: 0.3, type: 0.6, typeline: 0.35, shutter: 0.6,
  // The emotion vocabulary for directed mixes (word.sound): hooks at the voice's level, the
  // tension just under it, the release softer (hope, not a hit). Other names play at 1.
  intro: 1, tension: 1, release: 0.7, outro: 1,
};
/** A word's sound keeps this far from the opening and closing transitions. */
const TRANSITION_GAP_MS = 1000;
/** Extra layers of a kind (hit-snap.wav…) sit under the main file. */
const LAYER_GAIN = 0.6;
/** Level every file's loudest 50 ms to this before SFX_LEVEL. */
const NORM_DBFS = -12;
/** Sounds are cut after this long (a ringing tail would sit under the next line). */
const MAX_SOUND_S = 8;
/**
 * A ringing tail lasts until the next sound (at least MID_TAIL_S): a boom carries the moment
 * until something else takes over; the last sound rings out.
 */
const MID_TAIL_S = 3;
/** The quiet layer: it never ends a ringing sound. */
const TEXTURE = new Set(['text', 'type', 'typeline']);
/** Hooks that open a video: their riser always plays whole. */
const OPENING = new Set(['open', 'intro']);
/** Sounds that run past their tail fade over this long (booms are meant to ring). */
const TAIL_FADE_S = 1.2;
/**
 * Every reuse of a sound is pitch-shifted (semitones, in turn per kind), as an editor does with a
 * pitch shifter so one whoosh never sounds repeated. Lower also means slower and longer.
 */
const PITCH_STEPS = [0, -2, 3, -4, 2, 5, -1, 4];
const TEXT_PITCH_STEPS = [0, 1, -1, 0, 1, 0, -1];
/** High-pass per kind (Hz): whooshes and text sounds read lighter without their low end. */
const HIGH_PASS: Record<string, number> = { whoosh: 100, glitch: 200, text: 300, type: 300, typeline: 300, pop: 200 };
/** A caption's text sound keeps this far from any other sound. */
const TEXT_GAP_MS = 600;
/** A highlighted word this short ticks instead of being typed. */
const TICK_MAX_LETTERS = 4;
/** A typeline starts this long before its highlighted word lands (0: on the word only). */
const TYPELINE_LEAD_MS = 0;
const TYPELINE_MAX = 3;
const TYPELINE_GAP_MS = 7500;
const SHUTTER_MAX = 3;
const SHUTTER_GAP_MS = 6000;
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

/**
 * Sound cues for the timeline, sorted: the strongest key words, at least MIN_GAP_MS apart. With
 * `kinds` holding 'open' / 'close' (a folder that has them), the video opens on a transition as
 * its first word lands and closes on one as its last word ends: an editor's "riser hit into the
 * next scene". Those always play; word sounds keep TRANSITION_GAP_MS away from them.
 */
export function sfxCues(timeline: Timeline, kinds?: ReadonlySet<string>): SfxCue[] {
  // Directed by emotion: words that name their own sound, and only those, play.
  const directed: SfxCue[] = [];
  for (const g of timeline.groups) {
    for (const w of g.words) {
      if (!w.sound) continue;
      directed.push({ atMs: Math.max(0, Math.round(wordAppearMs(w, g))), kind: w.sound, gain: GAIN[w.sound] ?? 1 });
    }
  }
  if (directed.length) return withText(timeline, kinds, directed).sort((a, b) => a.atMs - b.atMs);
  const all: Array<SfxCue & { rank: number }> = [];
  const fixed: SfxCue[] = [];
  const shown = timeline.groups.filter((g) => g.words.length);
  if (kinds?.has('open') && shown.length) {
    const g = shown[0]!;
    fixed.push({ atMs: Math.max(0, Math.round(wordAppearMs(g.words[0]!, g))), kind: 'open', gain: GAIN.open });
  }
  if (kinds?.has('close') && shown.length) {
    const g = shown[shown.length - 1]!;
    const w = g.words[g.words.length - 1]!;
    fixed.push({ atMs: Math.round(Math.min(g.endMs, w.endMs)), kind: 'close', gain: GAIN.close });
  }
  for (const g of timeline.groups) {
    const s = groupStyle(timeline.style, g);
    const lastKey = g.words.length - 1;
    for (const [i, w] of g.words.entries()) {
      // Directed words (own fx) sound only when they carry an effect; otherwise key words do.
      if (w.fx ? w.fx.length === 0 : w.tier !== 'key') continue;
      const appear = wordAppearMs(w, g);
      let cue: SfxCue;
      if (hasFx(s, w, 'glitch')) cue = { atMs: appear, kind: 'glitch', gain: GAIN.glitch };
      else if (hasFx(s, w, 'bar')) cue = { atMs: barTimes(w, g, s).leave, kind: 'whoosh', gain: GAIN.whoosh };
      else if (hasFx(s, w, 'invert')) cue = { atMs: appear, kind: 'hit', gain: GAIN.hit };
      else cue = { atMs: appear, kind: 'pop', gain: GAIN.pop };
      // A kind the folder has no file for plays nothing, so it must not claim the moment either:
      // the word's typing or tick takes it instead.
      if (kinds && !kinds.has(cue.kind)) continue;
      all.push({ ...cue, rank: punch(w.text, i === lastKey) });
    }
  }
  // Best first (earlier wins a tie), then refuse anything too close to a sound already chosen.
  all.sort((a, b) => b.rank - a.rank || a.atMs - b.atMs);
  const kept: SfxCue[] = [];
  for (const { rank: _rank, ...c } of all) {
    if (fixed.some((f) => Math.abs(f.atMs - c.atMs) < TRANSITION_GAP_MS)) continue;
    if (kept.every((k) => Math.abs(k.atMs - c.atMs) >= MIN_GAP_MS)) kept.push({ ...c, atMs: Math.max(0, Math.round(c.atMs)) });
  }
  kept.push(...fixed);
  return withText(timeline, kinds, kept).sort((a, b) => a.atMs - b.atMs);
}

/**
 * The texture layer (on unless style.sfxText is false): one quiet sound, the same each time, as each caption
 * pops up. It keeps a pulse between the hooks and beats, the job music would do; it stays well
 * under the voice and is left out wherever a bigger sound is already happening.
 */
function withText(timeline: Timeline, kinds: ReadonlySet<string> | undefined, kept: SfxCue[]): SfxCue[] {
  if (timeline.style.sfxText === false || !(kinds?.has('text') || kinds?.has('type'))) return kept;
  const big = [...kept];
  const clear = (at: number) => big.every((k) => Math.abs(k.atMs - at) >= TEXT_GAP_MS);
  const out = [...kept];
  const run = { kind: '', n: 0 };
  const push = (atMs: number, kind: string, durMs?: number) => {
    const family = kind === 'typeline' ? 'type' : kind;
    run.n = run.kind === family ? run.n + 1 : 1;
    run.kind = family;
    out.push({ atMs, kind, gain: GAIN[kind] ?? 1, ...(durMs ? { durMs } : {}) });
  };
  const lines: number[] = [];
  for (const g of timeline.groups) {
    if (!g.words.length) continue;
    // Otherwise the highlighted words are typed out: a short burst of real typing as the word
    // lands (the folder's type, type.2… takes in turn). A caption with no highlight, or a folder
    // without keys, gets one click instead.
    const keys = kinds.has('type') ? g.words.filter((w) => w.tier === 'key' && !w.sound) : [];
    // A folder's typeline (a fast typing take) plays on a highlighted word, from the moment it
    // lands until it ends. It is the rare one: at most
    // TYPELINE_MAX in any 30 s, TYPELINE_GAP_MS apart; other highlights get bursts and ticks.
    const typed = keys.find((w) => w.text.replace(/[^\p{L}\p{N}]/gu, '').length > TICK_MAX_LETTERS);
    const land = typed ? Math.round(wordAppearMs(typed, g)) : 0;
    if (typed && kinds.has('typeline') && clear(land) && lines.every((l) => land - l >= TYPELINE_GAP_MS)
      && lines.filter((l) => land - l < 30000).length < TYPELINE_MAX) {
      const at = Math.max(0, land - TYPELINE_LEAD_MS);
      lines.push(land);
      push(at, 'typeline', Math.max(300, Math.round(typed.endMs) - at));
      continue;
    }
    if (keys.length) {
      for (const w of keys) {
        const at = Math.max(0, Math.round(wordAppearMs(w, g)));
        if (!clear(at)) continue;
        // Mixed, not mechanical: a long word is typed, a short punchy one ticks; and the same
        // sound never plays three times running.
        const letters = w.text.replace(/[^\p{L}\p{N}]/gu, '').length;
        let kind: string = kinds.has('text') && letters <= TICK_MAX_LETTERS ? 'text' : 'type';
        if (kinds.has('text') && run.kind === kind && run.n >= 2) kind = kind === 'text' ? 'type' : 'text';
        push(at, kind);
      }
      continue;
    }
    if (!kinds.has('text')) continue;
    const at = Math.max(0, Math.round(wordAppearMs(g.words[0]!, g)));
    if (clear(at)) push(at, kinds.has('type') && run.kind === 'text' && run.n >= 2 ? 'type' : 'text');
  }
  // The film shutter (a folder's shutter) punctuates the middle: it takes the place of one burst,
  // one typewriter and one tick, each SHUTTER_GAP_MS apart, at most SHUTTER_MAX times.
  if (kinds.has('shutter')) {
    const taken = new Set<string>();
    let last = -Infinity;
    for (const c of [...out].sort((a, b) => a.atMs - b.atMs)) {
      if (taken.size >= SHUTTER_MAX) break;
      const from = c.kind === 'typeline' ? 'typeline' : c.kind;
      if (!['type', 'typeline', 'text'].includes(from) || taken.has(from)) continue;
      const at = c.kind === 'typeline' ? c.atMs + TYPELINE_LEAD_MS : c.atMs;
      if (at - last < SHUTTER_GAP_MS || big.some((k) => Math.abs(k.atMs - at) < SHUTTER_GAP_MS / 2)) continue;
      taken.add(from);
      last = at;
      c.kind = 'shutter';
      c.atMs = at;
      c.gain = GAIN.shutter ?? 1;
      delete c.durMs;
    }
  }
  return out;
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

/**
 * The sound recipes for each kind found in `dir` (bundled when undefined). A recipe is a stack of
 * files played together: its main file `kind.ext`, then its layers `kind-*.ext` by name. A kind
 * can have several recipes, numbered `kind.2.ext` (+ `kind.2-*.ext`)…: successive cues of that
 * kind take them in turn, so three bar wipes don't sound the same.
 */
export function sfxFiles(dir?: string): Record<string, string[][]> {
  const root = dir ?? bundledSfxDir();
  if (!existsSync(root)) throw new Error(`Sound folder not found: ${root}`);
  const names = readdirSync(root).filter((n) => EXT.some((e) => n.toLowerCase().endsWith(e))).sort();
  const out: Record<string, string[][]> = {};
  const stems = names.map((n) => /^([a-z]+)/.exec(n.toLowerCase())?.[1]).filter((k): k is string => !!k);
  for (const k of new Set([...SFX_KINDS, ...stems])) {
    const recipes = new Map<number, { main?: string; layers: string[] }>();
    for (const n of names) {
      const m = /^([a-z]+)(?:\.(\d+))?([-_ ].*)?$/.exec(n.slice(0, n.lastIndexOf('.')).toLowerCase());
      if (!m || m[1] !== k) continue;
      const v = Number(m[2] ?? 1);
      const r = recipes.get(v) ?? { layers: [] };
      if (m[3]) r.layers.push(join(root, n));
      else r.main ??= join(root, n);
      recipes.set(v, r);
    }
    const stacks = [...recipes.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, r]) => [...(r.main ? [r.main] : []), ...r.layers])
      .filter((st) => st.length);
    if (stacks.length) out[k] = stacks;
  }
  if (Object.keys(out).length === 0) throw new Error(`No sounds in ${root}: expected whoosh, glitch, hit, pop, open or close (.wav/.ogg/.mp3/.m4a/.flac)`);
  return out;
}

export interface SoundInfo {
  /** When the file is loudest (50 ms window), ms from its start. */
  peakMs: number;
  /** Linear gain that brings that loudest 50 ms to NORM_DBFS. */
  gain: number;
}

/** Measure each sound file once: where it peaks and how loud it is. */
export async function analyzeSounds(ffmpeg: string, files: string[]): Promise<Record<string, SoundInfo>> {
  const out: Record<string, SoundInfo> = {};
  for (const f of [...new Set(files)]) {
    const pcm = await new Promise<Buffer>((resolve, reject) =>
      execFile(ffmpeg, ['-v', 'error', '-i', f, '-t', String(MAX_SOUND_S), '-ac', '1', '-ar', '8000', '-f', 'f32le', '-'],
        { encoding: 'buffer', maxBuffer: 1 << 24 }, (err, stdout) => (err ? reject(new Error(`Cannot read sound ${f}: ${err.message}`)) : resolve(stdout))),
    );
    out[f] = soundInfo(new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4)), 8000);
  }
  return out;
}

/** Loudest 50 ms of mono PCM: its time and the gain to bring it to NORM_DBFS. */
export function soundInfo(x: Float32Array, sr: number): SoundInfo {
  const win = Math.round(sr * 0.05);
  const hop = Math.round(sr * 0.005);
  let best = 0;
  let at = 0;
  for (let i = 0; i + win <= Math.max(win, x.length); i += hop) {
    let e = 0;
    for (let j = i; j < Math.min(x.length, i + win); j++) e += x[j]! * x[j]!;
    const r = Math.sqrt(e / win);
    if (r > best) [best, at] = [r, i + win / 2];
  }
  if (best <= 1e-6) return { peakMs: 0, gain: 0 };
  return { peakMs: Math.round((at / sr) * 1000), gain: Math.min(16, 10 ** (NORM_DBFS / 20) / best) };
}

/** Music bed loudness before ducking (the voice of a typical clip sits near -16 LUFS). */
// Measured on the reference edit: the bed sits ~7.4 dB under the voice. The mix is limited at 4x
// oversampling, since AAC encoding otherwise lifts inter-sample peaks over 0 dBFS.
export const BED_LUFS = -20.5;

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
  files: Record<string, string[][]>,
  o: {
    fromMs: number; durMs: number; firstInput: number; voice: string | null; music?: string; voiceKeyOnly?: boolean;
    /** From analyzeSounds; a file without one plays from its start at unit gain. */
    info?: Record<string, SoundInfo>;
  },
): { inputs: string[]; graph: string } | null {
  const fmt = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
  // One play per cue and layer: when it starts (its peak on the event) and how loud.
  const plays: Array<{ file: string; startMs: number; gain: number; rate: number; tail: number; hp?: number }> = [];
  const order = [...cues].sort((a, b) => a.atMs - b.atMs);
  const turn: Record<string, number> = {};
  for (const [ci, c] of order.entries()) {
    // A boom rings until the next big moment: the quiet texture plays over it, never cuts it.
    const next = order.slice(ci + 1).find((n) => !TEXTURE.has(n.kind));
    const ring = next ? Math.max(MID_TAIL_S, (next.atMs - c.atMs) / 1000) : MAX_SOUND_S;
    const recipes = files[c.kind] ?? [];
    const n = turn[c.kind] ?? 0;
    turn[c.kind] = n + 1;
    // Texture stays consistent: only a semitone of movement, so it reads as one sound.
    const steps = c.kind === 'text' || c.kind === 'type' || c.kind === 'typeline' ? TEXT_PITCH_STEPS : PITCH_STEPS;
    const rate = 2 ** (steps[n % steps.length]! / 12);
    const stack = recipes.length ? recipes[n % recipes.length]! : [];
    // An opening hook is never cut: when its riser has no room before the first word, the whole
    // hook starts with the video and its hit lands where the riser peaks.
    const late = OPENING.has(c.kind)
      ? Math.max(0, ...stack.map((f) => (o.info?.[f]?.peakMs ?? 0) / rate - (c.atMs - o.fromMs)))
      : 0;
    stack.forEach((file, layer) => {
      const info = o.info?.[file] ?? { peakMs: 0, gain: 1 };
      const peak = c.durMs ? 0 : info.peakMs / rate;
      const startMs = c.atMs - o.fromMs - peak + late;
      if (startMs + peak < 0 || startMs >= o.durMs || info.gain === 0) return;
      const hp = HIGH_PASS[c.kind];
      plays.push({ file, startMs, rate, tail: c.durMs ? c.durMs / 1000 : Math.min(MAX_SOUND_S, ring + peak / 1000), ...(hp ? { hp } : {}), gain: c.gain * SFX_LEVEL * info.gain * (layer === 0 ? 1 : LAYER_GAIN) });
    });
  }
  if (plays.length === 0 && !o.music) return null;
  const used = [...new Set(plays.map((p) => p.file))];
  const inputs = used.flatMap((f) => ['-i', f]);
  const parts: string[] = [];
  const labels: string[] = [];
  used.forEach((f, i) => {
    const mine = plays.filter((p) => p.file === f);
    const outs = mine.map((_, j) => `[s${i}_${j}]`);
    parts.push(`[${o.firstInput + i}:a]${fmt},atrim=0:${MAX_SOUND_S},afade=t=out:st=${MAX_SOUND_S - TAIL_FADE_S}:d=${TAIL_FADE_S},asplit=${mine.length}${outs.join('')}`);
    mine.forEach((p, j) => {
      const label = `[s${i}_${j}d]`;
      // A sound whose lead-in would start before the clip is cut at its front instead.
      const head = p.startMs < 0 ? `atrim=start=${(-p.startMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS,` : '';
      const pitch = p.rate === 1 ? '' : `asetrate=${Math.round(48000 * p.rate)},aresample=48000,`;
      const hp = p.hp ? `highpass=f=${p.hp},` : '';
      const fade = Math.min(0.6, p.tail * 0.3);
      const tail = p.tail < MAX_SOUND_S ? `afade=t=out:st=${(p.tail - fade).toFixed(2)}:d=${fade.toFixed(2)},atrim=0:${p.tail},` : '';
      parts.push(`[s${i}_${j}]${pitch}${hp}${tail}${head}adelay=${Math.max(0, Math.round(p.startMs))}:all=1,volume=${p.gain.toFixed(3)}${label}`);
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
      `[${o.firstInput + used.length}:a]${fmt},atrim=0:${dur.toFixed(3)},asetpts=PTS-STARTPTS,` +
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
  const mix = `${ins.join('')}amix=inputs=${ins.length}:normalize=0:duration=longest:dropout_transition=0,aresample=192000,alimiter=limit=0.63:level=false,aresample=48000[aout]`;
  return { inputs, graph: [...voice, ...parts, mix].join(';') };
}
