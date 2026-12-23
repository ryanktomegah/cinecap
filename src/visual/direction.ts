import type { CaptionGroup, SceneAnalysis, VisualDirection } from '../core/types.js';
import { coreOf, hasDigit } from '../speech/text.js';
import type { Passage } from './story.js';

// One type system per edit. Geometry controls fit later, never the genre.
export const palettes = {
  editorial: { body: 'Poppins', display: 'Playfair Display', weight: 700, accent: '#FFE1A5', italic: true },
  reflective: { body: 'Inter', display: 'Instrument Serif', weight: 550, accent: '#FFF0D9', italic: true },
  kinetic: { body: 'Montserrat', display: 'Anton', weight: 650, accent: '#DFFF80', italic: false },
  technical: { body: 'Inter', display: 'Montserrat', weight: 600, accent: '#94F5E5', italic: false },
  playful: { body: 'Poppins', display: 'DM Serif Display', weight: 600, accent: '#FFCA91', italic: false },
};

const clamp = (value: number) => Math.max(0, Math.min(1, value));

export function selectDirection(groups: CaptionGroup[], story: Passage[], scene: SceneAnalysis, language: string): VisualDirection {
  const words = groups.flatMap(g => g.words.map(w => coreOf(w.text)));
  const seconds = Math.max(1, scene.video.durationMs / 1000);
  const rate = words.length / seconds;
  const pace = clamp((rate - 2.2) / 1.6);
  const cuts = clamp(scene.cuts.length / seconds);
  const duration = story.reduce((sum, b) => sum + b.endMs - b.startMs, 0);
  const share = (test: (b: Passage) => boolean) =>
    story.reduce((sum, b) => sum + (test(b) ? b.endMs - b.startMs : 0), 0) / Math.max(1, duration);
  const motion = share(b => (b.motion ?? 0) >= 5);
  const intimacy = share(b => b.quiet || ['sadness', 'warmth', 'relief'].includes(b.feeling));
  const energy = share(b => ['awe', 'urgency', 'suspense'].includes(b.feeling));
  const interview = share(b => b.picture === 'interview');
  const screen = share(b => b.picture === 'screen' || b.picture === 'product');
  const bilingual = /^(en|fr)\b/i.test(language);
  // Count distinct terms so a repeated name or slogan cannot dominate a clip.
  const terms = (re: RegExp) => bilingual ? clamp(new Set(words.filter(w => re.test(w))).size / 4) : 0;
  const sport = terms(/^(gym|workouts?|fitness|exercises?|sprints?|lifting|weights?|reps|training|sport|musculation|entraînement|poids|exercices?|course)$/);
  const tools = terms(/^(tap|select|click|settings|app|sensor|software|data|download|upload|install|cliquez|réglages|logiciel|appli|capteur|données|télécharger)$/);
  const numbers = clamp(words.filter(hasDigit).length * 12 / Math.max(12, words.length));
  const tender = terms(/^(love|grief|heartbroken|tears|lonely|loss|family|amour|deuil|famille|triste|larmes)$/);
  const scores = {
    editorial: 1 + 0.45 * energy,
    reflective: 1.35 * intimacy + 0.95 * interview + 0.65 * share(b => b.feeling === 'hope') + tender - 0.5 * pace,
    kinetic: 1.8 * sport + 1.35 * motion + 0.6 * cuts + 0.55 * pace + share(b => b.picture === 'action') - intimacy,
    technical: 0.84 * screen + 1.35 * tools + 1.1 * numbers + 0.52 * pace + 0.45 * share(b => b.feeling === 'curiosity'),
    playful: 2 * share(b => b.feeling === 'playfulness' || b.picture === 'comedy') + 0.85 * share(b => b.picture === 'live') + 0.45 * motion,
  };
  const looks = Object.keys(scores) as Array<keyof typeof scores>;
  const look = looks.reduce((a, b) => scores[a] >= scores[b] ? a : b);
  return { look, scores, wordsPerSecond: rate };
}
