import type { LaidOutGroup, StyleOptions } from '../core/types.js';
import { ghostKey, type Backdrop, type BackdropWord } from './contrast.js';

const linear = Array.from({ length: 256 }, (_, byte) => {
  const c = byte / 255;
  return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
});

function light(rgb: number[]) {
  return .2126 * linear[rgb[0]!]! + .7152 * linear[rgb[1]!]! + .0722 * linear[rgb[2]!]!;
}

function ratio(a: number, b: number) {
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

/** One stable colour for the word. Preserve a passing colour, then move
 * toward black or white along the original tint until the median clears
 * 4.5:1. Prefer the side that also clears the textured part of the picture. */
export function readableInk(hex: string, bg: BackdropWord) {
  const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const low = bg.low ?? bg.fill, high = bg.high ?? bg.fill;
  const dark = (low + .05) / .05, bright = 1.05 / (high + .05);
  const canDark = (bg.fill + .05) / .05 >= 4.5;
  const canLight = 1.05 / (bg.fill + .05) >= 4.5;
  const toward = canDark && (!canLight || dark >= bright) ? 0 : 255;
  const edge = toward === 0 ? '#FFFFFF' : '#090912';
  for (let i = 0; i <= 32; i++) {
    const ink = rgb.map(c => Math.round(c + (toward - c) * i / 32));
    const y = light(ink);
    const worst = y < low ? ratio(y, low) : y > high ? ratio(y, high) : 1;
    if (ratio(y, bg.fill) < 4.5 || (worst < 3 && Math.max(dark, bright) >= 3 && i < 32)) continue;
    const color = i === 0 ? hex : '#' + ink.map(c => c.toString(16).padStart(2, '0')).join('').toUpperCase();
    // A word spanning both extremes needs local separation on its weak side.
    return worst < 3 ? { color, inkEdge: edge } : { color };
  }
  return { color: hex };
}

export function wordInk(g: LaidOutGroup, backdrop: Backdrop, base: StyleOptions, explicit?: Partial<StyleOptions>) {
  if (explicit?.colorOverride || (g.style?.textBg ?? base.textBg).enabled) return g;
  let changed = false;
  const words = g.words.map(w => {
    const sample = backdrop[ghostKey(g, w)];
    if (!sample || w.decoration === 'box' || (explicit?.accentOverride && w.tier === 'key') ||
        !/^#[0-9a-f]{6}$/i.test(w.color)) return w;
    const ink = readableInk(w.color, sample);
    if (ink.color === w.color && !ink.inkEdge) return w;
    changed = true;
    return { ...w, ...ink };
  });
  return changed ? { ...g, words } : g;
}
