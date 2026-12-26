// Cue on the same clock as the caption animation. Use one gain for the whole source,
// then balance each transient and its layers against that reference.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEARD_HZ, placed, soundClock, type Silence, type SoundClock } from '../core/audio.js';
import type { Timeline } from '../core/types.js';
import { groupStyle, wordAppearMs } from './animate.js';
import { arrangeSound, soundGroups, type SourceLevels } from './sound-director.js';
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
  /** Automatic layering decision, included in audition JSON. */
  reason?: string;
  /** Stereo balance, -1 left to +1 right. */
  pan?: number;
  /** Linear gain, before SFX_LEVEL. */
  gain: number;
}

/** Minimum spacing between automatic accents, excluding opening and closing hooks. */
export const MIN_GAP_MS = 8000;
export const SFX_LEVEL = 1;
const GAIN: Record<SfxKind, number> & Record<string, number | undefined> = {
  whoosh: 0.75, glitch: 0.68, hit: 1, pop: 0.56, open: 1, close: 0.85,
  text: 0.28, type: 0.38, typeline: 0.29, shutter: 0.35,
  intro: 1, tension: 0.8, release: 0.65, outro: 0.85,
};
/** A word's sound keeps this far from the opening and closing transitions. */
const TRANSITION_GAP_MS = 1000;
/** Extra layers of a kind (hit-snap.wav…) sit under the main file. */
const LAYER_GAIN = 0.6;
/** Level every file's loudest 50 ms to this before SFX_LEVEL. */
const NORM_DBFS = -19;
/** Sounds are cut after this long (a ringing tail would sit under the next line). */
const MAX_SOUND_S = 8;
/** Gives a frame that carries no timestamp the count of the samples before it; others pass as they are. */
const STAMP_UNTIMED = "asetpts='if(isnan(PTS),round(N/SR/TB),PTS)'";
/** How long past the cut the effects' clock runs: longer than any sound, also one played slower. */
const CLOCK_TAIL_S = 2 * MAX_SOUND_S;
/**
 * A ringing tail lasts until the next sound (at least MID_TAIL_S): a boom carries the moment
 * until something else takes over; the last sound rings out.
 */
const MID_TAIL_S = 3;
/** The quiet layer: it never ends a ringing sound. */
const TEXTURE = new Set(['text', 'type', 'typeline', 'shutter']);
/** Hooks that open a video: their riser always plays whole. */
const OPENING = new Set(['open', 'intro']);
/** Sounds that run past their tail fade over this long (booms are meant to ring). */
const TAIL_FADE_S = 1.2;
/**
 * Every reuse of a sound is pitch-shifted (semitones, in turn per kind), as an editor does with a
 * pitch shifter so one whoosh never sounds repeated. Lower also means slower and longer.
 */
const PITCH_STEPS = [0, -2, 1, -1, 2];
const TEXT_PITCH_STEPS = [0, 1, -1, 0, 1, 0, -1];
/** High-pass per kind (Hz): whooshes and text sounds read lighter without their low end. */
const HIGH_PASS: Record<string, number> = { whoosh: 100, glitch: 200, text: 300, type: 300, typeline: 300, pop: 200 };
/** A caption's text sound keeps this far from any other sound. */
const TEXT_GAP_MS = 900;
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
  timeline = { ...timeline, groups: soundGroups(timeline) };
  // Directed by emotion: words that name their own sound, and only those, play.
  const directed: SfxCue[] = [];
  for (const g of timeline.groups) {
    for (const w of g.words) {
      if (!w.sound) continue;
      directed.push({ atMs: Math.max(0, Math.round(wordAppearMs(w, g))), kind: w.sound, gain: Object.hasOwn(GAIN, w.sound) ? GAIN[w.sound] ?? 1 : 1 });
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
    fixed.push({ atMs: Math.round(Math.min(g.animationEndMs ?? g.endMs, w.endMs)), kind: 'close', gain: GAIN.close });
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
  let nextTexture = -Infinity;
  const clear = (at: number) => at >= nextTexture && big.every((k) => Math.abs(k.atMs - at) >= TEXT_GAP_MS);
  const out = [...kept];
  const run = { kind: '', n: 0 };
  const push = (atMs: number, kind: string, durMs?: number) => {
    nextTexture = atMs + Math.max(TEXT_GAP_MS, durMs ?? 0);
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
      const from = c.kind;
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

/** `kind.ext`, `kind.variant.ext`, a numbered take `kind.2.ext`, or a layer `kind-low.ext`. */
const RECIPE = /^([a-z]+(?:\.[a-z]+)?)(?:\.(\d+))?([-_ ].*)?$/;
const recipeOf = (file: string) => RECIPE.exec(file.slice(0, file.lastIndexOf('.')).toLowerCase());
/** At least one file cinecap can read a sound name from. */
const hasSounds = (dir: string) => {
  try {
    return readdirSync(dir).some((n) => EXT.some((e) => n.toLowerCase().endsWith(e)) && recipeOf(n));
  } catch {
    return false;
  }
};

/**
 * The user's own sound folder, when they keep one: `CINECAP_SFX_DIR`, else `~/.config/cinecap/sfx`
 * with at least one sound in it. `CINECAP_SFX_DIR=builtin` (or empty) keeps the built-in sounds.
 */
export function personalSfxDir(env: Record<string, string | undefined> = process.env, home = homedir()): string | undefined {
  const named = env.CINECAP_SFX_DIR;
  if (named !== undefined) {
    if (!named || named === 'builtin') return undefined;
    if (!hasSounds(named)) throw new Error(`CINECAP_SFX_DIR has no sound files: ${named}`);
    return resolve(named);
  }
  const places = [...(env.XDG_CONFIG_HOME ? [env.XDG_CONFIG_HOME] : []), join(home, '.config')];
  return places.map((p) => join(p, 'cinecap', 'sfx')).find(hasSounds);
}

let ownDir: (() => string | undefined) | undefined;
let notice: ((text: string) => void) | undefined;
let told = false;
/**
 * Make `dir` the folder a plain `sfx: true` plays (undefined: the built-in sounds again). The
 * command line passes personalSfxDir here, so every assistant and every command on one machine
 * plays the same sounds. Library callers keep the built-in ones unless they call it. A function
 * is only called when a plain sfx needs the folder: a mistake in it cannot stop a command that
 * names its own folder or plays no sound. `onNotice` gets one line the first time the folder is
 * used, and one for sounds that no file can play.
 */
export function useSfxDir(dir: string | (() => string | undefined) | undefined, onNotice?: (text: string) => void): void {
  let found: { dir: string | undefined } | undefined;
  ownDir = typeof dir === 'function' ? () => (found ??= { dir: dir() }).dir : dir ? () => dir : undefined;
  notice = onNotice;
  told = false;
}

/**
 * The sound recipes for each kind found in `dir` (bundled when undefined). A recipe is a stack of
 * files played together: its main file `kind.ext`, then its layers `kind-*.ext` by name. A kind
 * can have several recipes, numbered `kind.2.ext` (+ `kind.2-*.ext`)…: successive cues of that
 * kind take them in turn, so three bar wipes don't sound the same.
 */
export function sfxFiles(dir?: string): Record<string, string[][]> {
  const own = dir ? undefined : ownDir?.();
  const root = dir ?? own ?? bundledSfxDir();
  if (!existsSync(root)) throw new Error(`Sound folder not found: ${root}`);
  const names = readdirSync(root).filter((n) => EXT.some((e) => n.toLowerCase().endsWith(e))).sort();
  if (own && !told) {
    told = true;
    notice?.(`your own folder: ${root} (${names.length} files)`);
  }
  const out: Record<string, string[][]> = {};
  const stem = recipeOf;
  const stems = names.map((n) => stem(n)?.[1]).filter((k): k is string => !!k);
  for (const k of new Set([...SFX_KINDS, ...stems])) {
    const recipes = new Map<number, { main?: string; layers: string[] }>();
    for (const n of names) {
      const m = stem(n);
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

/**
 * The recipe that answers to `kind` in this folder. A kit may hold only named variants of a sound
 * (`open.air`, no `open`), and a saved timeline may name one from another kit: play the plain
 * sound, else the first variant, rather than nothing.
 */
export function recipeFor(files: Record<string, string[][]>, kind: string): string {
  if (Object.hasOwn(files, kind)) return kind;
  const family = kind.split('.')[0]!;
  if (Object.hasOwn(files, family)) return family;
  return Object.keys(files).filter((k) => k.startsWith(family + '.')).sort()[0] ?? kind;
}

export interface SoundInfo {
  /** When the file is loudest (50 ms window), ms from its start. */
  peakMs: number;
  durationMs?: number;
  /** Before limiting. Quiet layers can use more of the available transient headroom. */
  rmsGain?: number;
  peak?: number;
  /** Linear gain that brings that loudest 50 ms to NORM_DBFS. */
  gain: number;
}

const STEREO = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
const TARGET_LUFS = -16;

/** What the meter gives for a stretch with nothing in it. */
const SILENT_LUFS = -120.7;

/**
 * A loudness series, one value per tenth of a second of the track, with those silences in it:
 * each value where the picture's clock has it, silence in between. Done here and not in ffmpeg:
 * the level of the whole track must not move with the silences, and a long one costs nothing.
 */
export function seriesInStep(series: number[], silences: Silence[]): number[] {
  if (silences.length === 0) return series;
  const tenths = (samples: number) => (samples / HEARD_HZ) * 10;
  const out: number[] = [];
  let next = 0; // the first silence not yet passed
  let added = 0;
  for (let i = 0; i < series.length; i++) {
    while (next < silences.length && tenths(silences[next]!.before) <= i) added += tenths(silences[next++]!.samples);
    const at = Math.round(i + added);
    while (out.length < at) out.push(SILENT_LUFS);
    out[at] = series[i]!;
  }
  return out;
}

/** One static adjustment preserves phrasing. Meter the same stereo downmix as the encoder.
 * This is the full source track, including any music already in it. `silences` put the series
 * in step with the picture: a word's loudness is looked up by its time. */
export async function measureSource(ffmpeg: string, path: string, silences: Silence[] = []): Promise<SourceLevels> {
  // Analyze the whole track so a --from preview makes the same choices as a full render.
  const args = ['-hide_banner', '-nostats', '-i', path, '-map', '0:a:0', '-af',
    STEREO + ',ebur128=metadata=1:framelog=verbose,ametadata=mode=print:key=lavfi.r128.M:file=-', '-f', 'null', '-'];
  const { log, frames } = await new Promise<{ log: string; frames: string }>((resolve, reject) =>
    execFile(ffmpeg, args, { maxBuffer: 64 << 20 }, (err, frames, log) => err ? reject(err) : resolve({ log, frames })));
  const level = Number(/Integrated loudness:\s*I:\s*([-\d.]+) LUFS/.exec(log)?.[1]);
  // Digital silence after sound comes as "nan". It is a tenth of a second like any other: left
  // out, every word after it would be looked up at another word's loudness.
  const momentary = Array.from(frames.matchAll(/lavfi\.r128\.M=(\S+)/g), (m) => Number.isFinite(Number(m[1])) ? Number(m[1]) : SILENT_LUFS);
  // Silence, sub-400 ms clips and very low room tone are not useful references.
  const voiceDb = Number.isFinite(level) && level > -50 ? Math.max(-12, Math.min(24, TARGET_LUFS - level)) : 0;
  return { voiceDb, momentary: seriesInStep(momentary, silences) };
}

/** Shared by burn, overlay and audio auditions. Only decode the recipes selected for this edit. */
export async function prepareSound(ffmpeg: string, timeline: Timeline, hasSource: boolean) {
  const { sfx, sfxDb } = timeline.style;
  const files = sfx ? sfxFiles(typeof sfx === 'string' ? sfx : undefined) : {};
  const names = new Set(Object.keys(files));
  const families = new Set([...names].map((n) => n.split('.')[0]!));
  // The voice goes where the timeline's times are counted from. One that says they are the
  // picture's gets the silences that put the track in step with it; one saved before timelines
  // said so counted from the track's first sample, and its voice is read that way still.
  const clock = hasSource && sfx && timeline.clock === 'picture' ? await soundClock(timeline.video.path, { ffmpeg }) : null;
  const levels = hasSource && sfx ? await measureSource(ffmpeg, timeline.video.path, clock?.silences) : { voiceDb: 0, momentary: [] };
  const candidates = sfx ? sfxCues(timeline, families) : [];
  // Openings differ a lot in how long they climb: measure them before choosing one.
  // A word that names its own sound takes the arrangement over: nothing to choose then.
  const directs = timeline.groups.some((g) => g.words.some((w) => w.sound));
  const climbing = !directs && candidates.some((c) => c.kind === 'open') ? [...names].filter((k) => k.split('.')[0] === 'open') : [];
  const measured: Record<string, SoundInfo> = {};
  for (const f of climbing.flatMap((k) => files[k]![0] ?? [])) {
    // An opening that cannot be read only matters if it is the one chosen: it fails then, as before.
    try {
      Object.assign(measured, await analyzeSounds(ffmpeg, [f]));
    } catch { /* judged when chosen */ }
  }
  const climbs = Object.fromEntries(climbing.map((k) => [k, Math.max(0, ...files[k]![0]!.map((f) => measured[f]?.peakMs ?? 0))]));
  const cues = sfx ? arrangeSound(timeline, candidates, names, levels, climbs)
    .map((c) => ({ ...c, kind: recipeFor(files, c.kind) })) : [];
  // A word directed with a sound this folder has nothing for would stay silent without a word.
  const silent = [...new Set(cues.map((c) => c.kind).filter((k) => !Object.hasOwn(files, k)))];
  if (silent.length) notice?.(`no file for ${silent.join(', ')}: ${silent.length > 1 ? 'those sounds play' : 'that sound plays'} nothing`);
  if (sfxDb != null && (!Number.isFinite(sfxDb) || sfxDb < -24 || sfxDb > 6)) throw new Error('sfxDb must be between -24 and 6');
  const info = { ...measured, ...await analyzeSounds(ffmpeg, cues.flatMap((cue) => (Object.hasOwn(files, cue.kind) ? files[cue.kind]!.flat() : [])).filter((f) => !measured[f])) };
  // A long custom rise may move the actual impact past the word. Protect that
  // moment from automatic ticks too. Explicitly placed words always win.
  const directed = directs;
  const open = cues.find((c) => c.kind.split('.')[0] === 'open');
  if (open && !directed) {
    const peaks = files[open.kind]?.[0]?.map((f) => info[f]!.peakMs) ?? [];
    open.atMs = Math.max(open.atMs, ...peaks);
  }
  const kept = open && !directed ? cues.filter((c) => c === open || c.reason || c.atMs >= open.atMs + TEXT_GAP_MS) : cues;
  return { files, cues: kept.sort((a, b) => a.atMs - b.atMs), info, voiceDb: levels.voiceDb, sfxDb,
    ...(clock && (clock.silences.length || clock.unsteady) ? { clock: { ...clock, source: timeline.video.path } } : {}) };
}

/** Measure the same bandwidth and both channels that listeners hear. Mono summing
 * would hide out-of-phase sounds, and a low sample rate misses bright transients. */
export async function analyzeSounds(ffmpeg: string, files: string[]): Promise<Record<string, SoundInfo>> {
  const out: Record<string, SoundInfo> = {};
  for (const f of new Set(files)) {
    const kind = /^([a-z]+)/i.exec(basename(f))?.[1]?.toLowerCase();
    const hp = kind && HIGH_PASS[kind];
    const pcm = await new Promise<Buffer>((resolve, reject) =>
      execFile(ffmpeg, ['-v', 'error', '-i', f, '-t', String(MAX_SOUND_S), '-af',
        STEREO + (hp ? ',highpass=f=' + hp : ''), '-f', 'f32le', '-'],
        { encoding: 'buffer', maxBuffer: 1 << 24 }, (err, stdout) => (err ? reject(new Error(`Cannot read sound ${f}: ${err.message}`)) : resolve(stdout))),
    );
    const samples = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
    out[f] = { ...soundInfo(samples, 48000, 2), durationMs: samples.length / 96 };
  }
  return out;
}

/** Sliding 50 ms RMS with a separate ceiling for sharp clicks. */
export function soundInfo(x: Float32Array, sr: number, channels = 1): SoundInfo {
  const win = Math.max(1, Math.round(sr * 0.05)) * channels;
  const size = Math.min(win, x.length);
  let energy = 0, best = 0, peak = 0, at = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i]!;
    peak = Math.max(peak, Math.abs(v));
    energy += v * v;
    if (i >= size) energy -= x[i - size]! ** 2;
    if (i + 1 >= size && (i + 1) % channels === 0 && energy > best) {
      best = energy;
      at = i + 1 - size / 2;
    }
  }
  if (!size || peak <= 1e-6) return { peakMs: 0, gain: 0 };
  const rmsGain = Math.min(16, 10 ** (NORM_DBFS / 20) / Math.sqrt(best / size));
  return { peakMs: Math.round(at * 1000 / (sr * channels)), gain: Math.min(0.55 / peak, rmsGain), rmsGain, peak };
}

// Both the FFmpeg renderer and the local scorer use these exact take, pitch and sync decisions.
export function soundPlays(
  cues: SfxCue[],
  files: Record<string, string[][]>,
  o: { fromMs: number; durMs: number; info?: Record<string, SoundInfo>; sfxDb?: number },
) {
  const trim = 10 ** ((o.sfxDb ?? 0) / 20);
  // One play per cue and layer: when it starts (its peak on the event) and how loud.
  const plays: Array<{ file: string; atMs: number; startMs: number; gain: number; rate: number; tail: number; pan?: number; hp?: number }> = [];
  const order = [...cues].sort((a, b) => a.atMs - b.atMs);
  const turn: Record<string, number> = {};
  for (const [ci, c] of order.entries()) {
    // A boom rings until the next big moment: the quiet texture plays over it, never cuts it.
    const family = c.kind.split('.')[0]!;
    const next = order.slice(ci + 1).find((n) => !TEXTURE.has(n.kind.split('.')[0]!));
    const ring = next ? Math.max(MID_TAIL_S, (next.atMs - c.atMs) / 1000) : MAX_SOUND_S;
    const recipes = Object.hasOwn(files, c.kind) ? files[c.kind]! : [];
    const n = turn[c.kind] ?? 0;
    turn[c.kind] = n + 1;
    // Texture stays consistent: only a semitone of movement, so it reads as one sound.
    const steps = TEXTURE.has(family) ? TEXT_PITCH_STEPS : PITCH_STEPS;
    const rate = 2 ** (steps[n % steps.length]! / 12);
    const stack = recipes.length ? recipes[n % recipes.length]! : [];
    // Keep the opening rise on the absolute timeline even in a trimmed preview.
    const firstPeak = Math.max(0, ...stack.map((f) => (o.info?.[f]?.peakMs ?? 0) / rate));
    const at = OPENING.has(family) ? Math.max(firstPeak, c.atMs) : c.atMs;
    // Share one energy budget among the layers of a single impact.
    const stackGain = trim / Math.sqrt(1 + Math.max(0, stack.length - 1) * LAYER_GAIN ** 2);
    stack.forEach((file, layer) => {
      const info = o.info?.[file] ?? { peakMs: 0, gain: 1 };
      const peak = c.durMs ? 0 : info.peakMs / rate;
      const startMs = at - o.fromMs - peak;
      if (startMs + (info.durationMs ?? MAX_SOUND_S * 1000) / rate <= 0 || startMs >= o.durMs || info.gain === 0) return;
      const hp = HIGH_PASS[family];
      // Apply the ceiling *after* the layer level. Applying it first makes
      // high-crest clicks much quieter than a sustained sound at the same target.
      const level = c.reason && info.peak && info.rmsGain
        ? Math.min(c.gain * info.rmsGain, 0.4 / (info.peak * Math.sqrt(1 + Math.abs(c.pan ?? 0))))
        : c.gain * info.gain;
      plays.push({ file, atMs: at, startMs, rate, pan: c.pan,
        tail: c.durMs ? c.durMs / 1000 : Math.min(MAX_SOUND_S, ring + peak / 1000),
        ...(hp ? { hp } : {}), gain: level * stackGain * SFX_LEVEL * (layer === 0 ? 1 : LAYER_GAIN) });
    });
  }
  return plays;
}

/**
 * ffmpeg pieces that mix the cues and the voice (when `voice` names its input label) into
 * [aout]. `firstInput` is the index the first added input will get. `stem` makes the sounds
 * alone, levelled to sit beside the untouched source in an editor.
 */
export function sfxMix(
  cues: SfxCue[],
  files: Record<string, string[][]>,
  o: {
    fromMs: number; durMs: number; firstInput: number; voice: string | null; stem?: boolean;
    /** From analyzeSounds; a file without one plays from its start at unit gain. */
    info?: Record<string, SoundInfo>;
    voiceDb?: number;
    sfxDb?: number;
    /** From prepareSound, for a voice that is not in step with the picture as it comes: how it is put there, and the file it is read from. */
    clock?: SoundClock & { source: string };
  },
): { inputs: string[]; graph: string } | null {
  const fmt = STEREO;
  const voiceDb = o.voiceDb ?? 0;
  // A stem goes next to unadjusted dialogue in the editor.
  const stemGain = o.stem ? 10 ** (-voiceDb / 20) : 1;
  const plays = soundPlays(cues, files, o);
  if (plays.length === 0) return null;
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
      const pan = p.pan ? `pan=stereo|c0=${Math.sqrt(1 - p.pan).toFixed(4)}*c0|c1=${Math.sqrt(1 + p.pan).toFixed(4)}*c1,` : '';
      const fade = Math.min(0.6, p.tail * 0.3);
      const tail = p.tail < MAX_SOUND_S ? `afade=t=out:st=${(p.tail - fade).toFixed(2)}:d=${fade.toFixed(2)},atrim=0:${p.tail},` : '';
      parts.push(`[s${i}_${j}]${pitch}${hp}${pan}${tail}${head}adelay=${Math.max(0, Math.round(p.startMs))}:all=1,volume=${p.gain.toFixed(3)}${label}`);
      labels.push(label);
    });
  });
  const voice: string[] = [];
  const level = voiceDb ? `,volume=${voiceDb.toFixed(2)}dB` : '';
  const mixIns: string[] = [];
  const seconds = o.durMs / 1000;
  // amix takes its clock from its first input and loses it when that input ends before the others
  // (ffmpeg 8.1): what it outputs from then on carries no timestamp, and the fade and the trim
  // below, which work by timestamp, misfire (no fade at the cut, sounds silenced, a wrong length).
  // So each mix gets a first input that outlasts the clip: a padded voice here, silence below.
  if (o.voice && !o.stem) {
    // A voice that is in step with the picture as it comes is mixed as it always was.
    let read = `[${o.voice}]${fmt}`;
    if (o.clock) {
      // One that needs silence, or whose timestamps cannot be trusted, is read whole, from its
      // first sample, has the silences put in, and only then is cut to the clip. amix lines its
      // inputs up sample for sample from their first frame, whatever their timestamps say, so
      // the silence has to be in the samples. And after a seek ffmpeg hands the track over by
      // its timestamps: the count of its samples, which says where each silence goes, is lost.
      const label = o.fromMs > 0 ? `${o.firstInput + used.length}:a:0` : o.voice;
      if (o.fromMs > 0) inputs.push('-i', o.clock.source);
      read = `[${label}]${fmt},${placed(o.clock.silences, 48000, { fromS: o.fromMs / 1000, toS: o.fromMs / 1000 + seconds + 1 })}`;
    }
    // A track that gives no frame at all (an empty one, a preview that starts after the audio has
    // ended) leaves apad nothing to count from, and its padding comes without timestamps: those
    // frames, and only those, get their sample count. A frame that has a time keeps it.
    voice.push(`${read}${level},apad=whole_dur=${(seconds + 1).toFixed(3)},${STAMP_UNTIMED}[voice]`);
    mixIns.push('[voice]');
  }
  if (labels.length) {
    // Fade only the effects at the cut. Do not fade the source's final syllable.
    const fade = Math.min(0.09, seconds / 3);
    // Silence from the clip's zero until after the longest tail a sound can leave past the cut.
    parts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,${fmt},atrim=duration=${(seconds + CLOCK_TAIL_S).toFixed(3)}[clock]`);
    parts.push(`[clock]${labels.join('')}amix=inputs=${labels.length + 1}:normalize=0:duration=longest,` +
      `afade=t=out:st=${(seconds - fade).toFixed(4)}:d=${fade.toFixed(4)}[effects]`);
    mixIns.push('[effects]');
  }

  // normalize=0: amix would otherwise divide every input (the voice too) by the input count.
  const mix = `${mixIns.join('')}amix=inputs=${mixIns.length}:normalize=0:duration=longest:dropout_transition=0,` +
    (stemGain !== 1 ? `volume=${stemGain.toFixed(5)},` : '') +
    `apad=whole_dur=${seconds},atrim=duration=${seconds},aresample=192000,alimiter=limit=0.68:level=false:latency=true,aresample=48000[aout]`;
  return { inputs, graph: [...voice, ...parts, mix].join(';') };
}
