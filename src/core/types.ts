/**
 * cinecap — shared contracts between the pipeline stages.
 *
 *   video ──► speech (transcribe → group → emphasis) ──► CaptionGroup[]
 *     │
 *     └────► vision (probe → faces → palette → regions) ──► SceneAnalysis + Region per group
 *
 *   CaptionGroup[] + Region[] + StyleOptions ──► layout ──► Timeline (pixel-exact, JSON-serialisable)
 *   Timeline ──► render (canvas frames → ffmpeg) ──► MP4 burn-in / alpha overlay / web preview
 *
 * Every stage is pure where it can be and talks only through these types, so each one can be
 * swapped (another ASR, another face detector, another renderer) without touching the others.
 *
 * Units: time in integer milliseconds. Geometry in "normalised" units (0..1 of frame width/height)
 * until layout, which converts to pixels.
 */

// ───────────────────────────── Speech ─────────────────────────────

/** One spoken word with timing, as produced by any ASR or imported transcript. */
export interface Word {
  /** The word as it should be displayed, punctuation attached ("know,"). No leading/trailing spaces. */
  text: string;
  startMs: number;
  endMs: number;
  /** 0..1 when the ASR reports it, otherwise null. */
  confidence: number | null;
}

export interface Transcript {
  /** BCP-47-ish language code reported or forced ("en", "fr"). */
  language: string;
  words: Word[];
  /** Where it came from: "whisper.cpp", "srt", "vtt", "json". */
  source: string;
  /**
   * What the times are counted from. "picture": the picture's first frame, as cinecap's own
   * transcripts are (see core/audio.ts). Absent: unknown, and taken as counted from the first
   * sample of the audio track, which is the same thing unless the track starts after the picture
   * or leaves a stretch out.
   */
  clock?: 'picture';
  /** Free-form run diagnostics (model, timing corrections…). Optional, travels with saved transcripts. */
  meta?: Record<string, unknown>;
}

/**
 * Visual weight of a word inside its caption, the heart of the "documentary" look:
 * - minor: function words ("a", "the", "de", "le") — small, lighter weight
 * - normal: ordinary content words — medium size, bold
 * - key: the 1–2 words carrying the meaning — largest, heaviest, may use font2 + accent colour
 */
export type Tier = 'minor' | 'normal' | 'key';

export interface CaptionWord extends Word {
  tier: Tier;
}

/** A "page" of caption shown at once: 1–N words that appear one by one as they are spoken. */
export interface CaptionGroup {
  id: number;
  /** Treatment chosen by the director for this caption (see Director below). Optional. */
  treatment?: Treatment;
  /** When the group appears (first word start, possibly pulled earlier by lead-in). */
  startMs: number;
  /** When the group disappears (next group's start, or last word end + hold). */
  endMs: number;
  words: CaptionWord[];
  /** Original caption timing when a visual layout is split at a camera cut. */
  animationStartMs?: number;
  animationEndMs?: number;
}

export interface GroupingOptions {
  minWords: number; // default 2
  maxWords: number; // default 4
  /** A silence at least this long forces a new group. Default 450. */
  breakOnPauseMs: number;
  /** Hard cap on how long one group can stay on screen. Default 2600. */
  maxGroupMs: number;
  /** Hard cap on characters per group (keeps the stack compact). Default 28. */
  maxChars: number;
  /** Keep a group on screen this long after its last word if no group follows. Default 600. */
  holdMs: number;
  /** Show a group up to this long before its first word. Default 80. */
  leadInMs?: number;
  /** Most key words per group. Default 2 (1 for groups under 4 words). */
  maxKeyWords?: number;
}

/** Decides tiers. Heuristic by default; an LLM provider may replace it. */
export interface EmphasisProvider {
  name: string;
  /** Receives groups with every tier set to 'normal'; returns the same groups with tiers decided. */
  assign(groups: CaptionGroup[], language: string, opts?: { maxKeyWords?: number }): Promise<CaptionGroup[]>;
}

// ───────────────────────────── Vision ─────────────────────────────

export interface VideoInfo {
  path: string;
  /** Display size after rotation metadata is applied. */
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  hasAudio: boolean;
}

/** Axis-aligned box in normalised frame coordinates (0..1). */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Face extends Box {
  score: number;
}

export interface FaceSample {
  tMs: number;
  faces: Face[];
}

export interface Swatch {
  hex: string; // "#rrggbb"
  /** Share of sampled pixels, 0..1. */
  weight: number;
}

/** On-screen text already in the footage (titles, stickers, burned-in captions), to keep clear of. */
export interface TextRegion extends Box {
  fromMs: number;
  toMs: number;
  score: number;
}

/** A product or prop in the footage (phone, bottle, mic, screen) that captions keep clear of. */
export interface ObjectRegion extends Box {
  fromMs: number;
  toMs: number;
  score: number;
  /** COCO class name, e.g. "cell phone". */
  label: string;
}

/**
 * How eye-catching each part of a shot is, people excluded (U²-Net-p saliency, 0..255 per cell,
 * row-major cols × rows over the frame). Captions prefer low values; it never blocks them.
 */
export interface SaliencyMap {
  fromMs: number;
  toMs: number;
  cols: number;
  rows: number;
  data: number[];
}

/** Bitset of cells matching a slide or card background on one OCR sample. */
export interface GraphicSample {
  fromMs: number;
  toMs: number;
  cols: number;
  rows: number;
  light: boolean;
  free: string;
}

export interface SceneAnalysis {
  graphics?: GraphicSample[];
  dividers?: TextRegion[];
  video: VideoInfo;
  /** Burned-in text found in the footage. Optional (absent = not analysed). */
  textRegions?: TextRegion[];
  /** Products and props per shot. Optional (absent = not analysed). */
  objects?: ObjectRegion[];
  /** Saliency per shot. Optional (absent = not analysed). */
  saliency?: SaliencyMap[];
  /** Faces sampled at a fixed interval (default every 100 ms). */
  faces: FaceSample[];
  /** Scene cut times in ms (used to re-place captions when the shot changes). */
  cuts: number[];
  /** Dominant colours, heaviest first. */
  palette: Swatch[];
  /** Colour suggested for ordinary words. Usually near-white. */
  baseColor: string;
  /** Colour suggested for key words, or null when no accent reads well on this footage. */
  accentColor: string | null;
}

export type PositionPreset =
  | 'auto'
  | 'top-left'
  | 'top'
  | 'top-right'
  | 'left'
  | 'center'
  | 'right'
  | 'bottom-left'
  | 'bottom'
  | 'bottom-right';

/**
 * Where a group's text block may live, in normalised coordinates. Layout fits the block inside
 * (shrinking if needed) and aligns it with `align` / `vAlign` inside the box.
 */
export interface Region extends Box {
  align: 'left' | 'center' | 'right';
  vAlign: 'top' | 'middle' | 'bottom';
}

// ───────────────────────────── Style ─────────────────────────────

export type AnimationStyle =
  | 'pop'
  | 'slide'
  | 'fade'
  | 'bounce'
  | 'typewriter'
  | 'wave'
  | 'cinematic'
  | 'highlight'
  /** Soft rise + fade + tiny blur (~320 ms): calm "float" captions. */
  | 'float'
  /** Fast, confident entrance (scale 1.12→1, ~160 ms) for headline blocks. */
  | 'slam'
  /** Resolve from soft focus without travelling outside the placed box. */
  | 'focus'
  /** Accelerate into the placed box without overshooting its edges. */
  | 'press';

/** Extra treatment of key words, on top of size/weight/font. */
export type KeyDecoration =
  /** Nothing beyond type. */
  | 'none'
  /** A hand-drawn stroke under the word, drawn left→right just after the word lands. */
  | 'underline'
  /** Word in dark ink inside a light rounded box with a soft glow. */
  | 'box'
  /** Per group: a key word on the block's first line gets 'underline' (heavy sans), others serif italic (font2). */
  | 'mixed';

/** Size multiplier (× base size) and weight for one tier. */
export interface TierType {
  size: number;
  weight: number;
}

export interface StyleOptions {
  /** Family for minor + normal words. Must be a font registered with the renderer. */
  font1: string;
  /** Family for key words, or null to use font1 at a heavier weight. */
  font2: string | null;
  /** Force one colour for all words; null = use SceneAnalysis base/accent. */
  colorOverride: string | null;
  /** Use the accent colour on key words when one is available. Default true. */
  accentKeyWords: boolean;
  textBg: { enabled: boolean; color: string; opacity: number; radius: number };
  stroke: { enabled: boolean; color: string; width: number };
  shadow: { enabled: boolean; color: string; blur: number; opacity: number };
  /** All words same size (disables the tier size contrast). */
  uniformSize: boolean;
  /** Force the whole group on one line. */
  singleLine: boolean;
  animation: AnimationStyle;
  position: PositionPreset;
  /** Multiplier on the automatic text size. Default 1. */
  scale: number;
  /** Upper-case everything. Default false. */
  uppercase: boolean;

  // ── Added after calibrating against a reference reel (all optional; defaults in brackets) ──
  /** Words not yet spoken: hidden until spoken, or shown dim ("ghost"). ['hidden'] */
  upcoming?: 'hidden' | 'ghost';
  /** Opacity of ghost words. [0.35] */
  ghostOpacity?: number;
  /** Smallest starting size of ordinary words, as a share of the frame's short side (unset = none). */
  minText?: number;
  /** Key-word / highlight colour chosen by the user; replaces the one picked from the footage. */
  accentOverride?: string;
  /** Key-word treatment. ['none'] */
  keyDecoration?: KeyDecoration;
  /** Upper-case key words only. [false] */
  keyUppercase?: boolean;
  /** Draw font2 key words in its italic. [true] */
  keyItalic?: boolean;
  /** Key word always on its own line (kinetic stacks). [false] */
  keyOwnLine?: boolean;
  /** Per-tier type scale; omitted tiers use the layout defaults
   *  (minor 0.75/500, normal 1/700, key 1.5/900). */
  typeScale?: Partial<Record<Tier, TierType>>;
  /** Line alignment in the block. 'auto' = left when the block sits beside a face, else centre. ['center'] */
  lineAlign?: 'center' | 'left' | 'right' | 'auto';
  /** Base (normal-tier) size as a fraction of frame width; overrides the auto size. */
  baseSize?: number;
  /** Text colour of 'box' key words. ['#111111'] */
  boxInk?: string;
  /** Line spacing as a multiple of each line's size; unset = layout's own rule. */
  lineHeight?: number;
  /** Optical spacing for the visual director's paired sans and display faces. */
  editorial?: 'compact' | 'display';
  /** Rhythm of a repeating clause or a compound expression, indexed by laid-out token. */
  phraseLines?: number[];
  /**
   * Compose each caption as one typographic block instead of lines of text (docs/lockups.md).
   * 'cascade': heavy words sized by their width, small glue words in the gaps, staggered lines.
   * 'editorial': bold sans linking words, large serif italic meaning words, stacked.
   * 'hero': one face; a single word two to three times bigger, the rest tiny lines against it.
   * 'poster': thin linking words against one heavy condensed word.
   * 'none' on a caption of a lockup look: this one stays a plain line (a rest).
   */
  lockup?: 'cascade' | 'editorial' | 'hero' | 'poster' | 'none';
  /**
   * How a block arrives. 'words': each meaning word fades in as it is spoken. 'block': the whole
   * block fades up and rises once, and later words cut on inside it. ['words']
   */
  lockupMotion?: 'words' | 'block';
  /**
   * In a lockup look, the share of captions composed as blocks; the others stay plain so the
   * blocks land (src/visual/rhythm.ts). 1 = every caption that can be, 0 = none. [0.55]
   */
  lockupDensity?: number;
  /** A plain caption: the whole phrase cuts on and off together, with no entrance or exit. */
  plain?: boolean;
  /** Layout hint. Legacy 'off' and 'auto' timelines are upgraded on export. */
  depth?: 'off' | 'auto' | 'always';
  /** Largest share of a word's ink the person may cover (legibility guard). [0.25] */
  depthMaxCover?: number;
  /** Director: vary the key-word treatment per caption from its content. ['off'] */
  director?: 'off' | 'on';
  /** Seed for the director's tie-breaks (same video + seed = same result). [0] */
  seed?: number;
  /** Margins (fractions of the frame) captions must stay out of, e.g. a social app's buttons and
   *  description at the bottom and right of 9:16 video. Unset = the placement's own margins. */
  safeArea?: SafeArea;
  /** Key-word effects: 'invert', 'bar', 'glitch' (see render/fx.ts). [none] */
  /**
   * The effect director: mix invert, bar and glitch by what each caption is doing (punchline,
   * number, question), each rare, written to the words' own fx. The CLI turns it on unless --fx
   * names effects or says none.
   */
  fxAuto?: boolean;
  fx?: Array<'invert' | 'bar' | 'glitch'>;
  /**
   * Key-word sounds (see render/sfx.ts): true for the bundled set, or a folder of
   * sound files named after what they do (open.air, type, shutter, hit…). Burn mixes them under the voice; overlays write a
   * separate <output>.sound.wav stem. [off]
   */
  sfx?: boolean | string;
  /** Effects trim in dB relative to the automatic mix. [0] */
  sfxDb?: number;
  /** Target cue count relative to standard direction (1–3). Does not raise the master. [2.6; 1 with the cinematic palette] */
  sfxDensity?: number;
  /** tactile: keys, taps and camera shutters, with a single opening rise. cinematic: the wider range. [tactile] */
  sfxPalette?: 'cinematic' | 'tactile';
  /** Select an alternate sound arrangement independently of the visual seed. */
  soundTake?: number;
  /** With sfx: the texture layer (the folder's `text`, `type`, `typeline` files) between the big moments. On unless false. */
  sfxText?: boolean;
}

export interface SafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Social 9:16 apps (TikTok, Reels, Shorts): description + buttons at the bottom, action rail on
 *  the right, status/tabs at the top. Union of the three platforms' overlays as measured for the
 *  launch demo (x 120–888, y 288–1248 on 1080×1920); the earlier 10/14/22/5 % let captions run into
 *  the description and the right rail. */
export const SOCIAL_SAFE_AREA: SafeArea = { top: 0.15, right: 0.178, bottom: 0.35, left: 0.111 };
/** Lower limit of the portrait chest fallback, retaining 18% at the bottom. */
export const PORTRAIT_BODY_BOTTOM = 0.82;

// ───────────────────────────── Director ─────────────────────────────

/**
 * What a caption is "doing", decided from its content (not at random): the director picks one per
 * group, and each preset maps treatments to small style overrides inside its own family (same fonts
 * and colours for the whole video).
 */
export type Treatment =
  /** Ordinary line: the look's default. */
  | 'plain'
  /** Strong sentence-final key word after a build-up: the big moment. */
  | 'punch'
  /** The caption carries a number, amount or percentage. */
  | 'stat'
  /** A question. */
  | 'question'
  /** A quiet aside or connective phrase with no strong key. */
  | 'aside';

// ───────────────────────────── Layout → Render ─────────────────────────────

/** A word placed in pixels. x/y is the left end of the baseline. */
export interface LaidOutWord {
  text: string;
  tier: Tier;
  startMs: number;
  endMs: number;
  x: number;
  y: number;
  width: number;
  /** Ascent + descent box, for backgrounds / highlight sweeps. */
  ascent: number;
  descent: number;
  fontFamily: string;
  fontWeight: number;
  fontStyle: 'normal' | 'italic';
  fontSizePx: number;
  color: string;
  /** Contact colour for type over mixed light and dark detail. */
  inkEdge?: string;
  /** Line index inside the group (0 = top line). */
  line: number;
  /** Base tracking in px (already included in width). Optional. */
  letterSpacingPx?: number;
  /** Key-word treatment resolved for this word ('none' for non-key words). Optional. */
  decoration?: Exclude<KeyDecoration, 'mixed'>;
  /** May this word be drawn behind the speaker? Set by layout from style.depth; the renderer
   *  still applies the per-frame legibility guard. Optional (absent = front). */
  depth?: 'front' | 'behind';
  /**
   * This word's own key-word effects, overriding style.fx: a directed edit puts each effect on
   * the one word it fits ([] = none, and no sound). Hand-set in a timeline JSON.
   */
  fx?: Array<'invert' | 'bar' | 'glitch'>;
  /**
   * This word's own sound: a recipe name from the sound folder (`intro`, `tension`…), played as
   * the word lands. A sound mix is directed by emotion, not by effect: once any word carries one,
   * only those words sound. Hand-set in a timeline JSON.
   */
  sound?: string;
  /** Index inside the group (reading order). */
  index: number;
}

/** Editable evidence and intent. Final styling lives on the group and its laid-out words. */
export interface VisualDecision {
  sourceId: number;
  role: 'quiet' | 'speech' | 'contrast' | 'question' | 'impact' | 'figure' | 'reflection';
  feeling: string;
  evidence: 'story' | 'word' | 'phrasing';
  fit: 'tight' | 'fast' | 'rest' | 'stack' | 'inline' | 'simplified';
}

export interface LaidOutGroup {
  visual?: VisualDecision;
  /** A clear patch of a graphic. Keep the final fit inside this region. */
  surface?: 'light' | 'dark';
  id: number;
  startMs: number;
  endMs: number;
  words: LaidOutWord[];
  /** Original caption timing; startMs/endMs are the visible placement window. */
  animationStartMs?: number;
  animationEndMs?: number;
  /** Pixel bounds of the whole block (without effects). */
  bbox: Box;
  region: Region;
  /** Per-group style overrides from the director, merged over Timeline.style by the renderer. */
  style?: Partial<StyleOptions>;
  treatment?: Treatment;
  /** Uses the lower chest band when the standard portrait social area cannot fit legible text. */
  placement?: 'body';
}

type VisualLook = 'editorial' | 'reflective' | 'kinetic' | 'technical' | 'playful';
export interface VisualDirection {
  look: VisualLook;
  scores: Record<VisualLook, number>;
  wordsPerSecond: number;
}

/** Everything the renderer needs. Pure data: can be saved as JSON and re-rendered later. */
export interface Timeline {
  direction?: VisualDirection;
  version: 1;
  video: VideoInfo;
  style: StyleOptions;
  baseColor: string;
  accentColor: string | null;
  /** Soft exposure falloff for a continuous, backlit side interview. */
  sideLight?: 'left' | 'right';
  /** Spoken language of the captions ("en", "fr"). Optional. */
  language?: string;
  /** What the times are counted from: the transcript's `clock`. The sound mix places the voice by it. */
  clock?: 'picture';
  /** Person mattes for depth, when any word may go behind the speaker. Optional. */
  mattes?: MatteRef;
  /** Timed exclusions for automatic layout and speaker fitting on replay. Optional. */
  obstacles?: { objects?: ObjectRegion[]; text?: TextRegion[]; dividers?: TextRegion[] };
  groups: LaidOutGroup[];
}

/** Per-word animation state at a given time, produced by the animation module. */
export interface WordFrameState {
  visible: boolean;
  opacity: number; // 0..1
  scale: number; // 1 = rest
  dx: number; // px offset
  dy: number; // px offset
  blur: number; // px
  /** Characters to show (code points); a fractional part is the next glyph's opacity. Infinity = all. */
  chars: number;
  /** 0..1 progress of a highlight sweep behind the word (highlight style). */
  highlight: number;
  /** Extra letter spacing in px (cinematic settle). */
  tracking: number;
  /** 0..1 progress of a key-word underline draw. Optional (0 when absent). */
  underline?: number;
  /** 0..1 strength of a 'box' key-word box + glow. Optional (0 when absent). */
  box?: number;
}

export const DEFAULT_GROUPING: GroupingOptions = {
  minWords: 2,
  maxWords: 4,
  breakOnPauseMs: 450,
  maxGroupMs: 2600,
  maxChars: 28,
  holdMs: 600,
  leadInMs: 80,
};

export const DEFAULT_STYLE: StyleOptions = {
  depth: 'always',
  font1: 'Montserrat',
  font2: null,
  colorOverride: null,
  accentKeyWords: true,
  textBg: { enabled: false, color: '#000000', opacity: 0.6, radius: 6 },
  stroke: { enabled: false, color: '#000000', width: 2 },
  shadow: { enabled: true, color: '#000000', blur: 14, opacity: 0.55 },
  uniformSize: false,
  singleLine: false,
  animation: 'pop',
  position: 'auto',
  scale: 1,
  uppercase: false,
};

// ───────────────────────────── Depth (person matte) ─────────────────────────────

/**
 * Pointer to a cached person-matte file, so a saved Timeline can be re-rendered with depth.
 * The file format is owned by the vision stage (read it with vision's `openMattes`).
 */
export interface MatteRef {
  path: string;
  /** Matte resolution and sampling. */
  width: number;
  height: number;
  fps: number;
  /** Time spans covered (only where a depth word is on screen). */
  spans: Array<{ fromMs: number; toMs: number }>;
  /** The picture starts this long after the sound, and the mattes were timed for it. */
  leadMs?: number;
}

/** Reads person mattes: coverage 0..1 per pixel at matte resolution, interpolated in time. */
export interface MatteSource {
  width: number;
  height: number;
  /** Matte at tMs (Uint8 0..255, width × height), or null outside the covered spans. */
  at(tMs: number): Uint8Array | null;
  close(): void;
}
