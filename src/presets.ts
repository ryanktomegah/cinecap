import type { GroupingOptions, StyleOptions, Treatment } from './core/types.js';

export interface Preset {
  description: string;
  /** The kind of video it suits, in a few words: what an assistant tells a person choosing. */
  use: string;
  /** How loud the look is, 0 (quiet) to 1 (loud): the mixing director matches it to a passage. */
  energy: number;
  /**
   * In a mix, how long the look needs before another replaces it. Most looks play out inside a
   * caption or two (the default, 1.5 to 3.5 s). `endOnPause`: its last caption should finish where
   * the speaker pauses, so the finished composition gets a moment on screen. `whole`: the turn is
   * one caption (a block is one composition; two short ones in a row cut each other off).
   */
  turn?: { minMs: number; maxMs: number; minWords?: number; maxWords?: number; endOnPause?: boolean; whole?: boolean };
  /**
   * Opening a mix: the highest rank among the chosen looks takes the first turn; a negative rank
   * never opens unless it is asked for. Unranked looks open only when no ranked one is chosen.
   */
  opens?: number;
  /** What it is good at, for the mixing director. */
  suits?: Array<'number' | 'fast' | 'question' | 'calm' | 'statement'>;
  /** Applied on every frame shape. */
  style: Partial<StyleOptions>;
  /** Extra settings for tall (9:16) and wide (16:9) video. Applied after `style`. */
  portrait?: Partial<StyleOptions>;
  landscape?: Partial<StyleOptions>;
  grouping?: Partial<GroupingOptions>;
  /**
   * Director: per-caption style overrides keyed by the treatment the content calls for (a number,
   * a punchline, a question, an aside). Same fonts and colours for the whole video; only the key
   * word's treatment changes. A user's own flags still win over these.
   */
  treatments?: Partial<Record<Treatment, Partial<StyleOptions>>>;
  /**
   * Lockup looks: the style of the captions that are not composed as a block (the rests). Same
   * type family, small and still, so the blocks stand out against them.
   */
  rest?: Partial<StyleOptions>;
}

const key = (size: number, weight: number) => ({ key: { size, weight } });

/** White-only "cinematic subtitle" looks share this base. */
const CINEMATIC: Partial<StyleOptions> = {
  font1: 'Inter',
  accentKeyWords: false,
  colorOverride: '#FFFFFF',
  shadow: { enabled: true, color: '#000000', blur: 18, opacity: 0.35 },
};
const LONG_GROUPS: Partial<GroupingOptions> = { minWords: 2, maxWords: 7, maxChars: 40, maxKeyWords: 1 };

/**
 * Named looks. A preset is merged over DEFAULT_STYLE, then its portrait/landscape block, then any
 * CLI flag. The first five were calibrated against a reference reel (docs/reference-calibration.md).
 */
export const PRESETS: Record<string, Preset> = {
  headline: {
    description: 'Bold sans block beside the face; key words in serif italic or heavy + hand-drawn underline.',
    use: 'Interviews and podcasts',
    energy: 0.5,
    style: {
      ...CINEMATIC,
      font2: 'Instrument Serif',
      typeScale: { minor: { size: 1, weight: 700 }, normal: { size: 1, weight: 700 }, key: { size: 1.9, weight: 800 } },
      keyDecoration: 'mixed',
      lineAlign: 'auto',
      animation: 'slam',
      director: 'on',
      depth: 'always',
    },
    landscape: { baseSize: 0.041 },
    portrait: { baseSize: 0.075 },
    grouping: LONG_GROUPS,
    treatments: {
      // Ordinary lines: the key word in serif italic.
      plain: { keyDecoration: 'none' },
      // The big moment: heavy sans, hand-drawn underline, a little larger.
      punch: { font2: null, keyDecoration: 'underline', typeScale: key(2.1, 900) },
      // Numbers read best upright and heavy, never in a thin italic.
      stat: { font2: null, keyDecoration: 'none', typeScale: key(2.3, 800) },
      question: { keyDecoration: 'none', typeScale: key(2.0, 800) },
      aside: { keyDecoration: 'none', typeScale: key(1, 700) },
    },
  },
  float: {
    description: 'Light sans beside the face; the key word floats in large and bold on its own line.',
    use: 'Calm, premium talks',
    energy: 0.3,
    suits: ['calm'],
    style: {
      ...CINEMATIC,
      typeScale: { minor: { size: 1, weight: 400 }, normal: { size: 1, weight: 400 }, key: { size: 2.6, weight: 700 } },
      keyOwnLine: true,
      lineAlign: 'auto',
      animation: 'float',
      director: 'on',
      depth: 'always',
    },
    landscape: { baseSize: 0.036 },
    portrait: { baseSize: 0.066 },
    grouping: LONG_GROUPS,
    treatments: {
      punch: { typeScale: key(3.0, 800) },
      stat: { typeScale: key(3.0, 700) },
      question: { typeScale: key(2.2, 600) },
      // An aside stays on one quiet block: no big word.
      aside: { keyOwnLine: false, typeScale: key(1, 600) },
    },
  },
  glow: {
    description: 'Small sans with words lit as spoken; the key word in serif italic inside a glowing box.',
    use: 'Upbeat, friendly content',
    energy: 0.6,
    style: {
      ...CINEMATIC,
      font2: 'Instrument Serif',
      typeScale: { minor: { size: 1, weight: 600 }, normal: { size: 1, weight: 600 }, key: { size: 1.6, weight: 400 } },
      keyDecoration: 'box',
      depth: 'always',
      upcoming: 'ghost',
      // Coming words barely there (3 %), fully lit when spoken: no shadow work to keep them legible.
      ghostOpacity: 0.03,
      minText: 0.06,
      lineHeight: 1.13,
      lineAlign: 'center',
      animation: 'fade',
      director: 'on',
    },
    portrait: { baseSize: 0.064 },
    landscape: { baseSize: 0.034 },
    grouping: LONG_GROUPS,
    treatments: {
      punch: { typeScale: key(1.9, 400) },
      stat: { font2: null, typeScale: key(1.7, 700) },
      question: { keyDecoration: 'none' },
      aside: { keyDecoration: 'none', typeScale: key(1, 600) },
    },
  },
  stack: {
    description: 'Kinetic stack: small bold lines and one huge upper-case key word with an underline.',
    use: 'Reels and shorts',
    energy: 0.8,
    suits: ['statement'],
    style: {
      ...CINEMATIC,
      typeScale: { minor: { size: 0.8, weight: 700 }, normal: { size: 0.8, weight: 700 }, key: { size: 3.0, weight: 900 } },
      keyUppercase: true,
      keyOwnLine: true,
      keyDecoration: 'underline',
      lineAlign: 'center',
      animation: 'slam',
      director: 'on',
      depth: 'always',
    },
    portrait: { baseSize: 0.086, minText: 0.05 },
    landscape: { baseSize: 0.045, minText: 0.06 },
    grouping: LONG_GROUPS,
    treatments: {
      punch: { typeScale: key(3.4, 900) },
      stat: { typeScale: key(3.4, 900), keyDecoration: 'none' },
      question: { keyDecoration: 'none' },
      aside: { keyOwnLine: false, keyUppercase: false, typeScale: key(0.8, 800) },
    },
  },
  minimal: {
    description: 'Quiet regular-weight sans, upcoming words dim, the key word in bold.',
    use: 'Quiet or serious content',
    energy: 0.15,
    suits: ['calm'],
    style: {
      ...CINEMATIC,
      typeScale: { minor: { size: 1, weight: 400 }, normal: { size: 1, weight: 400 }, key: { size: 1, weight: 700 } },
      upcoming: 'ghost',
      ghostOpacity: 0.03,
      minText: 0.06,
      lineHeight: 1.02,
      lineAlign: 'center',
      animation: 'float',
      director: 'on',
      // Its key word is not bigger than the rest, so 'auto' would never fire: any word may tuck
      // (the tuck still caps how much ink goes behind the speaker).
      depth: 'always',
    },
    portrait: { baseSize: 0.062 },
    landscape: { baseSize: 0.033 },
    grouping: LONG_GROUPS,
    treatments: {
      punch: { typeScale: key(1.25, 700) },
      stat: { typeScale: key(1.25, 700) },
      aside: { typeScale: key(1, 400) },
    },
  },
  documentary: {
    description: 'Montserrat, mixed sizes, words pop in as spoken, accent colour from the footage.',
    use: 'Documentaries and explainers',
    energy: 0.5,
    style: { font1: 'Montserrat', font2: null, animation: 'pop', minText: 0.06, depth: 'always' },
  },
  film: {
    description: 'Serif italic key words that settle in from a soft blur, like a film title.',
    use: 'Stories with a cinematic feel',
    energy: 0.25,
    suits: ['calm', 'question'],
    style: { font1: 'Montserrat', font2: 'Playfair Display', animation: 'cinematic', minText: 0.06, depth: 'always' },
  },
  punch: {
    description: 'Condensed capitals; loud short-form energy.',
    use: 'Loud, fast short-form',
    energy: 0.9,
    suits: ['fast', 'statement'],
    style: {
      font1: 'Anton',
      font2: null,
      uppercase: true,
      animation: 'pop',
      minText: 0.06,
      depth: 'always',
    },
  },
  cascade: {
    description: 'Cascading stack: each phrase composed as one block. Heavy italic words sized by their width, small serif words in the gaps, one accent word from the footage; big words can pass behind the speaker.',
    use: 'Motivational clips, punchy interviews, quotes',
    energy: 0.75,
    opens: 1,
    // One block, built word by word (1.1 to 2.6 s of speech), then held through the speaker's pause.
    turn: { minMs: 1300, maxMs: 2900, minWords: 4, maxWords: 8, endOnPause: true, whole: true },
    suits: ['statement'],
    style: {
      lockup: 'cascade',
      font1: 'Inter',
      font2: 'Besley',
      animation: 'fade',
      upcoming: 'hidden',
      accentKeyWords: true,
      keyDecoration: 'none',
      depth: 'always',
      shadow: { enabled: true, color: '#000000', blur: 16, opacity: 0.45 },
      lockupDensity: 0.55,
    },
    grouping: { minWords: 3, maxWords: 6, maxChars: 44, maxKeyWords: 1, maxGroupMs: 3600 },
    rest: {
      lockup: 'none',
      plain: true,
      font2: null,
      uniformSize: true,
      typeScale: { minor: { size: 1, weight: 650 }, normal: { size: 1, weight: 650 }, key: { size: 1, weight: 650 } },
      accentKeyWords: false,
      depth: 'always',
    },
    landscape: { baseSize: 0.03 },
    portrait: { baseSize: 0.056 },
  },
  editorial: {
    description: 'Editorial stack: linking words in a bold sans, meaning words in a large serif italic, one of them red; the whole block fades up together. Big words can pass behind the speaker.',
    use: 'Thoughtful interviews, advice, founder talk',
    energy: 0.45,
    turn: { minMs: 1300, maxMs: 2900, minWords: 3, maxWords: 8, endOnPause: true, whole: true },
    suits: ['question', 'calm'],
    style: {
      lockup: 'editorial',
      lockupMotion: 'block',
      font1: 'Poppins',
      font2: 'Playfair Display',
      animation: 'fade',
      upcoming: 'hidden',
      accentKeyWords: true,
      accentOverride: '#F2262B',
      keyDecoration: 'none',
      depth: 'always',
      shadow: { enabled: true, color: '#000000', blur: 18, opacity: 0.6 },
      lockupDensity: 0.55,
    },
    grouping: { minWords: 3, maxWords: 7, maxChars: 46, maxKeyWords: 2, maxGroupMs: 3600 },
    rest: {
      lockup: 'none',
      plain: true,
      font2: null,
      uniformSize: true,
      typeScale: { minor: { size: 1, weight: 600 }, normal: { size: 1, weight: 600 }, key: { size: 1, weight: 600 } },
      accentKeyWords: false,
      depth: 'always',
    },
    landscape: { baseSize: 0.03 },
    portrait: { baseSize: 0.07 },
  },
  hero: {
    description: 'Hero word: one bold white sans; in each composed caption a single word is two to three times bigger and the others are tiny lines stepped against it. Words rise in from a soft blur. Big words can pass behind the speaker.',
    use: 'Clean modern podcasts and explainers',
    energy: 0.7,
    opens: 2,
    suits: ['number', 'statement'],
    style: {
      lockup: 'hero',
      font1: 'Inter',
      font2: null,
      animation: 'float',
      upcoming: 'hidden',
      accentKeyWords: false,
      colorOverride: '#FFFFFF',
      keyDecoration: 'none',
      depth: 'always',
      shadow: { enabled: true, color: '#000000', blur: 18, opacity: 0.5 },
      lockupDensity: 0.6,
    },
    grouping: { minWords: 2, maxWords: 5, maxChars: 34, maxKeyWords: 1, maxGroupMs: 3200 },
    rest: {
      lockup: 'none',
      plain: true,
      uniformSize: true,
      typeScale: { minor: { size: 1, weight: 650 }, normal: { size: 1, weight: 650 }, key: { size: 1, weight: 650 } },
      depth: 'always',
    },
    landscape: { baseSize: 0.03 },
    portrait: { baseSize: 0.056 },
  },
  poster: {
    description: 'Poster: thin white linking words against one heavy condensed word in the accent colour from the footage; words slide into place. Big words can pass behind the speaker.',
    use: 'Talks, keynotes, bold statements',
    energy: 0.8,
    turn: { minMs: 1800, maxMs: 3600, minWords: 2 },
    suits: ['statement'],
    style: {
      lockup: 'poster',
      font1: 'Inter',
      font2: 'Anton',
      animation: 'slide',
      upcoming: 'hidden',
      accentKeyWords: true,
      keyDecoration: 'none',
      depth: 'always',
      shadow: { enabled: true, color: '#000000', blur: 14, opacity: 0.6 },
      lockupDensity: 0.5,
    },
    grouping: { minWords: 2, maxWords: 5, maxChars: 34, maxKeyWords: 1, maxGroupMs: 3200 },
    rest: {
      lockup: 'none',
      plain: true,
      font2: null,
      uniformSize: true,
      typeScale: { minor: { size: 1, weight: 420 }, normal: { size: 1, weight: 420 }, key: { size: 1, weight: 420 } },
      accentKeyWords: false,
      depth: 'always',
    },
    landscape: { baseSize: 0.03 },
    portrait: { baseSize: 0.056 },
  },
  karaoke: {
    description: 'Whole caption shown dim, the spoken word lit with an accent box.',
    use: 'Following every word as it is said',
    energy: 0.6,
    opens: -1,
    turn: { minMs: 3000, maxMs: 4800, minWords: 6 },
    suits: ['fast'],
    style: { font1: 'Poppins', font2: null, animation: 'highlight', minText: 0.06, depth: 'always', lineHeight: 1.3 },
  },
};

/** Default look per frame shape when no preset is given. */
export const DEFAULT_PRESET = { portrait: 'stack', landscape: 'headline' } as const;
