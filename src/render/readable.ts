import type { Box, CaptionGroup, LaidOutGroup, MatteSource, Region, StyleOptions, Timeline } from '../core/types.js';
import { layoutGroup } from '../layout/engine.js';
import { activeObstacles, clearRegion } from '../vision/graphics.js';
import { safeRect } from '../vision/regions.js';
import { groupStyle } from './animate.js';
import { fitForeground } from './foreground.js';

function smallest(g: LaidOutGroup) {
  return g.words.length ? Math.min(...g.words.map(w => w.fontSizePx)) : 0;
}

/** Estimate the most obscured word across the shot, including speaker movement.
 * A big word in a completely occupied gap is still unreadable. */
function occlusion(g: LaidOutGroup, timeline: Timeline, masks?: MatteSource) {
  if (!masks || !g.words.length) return 0;
  const sx = masks.width / timeline.video.width, sy = masks.height / timeline.video.height;
  const n = Math.min(12, Math.max(2, Math.ceil((g.endMs - g.startMs) / 130)));
  const samples = Array.from({ length: n }, (_, i) => masks.at(g.startMs + (g.endMs - g.startMs) * (i + .5) / n));
  return Math.max(...g.words.map(w => {
    let hidden = 0, total = 0;
    for (const alpha of samples) {
      if (!alpha) continue;
      for (let y = Math.floor((w.y - w.ascent) * sy); y < (w.y + w.descent) * sy; y++) {
        for (let x = Math.floor(w.x * sx); x < (w.x + w.width) * sx; x++) {
          if (alpha[y * masks.width + x]! >= 190) hidden++;
          total++;
        }
      }
    }
    return hidden / Math.max(1, total);
  }));
}

/** Final clearance can shrink an already typeset lockup, or receive an empty
 * layout after the face guard. Reflow the original timed words in that case. */
export function fitCaption(g: LaidOutGroup, source: CaptionGroup, timeline: Timeline,
  masks: MatteSource | undefined, faces: Box[]) {
  const { video } = timeline;
  const style = groupStyle(timeline.style, g);
  const auto = style.position === 'auto';
  const first = fitForeground(g, video, masks, faces, auto, true, timeline);
  const short = Math.min(video.width, video.height);
  const floor = .04 * short;
  const target = Math.max(floor, (style.minText ?? 0) * short);
  if (!auto || !source.words.length) return first;
  let cover = occlusion(first, timeline, masks);
  if (smallest(first) >= target - .01 && cover < .25) return first;

  // Keep the same panel, timing and voice emphasis. Trade the display
  // hierarchy and entrance overshoot for balanced lines at reading size.
  const quiet: Partial<StyleOptions> = {
    animation: 'fade', lockup: 'none', depth: 'always', keyOwnLine: false, singleLine: false,
    font1: 'Inter', font2: null, keyUppercase: false, keyItalic: false, lineAlign: 'center',
    scale: 1, baseSize: target * 1.2 / video.width, minText: target / short,
    typeScale: { minor: { size: 1, weight: 600 }, normal: { size: 1, weight: 700 }, key: { size: 1.12, weight: 850 } },
  };
  const safe = safeRect(video.height > video.width, style.safeArea);
  const bounds = { x: safe.l, y: safe.t, w: safe.r - safe.l, h: safe.b - safe.t };
  const free = clearRegion(bounds, [...faces, ...activeObstacles(timeline.obstacles, g)]);
  const regions: Region[] = g.surface ? [g.region] : free ? [free, g.region] : [g.region];
  // Narrow columns and a shallow single line offer different paths around
  // moving subjects. The same face, panel and text guards apply to every fit.
  const zone = { ...g.region, ...bounds };
  let best = first;
  const tries = [...regions, ...[.32, .5, 1].map(f => ({
    ...zone, x: zone.x + zone.w * (1 - f) / 2, w: zone.w * f,
  }))];
  for (const region of tries) {
    const compact = cover > .3 && !regions.includes(region);
    const type = compact ? { ...quiet, baseSize: floor * 1.01 / video.width, minText: floor / short,
      typeScale: { ...quiet.typeScale, key: { size: 1, weight: 850 } } } : quiet;
    const layout = layoutGroup({ group: source, region, video, style: { ...style, ...type },
      // In the compact search the region sets the line width only. Check
      // faces at the final coordinates, not at the temporary line centre.
      protectedFaces: compact ? [] : faces, safeBounds: bounds, french: timeline.language === 'fr', locale: timeline.language,
      baseColor: timeline.baseColor, accentColor: timeline.accentColor });
    if (!layout.words.length) continue;
    const retry = { ...g, ...layout, style: { ...g.style, ...type },
      words: layout.words.map(w => ({ ...w, depth: 'behind' as const })) };
    // A speaker can fill the entire detected panel. Only leave it when
    // it hides the text. Continue to protect the detected labels and faces.
    if (compact) delete retry.surface;
    const fit = fitForeground(retry, video, masks, faces, false, false, timeline, floor);
    if (!fit.words.length) continue;
    const hidden = occlusion(fit, timeline, masks);
    const size = smallest(fit);
    if (smallest(best) < floor && size > smallest(best) ||
        size >= floor - .01 && (hidden + .02 < cover || hidden <= cover + .02 && size > smallest(best))) {
      best = fit;
      cover = hidden;
    }
    if (smallest(best) >= target - .01 && cover < .1) break;
  }
  return best;
}
