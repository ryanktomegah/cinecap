import { describe, expect, it } from 'vitest';
import { cubicOut, expoOut, peakOf, quadIn, quadOut, quartOut, smoothstep, spring, zetaForOvershoot } from './easing.js';

describe('easing', () => {
  const curves = { quadOut, cubicOut, quartOut, quadIn, expoOut: (t: number) => expoOut(t) };
  for (const [name, f] of Object.entries(curves)) {
    it(`${name} hits its end points exactly and clamps outside [0,1]`, () => {
      expect(f(0)).toBe(0);
      expect(f(1)).toBe(1);
      expect(f(-3)).toBe(0);
      expect(f(7)).toBe(1);
    });
    it(`${name} is monotonic`, () => {
      let prev = -1;
      for (let i = 0; i <= 200; i++) {
        const v = f(i / 200);
        expect(v).toBeGreaterThanOrEqual(prev);
        prev = v;
      }
    });
  }

  it('expoOut is front-loaded (more than 90% done at 40%)', () => {
    expect(expoOut(0.4)).toBeGreaterThan(0.9);
  });

  it('smoothstep', () => {
    expect(smoothstep(0, 1, 0)).toBe(0);
    expect(smoothstep(0, 1, 0.5)).toBe(0.5);
    expect(smoothstep(0, 1, 1)).toBe(1);
    expect(smoothstep(10, 20, 5)).toBe(0);
  });

  it('spring ends exactly at 1 and starts at 0', () => {
    expect(spring(0, 0.2)).toBeCloseTo(0, 10);
    expect(spring(1, 0.2)).toBe(1);
    expect(spring(1.5, 0.2)).toBe(1);
  });

  it('spring overshoots by the requested amount, once', () => {
    for (const o of [0.1, 0.214, 0.3]) {
      const peak = peakOf((t) => spring(t, o, 6));
      expect(peak.v - 1).toBeGreaterThan(o * 0.9);
      expect(peak.v - 1).toBeLessThan(o * 1.05);
    }
    // The one follow-up undershoot is ~overshoot² (4.6 % of the travel for pop's 0.214, i.e. a
    // 0.013 scale dip), and nothing after it is visible.
    const after = Array.from({ length: 400 }, (_, i) => spring(0.4 + i / 667, 0.214, 6));
    expect(Math.min(...after)).toBeGreaterThan(1 - 0.214 * 0.214 * 1.1);
    const tail = Array.from({ length: 100 }, (_, i) => spring(0.75 + i / 400, 0.214, 6));
    expect(Math.min(...tail)).toBeGreaterThan(0.99);
  });

  it('zetaForOvershoot inverts the classic overshoot formula', () => {
    const z = zetaForOvershoot(0.2);
    expect(Math.exp((-z * Math.PI) / Math.sqrt(1 - z * z))).toBeCloseTo(0.2, 6);
  });
});
