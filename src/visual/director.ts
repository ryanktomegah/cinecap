// Decide meaning once per spoken group. A cut may change the fit, never the emphasis clock.
import type { CaptionGroup, LaidOutGroup, Region, SceneAnalysis, StyleOptions, Timeline, VisualDecision, VisualDirection, Word } from '../core/types.js';
import { ghostKey, type Backdrop } from '../render/contrast.js';
import { isClockTime, isStatWord } from '../speech/director.js';
import { MINOR_EN, MINOR_FR } from '../speech/lexicon.js';
import { coreOf, endsSentence } from '../speech/text.js';
import { palettes } from './direction.js';
import type { Feeling, Passage } from './story.js';

type Intent = Pick<VisualDecision, 'role' | 'evidence'> & { feeling: Feeling };
const soft = new Set<Feeling>(['warmth', 'sadness', 'hope', 'relief']);
const tense = new Set<Feeling>(['urgency', 'suspense', 'awe']);
const comparatives = new Set(['more than', 'less than', 'rather than', 'plus que', 'moins que']);
const pairs = new Set(['over', 'versus', 'vs', 'contre']);
const contrast = new Set(['but', 'instead', 'however', 'versus', 'yet', 'mais', 'pourtant', 'plutôt', 'contrairement']);
const clues: Array<[Feeling, RegExp]> = [
  ['sadness', /^(grief|died|death|heartbroken|lonely|pain|tears|deuil|mort|douleur|seul|larmes)$/],
  ['urgency', /^(danger|urgent|risk|crisis|warning|stop|risque|crise|urgence|attention)$/],
  ['warmth', /^(love|kindness|family|grateful|thank|heart|amour|merci|famille|cœur|aime)$/],
  ['hope', /^(hope|dream|freedom|strength|courage|espoir|rêve|liberté|force)$/],
];

function readLine(g: CaptionGroup, language: string, prior?: Word, beat?: Passage, next?: Word): Intent {
  const words = g.words.map((w) => coreOf(w.text));
  const bilingual = /^(en|fr)\b/i.test(language);
  // Read across a page break only inside an uninterrupted phrase.
  const prefix = prior && g.words[0] && g.words[0].startMs - prior.endMs <= 500 && !endsSentence(prior.text)
    ? coreOf(prior.text) : '';
  const paired = words.length === 3 && pairs.has(words[1]!);
  const turn = bilingual && (paired || words.some((s, i) => contrast.has(s) ||
    comparatives.has((words[i - 1] ?? prefix) + ' ' + s)));
  const question = g.treatment === 'question' || g.words.some((w) => w.text.includes('?'));
  const context = [prefix, ...words];
  const clue = bilingual ? clues.find(([, re]) => words.some((s, i) =>
    re.test(s) && !/^(heart rate|strength training|force physique)$/.test(s + ' ' + (words[i + 1] ?? coreOf(next?.text ?? ''))) &&
    !context.slice(Math.max(0, i - 2), i + 1).some((x) => /^(not|never|no|pas|sans|jamais)$|n't$/.test(x)))) : undefined;
  const feeling = beat && (beat.quiet || beat.feeling !== 'neutral') ? beat.feeling : clue?.[0] ?? (question ? 'curiosity' : 'neutral');
  const evidence = beat && (beat.quiet || beat.feeling !== 'neutral' || beat.focusMs !== undefined) ? 'story' : clue ? 'word' : 'phrasing';
  if (beat?.quiet || g.words.some(w => /\*[^*]+\*/.test(w.text)) || g.treatment === 'aside' || feeling === 'sadness') return { role: 'quiet', feeling, evidence };
  if (g.treatment === 'stat' || g.words.some((w, i) => /\d/.test(w.text) && !isClockTime(g.words, i))) {
    return { role: 'figure', feeling, evidence };
  }
  if (question) return { role: 'question', feeling, evidence };
  if (turn) return { role: 'contrast', feeling, evidence };
  const landmark = g.words.some((w) => w.startMs === beat?.focusMs);
  if (soft.has(feeling) && (landmark || clue || g.treatment === 'punch')) return { role: 'reflection', feeling, evidence };
  if (landmark || g.treatment === 'punch' || (tense.has(feeling) && (clue || g.words.some(w => w.text.includes('!'))))) {
    return { role: 'impact', feeling, evidence };
  }
  return { role: 'speech', feeling, evidence };
}

// A repeated determiner belongs with its noun, even when the acoustic stress
// detector marks the determiner as the strongest beat.
function bilingualConnector(w: Word, language: string) {
  return /^(en|fr)\b/i.test(language) && /^(every|each|that|which|this|chaque|cette|ces)$/.test(coreOf(w.text));
}

export function planVisual(groups: CaptionGroup[], language: string, story: Passage[]) {
  const minor = /^fr\b/i.test(language) ? MINOR_FR : /^en\b/i.test(language) ? MINOR_EN : undefined;
  let lastDisplay = -Infinity;
  return groups.map((g, i) => {
    const passage = story.find(b => b.quiet && b.startMs < g.endMs && b.endMs > g.startMs &&
      g.words.some(w => w.startMs >= b.startMs && w.startMs < b.endMs)) ??
      story.find(b => g.words.some(w => w.startMs === b.focusMs)) ??
      story.find(b => b.startMs <= (g.startMs + g.endMs) / 2 && b.endMs > (g.startMs + g.endMs) / 2);
    const prior = groups[i - 1]?.words.at(-1);
    const intent = readLine(g, language, prior, passage, groups[i + 1]?.words[0]);
    const pause = prior ? (g.words[0]?.startMs ?? g.startMs) - prior.endMs : 0;
    if (intent.role === 'speech' && soft.has(intent.feeling) &&
        (i === groups.length - 1 || (pause > 450 && prior && endsSentence(prior.text)))) intent.role = 'reflection';
    // Give a major change room to register. Figures still retain their numeric emphasis.
    const display = ['impact', 'contrast', 'figure', 'reflection'].includes(intent.role);
    const restrained = display && g.startMs - lastDisplay < 2600 && !g.words.some(w => w.startMs === passage?.focusMs);
    if (display && !restrained) lastDisplay = g.startMs;
    const focus = intent.role === 'figure' ? g.words.find((w, k) => /\d/.test(w.text) && !isClockTime(g.words, k)) ??
      g.words.find((w, k) => isStatWord(w.text) && !isClockTime(g.words, k))
      : g.words.find(w => w.startMs === passage?.focusMs);
    const paired = intent.role === 'contrast' && g.words.length === 3 &&
      pairs.has(coreOf(g.words[1]!.text)) &&
      [g.words[0]!, g.words[2]!].every(w => !minor?.has(coreOf(w.text)));
    const echo = intent.role !== 'quiet' && !!minor && g.words.length === 4 && coreOf(g.words[0]!.text) === coreOf(g.words[2]!.text)
      && bilingualConnector(g.words[0]!, language) && !minor.has(coreOf(g.words[1]!.text)) &&
      !minor.has(coreOf(g.words[3]!.text));
    // A prominent term after a pause can span two words before a linking verb.
    const pivot = focus && minor ? g.words.indexOf(focus) : -1;
    const term = intent.role !== 'quiet' && !!minor && pivot > 0 && g.words[pivot]!.startMs - g.words[pivot - 1]!.endMs >= 350 &&
      /^(is|was|are|were|est|sont)$/.test(coreOf(g.words[pivot + 2]?.text ?? '')) &&
      !minor.has(coreOf(g.words[pivot + 1]!.text));
    const phraseLines = echo ? [0, 2] : term ? [0, pivot, pivot + 2] : undefined;
    const words = g.words.map((w, j) => {
      if (echo || term) {
        const accented = echo ? j % 2 === 1 : j === pivot || j === pivot + 1;
        return { ...w, tier: accented ? 'key' as const : 'normal' as const };
      }
      if (paired) return { ...w, tier: j === 1 ? 'minor' as const : 'key' as const };
      if (focus && intent.role !== 'quiet') {
        return { ...w, tier: w === focus ? 'key' as const : w.tier === 'key' ? 'normal' as const : w.tier };
      }
      if (w.tier === 'key' && (minor?.has(coreOf(w.text)) || bilingualConnector(w, language))) return { ...w, tier: 'normal' as const };
      return w;
    });
    return { group: { ...g, words }, intent, restrained, phraseLines, pause, motion: passage?.motion ?? 0 };
  });
}

type Plan = ReturnType<typeof planVisual>[number];

export function composeVisual(plan: Plan, region: Region, scene: SceneAnalysis, explicitPreset: boolean, direction?: VisualDirection) {
  const { group, intent, restrained } = plan;
  const { role, feeling } = intent;
  const { width, height } = scene.video;
  const seconds = (group.endMs - group.startMs) / 1000;
  const key = group.words.find(w => w.tier === 'key');
  const room = region.h * height / Math.min(width, height);
  const crowded = room < 0.29 || region.w * width < 0.5 * Math.min(width, height);
  const rapid = seconds < 0.85 || group.words.length > seconds * 4.6;
  const cramped = crowded || rapid;
  const expressive = !cramped && !restrained && role !== 'speech' && role !== 'quiet' && !!key;
  const strong = expressive && ['contrast', 'impact', 'figure'].includes(role);
  const gentle = role === 'reflection' || role === 'question' || soft.has(feeling);
  const paired = role === 'contrast' && group.words.filter(w => w.tier === 'key').length === 2;
  const canStack = expressive && group.words.length <= 6 && key.text.length <= 12 && room >= 0.31;
  const size = role === 'quiet' ? 1.08 : cramped ? 1.24 : !expressive ? 1.38
    : paired ? 1.68 : role === 'figure' ? 2.4 : strong ? 2.04 : 1.78;
  const style: Partial<StyleOptions> = {
    keyUppercase: strong && role === 'impact' && key.text.length <= 8,
    keyOwnLine: canStack,
    keyDecoration: strong && !paired && role === 'contrast' && group.endMs - key.startMs > 520 ? 'underline' : 'none',
    lineAlign: 'auto',
    typeScale: {
      minor: { size: 0.95, weight: 500 }, normal: { size: 1, weight: 600 },
      key: { size, weight: strong ? 900 : role === 'quiet' ? 600 : 750 },
    },
    animation: role === 'quiet' || cramped ? 'fade' : strong && !paired && tense.has(feeling) ? 'slam'
      : expressive && feeling === 'playfulness' ? 'pop' : gentle || expressive ? 'focus' : 'fade',
    accentKeyWords: expressive && role !== 'question',
    upcoming: 'hidden',
  };
  if (!explicitPreset) {
    const compact = height > width;
    const figure = role === 'figure' || !!key && /^(?:[A-Z]{2,5}|.*\d.*)[,.!?]?$/.test(key.text);
    const terminal = key && key === group.words.at(-1);
    const display = !cramped && !restrained && role !== 'quiet' && !!key &&
      (expressive || (terminal && !compact && group.words.length > 2));
    const isolate = display && terminal && !paired && !plan.phraseLines && group.words.length <= 6 && room >= 0.31;
    const look = direction?.look ?? (compact ? 'reflective' : 'editorial');
    const palette = palettes[look];
    const { weight } = palette;
    const kinetic = look === 'kinetic';
    const crisp = kinetic || look === 'technical';
    const hold = key ? group.endMs - key.startMs : 0;
    const landing = terminal && group.words.length >= 3 && !cramped && !restrained && hold >= 580;
    const amount = role === 'figure' && !cramped && group.words.length <= 2 && plan.pause >= 300;
    const feature = !!key && role !== 'quiet' && (!!plan.phraseLines || amount ||
      (palette.italic ? display || (look === 'reflective' && (gentle || terminal || cramped))
        : (expressive && hold >= 300) || (landing && (plan.pause >= 300 || key.endMs - key.startMs >= 430))));
    const alternate = feature && !figure;
    const stack = feature && (isolate || (feature && landing && kinetic && room >= 0.31)) && !plan.phraseLines;
    style.editorial = compact ? 'compact' : 'display';
    style.font1 = palette.body;
    style.font2 = alternate ? palette.display : null;
    style.keyItalic = alternate && palette.italic;
    style.keyUppercase = alternate && kinetic && key.text.length <= 14;
    style.keyOwnLine = stack;
    style.keyDecoration = 'none';
    style.depth = 'off';
    if (plan.phraseLines && !cramped) style.phraseLines = plan.phraseLines;
    style.baseSize = compact ? 0.085 : 0.03;
    style.typeScale = {
      minor: { size: 1, weight }, normal: { size: 1, weight },
      key: { size: role === 'quiet' ? 1 : figure ? (stack ? 2.55 : kinetic && group.words.length <= 2 ? 2.15 : size)
        : plan.phraseLines ? 1.47 : !alternate ? 1
        : look === 'technical' ? (stack ? 1.65 : 1.23)
        : stack ? (compact ? 2.45 : strong || kinetic ? 2.1 : 1.92) : cramped ? 1.38 : kinetic ? 1.5 : 1.72,
        weight: feature && crisp ? 850 : alternate ? 550 : weight },
    };
    // Save the large motions for actual accents and leave room to read rapid lines.
    const rest = role === 'quiet' || rapid || (restrained && !amount);
    const intimate = look === 'reflective' && alternate && gentle && !rapid && !restrained;
    style.animation = rest ? 'fade' : crowded ? (intimate ? 'focus' : 'fade')
      : kinetic ? (role === 'question' ? 'focus' : feature ? 'press' : plan.motion >= 5 ? 'slide' : 'fade')
      : look === 'technical' ? (expressive ? 'press' : landing ? 'focus' : 'fade')
      : look === 'playful' ? (expressive ? 'pop' : terminal ? 'float' : 'fade')
      : role === 'question' || (role === 'reflection' && plan.pause > 300) ? 'float'
      : strong && tense.has(feeling) && direction ? 'press'
      : expressive || plan.phraseLines || (look === 'reflective' ? gentle : terminal) ? 'focus' : 'fade';
    style.accentKeyWords = feature && (crisp ? expressive || landing || amount : expressive && !compact && !paired);
    style.accentOverride = palette.accent;
    style.colorOverride = null;
    style.shadow = { enabled: true, color: '#120F19', blur: 20, opacity: 0.32 };
    style.stroke = { enabled: false, color: '#000000', width: 0 };
  }
  const decision: VisualDecision = { ...intent, fit: crowded ? 'tight' : rapid ? 'fast' : restrained ? 'rest'
    : style.keyOwnLine ? 'stack' : 'inline', sourceId: group.id };
  return { style, decision };
}

/** Keep the composed version unless actual measured type needs a simpler arrangement. */
export function readingSize(group: LaidOutGroup): number {
  return group.words.length ? Math.min(...group.words.map(w => w.fontSizePx)) : 0;
}

// A side interview needs a steady left edge, independent of the length of a
// line. Inset only within the detector's box. Leave portrait placement intact.
export function editorialRegion(r: Region, scene: SceneAnalysis): Region {
  if (scene.video.width <= scene.video.height || r.w < 0.32 || r.h < 0.30) return r;
  const left = r.x + r.w <= 0.58;
  if (!left && r.x < 0.42) return r;
  return { ...r, x: r.x + 0.018, w: r.w - 0.046, align: 'left' };
}

// A continuous falloff avoids a flash at each caption change. Only use it on
// a sustained side composition with bright detail underneath the lettering.
export function interviewLight(t: Timeline, backdrop: Backdrop): Timeline['sideLight'] {
  const groups = t.groups.filter(g => g.words.length);
  if (t.video.width <= t.video.height || groups.length < 3 ||
      groups.reduce((ms, g) => ms + g.endMs - g.startMs, 0) < t.video.durationMs * 0.75) return;
  const lit = groups.filter(g => g.words.some(w => (backdrop[ghostKey(g, w)]?.ring ?? 0) > 0.42));
  if (lit.length < groups.length * 0.55) return;
  if (groups.every(g => g.region.x + g.region.w <= 0.55)) return 'left';
  if (groups.every(g => g.region.x >= 0.45)) return 'right';
}

/** Pick a single ink treatment for a whole phrase. Never outline individual letters. */
export function adaptInk(g: LaidOutGroup, backdrop: Backdrop): LaidOutGroup {
  const samples = g.words.map(w => backdrop[ghostKey(g, w)]);
  if (!samples.some(b => b && b.ring > 0.32)) return g;
  if (samples.every(b => b && b.fill > 0.32 && b.ring < b.fill + 0.24)) {
    return { ...g, words: g.words.map(w => ({...w, color: '#211D21'})),
      style: { ...g.style, shadow: { enabled: false, color: '#000000', blur: 0, opacity: 0 } } };
  }
  return { ...g, style: { ...g.style,
    shadow: { enabled: true, color: '#120F19', blur: 24, opacity: 0.56 },
  } };
}

const DARK_INK = '#211D21';
const rgbOf = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
const luminance = ([r, g, b]: [number, number, number]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** On a flat panel use the panel itself as the contrast reference, even for
 * line looks without a backdrop pass. Preserve an explicitly chosen colour. */
export function panelInk(g: LaidOutGroup, base: StyleOptions, overrides?: Partial<StyleOptions>): LaidOutGroup {
  if (!g.surface || overrides?.colorOverride || (g.style?.textBg ?? base.textBg).enabled) return g;
  const light = g.surface === 'light';
  const style = light && !overrides?.shadow
    ? { ...g.style, shadow: { ...base.shadow, enabled: false } } : g.style;
  const words = g.words.map(w => {
    if (w.decoration === 'box' || (w.tier === 'key' && overrides?.accentOverride) || !/^#[0-9a-f]{6}$/i.test(w.color)) return w;
    const luma = luminance(rgbOf(w.color));
    return (light ? luma > .4 : luma < .6) ? { ...w, color: light ? DARK_INK : '#FFFFFF' } : w;
  });
  return { ...g, style, words };
}

/**
 * Ink for a block look, decided from what is behind each caption.
 * - On a consistently light surface the white words go dark, as in adaptInk, and a coloured word
 *   keeps its hue but is deepened until it reads there.
 * - Across an edge (part of the caption over a bright surface, part over a dark one) each word
 *   takes the ink that reads where it sits, and the shadow is strengthened. Edited videos do the
 *   same with a difference blend; one ink for the whole phrase would lose half of it.
 */
export function blockInk(g: LaidOutGroup, backdrop: Backdrop): LaidOutGroup {
  const out = adaptInk(g, backdrop);
  if (out === g) return g;
  const deepen = (hex: string, w: LaidOutGroup['words'][number]) => {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return w;
    const rgb = rgbOf(hex);
    if (Math.max(...rgb) - Math.min(...rgb) <= 0.25) return { ...w, color: DARK_INK };
    const k = Math.min(1, 0.2 / Math.max(0.01, luminance(rgb)));
    return { ...w, color: ('#' + rgb.map((c) => Math.round(c * k * 255).toString(16).padStart(2, '0')).join('')).toUpperCase() };
  };
  if (out.words.every((w) => w.color === DARK_INK)) return { ...out, words: g.words.map((w) => deepen(w.color, w)) };
  return {
    ...out,
    words: g.words.map((w) => {
      const b = backdrop[ghostKey(g, w)];
      return b && b.fill > 0.5 && b.ring > 0.42 ? deepen(w.color, w) : w;
    }),
  };
}

/** How far a side region may reach toward the speaker, as a share of its width, and the air kept from the face. */
export const ROOM = { grow: 0.34, faceGap: 0.03 };

/**
 * More room for a caption beside the speaker. The free strip next to a person is narrow, and type
 * fitted into it comes out small; edited videos let a block reach toward the speaker, over the
 * shoulder, with its big words passing behind. The region grows on the speaker's side by up to
 * ROOM.grow of its width and stops ROOM.faceGap short of the nearest face. Centred regions (above
 * or below the head) are left alone.
 */
export function roomyRegion(r: Region, faces: Array<{ x: number; y: number; w: number; h: number }>): Region {
  if (r.align === 'center' || faces.length === 0) return r;
  if (r.align === 'right') {
    // the block is anchored to its right edge: the speaker is on that side
    const beyond = faces.filter((f) => f.x + f.w / 2 > r.x + r.w).map((f) => f.x);
    if (beyond.length === 0) return r;
    const right = Math.min(r.x + r.w * (1 + ROOM.grow), Math.min(...beyond) - ROOM.faceGap, 0.97);
    return right > r.x + r.w ? { ...r, w: right - r.x } : r;
  }
  const beyond = faces.filter((f) => f.x + f.w / 2 < r.x).map((f) => f.x + f.w);
  if (beyond.length === 0) return r;
  const left = Math.max(r.x - r.w * ROOM.grow, Math.max(...beyond) + ROOM.faceGap, 0.03);
  return left < r.x ? { ...r, x: left, w: r.x + r.w - left } : r;
}
