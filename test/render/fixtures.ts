// Hand-built Timeline fixtures for the render stage (until the layout team's Timelines land).
// A tiny stand-in "layout": centred lines, key ~1.5x, minor ~0.7x, baselines stacked tightly.
import {
  DEFAULT_STYLE,
  type AnimationStyle,
  type KeyDecoration,
  type LaidOutGroup,
  type LaidOutWord,
  type StyleOptions,
  type Tier,
  type Timeline,
  type VideoInfo,
} from '../../src/core/types.js';

export interface Metrics {
  width: number;
  ascent: number;
  descent: number;
  /** Real ink descent of this text (layout reports it for underlined words). */
  inkDescent?: number;
}
/** (text, css font) → metrics. Tests use the approximate one; proof scripts measure with canvas. */
export type Measure = (text: string, font: string, sizePx: number) => Metrics;

export const approxMeasure: Measure = (text, _font, size) => ({
  width: Array.from(text).length * size * 0.58,
  ascent: size * 0.74,
  descent: size * 0.2,
});

/** [text, tier, startMs, endMs, line, decoration?] — decoration overrides style.keyDecoration. */
export type FixtureWord = [string, Tier, number, number, number, Exclude<KeyDecoration, 'mixed'>?];
export interface FixtureGroup {
  startMs: number;
  endMs: number;
  words: FixtureWord[];
}

export interface FixtureOptions {
  video: VideoInfo;
  style?: Partial<StyleOptions>;
  measure?: Measure;
  /** Normal-word size in px. Key = 1.5x, minor = 0.7x. */
  basePx?: number;
  /** Block centre, normalised. */
  centerX?: number;
  centerY?: number;
  family?: string;
  baseColor?: string;
  accentColor?: string | null;
  /** Snap a wanted weight to a face the family has (proof scripts pass layout's resolveFace). */
  resolveWeight?: (family: string, weight: number, italic: boolean) => number;
}

const SIZE: Record<Tier, number> = { minor: 0.7, normal: 1, key: 1.5 };
const WEIGHT: Record<Tier, number> = { minor: 500, normal: 700, key: 900 };

/** Stand-in for layout's v2 key-word rules: font2 italic, keyUppercase, decoration ('mixed' →
 * underline on a first-line key word, else font2 italic without decoration). */
function keyTreatment(style: StyleOptions, line: number, family: string) {
  const deco = style.keyDecoration ?? 'none';
  const mixedUnderline = deco === 'mixed' && line === 0;
  const useFont2 = Boolean(style.font2) && !mixedUnderline;
  return {
    family: useFont2 ? (style.font2 as string) : family,
    italic: useFont2 && style.keyItalic !== false,
    upper: Boolean(style.keyUppercase) || mixedUnderline,
    decoration: (deco === 'mixed' ? (mixedUnderline ? 'underline' : 'none') : deco) as Exclude<KeyDecoration, 'mixed'>,
  };
}

export function buildTimeline(groups: FixtureGroup[], o: FixtureOptions): Timeline {
  const measure = o.measure ?? approxMeasure;
  const style: StyleOptions = { ...DEFAULT_STYLE, ...o.style, font1: o.family ?? 'Montserrat' };
  const base =
    o.basePx ??
    (style.baseSize ? Math.round(style.baseSize * o.video.width) : Math.round(Math.min(o.video.width, o.video.height) * 0.075));
  const baseColor = o.baseColor ?? '#FFFFFF';
  const accentColor = o.accentColor === undefined ? '#FFD43B' : o.accentColor;
  const family = o.family ?? 'Montserrat';
  const cx = (o.centerX ?? 0.5) * o.video.width;
  const cy = (o.centerY ?? 0.78) * o.video.height;

  const laid: LaidOutGroup[] = groups.map((fg, gi) => {
    const lineCount = Math.max(...fg.words.map((w) => w[4])) + 1;
    // Measure.
    const words = fg.words.map(([rawText, tier, startMs, endMs, line, deco], index) => {
      const key = tier === 'key' ? keyTreatment(style, line, family) : null;
      const text = style.uppercase || key?.upper ? rawText.toUpperCase() : rawText;
      const ts = style.typeScale?.[tier];
      const size = Math.round(base * (ts?.size ?? SIZE[tier]) * style.scale);
      const wanted = ts?.weight ?? WEIGHT[tier];
      const fam = key?.family ?? family;
      const italic = key?.italic ?? false;
      const weight = o.resolveWeight ? o.resolveWeight(fam, wanted, italic) : wanted;
      const font = `${italic ? 'italic ' : ''}${weight} ${size}px "${fam}"`;
      const m = measure(text, font, size);
      const decoration = deco ?? (key && key.decoration !== 'none' ? key.decoration : undefined);
      return { text, tier, startMs, endMs, line, index, size, weight, m, fam, italic, decoration };
    });
    // Lines: widths with a gap of 0.26em of the larger neighbour.
    const lines = Array.from({ length: lineCount }, (_, li) => words.filter((w) => w.line === li));
    const lineInfo = lines.map((ws) => {
      let width = 0;
      ws.forEach((w, k) => {
        const prev = ws[k - 1];
        if (prev) width += 0.26 * Math.max(prev.size, w.size);
        width += w.m.width;
      });
      const ascent = Math.max(...ws.map((w) => w.m.ascent));
      const descent = Math.max(...ws.map((w) => w.m.descent));
      return { width, ascent, descent };
    });
    const gap = base * 0.06;
    const blockH = lineInfo.reduce((s, l) => s + l.ascent + l.descent, 0) + gap * (lineCount - 1);
    let top = cy - blockH / 2;
    const out: LaidOutWord[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    const blockW = Math.max(...lineInfo.map((l) => l.width));
    // 'auto' = left when the block sits beside the face (off-centre), like layout does.
    const left = style.lineAlign === 'left' || (style.lineAlign === 'auto' && (o.centerX ?? 0.5) !== 0.5);
    lines.forEach((ws, li) => {
      const info = lineInfo[li]!;
      const baseline = top + info.ascent;
      let x = left ? cx - blockW / 2 : cx - info.width / 2;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x + info.width);
      ws.forEach((w, k) => {
        const prev = ws[k - 1];
        if (prev) x += 0.26 * Math.max(prev.size, w.size);
        out.push({
          text: w.text,
          tier: w.tier,
          startMs: w.startMs,
          endMs: w.endMs,
          x: Math.round(x * 100) / 100,
          y: Math.round(baseline * 100) / 100,
          width: w.m.width,
          ascent: w.m.ascent,
          // Layout gives underlined words their real ink descent (contract request 7).
          descent: w.decoration === 'underline' && w.m.inkDescent !== undefined ? w.m.inkDescent : w.m.descent,
          fontFamily: w.fam,
          fontWeight: w.weight,
          fontStyle: w.italic ? 'italic' : 'normal',
          fontSizePx: w.size,
          color:
            style.colorOverride ?? (w.tier === 'key' && style.accentKeyWords && accentColor ? accentColor : baseColor),
          line: li,
          index: w.index,
          ...(w.decoration ? { decoration: w.decoration } : {}),
        });
        x += w.m.width;
      });
      top = baseline + info.descent + gap;
    });
    out.sort((a, b) => a.index - b.index);
    return {
      id: gi,
      startMs: fg.startMs,
      endMs: fg.endMs,
      words: out,
      bbox: { x: minX, y: cy - blockH / 2, w: maxX - minX, h: blockH },
      region: { x: 0.08, y: 0.55, w: 0.84, h: 0.35, align: 'center', vAlign: 'middle' },
    };
  });

  return { version: 1, video: o.video, style, baseColor, accentColor, groups: laid };
}

export const PORTRAIT: VideoInfo = {
  path: 'test/fixtures/talk-portrait-25s.mp4',
  width: 720,
  height: 1280,
  fps: 30,
  durationMs: 25067,
  hasAudio: true,
};
export const LANDSCAPE: VideoInfo = {
  path: 'test/fixtures/talk-landscape-25s.mp4',
  width: 1280,
  height: 720,
  fps: 30,
  durationMs: 25007,
  hasAudio: true,
};

/** Synthetic "documentary" captions: 2–3 lines, mixed tiers, back-to-back groups. */
export const SAMPLE_GROUPS: FixtureGroup[] = [
  {
    startMs: 400,
    endMs: 1900,
    words: [
      ['only', 'normal', 400, 700, 0],
      ['one', 'minor', 700, 860, 0],
      ['household', 'key', 860, 1500, 1],
    ],
  },
  {
    startMs: 1900,
    endMs: 3600,
    words: [
      ['in', 'minor', 1900, 2010, 0],
      ['twenty', 'normal', 2010, 2400, 0],
      ['owns', 'normal', 2400, 2700, 1],
      ['a', 'minor', 2700, 2760, 1],
      ['machine', 'key', 2760, 3300, 2],
    ],
  },
  {
    startMs: 3600,
    endMs: 5400,
    words: [
      ['the', 'minor', 3600, 3700, 0],
      ['work', 'normal', 3700, 4050, 0],
      ['still', 'normal', 4050, 4380, 1],
      ['gets', 'minor', 4380, 4550, 1],
      ['done.', 'key', 4550, 5000, 2],
    ],
  },
];

export function sampleTimeline(
  video: VideoInfo = PORTRAIT,
  animation: AnimationStyle = 'pop',
  extra: Omit<FixtureOptions, 'video'> = {},
): Timeline {
  return buildTimeline(SAMPLE_GROUPS, { ...extra, video, style: { ...extra.style, animation } });
}
