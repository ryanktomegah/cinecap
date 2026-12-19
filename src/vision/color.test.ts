import { describe, expect, it } from 'vitest';
import {
  deriveCaptionColors,
  hexToOklab,
  inGamut,
  kmeansOklab,
  maxChroma,
  oklabToHex,
  PixelSampler,
  rgb8ToOklab,
  toLch,
} from './color.js';

/** Frame made of horizontal stripes: [hex, share] pairs. */
function stripes(parts: Array<[string, number]>, w = 100, h = 100): Uint8Array {
  const rgb = new Uint8Array(w * h * 3);
  let row = 0;
  for (const [hex, share] of parts) {
    const n = parseInt(hex.slice(1), 16);
    const rows = Math.round(share * h);
    for (let y = row; y < Math.min(h, row + rows); y++) {
      for (let x = 0; x < w; x++) rgb.set([(n >> 16) & 255, (n >> 8) & 255, n & 255], (y * w + x) * 3);
    }
    row += rows;
  }
  return rgb;
}

function sampler(parts: Array<[string, number]>): PixelSampler {
  const s = new PixelSampler();
  s.add(stripes(parts), 100, 100, 10000);
  return s;
}

describe('OKLab', () => {
  it('round-trips sRGB hex and has white at L≈1', () => {
    for (const hex of ['#000000', '#ffffff', '#5b2a86', '#e0a030', '#1d8f7a']) {
      expect(oklabToHex(hexToOklab(hex))).toBe(hex);
    }
    expect(rgb8ToOklab(255, 255, 255).L).toBeCloseTo(1, 3);
  });

  it('maxChroma stays in gamut and yellow holds more chroma than blue at high L', () => {
    const cy = maxChroma(0.86, 100);
    const cb = maxChroma(0.86, 260);
    expect(cy).toBeGreaterThan(cb);
    expect(inGamut({ L: 0.86, a: cy * Math.cos((100 * Math.PI) / 180), b: cy * Math.sin((100 * Math.PI) / 180) })).toBe(true);
  });
});

describe('kmeansOklab', () => {
  it('is deterministic and recovers stripe weights, heaviest first', () => {
    const s = sampler([['#5b2a86', 0.5], ['#e0a030', 0.3], ['#202020', 0.2]]);
    const a = kmeansOklab(s.toArrays(), 6);
    const b = kmeansOklab(s.toArrays(), 6);
    expect(a).toEqual(b);
    expect(a).toHaveLength(3); // only 3 distinct colours
    expect(oklabToHex(a[0]!)).toBe('#5b2a86');
    expect(a[0]!.weight).toBeCloseTo(0.5, 2);
    expect(a.reduce((x, c) => x + c.weight, 0)).toBeCloseTo(1, 6);
  });
});

describe('deriveCaptionColors', () => {
  it('grey footage → null accent, neutral near-white base', () => {
    const c = deriveCaptionColors(sampler([['#808080', 0.5], ['#303030', 0.3], ['#d0d0d0', 0.2]]).stats);
    expect(c.accentColor).toBeNull();
    const base = toLch(hexToOklab(c.baseColor));
    expect(base.L).toBeGreaterThanOrEqual(0.93);
    expect(base.C).toBeLessThan(0.005);
  });

  it('purple backdrop → yellow/gold accent (complement), like the reference', () => {
    const c = deriveCaptionColors(sampler([['#4a2370', 0.6], ['#8d5a3b', 0.15], ['#1a1420', 0.25]]).stats);
    expect(c.accentColor).not.toBeNull();
    const a = toLch(hexToOklab(c.accentColor!));
    expect(a.h).toBeGreaterThan(75);
    expect(a.h).toBeLessThan(110);
    expect(a.L).toBeGreaterThanOrEqual(0.8);
    expect(a.C).toBeGreaterThanOrEqual(0.1);
    expect(c.reason).toMatch(/complement/);
  });

  it('neutral warm room with skin → analogous amber-gold, not a blue complement', () => {
    const c = deriveCaptionColors(sampler([['#a89a8c', 0.55], ['#8a5d44', 0.15], ['#e8e2da', 0.2], ['#3a2a22', 0.1]]).stats);
    const a = toLch(hexToOklab(c.accentColor!));
    expect(a.h).toBeGreaterThan(65);
    expect(a.h).toBeLessThan(95);
    expect(c.reason).toMatch(/analogous/);
  });

  it('teal grade → warm accent', () => {
    const c = deriveCaptionColors(sampler([['#1f6f78', 0.6], ['#0c2f33', 0.3], ['#c08860', 0.1]]).stats);
    const a = toLch(hexToOklab(c.accentColor!));
    expect(a.h).toBeGreaterThan(40);
    expect(a.h).toBeLessThan(110);
  });

  it('base stays ≥ L 0.93 with only a faint tint even on strongly tinted footage', () => {
    const c = deriveCaptionColors(sampler([['#4a2370', 0.9], ['#000000', 0.1]]).stats);
    const base = toLch(hexToOklab(c.baseColor));
    expect(base.L).toBeGreaterThanOrEqual(0.93);
    expect(base.C).toBeLessThanOrEqual(0.0125);
  });

  it('is deterministic', () => {
    const parts: Array<[string, number]> = [['#4a2370', 0.6], ['#8d5a3b', 0.4]];
    expect(deriveCaptionColors(sampler(parts).stats)).toEqual(deriveCaptionColors(sampler(parts).stats));
  });
});
