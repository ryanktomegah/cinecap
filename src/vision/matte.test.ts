import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isConstantRate, sampleSpan } from './frames.js';
import {
  between,
  cleanMatte,
  computeMattes,
  defaultMatteModelPath,
  finishMatte,
  keepSpeaker,
  matteSize,
  MatteWriter,
  mergeSpans,
  modelSize,
  neededRuns,
  sampleGrid,
  openMattes,
  openThin,
  refineEdges,
  temporalMedian,
} from './matte.js';
import { probeVideo } from './probe.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('spans and sizes', () => {
  it('merges near/overlapping spans and clamps to the video', () => {
    expect(
      mergeSpans([{ fromMs: 5000, toMs: 6000 }, { fromMs: -100, toMs: 800 }, { fromMs: 6500, toMs: 7000 }, { fromMs: 9000, toMs: 99999 }], 10000),
    ).toEqual([{ fromMs: 0, toMs: 800 }, { fromMs: 5000, toMs: 7000 }, { fromMs: 9000, toMs: 10000 }]);
    expect(mergeSpans([{ fromMs: 10, toMs: 10 }], 100)).toEqual([]);
  });

  it('matte ≤ 960 long side (even), model short side ×32', () => {
    expect(matteSize(720, 1280)).toEqual({ width: 540, height: 960 });
    expect(matteSize(1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(matteSize(320, 240)).toEqual({ width: 320, height: 240 }); // never upscales
    expect(modelSize(540, 960)).toEqual({ width: 384, height: 672 });
    expect(modelSize(960, 540, 256)).toEqual({ width: 448, height: 256 });
  });
});

describe('temporalMedian', () => {
  const n = 4;
  const frames = (vals: number[]) => vals.map((v) => new Float32Array(n).fill(v));
  /** Guide planes (R, G, B) per sample, grey unless a colour is given. */
  const guides = (vals: Array<number | [number, number, number]>) =>
    vals.map((v) => {
      const [r, g, b] = typeof v === 'number' ? [v, v, v] : v;
      const out = new Float32Array(3 * n);
      out.fill(r, 0, n);
      out.fill(g, n, 2 * n);
      out.fill(b, 2 * n, 3 * n);
      return out;
    });

  it('removes flicker where the picture is static', () => {
    const a = frames([0.4, 0.6, 0.9, 0.5, 0.55]); // centre spikes to 0.9
    expect(temporalMedian(a, guides([0.5, 0.5, 0.5, 0.5, 0.5]), 2)[0]).toBeCloseTo(0.55, 5);
  });

  it('keeps the current alpha where the picture changed (moving hand: no ghost)', () => {
    const a = frames([0, 0, 1, 0, 0]);
    const g = guides([0.8, 0.8, 0.2, 0.8, 0.8]); // the hand arrives only in the centre frame
    expect(temporalMedian(a, g, 2)[0]).toBe(1);
  });

  it('gates on colour, not luma: a brown hand over a beige wall of the same brightness', () => {
    const wall: [number, number, number] = [0.72, 0.6, 0.48];
    const hand: [number, number, number] = [0.55, 0.62, 0.62]; // ≈ same luma, different colour
    const a = frames([0, 0, 1, 0, 0]);
    expect(temporalMedian(a, guides([wall, wall, hand, wall, wall]), 2)[0]).toBe(1);
  });

  it('a neighbour that would flip the pixel must match the colour twice as closely', () => {
    const a = frames([0, 0, 1, 0, 0]);
    // 0.03 colour change (motion-blurred hand edge): inside tau 0.04, outside tau / 2 → kept at 1.
    expect(temporalMedian(a, guides([0.53, 0.53, 0.5, 0.53, 0.53]), 2)[0]).toBe(1);
    // 0.01 change (static edge, the model flickered): the flicker is voted down.
    expect(temporalMedian(a, guides([0.51, 0.51, 0.5, 0.51, 0.51]), 2)[0]).toBe(0);
  });

  it('median of a monotonic run is the centre value (steady motion is followed)', () => {
    const a = frames([0.1, 0.3, 0.5, 0.7, 0.9]);
    expect(temporalMedian(a, guides([0.5, 0.5, 0.5, 0.5, 0.5]), 2)[0]).toBeCloseTo(0.5, 5);
  });
});

describe('cleanMatte', () => {
  const W = 40;
  const H = 40;
  const rect = (m: Float32Array, x0: number, y0: number, x1: number, y1: number, v: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * W + x] = v;
  };

  it('fills a small hole in the torso, keeps a large enclosed gap, removes specks', () => {
    const m = new Float32Array(W * H);
    rect(m, 5, 10, 35, 40, 1); // torso running off the bottom edge
    rect(m, 10, 15, 11, 16, 0); // 1 px hole → filled
    rect(m, 15, 20, 28, 33, 0); // 169 px gap (≈ 19 % of the person) → kept
    rect(m, 0, 0, 2, 2, 1); // 4 px speck in a corner → removed
    rect(m, 20, 39, 22, 40, 0); // hole touching only the bottom edge → filled
    const c = cleanMatte(m, W, H);
    expect(c[15 * W + 10]).toBe(1);
    expect(c[25 * W + 20]).toBe(0);
    expect(c[0]).toBe(0);
    expect(c[39 * W + 21]).toBe(1);
  });
});

describe('finishMatte', () => {
  it('maps to 0..255 with a 1 px feather across a hard edge', () => {
    const W = 8;
    const m = new Float32Array(W * 4);
    for (let y = 0; y < 4; y++) for (let x = 4; x < W; x++) m[y * W + x] = 1;
    const out = finishMatte(m, W, 4);
    expect(out[1 * W + 0]).toBe(0);
    expect(out[1 * W + 7]).toBe(255);
    expect(out[1 * W + 3]).toBe(85); // 1/3 coverage just outside the edge
    expect(out[1 * W + 4]).toBe(170);
  });
});

describe('keepSpeaker', () => {
  // 40×20: the speaker (head + torso) on the left, a chair on the right not touching it.
  const W = 40, H = 20;
  const scene = () => {
    const a = new Float32Array(W * H);
    for (let y = 2; y < 20; y++) for (let x = 4; x < 14; x++) a[y * W + x] = 1; // speaker
    for (let y = 2; y < 20; y++) a[y * W + 14] = 0.4; // soft rim
    for (let y = 10; y < 20; y++) for (let x = 24; x < 34; x++) a[y * W + x] = 1; // chair
    return a;
  };
  it('keeps the pieces touching the face and drops the rest, soft rim included', () => {
    const out = keepSpeaker(scene(), W, H, { x: 5 / W, y: 2 / H, w: 6 / W, h: 5 / H });
    expect(out[10 * W + 8]).toBe(1);
    expect(out[10 * W + 14]).toBeCloseTo(0.4); // the speaker's own soft edge stays
    expect(out[15 * W + 28]).toBe(0); // chair gone
  });
  it('changes nothing when no piece touches the face (MODNet missed the head)', () => {
    const a = scene();
    expect(keepSpeaker(a, W, H, { x: 36 / W, y: 0, w: 3 / W, h: 3 / H })).toBe(a);
  });
});

describe('refineEdges', () => {
  // 60×40 frame: a red person (x < 30) on a blue background; MODNet-like matte whose edge sits
  // 3 px out into the background (x 30–32 at 1, then a ramp).
  const W = 60, H = 40;
  const rgb = new Uint8Array(W * H * 3);
  const alpha = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    rgb.set(x < 30 ? [200, 40, 40] : [30, 40, 200], i * 3);
    alpha[i] = x < 33 ? 1 : x < 37 ? 1 - (x - 32) / 5 : 0;
  }
  it('pulls a halo back onto the colour edge, never raises alpha', () => {
    const out = refineEdges(alpha, rgb, W, H, { radius: 0.1 });
    expect(out[20 * W + 31]!).toBeLessThan(0.8); // was 1: background inside the halo
    expect(out[20 * W + 33]!).toBeLessThan(alpha[20 * W + 33]! - 0.1);
    expect(out[20 * W + 25]!).toBeGreaterThan(0.95); // person untouched
    for (let i = 0; i < W * H; i++) expect(out[i]!).toBeLessThanOrEqual(alpha[i]! + 1e-6);
  });
  it('keeps the edge where person and background colours match (no evidence)', () => {
    const flat = new Uint8Array(W * H * 3).fill(120);
    const out = refineEdges(alpha, flat, W, H, { radius: 0.1 });
    expect(out[20 * W + 31]!).toBeGreaterThan(0.9);
  });
});

describe('between (in-between frame mattes)', () => {
  // One row of 40 px: A has the person on px 0–19, B on px 20–39 (it moved right); colours follow.
  const n = 40;
  const m = (from: number, to: number) => Uint8Array.from({ length: n }, (_, i) => (i >= from && i < to ? 255 : 0));
  const pic = (from: number, to: number) => {
    const r = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) r.set(i >= from && i < to ? [220, 160, 130] : [40, 60, 90], i * 3);
    return r;
  };
  it('the frame decides where the person is between two samples', () => {
    const out = between(m(0, 20), m(20, 40), pic(0, 20), pic(20, 40), pic(10, 30), 0.5);
    expect([5, 15, 25, 35].map((i) => (out[i]! > 128 ? 1 : 0))).toEqual([0, 1, 1, 0]);
  });
  it('without evidence in the picture it covers (the person wins)', () => {
    const grey = new Uint8Array(n * 3).fill(100);
    const out = between(m(0, 20), m(20, 40), grey, grey, grey, 0.5);
    expect([...out]).toEqual(new Array(n).fill(255));
  });
});

describe('matte file', () => {
  let dir = '';
  beforeAll(() => (dir = mkdtempSync(join(tmpdir(), 'cinecap-matte-'))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('round-trips frames, interpolates between samples, returns null outside spans', () => {
    const path = join(dir, 'a.mattes');
    const spans = [{ fromMs: 1000, toMs: 1200 }];
    const w = new MatteWriter(`${path}.tmp`, path, { width: 2, height: 1, fps: 10, spans });
    w.add(1100, new Uint8Array([180, 0]));
    w.add(1000, new Uint8Array([100, 50])); // out of order on purpose
    w.add(1200, new Uint8Array([100, 160]));
    w.finish();
    const src = openMattes({ path, width: 2, height: 1, fps: 10, spans });
    expect([src.width, src.height]).toEqual([2, 1]);
    expect([...src.at(1000)!]).toEqual([100, 50]);
    expect([...src.at(1050)!]).toEqual([140, 25]);
    // Pixel 1 flips (0 → 160, more than COVER_FLIP): covered, not a half-opacity blend.
    expect([...src.at(1150)!]).toEqual([140, 160]);
    expect(src.at(999)).toBeNull();
    expect(src.at(1200)).toBeNull(); // span end is exclusive
    const a = src.at(1100)!;
    a[0] = 7; // callers may mutate what they get
    expect(src.at(1100)![0]).toBe(180);
    src.close();
    expect(src.at(1100)).toBeNull();
  });

  it('answers for the padded range it computed, not only the requested span', () => {
    const path = join(dir, 'c.mattes');
    const spans = [{ fromMs: 1000, toMs: 1100 }];
    const served = [{ fromMs: 900, toMs: 1200 }];
    const w = new MatteWriter(`${path}.tmp`, path, { width: 1, height: 1, fps: 10, spans, served });
    for (const t of [900, 1000, 1100]) w.add(t, new Uint8Array([t / 10]));
    w.finish();
    const src = openMattes({ path, width: 1, height: 1, fps: 10, spans });
    expect([...src.at(950)!]).toEqual([95]); // one frame before the word: still a matte
    expect([...src.at(1150)!]).toEqual([110]);
    expect(src.at(899)).toBeNull();
    expect(src.at(1200)).toBeNull();
    src.close();
  });

  it('rejects files that are not matte files', () => {
    const path = join(dir, 'b.mattes');
    execFileSync('sh', ['-c', `printf 'hello world, not a matte file at all' > '${path}'`]);
    expect(() => openMattes({ path, width: 1, height: 1, fps: 1, spans: [] })).toThrow(/Not a cinecap matte/);
  });
});

describe('openThin (thin-structure removal at read time)', () => {
  // Reference: the same algorithm, pixel by pixel. Half-res mask (any of 2 × 2 ≥ 64), erode then
  // dilate with a (2·rr + 1)² square clipped at the frame (outside is neutral), grow by one
  // half-pixel, keep the original value under the result.
  const reference = (m: Uint8Array, w: number, h: number, r: number): Uint8Array => {
    const hw = (w + 1) >> 1;
    const hh = (h + 1) >> 1;
    const rr = Math.max(1, Math.round(r / 2));
    const H = new Uint8Array(hw * hh);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]! >= 64) H[(y >> 1) * hw + (x >> 1)] = 1;
    const win = (src: Uint8Array, rad: number, all: boolean) => {
      const out = new Uint8Array(hw * hh);
      for (let y = 0; y < hh; y++)
        for (let x = 0; x < hw; x++) {
          let v = all ? 1 : 0;
          for (let yy = Math.max(0, y - rad); yy <= Math.min(hh - 1, y + rad); yy++)
            for (let xx = Math.max(0, x - rad); xx <= Math.min(hw - 1, x + rad); xx++)
              v = all ? v & src[yy * hw + xx]! : v | src[yy * hw + xx]!;
          out[y * hw + x] = v;
        }
      return out;
    };
    const R = win(win(win(H, rr, true), rr, false), 1, false);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (R[(y >> 1) * hw + (x >> 1)]) out[y * w + x] = m[y * w + x]!;
    return out;
  };
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const scene = (w: number, h: number) => {
    const m = new Uint8Array(w * h);
    for (let n = 0; n < 14; n++) {
      // Rectangles and bars of every thickness, soft and hard values, some touching the edges.
      const x0 = Math.floor(rand() * w);
      const y0 = Math.floor(rand() * h);
      const bw = 1 + Math.floor(rand() * (rand() < 0.5 ? 6 : w / 2));
      const bh = 1 + Math.floor(rand() * (rand() < 0.5 ? 6 : h / 2));
      const v = rand() < 0.3 ? 40 + Math.floor(rand() * 60) : 255;
      for (let y = y0; y < Math.min(h, y0 + bh); y++) for (let x = x0; x < Math.min(w, x0 + bw); x++) m[y * w + x] = v;
    }
    return m;
  };

  it('matches the pixel-by-pixel reference (aligned and unaligned widths, several radii)', () => {
    for (const [w, h, r] of [[64, 40, 2], [70, 41, 3], [96, 60, 6], [133, 77, 10], [256, 90, 22]] as const) {
      for (let k = 0; k < 4; k++) {
        const m = scene(w, h);
        expect(openThin(m, w, h, r, {}, { minIsland: 0, stub: 0 })).toEqual(reference(m, w, h, r));
      }
    }
    // Same through an unaligned view (no Uint32 fast path) and with reused scratch buffers.
    const sc = {};
    const m = scene(96, 60);
    const buf = new Uint8Array(m.length + 1);
    buf.set(m, 1);
    expect(openThin(buf.subarray(1), 96, 60, 6, sc, { minIsland: 0, stub: 0 })).toEqual(reference(m, 96, 60, 6));
    expect(openThin(m, 96, 60, 6, sc, { minIsland: 0, stub: 0 })).toEqual(reference(m, 96, 60, 6));
  });

  // 240 × 135: a feathered "head" disk on a "neck" and a "body" running off the bottom edge, and a
  // 6 px diagonal "boom" from the head to the top-left corner.
  const W = 240;
  const H = 135;
  const speaker = () => {
    const m = new Uint8Array(W * H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const d = Math.hypot(x - 150, y - 50) - 30;
        let v = d < -1 ? 255 : d < 1 ? Math.round(((1 - d) / 2) * 255) : 0; // soft rim
        if (y >= 90 && x >= 100 && x < 200) v = 255; // body to the bottom edge
        if (y >= 70 && y < 95 && x >= 135 && x < 165) v = 255; // neck
        if (Math.abs(x - 1.6 * y - 10) * 0.53 < 3 && x < 140) v = 255; // diagonal boom, ≈ 6 px across
        m[y * W + x] = v;
      }
    return m;
  };

  it('removes a thin diagonal bar, keeps thick shapes and their soft edges exactly, never erodes at the frame edge', () => {
    const m = speaker();
    const out = openThin(m, W, H, 6, {}, { minIsland: 0 });
    let barLeft = 0;
    for (let y = 0; y < 40; y++) for (let x = 0; x < 70; x++) barLeft += out[y * W + x]!;
    expect(barLeft).toBe(0);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const inHead = Math.hypot(x - 150, y - 50) < 32;
        const inBody = (y >= 90 && x >= 100 && x < 200) || (y >= 70 && y < 95 && x >= 135 && x < 165);
        if (inHead || inBody) expect(out[y * W + x], `${x},${y}`).toBe(m[y * W + x]);
      }
    // The body's bottom rows (frame edge) are intact.
    for (let x = 100; x < 200; x++) expect(out[(H - 1) * W + x]).toBe(255);
  });

  it('drops a far piece the opening cut off from the speaker; keeps a separate person, a near hand, a piece off the frame', () => {
    const m = speaker();
    const put = (x0: number, y0: number, s: number) => {
      for (let y = y0; y < y0 + s; y++) for (let x = x0; x < x0 + s; x++) m[y * W + x] = 255;
    };
    put(20, 10, 20); // clamp on the boom near the top-left corner (hangs on the bar, in the air)
    put(205, 10, 20); // a far, separate person: never attached
    for (let y = 115; y < H; y++) for (let x = 50; x < 72; x++) m[y * W + x] = 255; // a sleeve off the bottom edge…
    for (let y = 115; y < 119; y++) for (let x = 72; x < 100; x++) m[y * W + x] = 255; // …hanging on the body by 4 px
    // A "hand" 12 px from the head (two 8 px grid cells: its own piece once the wrist is gone,
    // but near), on a 3 px "wrist".
    for (let y = 40; y < 60; y++) for (let x = 192; x < 212; x++) m[y * W + x] = 255;
    for (let y = 48; y < 51; y++) for (let x = 176; x < 192; x++) m[y * W + x] = 255;
    const kept = openThin(m, W, H, 6, {}, { minIsland: 0 });
    expect(kept[20 * W + 30]).toBe(255); // without island removal the clamp survives the opening
    const out = openThin(m, W, H, 6);
    expect(out[20 * W + 30]).toBe(0);
    // Size limit: with minIsland below the clamp's share of the frame, the clamp stays.
    expect(openThin(m, W, H, 6, {}, { minIsland: 0.005 })[20 * W + 30]).toBe(255);
    expect(out[20 * W + 215]).toBe(255);
    expect(out[125 * W + 60]).toBe(255);
    expect(kept[50 * W + 186]).toBe(0); // the wrist is gone, so the hand is its own piece…
    expect(out[50 * W + 202]).toBe(255); // …but near the head: it stays
    expect(out[50 * W + 150]).toBe(255);
  });

  // 320 × 180: a "body" block running off the right and bottom edges, and an 8 px "boom" coming in
  // from the left edge that widens to 18 px over its last 20 px before the body (the shock mount).
  // With r = 6 (rr = 3: bars under ≈ 14 px go) the boom goes and the 18 px stub survives; the stub
  // opening (r2 = 6 half-pixels: under ≈ 26 px) takes it, because it hangs on the end of a long
  // removed structure that comes in from the frame edge.
  const SW = 320;
  const SH = 180;
  const stubScene = (fromEdge: boolean) => {
    const m = new Uint8Array(SW * SH);
    const fill = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * SW + x] = 255;
    };
    fill(200, 30, SW, SH); // body
    if (fromEdge) {
      fill(0, 40, 180, 48); // boom from the left edge
      fill(180, 35, 200, 53); // its 18 px stub on the body
    } else {
      // A forearm the opening removes (8 px, between the body and the hand, inside the frame) and
      // an 18 px hand at its end: the same shapes, but the hand is not a stub.
      fill(80, 100, 200, 108);
      fill(60, 95, 80, 113);
    }
    return m;
  };

  it('removes the stub a boom leaves at its mount, not a hand at the end of a removed forearm', () => {
    const m = stubScene(true);
    const kept = openThin(m, SW, SH, 6, {}, { stub: 0 });
    const out = openThin(m, SW, SH, 6);
    expect(kept[44 * SW + 100]).toBe(0); // the boom goes either way…
    expect(out[44 * SW + 100]).toBe(0);
    expect(kept[44 * SW + 188]).toBe(255); // …its stub survives the first opening…
    for (let y = 35; y < 53; y++) for (let x = 180; x < 196; x++) expect(out[y * SW + x], `${x},${y}`).toBe(0); // …not the stub one
    for (let y = 30; y < SH; y++) for (let x = 200; x < SW; x++) expect(out[y * SW + x], `${x},${y}`).toBe(255); // body intact
    const arm = stubScene(false);
    const hand = openThin(arm, SW, SH, 6, {}, { minIsland: 0 });
    expect(hand[104 * SW + 140]).toBe(0); // the forearm goes (first opening)
    for (let y = 95; y < 113; y++) for (let x = 60; x < 80; x++) expect(hand[y * SW + x], `${x},${y}`).toBe(255); // the hand stays
  });

  it('is served by openMattes by default and off with thin: 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cinecap-thin-'));
    try {
      const path = join(dir, 'thin.mattes');
      const spans = [{ fromMs: 0, toMs: 200 }];
      const w = new MatteWriter(`${path}.tmp`, path, { width: W, height: H, fps: 10, spans });
      const m = speaker();
      w.add(0, m);
      w.add(100, m);
      w.finish();
      const ref = { path, width: W, height: H, fps: 10, spans };
      const raw = openMattes(ref, { thin: 0 });
      expect(raw.at(50)).toEqual(m);
      raw.close();
      const def = openMattes(ref); // thin 0.018 → r = round(0.018 · 135) = 2
      expect(def.at(50)).toEqual(openThin(m, W, H, 2));
      def.close();
      const wide = openMattes(ref, { thin: 6 / 135 }); // r = 6: the 6 px boom goes
      expect(wide.at(50)![20 * W + 40]).toBe(0);
      expect(wide.at(50)![50 * W + 150]).toBe(255);
      wide.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasFfmpeg)('sampleSpan seek accuracy', () => {
  let dir = '';
  let clip = '';
  let table: number[] = [];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinecap-seek-'));
    clip = join(dir, 'counter.mp4');
    // Lossless 30 fps MP4 whose brightness encodes the frame number (2·N). (A Matroska file would
    // show ±1 frame wobble from its 1 ms timebase; MP4 timestamps are exact.)
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=4',
      '-vf', "format=gray,geq=lum='2*N',format=yuv444p", '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', clip,
    ]);
    // Lookup: value of every source frame through the same RGB conversion.
    const all = execFileSync('ffmpeg', ['-v', 'error', '-i', clip, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64e6 });
    for (let f = 0; f * 64 * 64 * 3 < all.length; f++) table.push(all[f * 64 * 64 * 3 + (32 * 64 + 32) * 3]!);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const frameNo = (v: number) => table.reduce((best, tv, n) => (Math.abs(tv - v) < Math.abs(table[best]! - v) ? n : best), 0);

  it('frame i of a span is exactly the source frame at fromMs + i / fps', async () => {
    const video = await probeVideo(clip);
    // On the frame grid, off it (1010: nearest frame), on a frame time that "x.xxx" s rounds up
    // (1066.67 ms), at half and at the full video rate.
    for (const [fromMs, fps] of [[1000, 15], [1500, 15], [1010, 15], [3200 / 3, 30], [2000, 30]] as const) {
      const got: Array<[number, number]> = [];
      for await (const f of sampleSpan(video, { fromMs, toMs: fromMs + 1000, fps, width: 64, height: 64 })) {
        got.push([f.tMs, frameNo(f.data[(32 * 64 + 32) * 3]!)]);
      }
      expect(got.length).toBeGreaterThanOrEqual(fps - 1);
      for (const [t, n] of got) expect([fromMs, t, n]).toEqual([fromMs, t, Math.round((t / 1000) * 30)]);
    }
  });

  it('on a variable-rate video, samples follow time, not frame count', async () => {
    // 30 fps counter, then the timestamps jump: frames 30+ are shown 0.5 s later (a VFR gap).
    const vfr = join(dir, 'vfr.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=3',
      '-vf', "format=gray,geq=lum='2*N',setpts='(N+15*gte(N\\,30))/30/TB',format=yuv444p",
      '-fps_mode', 'vfr', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', vfr,
    ]);
    const video = await probeVideo(vfr);
    expect(await isConstantRate(vfr)).toBe(false);
    const all = execFileSync('ffmpeg', ['-v', 'error', '-i', vfr, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64e6 });
    const lum: number[] = [];
    for (let f = 0; f * 64 * 64 * 3 < all.length; f++) lum.push(all[f * 64 * 64 * 3 + (32 * 64 + 32) * 3]!);
    const no = (v: number) => lum.reduce((best, tv, n) => (Math.abs(tv - v) < Math.abs(lum[best]! - v) ? n : best), 0);
    // Source frame n is at n/30 s before the gap and (n + 15)/30 s after it.
    const timeOf = (n: number) => ((n >= 30 ? n + 15 : n) * 1000) / 30;
    const fps = video.fps / Math.max(1, Math.round(video.fps / 15));
    for await (const f of sampleSpan(video, { fromMs: 1600, toMs: 2400, fps, width: 64, height: 64 })) {
      expect(Math.abs(timeOf(no(f.data[(32 * 64 + 32) * 3]!)) - f.tMs)).toBeLessThanOrEqual(1000 / 30 + 1);
    }
  });

  it('every 4th frame of a 60 fps video lands on the frames themselves (not one late)', async () => {
    const clip60 = join(dir, 'counter60.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=60:d=2',
      '-vf', "format=gray,geq=lum='2*N',format=yuv444p", '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', clip60,
    ]);
    const all = execFileSync('ffmpeg', ['-v', 'error', '-i', clip60, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64e6 });
    const t60: number[] = [];
    for (let f = 0; f * 64 * 64 * 3 < all.length; f++) t60.push(all[f * 64 * 64 * 3 + (32 * 64 + 32) * 3]!);
    const no = (v: number) => t60.reduce((best, tv, n) => (Math.abs(tv - v) < Math.abs(t60[best]! - v) ? n : best), 0);
    const video = await probeVideo(clip60);
    for (const fromMs of [800, 1000 / 60 * 49, 1000]) {
      const got: number[] = [];
      for await (const f of sampleSpan(video, { fromMs, toMs: fromMs + 500, fps: 15, width: 64, height: 64 })) got.push(no(f.data[(32 * 64 + 32) * 3]!));
      const n0 = Math.round((fromMs / 1000) * 60);
      expect(got).toEqual(got.map((_, i) => n0 + 4 * i));
    }
  });
});

describe('per-frame grid', () => {
  it('samples a whole stride of the source frames, from t = 0', () => {
    expect(sampleGrid(60, 15)).toMatchObject({ stride: 4, fps: 15 });
    expect(sampleGrid(30, 15)).toMatchObject({ stride: 2, fps: 15 });
    expect(sampleGrid(29.97, 15).stride).toBe(2);
    expect(sampleGrid(24, 30)).toMatchObject({ stride: 1, fps: 24 });
    expect(sampleGrid(0, 15).fps).toBe(15); // unknown rate: 30 assumed
  });
  it('needs every sample within the pad of a span plus one beyond, and joins close runs', () => {
    expect(neededRuns([{ fromMs: 1000, toMs: 2000 }], 100, 200, 1000)).toEqual([[7, 23]]);
    expect(neededRuns([{ fromMs: 0, toMs: 500 }, { fromMs: 900, toMs: 1000 }], 100, 0, 1000)).toEqual([[0, 6], [8, 11]]);
    expect(neededRuns([{ fromMs: 0, toMs: 500 }, { fromMs: 900, toMs: 1000 }], 100, 0, 1000, 2)).toEqual([[0, 11]]);
    expect(neededRuns([{ fromMs: 0, toMs: 5000 }], 100, 0, 30)).toEqual([[0, 30]]);
  });
});

describe.skipIf(!hasFfmpeg)('per-frame matte cache (fake model)', () => {
  // 30 fps clip, 4 s, brightness 100 + frame number, then a hard cut at 2 s (frame 60) to a much
  // brighter shot that fades. The fake model returns the picture's brightness as alpha, so a stored
  // matte says which frame it came from.
  let dir = '';
  let clip = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cinecap-store-'));
    clip = join(dir, 'counter.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=4',
      '-vf', "format=gray,geq=lum='if(lt(N,60),100+N,300-N)',format=yuv444p", '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', clip,
    ]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const fake = () => {
    let calls = 0;
    const infer = async (input: Float32Array, w: number, h: number) => {
      calls++;
      return new Float32Array(w * h).fill((input[0]! + 1) / 2);
    };
    return { infer, calls: () => calls };
  };
  const opts = (infer: ReturnType<typeof fake>['infer'], cacheDir: string) =>
    ({ cacheDir, infer, temporal: false, clean: false, fps: 15, maxSide: 64, modelShortSide: 32 }) as const;

  it('computes each grid frame once: a regrouped request only infers frames it has not stored', async () => {
    const cache = join(dir, 'c1');
    const a = fake();
    const ref1 = await computeMattes(clip, [{ fromMs: 500, toMs: 1500 }], opts(a.infer, cache));
    const first = a.calls();
    expect(first).toBeGreaterThan(15);
    // Same request: nothing to do.
    const b = fake();
    await computeMattes(clip, [{ fromMs: 500, toMs: 1500 }], opts(b.infer, cache));
    expect(b.calls()).toBe(0);
    // Regrouped: the captions now run 700–1300 and 1300–1800; only the new tail is computed.
    const c = fake();
    const ref2 = await computeMattes(clip, [{ fromMs: 700, toMs: 1300 }, { fromMs: 1300, toMs: 1800 }], opts(c.infer, cache));
    expect(ref2.path).toBe(ref1.path);
    expect(c.calls()).toBeGreaterThan(0);
    expect(c.calls()).toBeLessThan(10);
    // Frames are the same instants in both requests: identical bytes at a shared time.
    const s1 = openMattes(ref1);
    const s2 = openMattes(ref2);
    expect(Buffer.from(s2.at(1000)!).equals(Buffer.from(s1.at(1000)!))).toBe(true);
    // Each ref still answers only near its own spans.
    expect(s1.at(1750)).toBeNull();
    expect(s2.at(1750)).not.toBeNull();
    s1.close();
    s2.close();
  });

  it('samples sit on the source frame grid and are never interpolated across a cut', async () => {
    const cache = join(dir, 'c2');
    const f = fake();
    const ref = await computeMattes(clip, [{ fromMs: 1500, toMs: 2500 }], opts(f.infer, cache));
    const src = openMattes(ref);
    const v = (t: number) => src.at(t)![0]!;
    // Samples at 1600, 1667, …, 1933 (frames 48 … 58, rising) and 2000 (frame 60, after the cut).
    expect(v(2000)).toBeGreaterThan(v(1933) + 40);
    expect(v(1667)).toBeGreaterThan(v(1600));
    // Between two samples of one shot: a blend.
    expect(v(1633)).toBeGreaterThan(v(1600));
    expect(v(1633)).toBeLessThan(v(1667));
    // Across the cut (frame 60 = the 2000 ms sample): each side keeps its own shot's matte, never a
    // blend. 1990 ms shows frame 59, still the first shot, though it is nearer the later sample.
    expect(v(1950)).toBe(v(1933));
    expect(v(1990)).toBe(v(1933));
    expect(v(2010)).toBe(v(2000));
    src.close();
  });

  it('finds the cut frame between two samples (60 fps, every 4th frame sampled)', async () => {
    // Samples at frames 116, 120, 124 (1933.3, 2000, 2066.7 ms); the new shot starts at frame 121.
    const clip60 = join(dir, 'cut60.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=60:d=3',
      '-vf', "format=gray,geq=lum='if(lt(N,121),100+N/4,230)',format=yuv444p", '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', clip60,
    ]);
    const f = fake();
    const ref = await computeMattes(clip60, [{ fromMs: 1500, toMs: 2500 }], opts(f.infer, join(dir, 'c4')));
    const src = openMattes(ref);
    const v = (t: number) => src.at(t)![0]!;
    expect(v(2067)).toBeGreaterThan(v(2000) + 40);
    // Frame 121 (2016.7 ms) already shows the new shot though it is nearer the 2000 ms sample (frame
    // 120, the old shot): the new matte from there, the old one before it.
    expect(v(2017)).toBe(v(2067));
    expect(v(2010)).toBe(v(2000));
    src.close();
  });

  it('between samples, a pixel the person moved through stays covered (no half-opacity letters)', async () => {
    // An 8 px white square ("hand") moves 4 px per frame; 15 fps samples every 2nd frame, so it
    // sits on x 8–15 at 66.7 ms and x 16–23 at 133.3 ms. The fake matte is the picture itself.
    const sweep = join(dir, 'sweep.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=0.5',
      '-vf', "format=gray,geq=lum='if(between(X\\,4*N\\,4*N+7)*between(Y\\,28\\,35)\\,255\\,0)',format=yuv444p",
      '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', sweep,
    ]);
    const plane = async (input: Float32Array, w: number, h: number) => Float32Array.from(input.subarray(0, w * h), (v) => (v + 1) / 2);
    // at() alone (no in-between frames stored): frame 3 (100 ms) is not sampled, so both squares
    // stay covered, neither at half.
    const src = openMattes(await computeMattes(sweep, [{ fromMs: 0, toMs: 400 }], { ...opts(plane, join(dir, 'c5')), maxSide: 64, tween: false }));
    const px = (t: number, x: number) => src.at(t)![32 * 64 + x]!;
    expect(px(66.7, 12)).toBeGreaterThan(200);
    expect(px(133.3, 12)).toBeLessThan(60);
    expect(px(133.3, 20)).toBeGreaterThan(200);
    expect(px(100, 12)).toBeGreaterThan(200);
    expect(px(100, 20)).toBeGreaterThan(200);
    expect(px(100, 40)).toBeLessThan(60);
    src.close();
    // With in-betweens the frame itself decides: at frame 3 the square is on x 12–19, so x 13 is
    // covered and x 22 (where it is only at frame 4) is not: no union halo ahead of the square.
    const plane2 = async (input: Float32Array, w: number, h: number) => Float32Array.from(input.subarray(0, w * h), (v) => (v + 1) / 2);
    const tw = openMattes(await computeMattes(sweep, [{ fromMs: 0, toMs: 400 }], { ...opts(plane2, join(dir, 'c6')), maxSide: 64 }));
    const q = (t: number, x: number) => tw.at(t)![32 * 64 + x]!;
    expect(q(100, 13)).toBeGreaterThan(200);
    expect(q(100, 22)).toBeLessThan(60); // covered at 133 ms, but not yet at 100 ms
    expect(q(66.7, 12)).toBeGreaterThan(200); // samples unchanged
    tw.close();
  });

  it('a failed run leaves the store as it was', async () => {
    const cache = join(dir, 'c3');
    const f = fake();
    const ref = await computeMattes(clip, [{ fromMs: 500, toMs: 1000 }], opts(f.infer, cache));
    // Fails part-way: some new frames were already appended when it throws.
    let n = 0;
    const boom = async (input: Float32Array, w: number, h: number) => {
      if (++n > 12) throw new Error('model failed');
      return f.infer(input, w, h);
    };
    await expect(computeMattes(clip, [{ fromMs: 2500, toMs: 3000 }], opts(boom, cache))).rejects.toThrow('model failed');
    const g = fake();
    await computeMattes(clip, [{ fromMs: 500, toMs: 1000 }], opts(g.infer, cache));
    expect(g.calls()).toBe(0);
    const src = openMattes(ref);
    expect(src.at(700)).not.toBeNull();
    src.close();
    // …and the frames the failed run had appended are gone with it: asked again, they are computed.
    const h = fake();
    await computeMattes(clip, [{ fromMs: 2500, toMs: 3000 }], opts(h.infer, cache));
    expect(h.calls()).toBeGreaterThan(12);
  });
});

const PORTRAIT = 'test/fixtures/talk-portrait-25s.mp4';
// Real MODNet inference is heavy (≈ 0.2 s/sample, 400 MB): opt in with CINECAP_HEAVY_TESTS=1 and run
// through scripts/heavy.sh so parallel workers on a small machine never run two models at once.
describe.skipIf(!process.env.CINECAP_HEAVY_TESTS || !existsSync(PORTRAIT) || !existsSync(defaultMatteModelPath()))(
  'MODNet on the portrait fixture (heavy)',
  () => {
    it('mattes the speaker: head covered, wall above clear, solid torso', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cinecap-modnet-'));
      try {
        const ref = await computeMattes(PORTRAIT, [{ fromMs: 10000, toMs: 10500 }], { cacheDir: dir });
        const src = openMattes(ref);
        const m = src.at(10200)!;
        const at = (x: number, y: number) => m[Math.round(y * ref.height) * ref.width + Math.round(x * ref.width)]!;
        expect(at(0.55, 0.6)).toBeGreaterThan(240); // face
        expect(at(0.5, 0.3)).toBeLessThan(15); // wall above the head
        expect(at(0.75, 0.92)).toBeGreaterThan(240); // shirt
        expect(src.at(10000 - 1000 / 30)).not.toBeNull(); // a frame before the span: padded range
        expect(src.at(11000)).toBeNull();
        src.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120000);
  },
);
