import type { Box, CaptionGroup, LaidOutGroup, MatteSource, StyleOptions, Timeline } from '../core/types.js';
import { activeObstacles } from '../vision/graphics.js';
import { safeRect } from '../vision/regions.js';
import { motionRect } from '../layout/engine.js';
import { BLOCK_RISE_EM, groupStyle } from './animate.js';

/** The person is the foreground for every exported caption, including old JSON
 * with per-group overrides. Keep the input reusable by other render jobs. */
export function foregroundTimeline(t: Timeline): Timeline {
  return { ...t, style: { ...t.style, depth: 'always' }, groups: t.groups.map(g => ({
    ...g, style: { ...g.style, depth: 'always' },
    words: g.words.map(w => ({ ...w, depth: 'behind' })),
  })) };
}

export function foregroundSpans(groups: ReadonlyArray<LaidOutGroup | CaptionGroup>) {
  return groups.filter(g => g.words.length && g.endMs > g.startMs).map(g => ({
    fromMs: Math.max(0, Math.min(g.animationStartMs ?? g.startMs, g.startMs) - 200),
    toMs: Math.max(g.animationEndMs ?? g.endMs, g.endMs),
  }));
}

/** Offsets from the original block's centre. Reserve the entrance and the
 * whole background, even when the matte does not touch a single letter. */
function footprint(g: LaidOutGroup, style: StyleOptions, cx: number, cy: number) {
  let l = g.bbox.x, t = g.bbox.y, r = l + g.bbox.w, b = t + g.bbox.h;
  let em = 0;
  for (const w of g.words) {
    const rect = motionRect(w, undefined, style);
    l = Math.min(l, rect.l); t = Math.min(t, rect.t);
    r = Math.max(r, rect.r); b = Math.max(b, rect.b);
    em = Math.max(em, w.fontSizePx);
  }
  if (style.animation === 'fade' && style.lockup && style.lockup !== 'none' && style.lockupMotion === 'block') {
    b += BLOCK_RISE_EM * Math.min(...g.words.map(w => w.fontSizePx));
  }
  const pad = style.textBg.enabled || style.animation === 'highlight';
  const dx = pad ? .36 * em : 0, dy = pad ? .14 * em : 0;
  return { l: l - cx - dx, t: t - cy - dy, r: r - cx + dx, b: b - cy + dy };
}

/** Fit one fixed transform over the shot. Moving text to find negative space is
 * preferable to uncovering it in front of the subject. Use a summed area table
 * of the union of sampled silhouettes. Final compositing uses the full matte. */
export function fitForeground(g: LaidOutGroup, video: Timeline['video'], masks: MatteSource | undefined,
  faces: Box[] = [], tuck = true, wrap = true, timeline?: Pick<Timeline, 'style' | 'obstacles'>, minPx = 0): LaidOutGroup {
  if (!g.words.length || !g.bbox || !(g.endMs > g.startMs)) return g;
  const { width: W, height: H } = video;
  const { x, y, w, h } = g.bbox;
  const style = timeline && groupStyle(timeline.style, g);
  const avoid = style?.position === 'auto' ? activeObstacles(timeline?.obstacles, g) : [];
  const protect = !!g.surface || avoid.length > 0;
  if (!masks && !protect) return g;
  const mw = masks ? Math.min(256, masks.width) : 0, mh = masks ? Math.round(mw * masks.height / masks.width) : 0;
  const pitch = mw + 1;
  const grid = new Int32Array(pitch * (mh + 1));
  const samples = Math.min(20, Math.max(2, Math.ceil((g.endMs - g.startMs) / 130)));
  for (let i = 0; masks && i < samples; i++) {
    // Sample inside the shot. A nearest-neighbour frame at the exact exit
    // sometimes belongs to the following camera angle.
    const time = g.startMs + Math.floor((g.endMs - g.startMs) * (i + .5) / samples);
    const m = masks.at(time);
    if (!m) throw new Error('Missing speaker matte at ' + time + ' ms');
    for (let r = 0; r < mh; r++) {
      const row = Math.floor(r * masks.height / mh) * masks.width;
      for (let c = 0; c < mw; c++) {
        if (m[row + Math.floor(c * masks.width / mw)]! >= 105) grid[(r + 1) * pitch + c + 1] = 1;
      }
    }
  }
  let pixels = 0;
  for (let r = 1; r <= mh; r++) {
    let sum = 0;
    for (let c = 1; c <= mw; c++) {
      const p = r * pitch + c;
      sum += grid[p]!;
      grid[p] = sum + grid[p - pitch]!;
    }
    pixels += sum;
  }
  if (pixels === 0 && !protect) return g;
  const main = g.words.reduce((a, b) => a.fontSizePx * a.width > b.fontSizePx * b.width ? a : b);
  const target = pixels > 0 && !g.surface && tuck && main.text.length >= 3 && main.fontSizePx >= H * .065 ? .055 : 0;
  const cx = x + w / 2, cy = y + h / 2;
  const safe = safeRect(H > W, style?.safeArea);
  const bounds = g.surface ? { l: g.region.x, t: g.region.y, r: g.region.x + g.region.w, b: g.region.y + g.region.h }
    : protect ? safe : { l: .03, r: .97, t: .04, b: .94 };
  const obstacles = [...faces, ...avoid];
  const normal = protect && style ? footprint(g, style, cx, cy) : { l: -w / 2, t: -h / 2, r: w / 2, b: h / 2 };
  const fade = protect && style && style.animation !== 'fade' && (!style.lockup || style.lockup === 'none')
    ? footprint(g, { ...style, animation: 'fade' }, cx, cy) : undefined;
  let best = Infinity, bx = cx, by = cy, scale = 1, useFade = false;
  function fits(X: number, Y: number, s: number, rect: typeof normal) {
    const l = (X + rect.l * s) / W, t = (Y + rect.t * s) / H;
    const r = (X + rect.r * s) / W, b = (Y + rect.b * s) / H;
    return l >= bounds.l && r <= bounds.r && t >= bounds.t && b <= bounds.b &&
      !obstacles.some(o => l < o.x + o.w && r > o.x && t < o.y + o.h && b > o.y);
  }
  function consider(X: number, Y: number, s: number) {
    const distance = Math.hypot((X - cx) / W, (Y - cy) / H);
    let score = distance + (1 - s) * .86;
    if (score >= best) return;
    const quiet = !fits(X, Y, s, normal);
    if (quiet) {
      if (!fade || !fits(X, Y, s, fade)) return;
      score += .07;
    }
    let peak = 0, cut = 0;
    for (const a of g.words) {
      const ax = X + s * (a.x - cx), ay = Y + s * (a.y - cy);
      const x0 = Math.max(0, Math.round(ax * mw / W));
      const x1 = Math.min(mw, Math.round((ax + a.width * s) * mw / W));
      const y0 = Math.max(0, Math.round((ay - a.ascent * s) * mh / H));
      const y1 = Math.min(mh, Math.round((ay + a.descent * s) * mh / H));
      if (x1 <= x0 || y1 <= y0) continue;
      const area = grid[y1 * pitch + x1]! - grid[y0 * pitch + x1]! - grid[y1 * pitch + x0]! + grid[y0 * pitch + x0]!;
      const covered = area / ((x1 - x0) * (y1 - y0));
      if (a === main) cut = covered;
      peak = Math.max(peak, covered - (a === main ? Math.min(.095, .52 / a.text.length) : .02));
      if (peak * 32 + score >= best) return;
    }
    score += peak * 32 + Math.abs(cut - target) * (target ? 4.8 : 2);
    if (score >= best) return;
    useFade = quiet;
    best = score; bx = X; by = Y; scale = s;
  }
  consider(cx, cy, 1);
  // A recovery layout has already traded its display styling for legibility.
  // Try the exact size limit too, so a discrete step cannot skip a valid fit.
  const limit = minPx / Math.min(...g.words.map(w => w.fontSizePx));
  const scales = [1, .88, .75, .62, .53, .44].filter(s => s > limit);
  if (limit > 0 && limit <= 1) scales.push(limit);
  for (const s of scales) {
    if (best < (1 - s) * .86) break;
    if (protect) consider((bounds.l + bounds.r) * W / 2, (bounds.t + bounds.b) * H / 2, s);
    for (let j = -4; j <= 4; j++) for (let i = -18; i <= 18; i++)
      consider(cx + i * W / 120, cy + j * H / 22, s);
    if (best < .22) break;
    for (let j = 2; j < 23; j++) for (let i = 2; i < 39; i++) consider(i * W / 40, j * H / 24, s);
  }
  // When the whole line would have to shrink to a narrow strip, stack
  // words down the side. Preserve the speaker mask and the spoken timing.
  if (wrap && (best > 1.3 || scale < .55) && g.words.length > 1 && g.words.length <= 8) {
    const width = Math.max(...g.words.map(a => a.width));
    const height = g.words.reduce((sum, a) => sum + a.ascent + a.descent, 0);
    if (width < w * .85 && height < H * 1.25) {
      let top = cy - height / 2;
      const words = g.words.map((a, line) => {
        const y = top + a.ascent;
        top += a.ascent + a.descent;
        return { ...a, x: cx - a.width / 2, y, line };
      });
      const stack = { ...g, words, bbox: { x: cx - width / 2, y: cy - height / 2, w: width, h: height } };
      const fitted = fitForeground(stack, video, masks, faces, tuck, false, timeline, minPx);
      if (fitted.words.length) return fitted;
    }
  }
  if (protect && !Number.isFinite(best)) {
    return { ...g, words: [], bbox: { ...g.bbox, w: 0, h: 0 } };
  }
  if (useFade) g = { ...g, style: { ...g.style, animation: 'fade' } };
  if (bx === cx && by === cy && scale === 1) return g;
  const dx = bx - cx * scale, dy = by - cy * scale;
  return { ...g, bbox: { x: x * scale + dx, y: y * scale + dy, w: w * scale, h: h * scale },
    words: g.words.map(a => ({ ...a, x: a.x * scale + dx, y: a.y * scale + dy,
      fontSizePx: a.fontSizePx * scale, width: a.width * scale, ascent: a.ascent * scale,
      descent: a.descent * scale, ...(a.letterSpacingPx == null ? {} : { letterSpacingPx: a.letterSpacingPx * scale }) })) };
}
