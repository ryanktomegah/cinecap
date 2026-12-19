// OWNER: Vision team. OKLab palette (seeded k-means) and caption base/accent colours.
// OKLab: Björn Ottosson, https://bottosson.github.io/posts/oklab/ (public domain / MIT reference code).
import type { Swatch } from '../core/types.js';

export interface Lab {
  L: number;
  a: number;
  b: number;
}
export interface LCh {
  L: number;
  C: number;
  h: number; // degrees 0..360
}

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** Lookup table: 8-bit sRGB → linear. */
const LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) LIN[i] = srgbToLinear(i / 255);

export function linearRgbToOklab(r: number, g: number, b: number): Lab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

export function oklabToLinearRgb({ L, a, b }: Lab): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function rgb8ToOklab(r: number, g: number, b: number): Lab {
  return linearRgbToOklab(LIN[r]!, LIN[g]!, LIN[b]!);
}

export function hexToOklab(hex: string): Lab {
  const n = parseInt(hex.replace('#', ''), 16);
  return rgb8ToOklab((n >> 16) & 255, (n >> 8) & 255, n & 255);
}

export function toLch({ L, a, b }: Lab): LCh {
  const h = (Math.atan2(b, a) * 180) / Math.PI;
  return { L, C: Math.hypot(a, b), h: h < 0 ? h + 360 : h };
}

export function fromLch({ L, C, h }: LCh): Lab {
  const r = (h * Math.PI) / 180;
  return { L, a: C * Math.cos(r), b: C * Math.sin(r) };
}

export function inGamut(lab: Lab, eps = 1e-4): boolean {
  return oklabToLinearRgb(lab).every((v) => v >= -eps && v <= 1 + eps);
}

/** Largest chroma at (L, h) that stays inside sRGB (binary search). */
export function maxChroma(L: number, h: number): number {
  let lo = 0;
  let hi = 0.4;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(fromLch({ L, C: mid, h }))) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function oklabToHex(lab: Lab): string {
  const to8 = (v: number) => Math.round(Math.min(1, Math.max(0, linearToSrgb(Math.min(1, Math.max(0, v))))) * 255);
  return '#' + oklabToLinearRgb(lab).map((v) => to8(v).toString(16).padStart(2, '0')).join('');
}

// ───────────────────────────── k-means ─────────────────────────────

/** mulberry32: tiny deterministic PRNG so k-means++ seeding is reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Hue histogram of chromatic pixels: what is actually colourful in the footage (k-means averages it away). */
export interface ChromaStats {
  /** Pixels counted. */
  total: number;
  /** Mean a/b over all pixels: the overall colour cast of the picture. */
  meanA: number;
  meanB: number;
  /** Per 15° hue bin: number of chromatic pixels and their summed chroma / a / b. */
  bins: Array<{ n: number; C: number; a: number; b: number }>;
}

export const HUE_BINS = 24;
/** A pixel counts as chromatic from this OKLCh chroma, within this lightness range (no near-black noise). */
export const CHROMATIC_MIN_C = 0.05;
const CHROMATIC_L: [number, number] = [0.3, 0.97];

export function emptyChromaStats(): ChromaStats {
  return { total: 0, meanA: 0, meanB: 0, bins: Array.from({ length: HUE_BINS }, () => ({ n: 0, C: 0, a: 0, b: 0 })) };
}

function addToStats(st: ChromaStats, lab: Lab, sum: { a: number; b: number }): void {
  st.total++;
  sum.a += lab.a;
  sum.b += lab.b;
  const C = Math.hypot(lab.a, lab.b);
  if (C < CHROMATIC_MIN_C || lab.L < CHROMATIC_L[0] || lab.L > CHROMATIC_L[1]) return;
  let h = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  if (h < 0) h += 360;
  const bin = st.bins[Math.floor(h / (360 / HUE_BINS)) % HUE_BINS]!;
  bin.n++;
  bin.C += C;
  bin.a += lab.a;
  bin.b += lab.b;
}

/** Collects OKLab pixels from RGB frames on a regular grid (about `perFrame` pixels per frame). */
export class PixelSampler {
  private L: number[] = [];
  private A: number[] = [];
  private B: number[] = [];
  readonly stats: ChromaStats = emptyChromaStats();
  private sum = { a: 0, b: 0 };

  add(rgb: Uint8Array, width: number, height: number, perFrame = 4000): void {
    const step = Math.max(1, Math.floor(Math.sqrt((width * height) / perFrame)));
    for (let y = Math.floor(step / 2); y < height; y += step) {
      for (let x = Math.floor(step / 2); x < width; x += step) {
        const i = (y * width + x) * 3;
        const lab = rgb8ToOklab(rgb[i]!, rgb[i + 1]!, rgb[i + 2]!);
        this.L.push(lab.L);
        this.A.push(lab.a);
        this.B.push(lab.b);
        addToStats(this.stats, lab, this.sum);
      }
    }
    this.stats.meanA = this.stats.total ? this.sum.a / this.stats.total : 0;
    this.stats.meanB = this.stats.total ? this.sum.b / this.stats.total : 0;
  }

  get size(): number {
    return this.L.length;
  }

  toArrays(): { L: Float64Array; a: Float64Array; b: Float64Array } {
    return { L: Float64Array.from(this.L), a: Float64Array.from(this.A), b: Float64Array.from(this.B) };
  }
}

export interface Cluster extends Lab {
  weight: number;
}

/** Lloyd's k-means in OKLab with seeded k-means++ init. Deterministic for a given input order. */
export function kmeansOklab(
  px: { L: Float64Array; a: Float64Array; b: Float64Array },
  k = 6,
  iterations = 25,
  seed = 0x5eed,
): Cluster[] {
  const n = px.L.length;
  if (n === 0) return [];
  const rand = mulberry32(seed);
  const cL: number[] = [];
  const cA: number[] = [];
  const cB: number[] = [];
  const d2 = new Float64Array(n).fill(Infinity);
  const dist = (i: number, j: number) =>
    (px.L[i]! - cL[j]!) ** 2 + (px.a[i]! - cA[j]!) ** 2 + (px.b[i]! - cB[j]!) ** 2;
  // k-means++ seeding
  let first = Math.floor(rand() * n);
  cL.push(px.L[first]!);
  cA.push(px.a[first]!);
  cB.push(px.b[first]!);
  while (cL.length < Math.min(k, n)) {
    const j = cL.length - 1;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const d = dist(i, j);
      if (d < d2[i]!) d2[i] = d;
      sum += d2[i]!;
    }
    if (sum <= 1e-12) break; // fewer distinct colours than k
    let r = rand() * sum;
    let pick = n - 1;
    for (let i = 0; i < n; i++) {
      r -= d2[i]!;
      if (r <= 0) {
        pick = i;
        break;
      }
    }
    first = pick;
    cL.push(px.L[pick]!);
    cA.push(px.a[pick]!);
    cB.push(px.b[pick]!);
  }
  const kk = cL.length;
  const assign = new Int32Array(n);
  const count = new Float64Array(kk);
  for (let it = 0; it < iterations; it++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bd = Infinity;
      for (let j = 0; j < kk; j++) {
        const d = dist(i, j);
        if (d < bd) {
          bd = d;
          best = j;
        }
      }
      if (assign[i] !== best || it === 0) changed++;
      assign[i] = best;
    }
    const sL = new Float64Array(kk);
    const sA = new Float64Array(kk);
    const sB = new Float64Array(kk);
    count.fill(0);
    for (let i = 0; i < n; i++) {
      const j = assign[i]!;
      sL[j]! += px.L[i]!;
      sA[j]! += px.a[i]!;
      sB[j]! += px.b[i]!;
      count[j]! += 1;
    }
    for (let j = 0; j < kk; j++) {
      if (count[j]! > 0) {
        cL[j] = sL[j]! / count[j]!;
        cA[j] = sA[j]! / count[j]!;
        cB[j] = sB[j]! / count[j]!;
      }
    }
    if (changed === 0) break;
  }
  const clusters: Cluster[] = [];
  for (let j = 0; j < kk; j++) {
    if (count[j]! > 0) clusters.push({ L: cL[j]!, a: cA[j]!, b: cB[j]!, weight: count[j]! / n });
  }
  // Heaviest first; ties broken by lightness so the order is total.
  return clusters.sort((p, q) => q.weight - p.weight || q.L - p.L);
}

export function clustersToSwatches(clusters: Cluster[]): Swatch[] {
  return clusters.map((c) => ({ hex: oklabToHex(c), weight: Math.round(c.weight * 10000) / 10000 }));
}

// ───────────────────────────── Caption colours ─────────────────────────────

export interface CaptionColorOptions {
  /** Below this share of chromatic pixels the footage counts as grey → accent null. Default 0.03. */
  minChromaticShare?: number;
  /** Target accent lightness. Default 0.86. */
  accentL?: number;
  /** Target accent chroma (clipped to gamut). Default 0.14. */
  accentC?: number;
  /** Below this achievable chroma the accent is not solid enough to read as colour → null. Default 0.06. */
  minAccentC?: number;
}

export interface CaptionColors {
  baseColor: string;
  accentColor: string | null;
  /** Why the accent came out the way it did (debug/docs). */
  reason: string;
}

const hueDist = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};
const hueOf = (a: number, b: number) => {
  const h = (Math.atan2(b, a) * 180) / Math.PI;
  return h < 0 ? h + 360 : h;
};

/** Approximate ChromaStats from palette clusters (used when only swatches are known, e.g. tests). */
export function statsFromClusters(clusters: Cluster[], pixelsPerUnit = 10000): ChromaStats {
  const st = emptyChromaStats();
  const sum = { a: 0, b: 0 };
  for (const c of clusters) {
    const n = Math.round(c.weight * pixelsPerUnit);
    for (let i = 0; i < n; i++) addToStats(st, c, sum);
  }
  st.meanA = st.total ? sum.a / st.total : 0;
  st.meanB = st.total ? sum.b / st.total : 0;
  return st;
}

/**
 * Base = near-white (L 0.965) with a faint tint (C ≤ 0.012) toward the picture's overall cast.
 *
 * Accent = a high-lightness, solidly chromatic colour derived from the footage:
 *  1. source hue = the peak of a chroma-weighted hue histogram of chromatic pixels (C ≥ 0.05),
 *     smoothed over ±15°. Pixel-level on purpose: k-means averages small colourful areas (a lit
 *     sign, plants, a shirt) into brown swatches;
 *  2. candidates = the source hue (analogous, harmonious) and its complement;
 *     score = achievable chroma at L≈0.86 / target × ((1 − w) + w × hue distance from the cast / 180),
 *     where w = how strongly the whole picture is tinted (0 at cast ≤ 0.035, 1 at ≥ 0.085).
 *     Neutral footage → analogous wins (warm room → gold); strongly tinted backdrop → complement
 *     wins (purple backdrop → gold, teal grade → amber), as in the reference look;
 *  3. hue nudges (see nudgeHue): orange/skin → amber-gold, chartreuse → yellow;
 *  4. null when < 3 % of pixels are chromatic (grey/monochrome footage) or no candidate reaches
 *     chroma 0.06 in gamut: an invented accent would look pasted on; key words then stand out by
 *     size and weight alone.
 */
export function deriveCaptionColors(stats: ChromaStats, opts: CaptionColorOptions = {}): CaptionColors {
  const minShare = opts.minChromaticShare ?? 0.03;
  const targetL = opts.accentL ?? 0.86;
  const targetC = opts.accentC ?? 0.14;
  const minAccentC = opts.minAccentC ?? 0.06;

  const cast = Math.hypot(stats.meanA, stats.meanB);
  const castHue = hueOf(stats.meanA, stats.meanB);
  const baseColor = oklabToHex(fromLch({ L: 0.965, C: Math.min(0.012, cast * 0.4), h: castHue }));

  const nChromatic = stats.bins.reduce((a, b) => a + b.n, 0);
  const share = stats.total ? nChromatic / stats.total : 0;
  if (share < minShare) {
    return { baseColor, accentColor: null, reason: `grey footage: ${(share * 100).toFixed(1)} % chromatic pixels (< ${minShare * 100} %)` };
  }

  // Peak of the chroma-weighted histogram, smoothed over neighbouring bins.
  const B = stats.bins.length;
  let peak = 0;
  let peakScore = -1;
  for (let i = 0; i < B; i++) {
    let sc = 0;
    for (const d of [-1, 0, 1]) sc += stats.bins[(i + d + B) % B]!.C;
    if (sc > peakScore) {
      peakScore = sc;
      peak = i;
    }
  }
  let sa = 0;
  let sb = 0;
  let sn = 0;
  let sC = 0;
  for (const d of [-1, 0, 1]) {
    const bin = stats.bins[(peak + d + B) % B]!;
    sa += bin.a;
    sb += bin.b;
    sn += bin.n;
    sC += bin.C;
  }
  const srcHue = hueOf(sa, sb);
  const srcC = sn ? sC / sn : 0;
  const w = clampNum((cast - CAST_NEUTRAL) / CAST_RAMP, 0, 1);

  const solid = (h: number): { L: number; C: number } => {
    // Prefer targetL; allow 0.82..0.90 if that buys noticeably more chroma (blues/purples).
    let best = { L: targetL, C: Math.min(targetC, maxChroma(targetL, h) * 0.95) };
    if (best.C >= 0.1) return best; // solid enough at the preferred lightness
    for (const L of [0.82, 0.84, 0.88, 0.9]) {
      const C = Math.min(targetC, maxChroma(L, h) * 0.95);
      if (C > best.C + 0.015) best = { L, C };
    }
    return best;
  };

  const candidates = [
    { name: 'analogous', h: srcHue },
    { name: 'complement', h: (srcHue + 180) % 360 },
  ]
    .map((c) => {
      const h = nudgeHue(c.h);
      const s = solid(h);
      const separation = 1 - w + (w * hueDist(h, castHue)) / 180;
      return { ...c, h, ...s, score: (s.C / targetC) * separation };
    })
    .filter((c) => c.C >= minAccentC)
    .sort((p, q) => q.score - p.score);
  const pick = candidates[0];
  const why = `source hue ${srcHue.toFixed(0)}° C ${srcC.toFixed(3)} (${((sn / stats.total) * 100).toFixed(1)} % px), cast ${cast.toFixed(3)} → w ${w.toFixed(2)}`;
  if (!pick) return { baseColor, accentColor: null, reason: `${why}; no candidate reaches C ${minAccentC} at high L` };
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    baseColor,
    accentColor: oklabToHex(fromLch({ L: pick.L, C: pick.C, h: pick.h })),
    reason: `${why}; ${pick.name} h ${pick.h.toFixed(0)}° L ${pick.L} C ${r3(pick.C)}`,
  };
}

const clampNum = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Picture cast (|mean a,b|) at or below which footage counts as neutral (warm rooms sit ≈ 0.03). */
export const CAST_NEUTRAL = 0.035;
/** Cast range over which the complement gains full weight (strong grades/backdrops reach ≥ 0.085). */
export const CAST_RAMP = 0.05;

/**
 * Caption-friendly hue nudges at high lightness: orange/skin (20–75°) is remapped linearly into
 * amber-gold 70–86° (peach reads weak; the remap keeps each footage's own warmth visible),
 * chartreuse (100–130°) → yellow 100° (yellow-green looks sickly next to skin tones).
 */
export function nudgeHue(h: number): number {
  if (h >= 20 && h <= 75) return 70 + ((h - 20) / 55) * 16;
  if (h > 100 && h <= 130) return 100;
  return h;
}
