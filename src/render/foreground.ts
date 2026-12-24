import type { Box, LaidOutGroup, MatteSource, Timeline } from '../core/types.js';

/** The person is the foreground for every exported caption, including old JSON
 * with per-group overrides. Keep the input reusable by other render jobs. */
export function foregroundTimeline(t: Timeline): Timeline {
  return { ...t, style: { ...t.style, depth: 'always' }, groups: t.groups.map(g => ({
    ...g, style: { ...g.style, depth: 'always' },
    words: g.words.map(w => ({ ...w, depth: 'behind' })),
  })) };
}

export function foregroundSpans(groups: Timeline['groups']) {
  return groups.filter(g => g.words.length && g.endMs > g.startMs).map(g => ({
    fromMs: Math.max(0, Math.min(g.animationStartMs ?? g.startMs, g.startMs) - 200),
    toMs: Math.max(g.animationEndMs ?? g.endMs, g.endMs),
  }));
}

/** Fit one fixed transform over the shot. Moving text to find negative space is
 * preferable to uncovering it in front of the subject. Use a summed area table
 * of the union of sampled silhouettes. Final compositing uses the full matte. */
export function fitForeground(g: LaidOutGroup, video: Timeline['video'], masks: MatteSource,
  faces: Box[] = [], tuck = true, wrap = true): LaidOutGroup {
  if (!g.words.length || !g.bbox || !(g.endMs > g.startMs)) return g;
  const { width: W, height: H } = video;
  const { x, y, w, h } = g.bbox;
  const mw = Math.min(256, masks.width), mh = Math.round(mw * masks.height / masks.width);
  const pitch = mw + 1;
  const grid = new Int32Array(pitch * (mh + 1));
  const samples = Math.min(20, Math.max(2, Math.ceil((g.endMs - g.startMs) / 130)));
  for (let i = 0; i < samples; i++) {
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
  if (pixels === 0) return g;
  const main = g.words.reduce((a, b) => a.fontSizePx * a.width > b.fontSizePx * b.width ? a : b);
  const target = tuck && main.text.length >= 3 && main.fontSizePx >= H * .065 ? .055 : 0;
  const cx = x + w / 2, cy = y + h / 2;
  let best = Infinity, bx = cx, by = cy, scale = 1;
  function consider(X: number, Y: number, s: number) {
    const left = X - w * s / 2, top = Y - h * s / 2;
    const right = X + w * s / 2, bottom = Y + h * s / 2;
    if (left < W * .03 || right > W * .97 || top < H * .04 || bottom > H * .94) return;
    const distance = Math.hypot((X - cx) / W, (Y - cy) / H);
    let score = distance + (1 - s) * .86;
    if (score >= best) return;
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
    for (const f of faces) {
      if (left < W * (f.x + f.w) && right > W * f.x && top < H * (f.y + f.h) && bottom > H * f.y) return;
    }
    best = score; bx = X; by = Y; scale = s;
  }
  consider(cx, cy, 1);
  for (const s of [1, .88, .75, .62, .53, .44]) {
    if (best < (1 - s) * .86) break;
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
      return fitForeground(stack, video, masks, faces, tuck, false);
    }
  }
  if (bx === cx && by === cy && scale === 1) return g;
  const dx = bx - cx * scale, dy = by - cy * scale;
  return { ...g, bbox: { x: x * scale + dx, y: y * scale + dy, w: w * scale, h: h * scale },
    words: g.words.map(a => ({ ...a, x: a.x * scale + dx, y: a.y * scale + dy,
      fontSizePx: a.fontSizePx * scale, width: a.width * scale, ascent: a.ascent * scale,
      descent: a.descent * scale, ...(a.letterSpacingPx == null ? {} : { letterSpacingPx: a.letterSpacingPx * scale }) })) };
}
