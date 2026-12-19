// OWNER: Typography team. Public API of the layout stage. Keep these signatures; add options freely.
//
//   registerFonts(extra?)                     → family names (bundled + user), idempotent
//   layoutGroups(groups, regions, scene, style, options?) → Timeline (pixel-exact)
//
// Renderers must build font strings with `cssFont(word)` so they draw with exactly the face
// layout measured (family quoted, real weight/style already snapped to existing faces).
import { BUNDLED_FONTS } from './fonts.js';

export { registerFonts, fontsDir, cssFont, resolveFace, resolveFamily, BUNDLED_FONTS, type BundledFont } from './fonts.js';
export {
  layoutGroups,
  layoutGroup,
  rankSplits,
  type GroupLayoutInput,
  autoBaseSize,
  baseSizePx,
  baseTracking,
  resolveLineAlign,
  DECORATION,
  underlineTop,
  endsSentence,
  EDITORIAL_SPACING,
  defaultRegion,
  DEFAULT_TYPE_SCALE,
  COST as LINE_BREAK_COST,
  READABLE,
  mergeGroupStyle,
  type LayoutOptions,
  type TypeScale,
} from './engine.js';
export { frenchSpacing, typeset, looksFrench } from './text.js';
export { SILHOUETTE, TUCK, silhouette, speakerFor, depthCandidate, tuck, type Speaker, type TuckResult } from './depth.js';

/** Bundled font families, for CLI listings (`cinecap fonts`). */
export function listBundledFonts(): { family: string; category: string; weights: string; italic: boolean; role: string; license: string }[] {
  return BUNDLED_FONTS.map(({ family, category, weights, italic, role, license }) => ({ family, category, weights, italic, role, license }));
}
