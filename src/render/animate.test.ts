import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE, type AnimationStyle, type LaidOutGroup, type LaidOutWord, type StyleOptions } from '../core/types.js';
import { peakOf } from './easing.js';
import {
  activeGroups,
  applyOverrides,
  groupStyle,
  ANIMATION_STYLES,
  ENTER_MS,
  EXIT_MS,
  exitStartMs,
  HIGHLIGHT_DIM,
  MIN_EXIT_MS,
  LEAD_MS,
  typewriterRevealMs,
  wordAppearMs,
  wordState, LOCKUP_FADE_MS } from './animate.js';

function word(over: Partial<LaidOutWord> = {}): LaidOutWord {
  return {
    text: 'machine',
    tier: 'normal',
    startMs: 1000,
    endMs: 1500,
    x: 100,
    y: 500,
    width: 200,
    ascent: 40,
    descent: 10,
    fontFamily: 'Montserrat',
    fontWeight: 700,
    fontStyle: 'normal',
    fontSizePx: 54,
    color: '#FFFFFF',
    line: 0,
    index: 0,
    ...over,
  };
}

function group(words: LaidOutWord[], startMs = 1000, endMs = 3000): LaidOutGroup {
  return {
    id: 1,
    startMs,
    endMs,
    words,
    bbox: { x: 0, y: 0, w: 10, h: 10 },
    region: { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' },
  };
}

const style = (animation: AnimationStyle): StyleOptions => ({ ...DEFAULT_STYLE, animation });

describe('wordState timing windows', () => {
  const w0 = word({ startMs: 1000, endMs: 1300, index: 0 });
  const w1 = word({ startMs: 1500, endMs: 1900, index: 1 });
  const g = group([w0, w1], 1000, 3000);

  for (const a of ANIMATION_STYLES.filter((x) => x !== 'highlight')) {
    it(`${a}: hidden before the lead, visible from it, hidden at group end`, () => {
      expect(wordState(style(a), w1, g, 1500 - LEAD_MS - 1).visible).toBe(false);
      // Visible from the lead (fade/pop start at opacity 0 → check a few ms in).
      expect(wordState(style(a), w1, g, 1500 - LEAD_MS + 30).visible).toBe(true);
      expect(wordState(style(a), w1, g, 2500).visible).toBe(true);
      expect(wordState(style(a), w1, g, 3000).visible).toBe(false);
      expect(wordState(style(a), w1, g, 5000).visible).toBe(false);
    });
  }

  it('in a lockup, glue words cut on and heavy words fade in over about nine frames', () => {
    const block: StyleOptions = { ...DEFAULT_STYLE, animation: 'fade', lockup: 'cascade', upcoming: 'hidden' };
    const glue = word({ tier: 'minor', startMs: 1500, endMs: 1700, index: 1 });
    const heavy = word({ tier: 'key', startMs: 1500, endMs: 1900, index: 1 });
    const at = (w: LaidOutWord, ms: number) => wordState(block, w, group([w0, w], 1000, 3000), 1500 - LEAD_MS + ms).opacity;
    expect(at(glue, 1)).toBe(1);
    expect(at(heavy, 33)).toBeGreaterThan(0.15);
    expect(at(heavy, 33)).toBeLessThan(0.3);
    expect(at(heavy, 150)).toBeCloseTo(0.75, 1);
    expect(at(heavy, LOCKUP_FADE_MS)).toBe(1);
  });

  it('a block that arrives whole fades and rises once; later words cut on inside it', () => {
    const block: StyleOptions = { ...DEFAULT_STYLE, animation: 'fade', lockup: 'editorial', lockupMotion: 'block', upcoming: 'hidden' };
    const a = word({ startMs: 1000, endMs: 1300, index: 0, fontSizePx: 50 });
    const b = word({ startMs: 2200, endMs: 2500, index: 1, fontSizePx: 150 });
    const g = group([a, b], 1000, 4000);
    const early = wordState(block, a, g, 1000 - LEAD_MS + 100);
    expect(early.opacity).toBeGreaterThan(0.2);
    expect(early.opacity).toBeLessThan(0.5);
    expect(early.dy).toBeGreaterThan(5); // still below its place
    expect(wordState(block, b, g, 1500).visible).toBe(false); // not spoken yet
    const late = wordState(block, b, g, 2200);
    expect(late.opacity).toBe(1); // the block finished its fade long ago
    expect(late.dy).toBeCloseTo(0, 3);
  });

  it('the lead never pulls a word before its group starts', () => {
    expect(wordAppearMs(w0, g)).toBe(1000);
    expect(wordAppearMs(w1, g)).toBe(1500 - LEAD_MS);
    expect(wordState(style('pop'), w0, g, 990).visible).toBe(false);
  });

  it('highlight shows the whole group, dimmed, from group start', () => {
    const s = wordState(style('highlight'), w1, g, 1400);
    expect(s.visible).toBe(true);
    expect(s.opacity).toBeCloseTo(HIGHLIGHT_DIM, 2);
    expect(s.highlight).toBe(0);
    expect(wordState(style('highlight'), w1, g, 999).visible).toBe(false);
  });

  it('activeGroups filters by visibility window', () => {
    const g2 = group([word({ startMs: 3000, endMs: 3400 })], 3000, 4000);
    expect(activeGroups([g, g2], 'pop', 2999).map((x) => x.id)).toEqual([g.id]);
    const at3000 = activeGroups([g, { ...g2, id: 2 }], 'pop', 3000);
    expect(at3000.map((x) => x.id)).toEqual([2]);
  });
});

describe('entrances settle to rest', () => {
  for (const a of ANIMATION_STYLES) {
    it(`${a}: at rest after the entrance, before the exit`, () => {
      const w = word({ startMs: 1000, endMs: 1400 });
      const g = group([w], 1000, 4000);
      const s = wordState(style(a), w, g, 2600);
      expect(s.visible).toBe(true);
      expect(s.opacity).toBeCloseTo(1, 3);
      expect(s.scale).toBeCloseTo(1, 3);
      expect(s.dx).toBe(0);
      if (a !== 'wave') expect(s.dy).toBeCloseTo(0, 3);
      expect(s.blur).toBeCloseTo(0, 3);
      expect(s.tracking).toBeCloseTo(0, 3);
      expect(s.chars).toBe(Number.POSITIVE_INFINITY);
    });
  }

  it('pop: 0.72 → ~1.06 → 1 for a normal word', () => {
    const w = word();
    const g = group([w], 1000, 4000);
    const at = (dt: number) => wordState(style('pop'), w, g, 1000 + dt).scale;
    expect(at(0)).toBeCloseTo(0.72, 2);
    const peak = peakOf((p) => at(p * ENTER_MS.pop.normal));
    expect(peak.v).toBeGreaterThan(1.05);
    expect(peak.v).toBeLessThan(1.07);
    expect(at(ENTER_MS.pop.normal)).toBe(1);
  });

  it('key words enter bigger and longer than minor words', () => {
    const g = group([], 1000, 4000);
    const key = word({ tier: 'key', fontSizePx: 81 });
    const minor = word({ tier: 'minor', fontSizePx: 38 });
    const kPeak = peakOf((p) => wordState(style('pop'), key, { ...g, words: [key] }, 1000 + p * 400).scale);
    const mPeak = peakOf((p) => wordState(style('pop'), minor, { ...g, words: [minor] }, 1000 + p * 400).scale);
    expect(kPeak.v).toBeGreaterThan(mPeak.v);
    expect(ENTER_MS.cinematic.key).toBeGreaterThan(ENTER_MS.cinematic.minor);
  });

  it('slide rises from +0.35em', () => {
    const w = word({ fontSizePx: 100 });
    const s = wordState(style('slide'), w, group([w], 1000, 4000), 1000);
    expect(s.dy).toBeCloseTo(35, 3);
    expect(s.opacity).toBe(0);
  });

  it('cinematic starts blurred, tracked and slightly large', () => {
    const w = word({ fontSizePx: 70 });
    const s = wordState(style('cinematic'), w, group([w], 1000, 4000), 1000);
    expect(s.blur).toBeCloseTo(14, 3);
    expect(s.tracking).toBeCloseTo(0.18 * 70, 3);
    expect(s.scale).toBeCloseTo(1.06, 3);
  });

  it('bounce passes the rest position once (one overshoot)', () => {
    const w = word();
    const g = group([w], 1000, 4000);
    const dys = Array.from({ length: 101 }, (_, i) => wordState(style('bounce'), w, g, 1000 + (i / 100) * ENTER_MS.bounce.normal).dy);
    let crossings = 0;
    for (let i = 1; i < dys.length; i++) if (Math.sign(dys[i]!) !== Math.sign(dys[i - 1]!) && Math.abs(dys[i]!) > 0.05) crossings++;
    expect(dys[0]!).toBeLessThan(0);
    expect(Math.max(...dys)).toBeGreaterThan(0.5); // dips below rest
    expect(crossings).toBeLessThanOrEqual(2);
  });

  it('wave bobs gently (≤ 0.04em) after landing', () => {
    const w = word({ fontSizePx: 100 });
    const g = group([w], 1000, 9000);
    let max = 0;
    for (let t = 2000; t < 8500; t += 10) max = Math.max(max, Math.abs(wordState(style('wave'), w, g, t).dy));
    expect(max).toBeGreaterThan(2);
    expect(max).toBeLessThanOrEqual(4);
  });
});

describe('group exit', () => {
  for (const a of ANIMATION_STYLES) {
    const fadeOnly = a === 'float' || a === 'slam' || a === 'focus' || a === 'press';
    it(`${a}: ${fadeOnly ? 'fades in place' : 'fades, shrinks and drifts up'} over the last ${EXIT_MS} ms`, () => {
      const w = word({ startMs: 1000, endMs: 1400 });
      const g = group([w], 1000, 3000);
      const before = wordState(style(a), w, g, 3000 - EXIT_MS - 1);
      const mid = wordState(style(a), w, g, 3000 - EXIT_MS / 2);
      const late = wordState(style(a), w, g, 2995);
      expect(mid.opacity).toBeLessThan(before.opacity);
      expect(late.opacity).toBeLessThan(mid.opacity);
      if (fadeOnly) {
        // The reel's calm looks leave by fading only: no shrink, no drift.
        expect(mid.scale).toBe(1);
        expect(mid.dy).toBe(0);
      } else {
        expect(mid.scale).toBeLessThan(1);
        expect(mid.dy).toBeLessThan(before.dy + 0.001);
      }
      expect(wordState(style(a), w, g, 3000).visible).toBe(false);
    });
  }
});

describe('exit compression', () => {
  it('gives a late last word time to land, compressing the exit to ≥ 60 ms', () => {
    const w0 = word({ startMs: 1000, endMs: 1400, index: 0 });
    const late = word({ startMs: 2880, endMs: 3000, index: 1 }); // spoken right before the group ends
    const g = group([w0, late], 1000, 3000);
    expect(exitStartMs(g)).toBe(3000 - MIN_EXIT_MS);
    expect(wordState(style('pop'), late, g, 2930).opacity).toBe(1);
    expect(wordState(style('pop'), late, g, 2970).opacity).toBeLessThan(1);
    const early = group([w0], 1000, 3000);
    expect(exitStartMs(early)).toBe(3000 - EXIT_MS);
  });

  // Speech keeps a group up until 180 ms after its last word ends (ef6500e). A long last word
  // ("is." spoken 98 620–99 250, group end 99 320) must not fade while it is still being said.
  it('never starts the exit before the last word has been spoken (every style)', () => {
    const w0 = word({ startMs: 97900, endMs: 98500, index: 0 });
    const last = word({ startMs: 98620, endMs: 99250, index: 1 });
    const g = group([w0, last], 97900, 99320);
    expect(exitStartMs(g)).toBe(99250); // compressed to a 70 ms exit, ≥ MIN_EXIT_MS
    for (const a of ANIMATION_STYLES) {
      for (const t of [99000, 99140, 99200, 99249]) {
        const s = wordState(style(a), last, g, t);
        expect(s.opacity, `${a} @ ${t}`).toBeGreaterThan(0.999);
        expect(s.visible).toBe(true);
      }
      expect(wordState(style(a), last, g, 99300).opacity, a).toBeLessThan(1);
      expect(wordState(style(a), last, g, 99320).visible, a).toBe(false);
    }
    // A last word ending right at the group end still gets the minimum exit.
    const tight = group([w0, word({ startMs: 98620, endMs: 99320, index: 1 })], 97900, 99320);
    expect(exitStartMs(tight)).toBe(99320 - MIN_EXIT_MS);
  });
});

describe('typewriter', () => {
  it('reveals characters across the spoken duration', () => {
    const w = word({ text: 'machine', startMs: 1000, endMs: 1520 });
    const g = group([w], 1000, 4000);
    const reveal = typewriterRevealMs(w);
    expect(reveal).toBe(420); // 0.85 × 520 + 40 lead = 482, capped at 60 ms/char × 7
    const appear = wordAppearMs(w, g);
    const c0 = wordState(style('typewriter'), w, g, appear).chars;
    const cMid = wordState(style('typewriter'), w, g, appear + reveal / 2).chars;
    expect(c0).toBeGreaterThan(0);
    expect(c0).toBeLessThan(1);
    expect(cMid).toBeGreaterThan(3);
    expect(cMid).toBeLessThan(5);
    expect(wordState(style('typewriter'), w, g, appear + reveal).chars).toBe(Number.POSITIVE_INFINITY);
  });

  it('is monotonic and counts code points, not UTF-16 units', () => {
    const w = word({ text: 'été👍', startMs: 1000, endMs: 1100 });
    const g = group([w], 1000, 4000);
    let prev = 0;
    for (let t = 960; t < 1300; t += 5) {
      const c = wordState(style('typewriter'), w, g, t).chars;
      if (!Number.isFinite(c)) break;
      expect(c).toBeGreaterThanOrEqual(prev);
      expect(c).toBeLessThanOrEqual(4);
      prev = c;
    }
  });

  it('clamps very short and very long words to sane per-char speeds', () => {
    expect(typewriterRevealMs(word({ text: 'extraordinary', startMs: 0, endMs: 10 }))).toBe(13 * 22);
    expect(typewriterRevealMs(word({ text: 'so', startMs: 0, endMs: 3000 }))).toBe(2 * 60);
  });
});

describe('highlight', () => {
  const w0 = word({ text: 'only', startMs: 1000, endMs: 1300, index: 0 });
  const w1 = word({ text: 'one', startMs: 1300, endMs: 1600, index: 1, x: 320 });
  const g = group([w0, w1], 1000, 3000);
  const hs = style('highlight');

  it('sweeps 0 → 1 on the spoken word and moves on with the next word', () => {
    expect(wordState(hs, w0, g, 1000).highlight).toBe(0);
    const mid = wordState(hs, w0, g, 1060).highlight;
    expect(mid).toBeGreaterThan(0.3);
    expect(mid).toBeLessThan(1);
    expect(wordState(hs, w0, g, 1250).highlight).toBeCloseTo(1, 2);
    // Next word starts (minus lead): the box leaves w0.
    expect(wordState(hs, w0, g, 1300 - LEAD_MS).highlight).toBe(0);
    expect(wordState(hs, w1, g, 1300 - LEAD_MS + 1).highlight).toBeGreaterThan(0);
  });

  it('spoken words are full opacity, upcoming ones dimmed', () => {
    expect(wordState(hs, w0, g, 1400).opacity).toBeCloseTo(1, 3);
    expect(wordState(hs, w1, g, 1200).opacity).toBeCloseTo(HIGHLIGHT_DIM, 2);
  });

  it('minor words brighten but never take the pill; it stays on the last major word', () => {
    const a = word({ text: 'owns', startMs: 1000, endMs: 1300, index: 0 });
    const m = word({ text: 'a', tier: 'minor', startMs: 1300, endMs: 1360, index: 1 });
    const k = word({ text: 'machine', tier: 'key', startMs: 1360, endMs: 1900, index: 2 });
    const gg = group([a, m, k], 1000, 3000);
    expect(wordState(hs, m, gg, 1300).highlight).toBe(0);
    expect(wordState(hs, m, gg, 1310).opacity).toBeGreaterThan(HIGHLIGHT_DIM);
    expect(wordState(hs, a, gg, 1300).highlight).toBeCloseTo(1, 2);
    expect(wordState(hs, a, gg, 1360 - LEAD_MS).highlight).toBe(0);
    expect(wordState(hs, k, gg, 1360 - LEAD_MS + 1).highlight).toBeGreaterThan(0);
  });

  it('the last word keeps the box until the group exits', () => {
    expect(wordState(hs, w1, g, 2500).highlight).toBeCloseTo(1, 3);
  });
});

describe('determinism', () => {
  it('same inputs → identical states, no hidden clock', () => {
    const w = word({ tier: 'key' });
    const g = group([w], 1000, 3000);
    for (const a of ANIMATION_STYLES) {
      for (let t = 900; t <= 3100; t += 37) {
        expect(wordState(style(a), w, g, t)).toEqual(wordState(style(a), w, g, t));
      }
    }
  });

  it('does not mutate its inputs', () => {
    const w = word();
    const g = group([w]);
    const snap = JSON.stringify({ w, g });
    for (const a of ANIMATION_STYLES) wordState(style(a), w, g, 1100);
    expect(JSON.stringify({ w, g })).toBe(snap);
  });
});

describe('float', () => {
  const w = word({ startMs: 1000, endMs: 1500, fontSizePx: 60 });
  const k = word({ startMs: 1000, endMs: 1500, fontSizePx: 120, tier: 'key' });
  const g = group([w], 1000, 3000);
  const appear = wordAppearMs(w, g);

  it('starts low, blurred (≈4 px at 60 px type) and transparent', () => {
    const s0 = wordState(style('float'), w, g, appear);
    expect(s0.dy).toBeCloseTo(0.12 * 60, 3);
    expect(s0.blur).toBeCloseTo(3.9, 1);
    expect(s0.opacity).toBe(0);
  });
  it('is mostly opaque by ~130 ms and fully at rest after its entrance', () => {
    expect(wordState(style('float'), w, g, appear + 100).opacity).toBeGreaterThan(0.9);
    const rest = wordState(style('float'), w, g, appear + ENTER_MS.float.normal);
    expect(rest.opacity).toBe(1);
    expect(rest.dy).toBeCloseTo(0, 1);
    expect(rest.blur).toBeLessThan(0.1);
  });
  it('key words land with a slight scale-up over ~200 ms', () => {
    const gk = group([k], 1000, 3000);
    expect(wordState(style('float'), k, gk, appear).scale).toBeCloseTo(0.94, 3);
    const mid = wordState(style('float'), k, gk, appear + 100);
    expect(mid.scale).toBeGreaterThan(0.97);
    expect(mid.opacity).toBeLessThan(1);
    expect(wordState(style('float'), k, gk, appear + 200).opacity).toBe(1);
  });
});

describe('slam', () => {
  const w = word({ startMs: 1000, endMs: 1500 });
  const g = group([w], 1000, 3000);
  const appear = wordAppearMs(w, g);
  it('scales 1.12 → 1 and fades in over ~160 ms', () => {
    const s0 = wordState(style('slam'), w, g, appear);
    expect(s0.scale).toBeCloseTo(1.12, 3);
    expect(s0.opacity).toBe(0);
    const s = wordState(style('slam'), w, g, appear + ENTER_MS.slam.normal);
    expect(s.scale).toBeCloseTo(1, 2);
    expect(s.opacity).toBe(1);
  });
  it('clears a small blur on every tier', () => {
    expect(wordState(style('slam'), w, g, appear).blur).toBeCloseTo(0.06 * 54, 3);
    expect(wordState(style('slam'), w, g, appear + 80).blur).toBeLessThan(0.35); // under the draw threshold
    expect(wordState(style('slam'), w, g, appear + 50).opacity).toBe(1);
  });
  it('never undershoots below 1 (no bounce)', () => {
    for (let t = 0; t <= 300; t += 5) expect(wordState(style('slam'), w, g, appear + t).scale).toBeGreaterThanOrEqual(1 - 1e-9);
  });
});

describe("upcoming: 'ghost'", () => {
  const w0 = word({ startMs: 1000, endMs: 1300, index: 0 });
  const w1 = word({ startMs: 1800, endMs: 2200, index: 1, x: 320 });
  const g = group([w0, w1], 1000, 3000);
  const ghost = (a: AnimationStyle, ghostOpacity?: number): StyleOptions => ({
    ...style(a),
    upcoming: 'ghost',
    ...(ghostOpacity === undefined ? {} : { ghostOpacity }),
  });

  for (const a of ANIMATION_STYLES.filter((x) => x !== 'highlight')) {
    it(`${a}: unspoken words wait dim at their resting place, then flip to full`, () => {
      const wait = wordState(ghost(a), w1, g, 1500);
      expect(wait.visible).toBe(true);
      expect(wait.opacity).toBeCloseTo(0.35, 3);
      expect(wait.dx).toBe(0);
      expect(wait.dy).toBe(0);
      expect(wait.scale).toBe(1);
      expect(wait.chars).toBe(Number.POSITIVE_INFINITY);
      const appear = wordAppearMs(w1, g);
      expect(wordState(ghost(a), w1, g, appear + 100).opacity).toBeCloseTo(1, 3);
      // No position jump through the flip.
      for (let t = appear - 20; t < appear + 300; t += 10) {
        const s = wordState(ghost(a), w1, g, t);
        expect(s.dy).toBe(0);
        expect(s.scale).toBe(1);
      }
    });
  }
  it('honours style.ghostOpacity and the group fade-in', () => {
    expect(wordState(ghost('fade', 0.2), w1, g, 1500).opacity).toBeCloseTo(0.2, 3);
    expect(wordState(ghost('fade'), w1, g, 1000).opacity).toBe(0);
  });
  it('float keeps a soft blur on waiting words that clears when spoken', () => {
    const wait = wordState(ghost('float'), w1, g, 1500);
    expect(wait.blur).toBeGreaterThan(0);
    expect(wait.blur).toBeLessThanOrEqual(0.02 * 54 + 1e-9);
    expect(wordState(ghost('float'), w1, g, 1800 + 300).blur).toBeLessThan(0.05);
  });
  it('makes the whole group active from its start', () => {
    expect(activeGroups([g], { animation: 'float', upcoming: 'ghost' }, 1001)).toHaveLength(1);
    expect(activeGroups([g], { animation: 'float', upcoming: 'hidden' }, 999)).toHaveLength(0);
  });
});

describe('key decorations', () => {
  const g1 = (w: LaidOutWord) => group([w], 1000, 3000);
  it('underline draws 0 → 1 starting ~150 ms after the word appears, over ~200 ms', () => {
    const w = word({ tier: 'key', decoration: 'underline' });
    const appear = wordAppearMs(w, g1(w));
    expect(wordState(style('slam'), w, g1(w), appear + 140).underline).toBe(0);
    const mid = wordState(style('slam'), w, g1(w), appear + 250).underline ?? 0;
    expect(mid).toBeGreaterThan(0.6); // cubic-out: most of the stroke early
    expect(mid).toBeLessThan(0.95);
    expect(wordState(style('slam'), w, g1(w), appear + 350).underline).toBe(1);
  });
  it('box grows 0 → 1 from the word appearance', () => {
    const w = word({ tier: 'key', decoration: 'box' });
    const appear = wordAppearMs(w, g1(w));
    expect(wordState(style('fade'), w, g1(w), appear).box).toBe(0);
    expect(wordState(style('fade'), w, g1(w), appear + 80).box).toBeGreaterThan(0.9);
    expect(wordState(style('fade'), w, g1(w), appear + 400).box).toBe(1);
  });
  it('ghost box words wait without their box', () => {
    const w0 = word({ index: 0 });
    const w = word({ index: 1, startMs: 2000, endMs: 2400, decoration: 'box' });
    const g = group([w0, w], 1000, 3000);
    const s = wordState({ ...style('fade'), upcoming: 'ghost' }, w, g, 1500);
    expect(s.visible).toBe(true);
    expect(s.box).toBe(0);
  });
  it('undecorated words carry no decoration progress', () => {
    const s = wordState(style('slam'), word(), g1(word()), 1500);
    expect(s.underline).toBeUndefined();
    expect(s.box).toBeUndefined();
  });
});

describe('per-group style (LaidOutGroup.style)', () => {
  const base = { ...DEFAULT_STYLE, animation: 'pop' as const };
  it('merges over the timeline style, nested blocks key by key, memoised', () => {
    const g = { ...group([word()]), style: { animation: 'slam' as const, shadow: { opacity: 0.2 } as never, upcoming: 'ghost' as const } };
    const s = groupStyle(base, g);
    expect(s.animation).toBe('slam');
    expect(s.upcoming).toBe('ghost');
    expect(s.shadow.opacity).toBe(0.2);
    expect(s.shadow.blur).toBe(base.shadow.blur); // untouched keys kept
    expect(groupStyle(base, g)).toBe(s);
    const plain = group([word()]);
    expect(groupStyle(base, plain)).toBe(base);
  });
  it('overrides (preview) apply after the merge', () => {
    const g = { ...group([word()]), style: { animation: 'slam' as const } };
    expect(applyOverrides(groupStyle(base, g), { animation: 'fade' }).animation).toBe('fade');
    expect(applyOverrides(groupStyle(base, g), {}).animation).toBe('slam');
  });
  it('activeGroups honours a group\'s own ghost / highlight', () => {
    const w1 = word({ startMs: 1500, endMs: 1800 });
    const ghostG = { ...group([w1], 1000, 3000), id: 1, style: { upcoming: 'ghost' as const } };
    const plainG = { ...group([w1], 1000, 3000), id: 2 };
    expect(activeGroups([ghostG, plainG], base, 1200).map((g) => g.id)).toEqual([1]);
  });
});


it('keeps the same animation through a camera cut, without fading or restarting at it', () => {
  const w = word({ startMs: 1000, endMs: 1800 });
  const original = group([w], 950, 2500);
  const first = { ...original, endMs: 1200, animationStartMs: 950, animationEndMs: 2500 };
  const second = { ...original, id: 2, startMs: 1200, animationStartMs: 950, animationEndMs: 2500 };
  for (const animation of ANIMATION_STYLES) {
    expect(wordState(style(animation), w, first, 1199)).toEqual(wordState(style(animation), w, original, 1199));
    expect(wordState(style(animation), w, second, 1200)).toEqual(wordState(style(animation), w, original, 1200));
    expect(wordState(style(animation), w, first, 1200).visible).toBe(false);
    expect(activeGroups([first, second], animation, 1200).map((g) => g.id)).toEqual([2]);
  }
});


it('uses the new shot on the exact fractional frame that rounded to its cut time', () => {
  const w = word({ startMs: 1000, endMs: 1800 });
  const original = group([w], 950, 2500);
  const first = { ...original, endMs: 1233, animationStartMs: 950, animationEndMs: 2500 };
  const second = { ...original, id: 2, startMs: 1233, animationStartMs: 950, animationEndMs: 2500 };
  expect(activeGroups([first, second], 'slam', 1232.67).map((g) => g.id)).toEqual([2]);
  expect(wordState(style('slam'), w, first, 1232.67).visible).toBe(false);
  expect(wordState(style('slam'), w, second, 1232.67).visible).toBe(true);
});
