// OWNER: Motion & Render team. Pure easing curves (no DOM, no Node): shared by Node rendering and
// the browser preview bundle. Every curve maps progress 0..1 → 0..1 (springs may overshoot in
// between) and hits its end points exactly, so nothing jumps when an animation finishes.

export const clamp01 = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Hermite smoothstep on [e0, e1]. */
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

export const quadOut = (t: number): number => {
  const u = clamp01(t);
  return 1 - (1 - u) * (1 - u);
};
export const cubicOut = (t: number): number => {
  const u = 1 - clamp01(t);
  return 1 - u * u * u;
};
export const quartOut = (t: number): number => {
  const u = 1 - clamp01(t);
  return 1 - u * u * u * u;
};
export const cubicIn = (t: number): number => {
  const u = clamp01(t);
  return u * u * u;
};
export const quadIn = (t: number): number => {
  const u = clamp01(t);
  return u * u;
};

/**
 * Exponential ease-out, normalised so expoOut(1) === 1 exactly (the textbook 1 - 2^-10t stops at
 * 0.999). Very fast start, long soft landing: the "premium settle" curve.
 */
export function expoOut(t: number, k = 10): number {
  const u = clamp01(t);
  return (1 - Math.pow(2, -k * u)) / (1 - Math.pow(2, -k));
}

/** Damping ratio that gives a spring a first overshoot of `overshoot` (fraction of the travel). */
export function zetaForOvershoot(overshoot: number): number {
  // Classic second-order result: overshoot = exp(-ζπ / √(1-ζ²)) → solve for ζ.
  const l = Math.log(Math.max(1e-6, Math.min(0.99, overshoot)));
  return -l / Math.sqrt(Math.PI * Math.PI + l * l);
}

/**
 * Under-damped spring step response, 0 → 1, as a function of normalised progress.
 * `overshoot` is the size of the first (and only visible) overshoot as a fraction of the travel;
 * `settle` is how far the envelope has decayed at t = 1 (e^-settle). The last 20 % fades the residual
 * oscillation out so spring(1) === 1 exactly and the curve never "snaps" at the end.
 */
export function spring(t: number, overshoot: number, settle = 6): number {
  const u = clamp01(t);
  if (u === 1) return 1;
  if (overshoot <= 0) return expoOut(u);
  const zeta = zetaForOvershoot(overshoot);
  const wn = settle / zeta; // ζ·ωn·1 = settle  → envelope e^-settle at the end
  const wd = wn * Math.sqrt(1 - zeta * zeta);
  const env = Math.exp(-zeta * wn * u);
  const x = 1 - env * (Math.cos(wd * u) + ((zeta * wn) / wd) * Math.sin(wd * u));
  // Blend the residual away over the final stretch (it is already < e^-settle there).
  return 1 + (x - 1) * (1 - smoothstep(0.8, 1, u));
}

/** Peak value of an easing curve sampled on [0,1] (used by tests and docs). */
export function peakOf(f: (t: number) => number, steps = 2000): { t: number; v: number } {
  let best = { t: 0, v: f(0) };
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const v = f(t);
    if (v > best.v) best = { t, v };
  }
  return best;
}
