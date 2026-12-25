// OWNER: Typography team. The layout engine: type scale, line-break search, fit-to-region and
// pixel placement. Pure apart from font measurement (cached, deterministic).
import {
  PORTRAIT_BODY_BOTTOM,
  type Box,
  type CaptionGroup,
  type LaidOutGroup,
  type LaidOutWord,
  type MatteSource,
  type Region,
  type SceneAnalysis,
  type StyleOptions,
  type Tier,
  type Timeline,
  type VideoInfo,
} from '../core/types.js';
import { hasItalic, registerFonts, resolveFace, resolveFamily, type ResolvedFace } from './fonts.js';
import { faceMetrics, measureEm } from './measure.js';
import { LOCKUP_LOOKS, composeLockup } from './lockup.js';
import { bindsForward, clauseEnd, looksFrench, noBreakBetween, prepareTokens, type Token } from './text.js';
import { clearRect, depthCandidate, fieldFromMattes, slideBlock, speakerFor, tuck, type PersonField, type Speaker, type TuckResult, type WordInk } from './depth.js';

// ───────────────────────────── Type scale ─────────────────────────────

export interface TypeScale {
  /** Size multiplier per tier (× the auto "normal" size). */
  size: Record<Tier, number>;
  /** Wanted weight per tier for font1 (snapped to the faces the family has). */
  weight: Record<Tier, number>;
  /** Weight of key words when font2 is set. */
  font2Weight: number;
  /** Use font2's italic for key words when the family has one. */
  font2Italic: boolean;
  /** Word gap = this × font1's space at the normal size (constant, so big words do not open wider gaps). */
  wordSpace: number;
  /** Minimum baseline step, × the largest size on the lower line. */
  leading: number;
  /** Ink clearance between the descenders above and the ascenders below, × the smaller line size. */
  lineGap: number;
  /** Extra clearance when a bigger line sits under a smaller one (× the size difference). */
  stepUpGap: number;
  /** Which line size `leading` multiplies: the lower line (documentary) or the smaller one (editorial). */
  leadingBasis: 'lower' | 'smaller';
  /** Extra ink clearance (× the smaller size) between lines whose sizes differ by ≥ 1.25×. */
  contrastGap: number;
  /** Multiplier on the comfortable measure. */
  measure: number;
  /**
   * Upper-case sizing: caps are scaled so their height lands this far from the font's x-height
   * (0) to its cap height (1). 0.5 ≈ 0.88× for Montserrat, 0.93× for Anton, 1× for Bebas Neue
   * (whose lower case already is caps) — caps carry more mass than mixed case.
   */
  uppercaseMix: number;
  /**
   * Condensed/wide compensation for font1 against Montserrat: size × (refWidth / fontWidth)^k,
   * clamped to [0.9, 1.2]. A condensed face (Anton, Bebas) at the same px size reads much
   * smaller than a geometric sans, so it gets set a little larger. 0 disables it.
   */
  widthCompensation: number;
}

export const DEFAULT_TYPE_SCALE: TypeScale = {
  size: { minor: 0.75, normal: 1, key: 1.5 },
  weight: { minor: 500, normal: 700, key: 900 },
  font2Weight: 800,
  font2Italic: true,
  wordSpace: 0.85,
  leading: 0.84,
  lineGap: 0.07,
  stepUpGap: 0.15,
  leadingBasis: 'lower',
  contrastGap: 0,
  measure: 1,
  uppercaseMix: 0.5,
  widthCompensation: 0.4,
};

/**
 * Spacing of the editorial looks (styles that state their own typeScale, i.e. the presets
 * calibrated on the reference reel): same-size lines at ≈ 1.04 of their size (reel 1.01–1.09),
 * ≈ 0.27 em of ink clearance between a big line and a small one in either direction, and a
 * wider measure (the reel's portrait lines run to 45–59 % of the width). The default
 * documentary profile is tighter (0.84 leading, 0.07 em clearance).
 */
export const EDITORIAL_SPACING: Pick<TypeScale, 'leading' | 'lineGap' | 'stepUpGap' | 'leadingBasis' | 'contrastGap' | 'measure'> = {
  leading: 1.04,
  lineGap: 0.07,
  stepUpGap: 0,
  leadingBasis: 'smaller',
  contrastGap: 0.2,
  measure: 1.28,
};

export interface LayoutOptions {
  /** BCP-47 language of the captions. "fr*" turns on French spacing; omitted → detected from the words. */
  language?: string;
  /** Line alignment; overrides style.lineAlign. See resolveLineAlign. */
  lineAlign?: 'auto' | 'left' | 'center' | 'right';
  /** Override parts of the type scale. */
  typeScale?: Partial<TypeScale>;
  /**
   * Per-group style overrides (director), index-aligned with the groups. Each group is laid out
   * with mergeStyle(style, groupStyles[i]) semantics and carries the override as LaidOutGroup.style.
   */
  groupStyles?: Array<Partial<StyleOptions> | undefined>;
  /**
   * Person mattes (vision's openMattes), for the depth tuck: groups with "behind" words tuck
   * against the real silhouette over their on-screen life instead of the face-box estimate.
   */
  mattes?: MatteSource;
  /** Hard cap on lines per caption (default 4; singleLine forces 1). */
  maxLines?: number;
  /** Detected faces in each visual slice, used for final placement safety. */
  protectedFaces?: Box[][];
  /** Optional lower chest regions for crowded portrait shots. */
  bodyRegions?: Array<Region | undefined>;
  /** Use the available region to modestly increase the base size in roomy shots. */
  adaptiveScale?: boolean;
  /** Only compute automatic depth for layouts with a plausible deliberate tuck. */
  selectiveDepth?: boolean;
  /** Groups whose first layout selected depth. The matte pass must not add new uncached groups. */
  depthGroupIds?: ReadonlySet<number>;
}

/** Auto "normal" text size in px: 5 % of width in portrait, 3 % in landscape, interpolated between. */
export function autoBaseSize(video: Pick<VideoInfo, 'width' | 'height'>, scale = 1): number {
  const aspect = video.width / video.height;
  const lo = 0.8; // ≤ 4:5 counts as portrait
  const hi = 1.25; // ≥ 5:4 counts as landscape
  const t = Math.min(1, Math.max(0, (aspect - lo) / (hi - lo)));
  const pct = 0.05 + (0.03 - 0.05) * t;
  return video.width * pct * scale;
}

/** Region used when a group has none: lower-middle band, centred. */
export function defaultRegion(video: Pick<VideoInfo, 'width' | 'height'>): Region {
  const portrait = video.height > video.width;
  return portrait
    ? { x: 0.08, y: 0.6, w: 0.84, h: 0.24, align: 'center', vAlign: 'middle' }
    : { x: 0.1, y: 0.68, w: 0.8, h: 0.24, align: 'center', vAlign: 'middle' };
}

// ───────────────────────────── Measured tokens ─────────────────────────────

/** Decoration geometry, in em of the word's size. Mirrors src/render/draw.ts (drawUnderline / drawBox). */
export const DECORATION = {
  /** Underline: the stroke sits max(0.12 em, descent + 0.06 em) under the baseline, where an
   *  underlined word reports its real ink descent (0 for "humans", the y/p tails for "dystopia"),
   *  so the stroke clears descenders instead of cutting them. With its sag, the thinner second pass
   *  and the round line width it reaches ≈ 0.11 em further down. draw.ts (e29173c) still places it
   *  at max(0.12 em, 0.55 × descent): see docs/contract-requests/layout.md, request 7. */
  underlineDrop: 0.12,
  underlineInkGap: 0.06,
  underlineDepth: 0.11,
  /** Box padding around the word's ascent/descent box (draw.ts DECORATION_GEOMETRY.box, 58af210:
   *  0.2 em from the ink sides, 0.03 em beyond the font's ascender/descender ink). */
  boxPadX: 0.2,
  boxPadY: 0.03,
};

/** Where the underline stroke starts under the baseline, for a word of size f and descent d. */
export function underlineTop(descent: number, f: number): number {
  return Math.max(DECORATION.underlineDrop * f, descent + DECORATION.underlineInkGap * f);
}

/** A key word that ends its sentence: terminal . ! ? …, or the group's last word without a trailing
 *  comma / semicolon / colon / dash. The reel underlines "PLAY." but not "WORK" (followed by "to them,"). */
export function endsSentence(text: string, isLast: boolean): boolean {
  const c = clauseEnd(text);
  return c === 2 || (isLast && c === 0);
}

/** One way to set a token (face, size, decoration); every length is × the normal size in px. */
interface Variant {
  face: ResolvedFace;
  /** Font size relative to the normal size. */
  f: number;
  /** The tier multiplier alone (no optical compensation): what "display size" is judged on. */
  tierSize: number;
  /** Set in font1 (sans) rather than font2. */
  isFont1: boolean;
  /** Advance width, base tracking included. */
  width: number;
  /** Base tracking in em of this word's size (negative = tighter). */
  track: number;
  /** Room kept on each side of the word (box padding). */
  padX: number;
  /** Extents used for spacing and the block box (decorations included). */
  inkAsc: number;
  inkDesc: number;
  /** Glyph ink of this word alone (no decoration), × size: depth cover estimates. */
  glyphAsc: number;
  glyphDesc: number;
  nomAsc: number;
  nomDesc: number;
  /** Ascent/descent reported to the renderer (glyphs only; it adds its own decoration padding). */
  outAsc: number;
  outDesc: number;
  decoration: 'none' | 'underline' | 'box';
}

/** A token measured at a "normal" size of 1. `v[1]` is the 'mixed' alternative of a key word. */
interface Unit {
  tok: Token;
  /** font1's space at the normal size (same for every unit of a group). */
  refSpace: number;
  v: [Variant] | [Variant, Variant];
}

interface Fonts {
  font1: string;
  font2: string | null;
}

/** What the style asks of the type, resolved once per group. */
interface TypeRules {
  /** baseSize was given: sizes are literal, no width compensation. */
  explicitSize: boolean;
  /** style.typeScale was given: tier multipliers are literal, no cap-height matching of font2. */
  explicitScale: boolean;
  keyItalic: boolean;
  keyUppercase: boolean;
  decoration: 'none' | 'underline' | 'box' | 'mixed';
}

/**
 * Base tracking for big heavy sans words (display type sets tight): −1 % from 1.5× the normal
 * size at weight ≥ 700, −2 % from 2.2× at weight ≥ 800. Capitals and serif / italic faces keep
 * their own spacing.
 */
export function baseTracking(face: ResolvedFace, f: number, upper: boolean, isFont1: boolean): number {
  if (!isFont1 || face.style === 'italic' || face.weight < 700) return 0;
  // Capitals are not tightened: the reel's caps (WORK, PLAY.) set at or slightly above Inter's
  // own (display) spacing.
  if (upper) return 0;
  return f >= 2.2 && face.weight >= 800 ? -0.02 : f >= 1.5 ? -0.01 : 0;
}

function measureUnits(tokens: Token[], fonts: Fonts, style: StyleOptions, ts: TypeScale, rules: TypeRules): Unit[] {
  // font1's metrics are the reference; with the default scale font2 is optically matched to
  // font1's cap height so a serif italic key word does not look smaller or bigger than intended.
  const f1 = resolveFace(fonts.font1, ts.weight.normal, false);
  const ref = faceMetrics(f1);
  const alphabet = style.uppercase ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' : 'abcdefghijklmnopqrstuvwxyz';
  const montserrat = resolveFamily('Montserrat');
  const widthComp =
    !rules.explicitSize && montserrat && ts.widthCompensation > 0
      ? Math.min(1.2, Math.max(0.9, (measureEm(resolveFace(montserrat, ts.weight.normal, false), alphabet).width / measureEm(f1, alphabet).width) ** ts.widthCompensation))
      : 1;
  const upperScale = style.uppercase && ref.capHeight > 0 ? (ref.xHeight + (ref.capHeight - ref.xHeight) * ts.uppercaseMix) / ref.capHeight : 1;
  const refSpace = ref.space * widthComp * upperScale;

  const make = (tok: Token, face: ResolvedFace, isFont1: boolean, decoration: Variant['decoration']): Variant => {
    const fm = faceMetrics(face);
    const capNorm = !isFont1 && !rules.explicitScale && fm.capHeight > 0 ? Math.min(1.3, Math.max(0.75, ref.capHeight / fm.capHeight)) : 1;
    const tier = style.uniformSize ? 1 : ts.size[tok.tier];
    const f = tier * capNorm * widthComp * upperScale;
    const upper = style.uppercase || (rules.keyUppercase && tok.tier === 'key');
    const m = measureEm(face, tok.text);
    const track = !style.editorial || upper ? baseTracking(face, f, upper, isFont1)
      : face.family === 'Inter' ? -0.06 : face.family === 'Instrument Serif' ? -0.047
      : face.family === 'Poppins' ? -0.022 : face.family === 'Playfair Display' ? -0.025 : 0;
    const glyphs = Array.from(tok.text).length;
    const outAsc = (upper ? fm.capHeight : fm.ascender) * f;
    const outDesc = (upper ? Math.max(m.inkDescent, fm.descender * 0.35) : fm.descender) * f;
    const v: Variant = {
      face,
      f,
      tierSize: tier,
      isFont1,
      width: (m.width + Math.max(0, glyphs - 1) * track) * f,
      track,
      padX: 0,
      inkAsc: m.inkAscent * f,
      inkDesc: m.inkDescent * f,
      glyphAsc: m.inkAscent * f,
      glyphDesc: m.inkDescent * f,
      nomAsc: outAsc,
      nomDesc: outDesc,
      outAsc,
      outDesc,
      decoration,
    };
    if (decoration === 'underline') {
      // Report the glyphs' real descent so the stroke can sit under the tails (or close under a
      // word without descenders), and reserve the stroke's full depth below it.
      v.outDesc = Math.max(0, m.inkDescent * f);
      const depth = underlineTop(v.outDesc, f) + DECORATION.underlineDepth * f;
      v.inkDesc = Math.max(v.inkDesc, depth);
      v.nomDesc = Math.max(v.nomDesc, depth);
    } else if (decoration === 'box') {
      const py = DECORATION.boxPadY * f;
      v.padX = DECORATION.boxPadX * f;
      v.nomAsc = outAsc + py;
      v.nomDesc = outDesc + py;
      v.inkAsc = Math.max(v.inkAsc, v.nomAsc);
      v.inkDesc = Math.max(v.inkDesc, v.nomDesc);
    }
    return v;
  };

  return tokens.map((tok, i) => {
    const isKey = tok.tier === 'key';
    const prev = tokens[i - 1];
    const boundToNumber = prev !== undefined && noBreakBetween(prev.text, tok.text);
    // Figures stay in font1: serif display faces often default to old-style numerals, which
    // bounce on the baseline and make a price look like a typo.
    // A unit bound to a number ("11 500 | F") follows the number.
    const canFont2 = isKey && fonts.font2 !== null && !/\d/.test(tok.text) && !boundToNumber;
    const font2Face = () => {
      // An explicit key weight applies to font2 too (snapped to the faces it has).
      const weight = rules.explicitScale ? ts.weight.key : ts.font2Weight;
      return resolveFace(fonts.font2!, weight, rules.keyItalic && hasItalic(fonts.font2!));
    };
    const font1Face = resolveFace(fonts.font1, ts.weight[tok.tier], false);
    if (!isKey || rules.decoration === 'none') {
      return { tok, refSpace, v: [canFont2 ? make(tok, font2Face(), false, 'none') : make(tok, font1Face, true, 'none')] };
    }
    if (rules.decoration === 'mixed') {
      // v[0]: heavy font1 + underline (the first key on the block's first line);
      // v[1]: font2 italic, no decoration (every other key). Picked per arrangement.
      const alt = canFont2 ? make(tok, font2Face(), false, 'none') : make(tok, font1Face, true, 'none');
      return { tok, refSpace, v: [make(tok, font1Face, true, 'underline'), alt] };
    }
    // 'underline' marks only a key word that ends its sentence; 'box' marks every key word.
    const deco = rules.decoration === 'underline' && !endsSentence(tok.text, i === tokens.length - 1) ? 'none' : rules.decoration;
    return {
      tok,
      refSpace,
      v: [canFont2 ? make(tok, font2Face(), false, deco) : make(tok, font1Face, true, deco)],
    };
  });
}

/** Pick each unit's variant for one arrangement ('mixed' depends on where the key words land). */
function resolveVariants(units: Unit[], starts: number[]): Variant[] {
  const firstLineEnd = starts[1] ?? units.length;
  let underlined = false;
  return units.map((u, i) => {
    if (u.v.length === 1) return u.v[0];
    if (i < firstLineEnd && !underlined) {
      underlined = true;
      return u.v[0];
    }
    return u.v[1]!;
  });
}

// ───────────────────────────── Line search ─────────────────────────────

export interface CostContext {
  /** Frame aspect (width / height). */
  frameAspect: number;
  /** Region size in "normal size" units (px / normal px). */
  regionW: number;
  regionH: number;
  /**
   * auto size / actual size. The comfortable measure is a share of the frame, not a count of
   * words: an explicit, bigger baseSize gets proportionally fewer "normal units" per line.
   */
  measureScale?: number;
  /** The type scale's measure multiplier (editorial looks run wider). */
  measureFactor?: number;
}

interface LineGeom {
  start: number;
  end: number; // exclusive
  width: number;
  size: number;
  /** The biggest word of the line is set in font1. */
  bigIsFont1: boolean;
  inkAsc: number;
  inkDesc: number;
  nomAsc: number;
  nomDesc: number;
}

export interface Arrangement {
  /** Index of the first token of each line. */
  starts: number[];
  /** The variant each unit is set in. */
  vs: Variant[];
  lines: LineGeom[];
  /** Baselines relative to the first one. */
  baselines: number[];
  gaps: number[];
  width: number;
  top: number;
  bottom: number;
  cost: number;
  /** Largest uniform scale at which it fits the region (in normal-size units). */
  fit: number;
}

function gapsOf(units: Unit[], ts: TypeScale): number[] {
  const g: number[] = [];
  for (let i = 0; i + 1 < units.length; i++) {
    g.push(ts.wordSpace * units[i]!.refSpace);
  }
  return g;
}

function geometry(vs: Variant[], gaps: number[], starts: number[], ts: TypeScale) {
  const lines: LineGeom[] = starts.map((s, li) => {
    const e = li + 1 < starts.length ? starts[li + 1]! : vs.length;
    let width = 0;
    let size = 0;
    let bigIsFont1 = true;
    let inkAsc = 0;
    let inkDesc = 0;
    let nomAsc = 0;
    let nomDesc = 0;
    for (let i = s; i < e; i++) {
      const u = vs[i]!;
      width += u.width + 2 * u.padX + (i + 1 < e ? gaps[i]! : 0);
      if (u.f > size) bigIsFont1 = u.isFont1;
      size = Math.max(size, u.f);
      inkAsc = Math.max(inkAsc, u.inkAsc);
      inkDesc = Math.max(inkDesc, u.inkDesc);
      nomAsc = Math.max(nomAsc, u.nomAsc);
      nomDesc = Math.max(nomDesc, u.nomDesc);
    }
    return { start: s, end: e, width, size, bigIsFont1, inkAsc, inkDesc, nomAsc, nomDesc };
  });
  const baselines = [0];
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1]!;
    const b = lines[i]!;
    // Optical leading: tight on the real ink, but never closer than `leading` × the lower line.
    const basis = ts.leadingBasis === 'smaller' ? Math.min(a.size, b.size) : b.size;
    const lo = Math.min(a.size, b.size);
    // Extra air next to a big line; half of it next to a big serif, whose tall ascenders and
    // descenders already carry some (reel: ≈ 0.27 em next to sans, ≈ 0.17 em next to the serif).
    const big = a.size >= b.size ? a : b;
    const contrast = Math.max(a.size, b.size) >= 1.25 * lo ? ts.contrastGap * lo * (big.bigIsFont1 ? 1 : 0.5) : 0;
    const step = Math.max(ts.leading * basis, a.inkDesc + b.inkAsc + ts.lineGap * lo + contrast + ts.stepUpGap * Math.max(0, b.size - a.size));
    baselines.push(baselines[i - 1]! + step);
  }
  let top = Infinity;
  let bottom = -Infinity;
  let width = 0;
  lines.forEach((l, i) => {
    top = Math.min(top, baselines[i]! - l.nomAsc);
    bottom = Math.max(bottom, baselines[i]! + l.nomDesc);
    width = Math.max(width, l.width);
  });
  return { lines, baselines, top, bottom, width, vs };
}

/** Weights of the line-break cost. Exposed for tests and tuning. */
export const COST = {
  /** Unevenness of line widths: Σ ((max − w) / max)². */
  balance: 1.2,
  /** (ln(block aspect / target))², a light pull towards a compact block. */
  aspect: 0.2,
  /** Lines wider than the comfortable measure: weight × (width / measure − 1)². */
  overMeasure: 4,
  /** Comfortable line length in "normal size" units (≈ 7.5 × 54 px = 405 px on a 1080 portrait). */
  measurePortrait: 7.5,
  measureLandscape: 19,
  /** A line ending on a word that leans forward ("a | large", "de | la"), whatever its tier. */
  breakAfterBinder: 1.6,
  /** A line ending on another minor word ("It was | incredible"). */
  breakAfterMinor: 0.35,
  /** A minor word alone on its line. */
  loneMinor: Infinity,
  /** A line made only of minor words floats like a footnote ("It was / incredible."). */
  minorOnlyLine: 0.5,
  /** A non-key word alone on its line. */
  loneNormal: 0.6,
  /**
   * …plus this × how much shorter it is than the block's widest other line (0 = as wide, 1 = no
   * width): a short word stranded on its own line ("you should / mostly / use / AI.", "see") reads
   * as a broken column, worse than a slightly longer line.
   */
  loneShort: 3,
  /** A key word alone on its line (bonus). */
  loneKey: -0.2,
  /** A key word ending a line (bonus). */
  keyEndsLine: -0.25,
  /** Breaking right after a comma (bonus) / a full stop (bigger bonus). */
  clauseSoft: -0.45,
  clauseStrong: -0.8,
  /** A comma/full stop left inside a line instead of at its end. */
  clauseInside: 0.3,
  /** Per extra line, by orientation. */
  linePortrait: [0, 0, 0.15, 0.4, 1.4],
  lineLandscape: [0, 0, 1.1, 2.8, 5],
  /** Wider than tall-ish: target aspect (w/h) of the block. */
  targetPortrait: 1.6,
  targetLandscape: 6,
  /**
   * Hero line: a display-size key word (≥ heroMinSize × normal; the default 1.5 emphasis is not one) alone on its line sets the block's width;
   * other multi-word lines wider than heroShare × its width pay weight × (w / (share × hero) − 1)².
   * The reference reel keeps them at 0.57–0.76 of the key line (box padding included).
   */
  hero: 8,
  heroShare: 0.7,
  /**
   * …but the cap never drops below this × the comfortable measure: a short hero ("AI.", "shifts.")
   * would otherwise squeeze every other line into a one-word column.
   */
  heroFloor: 0.6,
  /** A display-size key word sharing its line with other words. */
  heroShared: 2.5,
  heroMinSize: 1.55,
  /**
   * A minor word alone on the first line is allowed (instead of loneMinor = ∞) only as a kicker
   * above a hero line, and only in blocks of 3+ lines; balance still charges for its short line.
   */
  kicker: 0.8,
  /** Region shapes (w/h in px) that count as the portrait / landscape cost tables. */
  shapePortrait: 2,
  shapeLandscape: 6,
  /**
   * A block that must shrink by at most this share still competes with the ones that fit at full
   * size, paying shrink × −ln(fit) (2 % ≈ 0.5): an invisible shrink beats a lone word on its line.
   */
  shrinkTolerance: 0.03,
  shrink: 25,
};

/**
 * The cost tables follow the shape of the space the caption gets, not the frame: a narrow column
 * beside a face in a 16:9 frame breaks like a portrait caption; a wide lower band like landscape.
 */
function lineCostTable(ctx: CostContext): { perLines: number[]; target: number; measure: number } {
  const shape = ctx.regionW / Math.max(1e-6, ctx.regionH);
  const t = Math.min(1, Math.max(0, Math.log(shape / COST.shapePortrait) / Math.log(COST.shapeLandscape / COST.shapePortrait)));
  const lerpLog = (a: number, b: number) => Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * t);
  const perLines = COST.linePortrait.map((p, i) => p + (COST.lineLandscape[i]! - p) * t);
  return {
    perLines,
    target: lerpLog(COST.targetPortrait, COST.targetLandscape),
    measure: lerpLog(COST.measurePortrait, COST.measureLandscape),
  };
}

/**
 * Clause strength at the end of token i. A comma after a short spoken opener with no key word
 * before it ("But just,", "So,", "Well,") is a breath, not a clause end: it neither rewards a
 * break nor penalises running on.
 */
function clauseAt(units: Unit[], i: number): 0 | 1 | 2 {
  const c = clauseEnd(units[i]!.tok.text);
  if (c === 1 && i <= 1 && units.slice(0, i + 1).every((u) => u.tok.tier !== 'key')) return 0;
  return c;
}

function arrangementCost(units: Unit[], geo: ReturnType<typeof geometry>, ctx: CostContext): number {
  const { lines } = geo;
  const { perLines, target, measure } = lineCostTable(ctx);
  let cost = perLines[Math.min(lines.length, perLines.length - 1)] ?? 0;

  // Display size is judged on the tier multiplier, not the measured size (which includes the
  // condensed / caps compensation): the default 1.5 key is never a hero, whatever the face.
  const isHero = (l: LineGeom | undefined) => l !== undefined && l.end - l.start === 1 && units[l.start]!.tok.tier === 'key' && geo.vs[l.start]!.tierSize >= COST.heroMinSize;
  let hero = 0;
  for (const l of lines) if (isHero(l)) hero = Math.max(hero, l.width);
  // Kicker: one small opener alone on the first line, right above a hero line ("Our / DYSTOPIA").
  const kicker = lines.length > 2 && lines[0]!.end - lines[0]!.start === 1 && units[0]!.tok.tier === 'minor' && isHero(lines[1]);
  if (lines.length > 1) {
    // A hero line is meant to be wider, a kicker shorter: balance is judged among the other lines.
    const rest = hero > 0 ? lines.filter((l, li) => !isHero(l) && !(kicker && li === 0)) : lines;
    const top = Math.max(0, ...rest.map((l) => l.width));
    if (rest.length > 1 && top > 0) for (const l of rest) cost += COST.balance * ((top - l.width) / top) ** 2;
  }
  // A display-size key word sharing its line (every reel look sets it alone).
  for (const l of lines) {
    if (l.end - l.start < 2) continue;
    for (let i = l.start; i < l.end; i++) if (units[i]!.tok.tier === 'key' && geo.vs[i]!.tierSize >= COST.heroMinSize) cost += COST.heroShared;
  }
  const h = geo.bottom - geo.top;
  if (units.length > 1) cost += COST.aspect * Math.log(geo.width / h / target) ** 2;
  // A single word cannot break further: only multi-word lines pay for running long.
  const m = measure * (ctx.measureScale ?? 1) * (ctx.measureFactor ?? 1);
  for (const l of lines) if (l.end - l.start > 1 && l.width > m) cost += COST.overMeasure * (l.width / m - 1) ** 2;

  if (hero > 0 && lines.length > 1) {
    const cap = Math.max(COST.heroShare * hero, COST.heroFloor * m);
    for (const l of lines) if (l.end - l.start > 1 && l.width > cap) cost += COST.hero * (l.width / cap - 1) ** 2;
  }

  for (const [li, l] of lines.entries()) {
    const count = l.end - l.start;
    if (count === 1) {
      const tier = units[l.start]!.tok.tier;
      if (kicker && li === 0) cost += COST.kicker;
      else if (lines.length > 1 && tier === 'normal') {
        const widest = Math.max(0, ...lines.filter((o, oi) => oi !== li && !isHero(o)).map((o) => o.width));
        cost += COST.loneNormal + (widest > l.width ? COST.loneShort * (1 - l.width / widest) : 0);
      } else if (lines.length > 1) cost += tier === 'minor' ? COST.loneMinor : COST.loneKey;
    }
    if (lines.length > 1 && count > 1 && units.slice(l.start, l.end).every((u) => u.tok.tier === 'minor')) cost += COST.minorOnlyLine;
    // Clause punctuation inside a line rather than at its end.
    for (let i = l.start; i < l.end - 1; i++) if (clauseAt(units, i) > 0) cost += COST.clauseInside;
    if (li === lines.length - 1) continue;
    const last = units[l.end - 1]!;
    const next = units[l.end]!;
    if (noBreakBetween(last.tok.text, next.tok.text)) return Infinity;
    const clause = clauseAt(units, l.end - 1);
    if (clause === 2) cost += COST.clauseStrong;
    else if (clause === 1) cost += COST.clauseSoft;
    else if (kicker && li === 0) {
      // A kicker leans into the hero by design: no binder / minor-word penalty.
    } else if (bindsForward(last.tok.text)) cost += COST.breakAfterBinder;
    else if (last.tok.tier === 'minor') cost += COST.breakAfterMinor;
    // A key word closing a longer line (a key alone already earned loneKey).
    if (last.tok.tier === 'key' && l.end - l.start > 1) cost += COST.keyEndsLine;
  }
  return cost;
}

/** Every way to cut n tokens into ≤ maxLines consecutive lines, as line start indices. */
function* compositions(n: number, maxLines: number, acc: number[] = [0]): Generator<number[]> {
  // `acc` is a complete arrangement: its last line runs to the end of the tokens.
  yield acc;
  if (acc.length >= maxLines) return;
  for (let cut = acc[acc.length - 1]! + 1; cut < n; cut++) yield* compositions(n, maxLines, [...acc, cut]);
}

type RankKey = [tier: number, score: number];

function rankKey(cost: number, fit: number): RankKey {
  // Tier 0: fits at full size (or shrinks within shrinkTolerance, paying for it), ranked by cost.
  // Tier 1: must shrink more, ranked mostly by how much. Tier 2: breaks a hard rule (only possible
  // when nothing else exists).
  if (!Number.isFinite(cost)) return [2, -Math.log(Math.min(1, fit))];
  const shrink = -Math.log(Math.min(1, fit)) * COST.shrink;
  return fit >= 1 - COST.shrinkTolerance ? [0, cost + shrink] : [1, shrink + cost];
}

function better(a: RankKey, b: RankKey): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1] - 1e-9);
}

/** Every key word alone on its line. */
function keysAlone(units: Unit[], starts: number[]): boolean {
  return starts.every((s, li) => {
    const e = starts[li + 1] ?? units.length;
    return e - s === 1 || units.slice(s, e).every((u) => u.tok.tier !== 'key');
  });
}

function evaluateAll(units: Unit[], ctx: CostContext, ts: TypeScale, maxLines: number, keyOwnLine = false): (Arrangement & { key: RankKey })[] {
  const gaps = gapsOf(units, ts);
  let all = [...compositions(units.length, maxLines)];
  if (keyOwnLine) {
    // Hard rule, unless no arrangement within maxLines can honour it.
    const own = all.filter((st) => keysAlone(units, st));
    if (own.length > 0) all = own;
  }
  const out: (Arrangement & { key: RankKey })[] = [];
  for (const starts of all) {
    const vs = resolveVariants(units, starts);
    const geo = geometry(vs, gaps, starts, ts);
    const cost = arrangementCost(units, geo, ctx);
    const fit = Math.min(ctx.regionW / geo.width, ctx.regionH / (geo.bottom - geo.top));
    out.push({ starts, ...geo, gaps, cost, fit, key: rankKey(cost, fit) });
  }
  return out;
}

/** The arrangement for given line starts (used to re-fit after resizing a tier). */
function arrangementAt(units: Unit[], starts: number[], ctx: CostContext, ts: TypeScale): Arrangement {
  const gaps = gapsOf(units, ts);
  const geo = geometry(resolveVariants(units, starts), gaps, starts, ts);
  const fit = Math.min(ctx.regionW / geo.width, ctx.regionH / (geo.bottom - geo.top));
  return { starts, ...geo, gaps, cost: arrangementCost(units, geo, ctx), fit };
}

/**
 * Readable floor. A block that must shrink to fit (a display key wider than its region) shrinks
 * the key words first: the other words keep ≥ minShare × the frame's short side (never more than
 * their unshrunk size), while the key stays ≥ keyOverSmall × the largest of them. Without it the
 * stack look's lead-in shrinks with the key ("for" at 21 px over "BLUE-COLLAR." at 1080p).
 */
export const READABLE = {
  minShare: 0.035,
  keyOverSmall: 1.3,
  /**
   * 9:16 is watched on a phone held at arm's length: 0.035 × 1080 (38 px) read like 8 pt
   * (demo review, NOTE.md D). Portrait lead-ins keep ≥ 0.045 × the frame width, and the key stays
   * ≥ 2× them so it still dominates.
   */
  portrait: { minShare: 0.045, keyOverSmall: 2 },
};

function readableFloor(video: Pick<VideoInfo, 'width' | 'height'>): { minShare: number; keyOverSmall: number } {
  return video.height > video.width ? READABLE.portrait : READABLE;
}

function smallestNonKey(units: Unit[], a: Arrangement): number {
  let m = Infinity;
  units.forEach((u, i) => {
    if (u.tok.tier !== 'key') m = Math.min(m, a.vs[i]!.f);
  });
  return m;
}

function readableArrangement(p: Prepared, arr: Arrangement, video: Pick<VideoInfo, 'width' | 'height'>): { units: Unit[]; arr: Arrangement } {
  const { units, ts, ctx, base } = p;
  const small = smallestNonKey(units, arr);
  if (!Number.isFinite(small) || !units.some((u) => u.tok.tier === 'key') || arr.fit >= 1) return { units, arr };
  const short = Math.min(video.width, video.height);
  const unshrunk = base * small;
  const at = (k: number) => {
    const t: TypeScale = { ...ts, size: { ...ts.size, key: ts.size.key * k } };
    const us = p.remeasure(t);
    return { units: us, arr: arrangementAt(us, arr.starts, ctx, t) };
  };
  const lead = (r: { units: Unit[]; arr: Arrangement }) => base * Math.min(1, r.arr.fit) * smallestNonKey(r.units, r.arr);
  const bigSmall = Math.max(...(['minor', 'normal'] as const).filter((t) => units.some((u) => u.tok.tier === t)).map((t) => ts.size[t]));
  const kFor = (keyOverSmall: number) => Math.min(1, (keyOverSmall * bigSmall) / ts.size.key);
  // The largest key factor in [kLo, 1] whose lead-ins reach `want` (null if even kLo cannot).
  const search = (want: number, kLo: number) => {
    const ok = (r: { units: Unit[]; arr: Arrangement }) => lead(r) >= want - 0.05;
    const lo0 = at(kLo);
    if (!ok(lo0)) return null;
    let lo = kLo;
    let hi = 1;
    let best = lo0;
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) / 2;
      const r = at(mid);
      if (ok(r)) {
        lo = mid;
        best = r;
      } else hi = mid;
    }
    return best;
  };
  const floor = readableFloor(video);
  const want = Math.min(Math.max(floor.minShare, p.minText) * short, unshrunk);
  if (lead({ units, arr }) >= want - 0.05) return { units, arr };
  const first = search(want, kFor(floor.keyOverSmall));
  if (first) return first;
  if (floor !== READABLE) {
    // A thin region cannot hold the portrait floor and a 2× key: keep the key dominant if the
    // lead-ins still reach the base floor, else fall back to the base rule (never below it).
    const dominant = at(kFor(floor.keyOverSmall));
    const baseWant = Math.min(Math.max(READABLE.minShare, p.minText) * short, unshrunk);
    if (lead(dominant) >= baseWant - 0.05) return dominant;
    const fallback = search(baseWant, kFor(READABLE.keyOverSmall));
    if (fallback) return fallback;
  }
  return at(kFor(READABLE.keyOverSmall)); // the key cannot shrink enough: take its smallest allowed size
}

/**
 * Search every way to break the tokens into lines and return the best arrangement.
 * Arrangements that fit the region at full size always beat ones that need shrinking.
 * Ties keep the first candidate in enumeration order (deterministic).
 */
export function chooseArrangement(units: Unit[], ctx: CostContext, ts: TypeScale, maxLines: number, keyOwnLine = false): Arrangement {
  let best: (Arrangement & { key: RankKey }) | null = null;
  for (const a of evaluateAll(units, ctx, ts, maxLines, keyOwnLine)) if (!best || better(a.key, best.key)) best = a;
  return best!;
}

// ───────────────────────────── Public layout ─────────────────────────────

const round = (v: number) => Math.round(v * 100) / 100;

export interface GroupLayoutInput {
  group: CaptionGroup;
  region: Region;
  video: Pick<VideoInfo, 'width' | 'height'>;
  style: StyleOptions;
  baseColor: string;
  accentColor: string | null;
  french: boolean;
  locale?: string;
  options?: LayoutOptions;
  /** The speaker's face over the group's time span (depth tuck). */
  speaker?: Speaker | null;
  /** A slide shared by the captions of a shot (px, see layoutGroups): applied to the whole block
   *  first, then the tuck only hangs the key line. Unset: the tuck finds its own slide. */
  sharedSlide?: number;
  /** The person over the group's life (from mattes); unset or null = the face-box estimate. */
  person?: PersonField | null;
  /** Keep the face box wholly clear even where TUCK.behindFaceTop would allow its top band (set
   *  after a shared slide put the key there and the tuck could not verify it). */
  noFaceBand?: boolean;
  protectedFaces?: Box[];
  /** Hard bounds for automatic placement and its animation, in normalised coordinates. */
  safeBounds?: Box;
  /** Number of inset retries already attempted. */
  clearanceRetries?: number;
}

function validFamily(name: string, what: string): string {
  const fam = resolveFamily(name);
  if (!fam) {
    throw new Error(`cinecap: ${what} "${name}" is not a registered font. Available: ${registerFonts().join(', ')}`);
  }
  return fam;
}

interface Prepared {
  units: Unit[];
  ts: TypeScale;
  ctx: CostContext;
  base: number;
  maxLines: number;
  keyOwnLine: boolean;
  /** style.minText: the readable floor never goes below it either. */
  minText: number;
  /** Re-measures the tokens with another type scale (readable floor, see layoutGroupDetailed). */
  remeasure: (ts: TypeScale) => Unit[];
}

/**
 * The normal-tier size in px: style.baseSize × frame width when set (× style.scale), else the
 * auto size. Portrait and landscape presets carry their own baseSize, so no aspect rule is
 * applied on top of an explicit value.
 */
export function baseSizePx(video: Pick<VideoInfo, 'width' | 'height'>, style: Pick<StyleOptions, 'scale' | 'baseSize'>): number {
  const scale = style.scale ?? 1;
  return style.baseSize !== undefined && style.baseSize > 0 ? video.width * style.baseSize * scale : autoBaseSize(video, scale);
}

/** Defaults, then LayoutOptions.typeScale (tuning), then style.typeScale (presets / users). */
function resolveTypeScale(style: StyleOptions, options: LayoutOptions): TypeScale {
  const editorial = style.typeScale !== undefined && Object.keys(style.typeScale).length > 0;
  const ts: TypeScale = {
    ...DEFAULT_TYPE_SCALE,
    ...(editorial ? EDITORIAL_SPACING : {}),
    ...options.typeScale,
    size: { ...DEFAULT_TYPE_SCALE.size, ...options.typeScale?.size },
    weight: { ...DEFAULT_TYPE_SCALE.weight, ...options.typeScale?.weight },
  };
  for (const tier of ['minor', 'normal', 'key'] as const) {
    const t = style.typeScale?.[tier];
    if (!t) continue;
    if (Number.isFinite(t.size) && t.size > 0) ts.size[tier] = t.size;
    if (Number.isFinite(t.weight) && t.weight > 0) ts.weight[tier] = t.weight;
  }
  return ts;
}

function prepare(input: GroupLayoutInput): Prepared {
  const { group, region, video, style, options = {} } = input;
  registerFonts();
  const ts = resolveTypeScale(style, options);
  if (style.editorial) {
    ts.contrastGap = 0.025;
    ts.lineGap = 0.045;
    ts.leading = 0.93;
    ts.wordSpace = style.editorial === 'compact' ? 0.76 : 0.92;
  }
  const fonts: Fonts = {
    font1: validFamily(style.font1, 'font1'),
    font2: style.font2 ? validFamily(style.font2, 'font2') : null,
  };
  const rules: TypeRules = {
    explicitSize: style.baseSize !== undefined && style.baseSize > 0,
    explicitScale: style.typeScale !== undefined && Object.keys(style.typeScale).length > 0,
    keyItalic: style.keyItalic ?? ts.font2Italic,
    keyUppercase: style.keyUppercase === true && !style.uppercase,
    decoration: style.keyDecoration ?? 'none',
  };
  const tokens = prepareTokens(group.words, { french: input.french, uppercase: style.uppercase, locale: input.locale });
  if (style.lineHeight !== undefined && Number.isFinite(style.lineHeight) && style.lineHeight > 0) {
    // Explicit line spacing: the minimum baseline step is lineHeight × the smaller of two lines;
    // the ink-clearance rule still separates lines of different size.
    ts.leading = style.lineHeight;
    ts.leadingBasis = 'smaller';
  }
  if (rules.keyUppercase) for (const t of tokens) if (t.tier === 'key') t.text = t.text.toLocaleUpperCase(input.locale);
  // Minimum text size (style.minText; founder 2026-12-20: small lead-in words were "painful for
  // the eyes"): the smallest non-key tier never starts below it. The key keeps its ratio.
  let base = baseSizePx(video, style);
  const smallTier = Math.min(ts.size.minor, ts.size.normal);
  const minPx = (style.minText ?? 0) * Math.min(video.width, video.height);
  if (smallTier > 0 && base * smallTier < minPx) base = minPx / smallTier;
  const ctx: CostContext = {
    frameAspect: video.width / video.height,
    regionW: (region.w * video.width) / base,
    regionH: (region.h * video.height) / base,
    measureScale: autoBaseSize(video, style.scale ?? 1) / base,
    measureFactor: ts.measure,
  };
  const maxLines = style.singleLine ? 1 : Math.max(1, options.maxLines ?? 4);
  const units = measureUnits(tokens, fonts, style, ts, rules);
  // Editorial looks (explicit typeScale) never set a display-size key word (≥ heroMinSize) on a
  // shared baseline: every reel look isolates it. Same hard rule as keyOwnLine, same fallback.
  const displayKey = rules.explicitScale && units.some((u) => u.tok.tier === 'key' && u.v.some((v) => v.tierSize >= COST.heroMinSize));
  const keyOwnLine = (style.keyOwnLine === true || displayKey) && !style.singleLine;
  return { units, ts, ctx, base, maxLines, keyOwnLine, minText: style.minText ?? 0, remeasure: (t) => measureUnits(tokens, fonts, style, t, rules) };
}

/** Debug/tuning view: every candidate split with its cost and fit, best first. */
export function rankSplits(input: GroupLayoutInput): { lines: string[]; cost: number; fit: number }[] {
  const p = prepare(input);
  if (p.units.length === 0) return [];
  return evaluateAll(p.units, p.ctx, p.ts, p.maxLines, p.keyOwnLine)
    .sort((a, b) => (better(a.key, b.key) ? -1 : better(b.key, a.key) ? 1 : 0))
    .map((a) => ({
      lines: a.lines.map((l) => p.units.slice(l.start, l.end).map((u) => u.tok.text).join(' ')),
      cost: Math.round(a.cost * 1000) / 1000,
      fit: Math.round(a.fit * 1000) / 1000,
    }));
}

/**
 * Line alignment inside the block. 'auto' = left when the region is anchored to a side (a block
 * beside a face), centre otherwise. Unset follows region.align, so a block anchored left or right
 * never gets centred lines (with a centred region that is the contract default, 'center').
 */
export function resolveLineAlign(want: LayoutOptions['lineAlign'] | undefined, region: Pick<Region, 'align'>): 'left' | 'center' | 'right' {
  if (want === undefined) return region.align;
  if (want === 'auto') return region.align === 'center' ? 'center' : 'left';
  return want;
}

/** Lay out one caption group in pixels. */
export function layoutGroup(input: GroupLayoutInput): LaidOutGroup {
  return layoutGroupDetailed(input).group;
}

/** layoutGroup plus what the depth tuck did (null without a speaker). */
function layoutGroupDetailed(input: GroupLayoutInput): { group: LaidOutGroup; tuck: TuckResult | null } {
  const { group, region, video, style, options = {} } = input;
  const prep = prepare(input);
  const timing = {
    id: group.id, startMs: group.startMs, endMs: group.endMs,
    ...(group.animationStartMs === undefined ? {} : { animationStartMs: group.animationStartMs }),
    ...(group.animationEndMs === undefined ? {} : { animationEndMs: group.animationEndMs }),
  };
  const { ctx, base, maxLines, keyOwnLine } = prep;
  const rw = region.w * video.width;
  const rh = region.h * video.height;
  const rx = region.x * video.width;
  const ry = region.y * video.height;

  if (prep.units.length === 0) {
    return { group: { ...timing, words: [], bbox: { x: rx + rw / 2, y: ry + rh / 2, w: 0, h: 0 }, region }, tuck: null };
  }
  const words: LaidOutWord[] = [];
  const ink: WordInk[] = [];
  let bbox: Box = { x: rx, y: ry, w: 0, h: 0 };
  // A lockup look composes the phrase as one block; everything after (depth tuck, face and
  // safe-area guards) treats its words like any others.
  const locked = style.lockup && style.lockup !== 'none' ? lockupLayout(input, prep.units.map((u) => u.tok)) : null;
  if (locked) {
    words.push(...locked.words);
    ink.push(...locked.ink);
    bbox = locked.bbox;
  } else {
  let chosen = chooseArrangement(prep.units, ctx, prep.ts, maxLines, keyOwnLine);
  const starts = style.phraseLines;
  if (starts && starts[0] === 0 && starts.length <= maxLines &&
      starts.every((s, i) => Number.isInteger(s) && s < prep.units.length && (i === 0 || s > starts[i - 1]!))) {
    const phrase = arrangementAt(prep.units, starts, ctx, prep.ts);
    if (phrase.fit >= 0.76 * Math.min(1, chosen.fit)) chosen = phrase;
  }
  const { units, arr } = readableArrangement(prep, chosen, video);

  // Never grow above auto; shrink to fit the region when needed.
  const size = base * Math.min(1, arr.fit);
  const blockW = arr.width * size;
  const blockH = (arr.bottom - arr.top) * size;
  const bx = region.align === 'left' ? rx : region.align === 'right' ? rx + rw - blockW : rx + (rw - blockW) / 2;
  const by = region.vAlign === 'top' ? ry : region.vAlign === 'bottom' ? ry + rh - blockH : ry + (rh - blockH) / 2;
  const align = resolveLineAlign(options.lineAlign ?? style.lineAlign, region);

  const colorFor = (tier: Tier): string => {
    if (style.colorOverride) return style.colorOverride;
    if (tier === 'key' && style.accentKeyWords && input.accentColor) return input.accentColor;
    return input.baseColor;
  };

  arr.lines.forEach((line, li) => {
    const lw = line.width * size;
    // A three-line statement can step from setup to emphasis to resolution,
    // without letting the final line drift beyond the measured block.
    const step = style.editorial === 'display' && style.lineAlign === 'auto' && arr.lines.length === 3 &&
      arr.lines[1]!.width === arr.width &&
      units.slice(arr.lines[1]!.start, arr.lines[1]!.end).every(u => u.tok.tier === 'key');
    let x = step ? bx + (blockW - lw) * li / 2 : align === 'left' ? bx : align === 'right' ? bx + blockW - lw : bx + (blockW - lw) / 2;
    const y = by + (arr.baselines[li]! - arr.top) * size;
    for (let i = line.start; i < line.end; i++) {
      const u = arr.vs[i]!;
      const tok = units[i]!.tok;
      const fontSizePx = round(u.f * size);
      x += u.padX * size;
      const word: LaidOutWord = {
        text: tok.text,
        tier: tok.tier,
        startMs: tok.startMs,
        endMs: tok.endMs,
        x: round(x),
        y: round(y),
        width: round(u.width * size),
        ascent: round(u.outAsc * size),
        descent: round(u.outDesc * size),
        fontFamily: u.face.family,
        fontWeight: u.face.weight,
        fontStyle: u.face.style,
        fontSizePx,
        color: colorFor(tok.tier),
        line: li,
        index: i,
        decoration: u.decoration,
      };
      if (u.track !== 0) word.letterSpacingPx = round(u.track * fontSizePx);
      // Judged on the style's emphasis, before the readable floor shrank the key (same tokens and
      // line starts, so the indices match).
      if (depthCandidate(style, tok.tier, chosen.vs[i]!.f)) word.depth = 'behind';
      words.push(word);
      ink.push(wordInk(tok.text, u, size));
      x += (u.width + u.padX + (i + 1 < line.end ? arr.gaps[i]! : 0)) * size;
    }
  });
  bbox = { x: round(bx), y: round(by), w: round(blockW), h: round(blockH) };
  }
  let t: TuckResult | null = null;
  const needsSafety = options.selectiveDepth || !!input.safeBounds || (input.protectedFaces?.length ?? 0) > 0;
  const originalWords = needsSafety ? words.map((word) => ({ ...word })) : [];
  const originalBox = bbox;
  if (input.speaker) {
    const px = { x: rx, y: ry, w: rw, h: rh };
    const shared = input.sharedSlide;
    const band = !input.noFaceBand && input.person?.source === 'matte' && input.person.complete;
    const slid = shared === undefined ? 0 : slideBlock(words, ink, input.speaker, video, px, shared, shared < 0 || region.vAlign !== 'bottom', band);
    t = tuck(words, ink, input.speaker, video, px, style.depthMaxCover ?? 0.25, shared === undefined, input.person ?? undefined);
    if (t.unverified && slid !== 0) return layoutGroupDetailed({ ...input, noFaceBand: true });
    t = { ...t, dy: round(t.dy + slid) };
    if (t.dx !== 0 || t.dy !== 0) bbox = tuckedBox({ ...bbox, y: round(bbox.y + t.dy) }, words);
  }
  const faces = input.protectedFaces ?? [];
  const faceHit = intersectsFaces(words, ink, faces, video, style);
  const uiHit = boundsOverflow(words, ink, input.safeBounds, video, style).some((v) => v > 0);
  // Automatic depth is an editorial effect, so reserve expensive mattes for a plausible tuck.
  // The matte pass may refine an existing opportunity, but a clear word needs no cutout.
  const unlikelyDepth = options.selectiveDepth && style.depth === 'auto' &&
    (!t || t.kind === 'none' || (t.kind !== 'above' && t.cover < 0.012 && t.reach < 0.08));
  if (faceHit || uiHit || unlikelyDepth) {
    words.splice(0, words.length, ...originalWords.map((word) => ({ ...word, depth: undefined })));
    bbox = originalBox;
    t = null;
  }
  const faceOverlap = intersectsFaces(words, ink, faces, video, style);
  const [left, top, right, bottom] = boundsOverflow(words, ink, input.safeBounds, video, style);
  if (faceOverlap || left > 0 || top > 0 || right > 0 || bottom > 0) {
    const retries = input.clearanceRetries ?? 0;
    if (retries >= 2) {
      // No usable safe layout in this slice. Its subtitle cue is preserved by the pipeline.
      return { group: { ...timing, words: [], bbox: { x: rx, y: ry, w: 0, h: 0 }, region }, tuck: null };
    }
    // Reserve the measured overflow plus a small margin; only inset edges that need it.
    const padX = faceOverlap ? Math.min(0.025, region.w * 0.12) : 0;
    const padY = faceOverlap ? Math.min(0.025, region.h * 0.12) : 0;
    const padding = (over: number, minimum: number, dimension: number, extent: number) =>
      Math.min(extent * 0.22, Math.max(minimum, over > 0 ? over / dimension + 0.006 : 0));
    const l = padding(left, padX, video.width, region.w);
    const r = padding(right, padX, video.width, region.w);
    const a = padding(top, padY, video.height, region.h);
    const b = padding(bottom, padY, video.height, region.h);
    return layoutGroupDetailed({ ...input, clearanceRetries: retries + 1, speaker: null,
      style: { ...style, depth: 'off' },
      region: { ...region, x: region.x + l, y: region.y + a, w: region.w - l - r, h: region.h - a - b },
    });
  }
  return { group: { ...timing, words, bbox, region }, tuck: t };
}

/** Conservative box around the actual glyphs, including entrance and exit motion. */
export function motionRect(word: LaidOutWord, ink: WordInk | undefined, style: StyleOptions) {
  const rect = clearRect(word, ink);
  const scalePad = ['slam', 'pop', 'bounce', 'cinematic'].includes(style.animation) ? 0.07 : 0;
  // Cinematic tracking (CINE.trackingEm = 0.18 em per gap) is centred on the word: each side
  // grows by half of it, 0.09 em × (glyphs − 1). It used to reserve 0.18 em × glyphs per side,
  // twice the real motion, which made the face check fail and drop whole captions.
  const glyphs = Array.from(word.text).length;
  const dx = scalePad * (rect.r - rect.l) + (style.animation === 'cinematic' ? 0.09 * word.fontSizePx * Math.max(0, glyphs - 1) : 0);
  const dy = scalePad * (rect.b - rect.t) + (['slide', 'bounce', 'float'].includes(style.animation) ? 0.42 * word.fontSizePx : 0);
  return { l: rect.l - dx, r: rect.r + dx, t: rect.t - dy - 0.08 * word.fontSizePx, b: rect.b + dy };
}

function intersectsFaces(words: LaidOutWord[], ink: WordInk[], faces: Box[], video: Pick<VideoInfo, 'width' | 'height'>, style: StyleOptions): boolean {
  if (!faces.length) return false;
  return words.some((word, i) => {
    const rect = motionRect(word, ink[i]!, style);
    return faces.some((face) => rect.l < (face.x + face.w) * video.width &&
      rect.r > face.x * video.width && rect.t < (face.y + face.h) * video.height &&
      rect.b > face.y * video.height);
  });
}

function boundsOverflow(words: LaidOutWord[], ink: WordInk[], bounds: Box | undefined, video: Pick<VideoInfo, 'width' | 'height'>, style: StyleOptions): [number, number, number, number] {
  if (!bounds || words.length === 0) return [0, 0, 0, 0];
  const rects = words.map((word, i) => motionRect(word, ink[i]!, style));
  return [
    Math.max(0, bounds.x * video.width - Math.min(...rects.map((r) => r.l))),
    Math.max(0, bounds.y * video.height - Math.min(...rects.map((r) => r.t))),
    Math.max(0, Math.max(...rects.map((r) => r.r)) - (bounds.x + bounds.w) * video.width),
    Math.max(0, Math.max(...rects.map((r) => r.b)) - (bounds.y + bounds.h) * video.height),
  ];
}

function styleSafeBounds(style: StyleOptions): Box | undefined {
  if (!style.safeArea) return undefined;
  const margin = (value: number) => Math.max(0.05, Math.min(0.45, Number.isFinite(value) ? value : 0));
  const { left, top, right, bottom } = style.safeArea;
  const x = margin(left), y = margin(top);
  return { x, y, w: 1 - x - margin(right), h: 1 - y - margin(bottom) };
}

/** The same region gets the same type scale; normal fitting handles long words in narrow shots. */
export function availableSpaceScale(region: Region, video: Pick<VideoInfo, 'width' | 'height'>): number {
  const portrait = video.height > video.width;
  const widthRatio = region.w / (portrait ? 0.68 : 0.32);
  const heightRatio = region.h / (portrait ? 0.30 : 0.48);
  return Math.max(1, Math.min(1.30, widthRatio, heightRatio));
}

/** The smallest visible word must be legible at normal phone viewing scale. */
function captionMinSize(group: LaidOutGroup): number {
  return group.words.length ? Math.min(...group.words.map((w) => w.fontSizePx)) : 0;
}

/** Compact hierarchy when an isolated display-size key would shrink the entire caption. */
function compactLayout(input: GroupLayoutInput, region: Region): ReturnType<typeof layoutGroupDetailed> {
  const normal = input.style.typeScale?.normal ?? { size: 1, weight: 700 };
  const key = input.style.typeScale?.key ?? { size: 1.5, weight: 800 };
  return layoutGroupDetailed({ ...input, region, speaker: null, person: null, style: {
    ...input.style, depth: 'off', keyOwnLine: false, keyUppercase: false,
    typeScale: { ...input.style.typeScale, key: { ...key, size: Math.min(key.size, normal.size * 1.5, 1.4) } },
  } });
}

function bodyLayout(input: GroupLayoutInput, region: Region, floor: number): LaidOutGroup {
  // The chest band is deliberately foreground-only; tucks can pull words toward the face.
  const safeBounds = input.safeBounds ? { ...input.safeBounds, h: PORTRAIT_BODY_BOTTOM - input.safeBounds.y } : undefined;
  const bodyInput = { ...input, safeBounds };
  const initial = layoutGroupDetailed({ ...bodyInput, region, speaker: null, person: null,
    style: { ...input.style, depth: 'off' } }).group;
  if (captionMinSize(initial) >= floor * 0.95) return initial;
  const compact = compactLayout(bodyInput, region).group;
  return captionMinSize(compact) > captionMinSize(initial) ? compact : initial;
}

/** Glyph ink and leading letters of a word (px), for the depth tuck. */
function wordInk(text: string, u: Variant, size: number): WordInk {
  return inkOf(text, u.face, u.track, u.f * size, u.glyphAsc * size, u.glyphDesc * size);
}

/** The same for any face: `em` is the word's size in px, `track` its tracking in em. */
function inkOf(text: string, face: ResolvedFace, track: number, em: number, asc: number, desc: number): WordInk {
  const g = Array.from(text);
  const w = (n: number) => (n <= 0 ? 0 : (measureEm(face, g.slice(0, n).join('')).width + n * track) * em);
  const wr = (n: number) => (n <= 0 ? 0 : (measureEm(face, g.slice(g.length - n).join('')).width + n * track) * em);
  const isLetter = (c: string) => /[\p{L}\p{N}]/u.test(c);
  const first = Math.max(0, g.findIndex(isLetter));
  let last = g.length - 1;
  while (last > 0 && !isLetter(g[last]!)) last--;
  const tail = g.length - 1 - last;
  const m = measureEm(face, text);
  return {
    asc,
    desc,
    left: m.inkLeft * em,
    right: (m.inkRight + Math.max(0, g.length - 1) * track) * em,
    skipL: w(first),
    letterL: w(first + 1) - w(first),
    skipR: wr(tail),
    letterR: wr(tail + 1) - wr(tail),
  };
}

/** FNV-1a over the phrase: the same words always compose the same way for a given style seed. */
function phraseSeed(seed: number, text: string): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * Lay a group out as a lockup (style.lockup). Glue words are the 'minor' tier. A sentence stop or
 * comma at the end of a word is dropped: a block is a composition, the break does that work.
 */
function lockupLayout(input: GroupLayoutInput, tokens: Token[]): { words: LaidOutWord[]; ink: WordInk[]; bbox: Box } | null {
  const { region, video, style } = input;
  if (tokens.length === 0) return null;
  const short = Math.min(video.width, video.height);
  const portrait = video.height > video.width;
  const look = LOCKUP_LOOKS[style.lockup as keyof typeof LOCKUP_LOOKS];
  if (!look) return null;
  const heavyAt = tokens.map((t) => (look.heavyTier === 'key' ? t.tier === 'key' : t.tier !== 'minor'));
  // A block needs a word to carry it: with none marked, the last content word does.
  if (!heavyAt.includes(true)) {
    let k = tokens.length - 1;
    while (k > 0 && tokens[k]!.tier === 'minor') k--;
    heavyAt[k] = true;
  }
  const lock = composeLockup({
    words: tokens.map((t, k) => ({ text: t.text.replace(/[.,;:]+(["”’»)]*)$/u, '$1') || t.text, tier: t.tier, startMs: t.startMs, endMs: t.endMs, small: !heavyAt[k] })),
    look,
    box: { x: region.x * video.width, y: region.y * video.height, w: region.w * video.width, h: region.h * video.height },
    align: region.align,
    vAlign: region.vAlign,
    maxEmPx: (portrait ? 0.3 : 0.21) * short * (style.scale ?? 1),
    minEmPx: 0.03 * short,
    smallEmPx: baseSizePx(video, style),
    seed: phraseSeed(style.seed ?? 0, tokens.map((t) => t.text).join(' ')),
    color: style.colorOverride ?? input.baseColor,
    accent: style.colorOverride || !style.accentKeyWords ? null : input.accentColor ?? null,
  });
  // The heavy words are the ones big enough to stay readable part-hidden by the speaker.
  const biggest = Math.max(...lock.words.map((w) => w.fontSizePx));
  const ink = lock.words.map((w) => {
    const face: ResolvedFace = { family: w.fontFamily, weight: w.fontWeight, style: w.fontStyle };
    const m = measureEm(face, w.text);
    const heavy = w.fontFamily === look.heavy.family;
    if (style.depth === 'always' || (style.depth === 'auto' && heavy && w.fontSizePx >= 0.6 * biggest)) w.depth = 'behind';
    return inkOf(w.text, face, (w.letterSpacingPx ?? 0) / w.fontSizePx, w.fontSizePx, m.inkAscent * w.fontSizePx, m.inkDescent * w.fontSizePx);
  });
  return { words: lock.words, ink, bbox: lock.bbox };
}

/** The block box after a tuck: moved with the block, widened to a hanging line. */
function tuckedBox(b: Box, words: LaidOutWord[]): Box {
  let x0 = b.x;
  let x1 = b.x + b.w;
  for (const w of words) {
    const pad = w.decoration === 'box' ? DECORATION.boxPadX * w.fontSizePx : 0;
    x0 = Math.min(x0, w.x - pad);
    x1 = Math.max(x1, w.x + w.width + pad);
  }
  return { ...b, x: round(x0), w: round(x1 - x0) };
}

/** Depth on, and a look whose words can go behind (render keeps text-background and highlight
 *  looks in front, src/render/depth.ts depthBlocked): only then is a tuck worth moving words. */
function tucks(s: StyleOptions): boolean {
  return (s.depth === 'auto' || s.depth === 'always') && !s.textBg.enabled;
}

/** Same shot for the shared slide: both tuck, same region, same speaker (centre within 5 %). */
function sameShot(a: GroupLayoutInput, b: GroupLayoutInput): boolean {
  if (!a.speaker || !b.speaker) return false;
  const r = a.region;
  const q = b.region;
  const eq = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  if (!(eq(r.x, q.x) && eq(r.y, q.y) && eq(r.w, q.w) && eq(r.h, q.h) && r.align === q.align && r.vAlign === q.vAlign)) return false;
  const c = (s: Speaker) => [s.median.x + s.median.w / 2, s.median.y + s.median.h / 2] as const;
  const [ax, ay] = c(a.speaker);
  const [bx, by] = c(b.speaker);
  return Math.hypot(ax - bx, ay - by) < 0.05;
}

function median(v: number[]): number {
  const s = [...v].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Per-group style: the same merge as the pipeline's mergeStyle (src/pipeline.ts), over the
 * timeline style (nested effect blocks and the type scale merge key by key).
 */
export function mergeGroupStyle(base: StyleOptions, over: Partial<StyleOptions> | undefined): StyleOptions {
  if (!over) return base;
  return {
    ...base,
    ...over,
    textBg: { ...base.textBg, ...over.textBg },
    stroke: { ...base.stroke, ...over.stroke },
    shadow: { ...base.shadow, ...over.shadow },
    typeScale: over.typeScale ? { ...base.typeScale, ...over.typeScale } : base.typeScale,
  };
}

/**
 * Groups + regions → Timeline. `regions[i]` is the region of `groups[i]`; when the array is
 * shorter, the last region is reused, and with no region at all a lower-middle band is used.
 */
export function layoutGroups(
  groups: CaptionGroup[],
  regions: Region[],
  scene: SceneAnalysis,
  style: StyleOptions,
  options: LayoutOptions = {},
): Timeline {
  registerFonts();
  const video = scene.video;
  const baseColor = style.colorOverride ?? scene.baseColor;
  const accentColor = style.colorOverride ? null : style.accentKeyWords ? (style.accentOverride ?? scene.accentColor) : null;
  const french = options.language
    ? /^fr\b/i.test(options.language)
    : looksFrench(groups.flatMap((g) => g.words.map((w) => w.text)));
  const locale = options.language ?? (french ? 'fr' : undefined);
  const fallback = defaultRegion(video);
  const inputs: GroupLayoutInput[] = groups.map((group, i) => {
    const region = regions[i] ?? regions[regions.length - 1] ?? fallback;
    let gs = mergeGroupStyle(style, options.groupStyles?.[i]);
    if (options.adaptiveScale) gs = { ...gs, scale: gs.scale * availableSpaceScale(region, video) };
    if (options.depthGroupIds && !options.depthGroupIds.has(group.id)) gs = { ...gs, depth: 'off' };
    return {
      group,
      region,
      video,
      style: gs,
      baseColor: gs.colorOverride ?? scene.baseColor,
      accentColor: gs.colorOverride ? null : gs.accentKeyWords ? (gs.accentOverride ?? scene.accentColor) : null,
      french,
      locale,
      options,
      speaker: tucks(gs) ? speakerFor(scene, group.startMs, group.endMs) : null,
      protectedFaces: options.protectedFaces?.[i],
      safeBounds: options.bodyRegions ? styleSafeBounds(gs) : undefined,
    };
  });
  // With mattes, the person over each caption's on-screen life (the span the pipeline computes
  // mattes for: 200 ms before the caption to its end), sampled about every other frame.
  if (options.mattes) {
    const frameMs = 1000 / (video.fps || 30);
    for (const input of inputs) {
      if (!input.speaker) continue;
      const from = Math.max(0, input.group.startMs - 200);
      const to = input.group.endMs;
      const n = Math.min(24, Math.max(6, Math.ceil((to - from) / (2 * frameMs))));
      input.person = fieldFromMattes(options.mattes, from, to, video, n);
    }
  }
  const pass = inputs.map((input) => layoutGroupDetailed(input));
  // One slide per shot: consecutive captions in the same region (vision snaps a shot to one) with
  // the same speaker share the median of the slides their tucks wanted, so the block's anchor does
  // not jump from caption to caption; each caption then only hangs its key line.
  for (let i = 0; i < pass.length; ) {
    let j = i + 1;
    while (j < pass.length && sameShot(inputs[i]!, inputs[j]!)) j++;
    const slides = pass.slice(i, j).flatMap((p) => (p.tuck && p.tuck.kind !== 'none' && p.tuck.dy !== 0 ? [p.tuck.dy] : []));
    if (j - i > 1 && slides.length > 0) {
      const shared = median(slides);
      for (let k = i; k < j; k++) pass[k] = layoutGroupDetailed({ ...inputs[k]!, sharedSlide: shared });
    }
    i = j;
  }
  const laid = pass.map(({ group: primary }, i) => {
    const input = inputs[i]!;
    const bodyRegion = options.bodyRegions?.[i];
    let out = primary;
    const requested = baseSizePx(video, input.style) * Math.min(input.style.typeScale?.normal?.size ?? 1, input.style.typeScale?.minor?.size ?? 1);
    const floor = Math.min(READABLE.portrait.minShare * video.width, requested);
    if (options.bodyRegions && video.height > video.width && style.position === 'auto' && captionMinSize(out) < floor * 0.95 &&
      out.region.w >= 0.40 && out.region.h >= 0.10) {
      // Prefer a more compact, readable caption inside the primary social area before moving it.
      const compact = compactLayout(input, out.region).group;
      if (captionMinSize(compact) > captionMinSize(out)) out = compact;
    }
    if (bodyRegion && (captionMinSize(out) < floor * 0.95 || out.region.w < 0.40 || out.region.h < 0.10)) {
      const body = bodyLayout(input, bodyRegion, floor);
      if (body.words.length && captionMinSize(body) >= captionMinSize(out) - 0.01) {
        out = { ...body, placement: 'body' };
      }
    }
    let override = options.groupStyles?.[i];
    // Tracking, overshoot or a moving block can fail clearance even when the
    // words themselves fit. Retry just this slice, keeping all safety bounds.
    if (!out.words.length && input.group.words.length &&
      (input.style.animation !== 'fade' || (input.style.lockup && input.style.lockup !== 'none'))) {
      const quiet = { animation: 'fade', lockup: 'none' } as const;
      const retry = layoutGroupDetailed({ ...input, speaker: null, person: null,
        style: { ...input.style, ...quiet } }).group;
      if (retry.words.length) {
        out = retry;
        override = { ...override, ...quiet };
      }
    }
    if (override) out.style = override;
    const treatment = groups[i]!.treatment;
    if (treatment) out.treatment = treatment;
    return out;
  });
  const language = options.language ?? (french ? 'fr' : undefined);
  return { version: 1, video, style, baseColor, accentColor, groups: laid, ...(language ? { language } : {}) };
}
