import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE, SOCIAL_SAFE_AREA, type CaptionGroup, type LaidOutGroup, type Region, type SceneAnalysis, type StyleOptions, type Tier } from '../core/types.js';
import { createCanvas } from '@napi-rs/canvas';
import { drawFrame } from '../render/draw.js';
import { autoBaseSize, DECORATION, LINE_BREAK_COST, layoutGroups, rankSplits, READABLE, registerFonts, underlineTop, type GroupLayoutInput } from './index.js';

const T: Record<string, Tier> = { m: 'minor', n: 'normal', k: 'key' };

/** "a:m large:k language:n model:k" → group ("_" is a space inside a word). */
function g(spec: string, id = 0): CaptionGroup {
  const words = spec.split(/\s+/).map((part, i) => {
    const m = /^(.*):([mnk])$/.exec(part)!;
    return { text: m[1]!.replace(/_/g, ' '), tier: T[m[2]!]!, startMs: i * 300, endMs: i * 300 + 250, confidence: null };
  });
  return { id, startMs: 0, endMs: 2000, words };
}

function scene(width: number, height: number, accent: string | null = '#F5C542'): SceneAnalysis {
  return {
    video: { path: 'v.mp4', width, height, fps: 30, durationMs: 5000, hasAudio: true },
    faces: [],
    cuts: [],
    palette: [],
    baseColor: '#FFFFFF',
    accentColor: accent,
  };
}

const PORTRAIT = scene(1080, 1920);
const LANDSCAPE = scene(1920, 1080);
const BAND: Region = { x: 0.08, y: 0.6, w: 0.84, h: 0.24, align: 'center', vAlign: 'middle' };

function one(spec: string, opts: { sc?: SceneAnalysis; style?: Partial<StyleOptions>; region?: Region; language?: string } = {}): LaidOutGroup {
  const tl = layoutGroups([g(spec)], [opts.region ?? BAND], opts.sc ?? PORTRAIT, { ...DEFAULT_STYLE, ...opts.style }, { language: opts.language ?? 'en' });
  return tl.groups[0]!;
}

function lines(group: LaidOutGroup): string {
  const out: string[][] = [];
  for (const w of group.words) (out[w.line] ??= []).push(w.text);
  return out.map((l) => l.join(' ')).join(' / ');
}

describe('fonts', () => {
  it('registers the bundled families under their plain names, idempotently', () => {
    const a = registerFonts();
    const b = registerFonts();
    expect(b).toEqual(a);
    for (const f of ['Montserrat', 'Inter', 'Poppins', 'Anton', 'Bebas Neue', 'Besley', 'Playfair Display', 'DM Serif Display', 'Instrument Serif']) {
      expect(a).toContain(f);
    }
  });

  it('never asks for a weight or style the family does not have (no synthetic bold/italic)', () => {
    const anton = one('a:m large:k language:n model:k', { style: { font1: 'Anton', font2: 'Anton' } });
    for (const w of anton.words) {
      expect(w.fontWeight).toBe(400);
      expect(w.fontStyle).toBe('normal');
    }
  });

  it('uses the italic of font2 for key words, font1 for the rest', () => {
    const grp = one('a:m large:k language:n model:k', { style: { font2: 'Playfair Display' } });
    const key = grp.words.filter((w) => w.tier === 'key');
    const rest = grp.words.filter((w) => w.tier !== 'key');
    expect(key.every((w) => w.fontFamily === 'Playfair Display' && w.fontStyle === 'italic')).toBe(true);
    expect(rest.every((w) => w.fontFamily === 'Montserrat' && w.fontStyle === 'normal')).toBe(true);
  });

  it('rejects an unregistered family instead of silently measuring a fallback', () => {
    expect(() => one('hello:n world:k', { style: { font1: 'Comic Nope' } })).toThrow(/not a registered font/);
  });
});

describe('type scale', () => {
  it('auto size is 5 % of width in portrait and 3 % in landscape, times style.scale', () => {
    expect(autoBaseSize({ width: 1080, height: 1920 })).toBeCloseTo(54);
    expect(autoBaseSize({ width: 1920, height: 1080 })).toBeCloseTo(57.6);
    expect(autoBaseSize({ width: 1080, height: 1920 }, 1.5)).toBeCloseTo(81);
    const sq = autoBaseSize({ width: 1080, height: 1080 });
    expect(sq).toBeGreaterThan(1080 * 0.03);
    expect(sq).toBeLessThan(1080 * 0.05);
  });

  it('key ≈ 1.5×, minor ≈ 0.75× of normal, heaviest/lighter weights', () => {
    const grp = one('a:m large:k language:n model:k');
    const by = (t: Tier) => grp.words.find((w) => w.tier === t)!;
    expect(by('normal').fontSizePx).toBeCloseTo(54, 0);
    expect(by('key').fontSizePx / by('normal').fontSizePx).toBeCloseTo(1.5, 2);
    expect(by('minor').fontSizePx / by('normal').fontSizePx).toBeCloseTo(0.75, 2);
    expect(by('key').fontWeight).toBeGreaterThanOrEqual(800);
    expect(by('normal').fontWeight).toBe(700);
    expect(by('minor').fontWeight).toBeGreaterThanOrEqual(500);
    expect(by('minor').fontWeight).toBeLessThanOrEqual(600);
  });

  it('key words with figures stay in font1 (no old-style numerals from a serif font2)', () => {
    const grp = one('11_500:k F:k par:m mois:k', { style: { font2: 'Playfair Display' }, language: 'fr' });
    expect(grp.words[0]!.fontFamily).toBe('Montserrat');
    expect(grp.words[1]!.fontFamily).toBe('Montserrat'); // the unit follows its number
    expect(grp.words.at(-1)!.fontFamily).toBe('Playfair Display');
  });

  it('word gaps do not widen after big words', () => {
    const grp = one('a:m large:k language:n model:k', { sc: LANDSCAPE, region: { ...BAND, y: 0.7, h: 0.2 } });
    const gaps = grp.words.slice(1).map((w, i) => w.x - (grp.words[i]!.x + grp.words[i]!.width));
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(0.5);
  });

  it('uniformSize removes the size contrast', () => {
    const grp = one('a:m large:k language:n model:k', { style: { uniformSize: true } });
    const sizes = new Set(grp.words.map((w) => w.fontSizePx));
    expect(sizes.size).toBe(1);
  });

  it('stacks lines tightly: baseline step ≈ 0.84–1.05 of the lower line size, no ink collision', () => {
    const grp = one('language:k model:k');
    const [a, b] = grp.words;
    expect(b!.line).toBe(1);
    const step = b!.y - a!.y;
    expect(step / b!.fontSizePx).toBeGreaterThan(0.84);
    expect(step / b!.fontSizePx).toBeLessThan(1.05);
  });
});

describe('line breaking', () => {
  it('picks the documentary splits for the reference examples', () => {
    expect(lines(one('a:m large:k language:n model:k'))).toBe('a large / language / model');
    expect(lines(one('maybe:n not:k'))).toBe('maybe not');
    expect(lines(one('until:m late:k'))).toBe('until late');
    expect(lines(one('maybe:n not:k until:m late:k'))).toBe('maybe not / until late');
    expect(lines(one('this:m arc:k to:m life:k'))).toBe('this arc / to life');
    expect(lines(one('this:m arc:k to:m life:k', { sc: LANDSCAPE, region: { ...BAND, y: 0.7, h: 0.2 } }))).toBe('this arc to life');
    // A comma after a short opener is a breath, not a clause end; the key word takes its own line.
    expect(lines(one('But:m just,:n you:m know,:k'))).toBe('But just, you / know,');
    // A real clause comma still wins the break.
    const clause = one('we:m tried:n everything,:k nothing:k worked.:n');
    const comma = clause.words.find((w) => w.text === 'everything,')!;
    expect(clause.words.find((w) => w.text === 'nothing')!.line).toBe(comma.line + 1);
  });

  it('never leaves a minor word alone and never ends a line on an article/preposition', () => {
    const specs = ['the:m whole:n point:k', 'and:m that’s:n why:k', 'It:m was:m incredible.:k', 'les:m laveuses:n professionnelles:k', 'deux:k fois:n par:m mois:n'];
    for (const s of specs) {
      const grp = one(s, { language: 'fr' });
      const perLine = new Map<number, LaidOutGroup['words']>();
      for (const w of grp.words) perLine.set(w.line, [...(perLine.get(w.line) ?? []), w]);
      if (perLine.size > 1) {
        for (const ws of perLine.values()) if (ws.length === 1) expect(ws[0]!.tier).not.toBe('minor');
      }
      for (const [li, ws] of perLine) {
        if (li === perLine.size - 1) continue;
        expect(['the', 'a', 'les', 'par', 'and']).not.toContain(ws[ws.length - 1]!.text.toLowerCase());
      }
    }
  });

  it('never splits a number from its digit group or unit', () => {
    const grp = one('11_500:k F:k par:m mois:n', { language: 'fr' });
    const num = grp.words.find((w) => w.text.startsWith('11'))!;
    const unit = grp.words.find((w) => w.text === 'F')!;
    expect(num.text).toBe('11\u202F500');
    expect(unit.line).toBe(num.line);
  });

  it('singleLine forces one line', () => {
    const grp = one('a:m large:k language:n model:k', { style: { singleLine: true } });
    expect(new Set(grp.words.map((w) => w.line))).toEqual(new Set([0]));
  });

  it('words of a line are left-to-right and never overlap', () => {
    const grp = one('maybe:n not:k until:m late:k');
    for (const line of [0, 1]) {
      const ws = grp.words.filter((w) => w.line === line);
      for (let i = 1; i < ws.length; i++) expect(ws[i]!.x).toBeGreaterThan(ws[i - 1]!.x + ws[i - 1]!.width);
    }
  });
});

describe('fit to region', () => {
  const inside = (grp: LaidOutGroup, sc: SceneAnalysis) => {
    const r = grp.region;
    const W = sc.video.width;
    const H = sc.video.height;
    expect(grp.bbox.x).toBeGreaterThanOrEqual(r.x * W - 0.5);
    expect(grp.bbox.y).toBeGreaterThanOrEqual(r.y * H - 0.5);
    expect(grp.bbox.x + grp.bbox.w).toBeLessThanOrEqual((r.x + r.w) * W + 0.5);
    expect(grp.bbox.y + grp.bbox.h).toBeLessThanOrEqual((r.y + r.h) * H + 0.5);
  };

  it('shrinks to fit a small region', () => {
    const small: Region = { x: 0.4, y: 0.4, w: 0.2, h: 0.06, align: 'center', vAlign: 'middle' };
    const grp = one('les:m laveuses:n professionnelles:k', { region: small, language: 'fr' });
    inside(grp, PORTRAIT);
    expect(grp.words.find((w) => w.tier === 'normal')!.fontSizePx).toBeLessThan(54);
  });

  it('a forced single line shrinks instead of overflowing', () => {
    const grp = one('a:m large:k language:n model:k until:m late:k', { style: { singleLine: true } });
    inside(grp, PORTRAIT);
  });

  it('never grows above the auto size in a huge region', () => {
    const huge: Region = { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' };
    const grp = one('maybe:n not:k', { region: huge });
    expect(grp.words[0]!.fontSizePx).toBeCloseTo(54, 1);
  });

  it('aligns the block with region.align / vAlign', () => {
    const left: Region = { x: 0.05, y: 0.1, w: 0.6, h: 0.3, align: 'left', vAlign: 'top' };
    const right: Region = { x: 0.35, y: 0.5, w: 0.6, h: 0.3, align: 'right', vAlign: 'bottom' };
    const a = one('maybe:n not:k until:m late:k', { region: left });
    expect(a.bbox.x).toBeCloseTo(0.05 * 1080, 1);
    expect(a.bbox.y).toBeCloseTo(0.1 * 1920, 1);
    for (const w of a.words.filter((x) => x.index === 0 || x.line !== a.words[x.index - 1]?.line)) expect(w.x).toBeCloseTo(a.bbox.x, 1);
    const b = one('maybe:n not:k until:m late:k', { region: right });
    expect(b.bbox.x + b.bbox.w).toBeCloseTo(0.95 * 1080, 1);
    expect(b.bbox.y + b.bbox.h).toBeCloseTo(0.8 * 1920, 1);
  });

  it('reuses the last region when there are fewer regions than groups', () => {
    const tl = layoutGroups([g('maybe:n not:k', 0), g('until:m late:k', 1)], [BAND], PORTRAIT, DEFAULT_STYLE, { language: 'en' });
    expect(tl.groups[1]!.region).toEqual(BAND);
    const none = layoutGroups([g('maybe:n not:k')], [], PORTRAIT, DEFAULT_STYLE);
    expect(none.groups[0]!.words.length).toBe(2);
  });
});

describe('colours', () => {
  it('key words take the accent, others the base colour', () => {
    const grp = one('maybe:n not:k');
    expect(grp.words[0]!.color).toBe('#FFFFFF');
    expect(grp.words[1]!.color).toBe('#F5C542');
  });

  it('accentKeyWords=false or no accent → base colour everywhere', () => {
    expect(one('maybe:n not:k', { style: { accentKeyWords: false } }).words[1]!.color).toBe('#FFFFFF');
    expect(one('maybe:n not:k', { sc: scene(1080, 1920, null) }).words[1]!.color).toBe('#FFFFFF');
  });

  it('colorOverride forces every word and is resolved on the timeline', () => {
    const tl = layoutGroups([g('maybe:n not:k')], [BAND], PORTRAIT, { ...DEFAULT_STYLE, colorOverride: '#00FF00' });
    expect(tl.groups[0]!.words.every((w) => w.color === '#00FF00')).toBe(true);
    expect(tl.baseColor).toBe('#00FF00');
    expect(tl.accentColor).toBeNull();
    const plain = layoutGroups([g('maybe:n not:k')], [BAND], PORTRAIT, DEFAULT_STYLE);
    expect(plain.version).toBe(1);
    expect(plain.video).toBe(PORTRAIT.video);
    expect(plain.accentColor).toBe('#F5C542');
  });
});

describe('text', () => {
  it('French spacing: narrow no-break space before ? ! : ;, no-break space inside « »', () => {
    const grp = one('Pourquoi:n pas?:k', { language: 'fr' });
    expect(grp.words[1]!.text).toBe('pas\u202F?');
    const quoted = one('«:m Ta:m laveuse:k »:k', { language: 'fr' });
    expect(quoted.words.map((w) => w.text)).toEqual(['«\u00A0Ta', 'laveuse\u202F»']);
    const bang = one('trop:n cher:k !:k', { language: 'fr' });
    expect(bang.words.map((w) => w.text)).toEqual(['trop', 'cher\u202F!']);
    expect(one('Attention:k 10:30:n', { language: 'fr' }).words[1]!.text).toBe('10:30');
  });

  it('English gets no French spacing; a stray "?" token is glued to its word', () => {
    const grp = one('really:k ?:m', { language: 'en' });
    expect(grp.words.map((w) => w.text)).toEqual(['really?']);
    expect(grp.words[0]!.endMs).toBe(550);
  });

  it('detects French when no language is given', () => {
    const tl = layoutGroups([g('c’est:m pas:n pour:m moi?:k')], [BAND], PORTRAIT, DEFAULT_STYLE);
    expect(tl.groups[0]!.words.at(-1)!.text).toBe('moi\u202F?');
  });

  it('typographic apostrophes and uppercase', () => {
    const grp = one("C'est:m vraiment:k", { language: 'fr', style: { uppercase: true } });
    expect(grp.words.map((w) => w.text)).toEqual(['C’EST', 'VRAIMENT']);
  });
});

describe('determinism', () => {
  it('same input → identical JSON', () => {
    const run = () => JSON.stringify(layoutGroups([g('a:m large:k language:n model:k'), g('maybe:n not:k', 1)], [BAND], PORTRAIT, DEFAULT_STYLE));
    expect(run()).toBe(run());
  });
});

// ───────────────────────────── v2 style fields (reference-reel looks) ─────────────────────────────

const REEL: Partial<StyleOptions> = { font1: 'Inter', font2: null, accentKeyWords: false, colorOverride: '#FFFFFF' };
const tscale = (n: [number, number], k: [number, number]): StyleOptions['typeScale'] => ({
  minor: { size: n[0], weight: n[1] },
  normal: { size: n[0], weight: n[1] },
  key: { size: k[0], weight: k[1] },
});
const SIDE: Region = { x: 0.65, y: 0.22, w: 0.31, h: 0.5, align: 'left', vAlign: 'middle' };
const CHEST: Region = { x: 0.06, y: 0.54, w: 0.88, h: 0.3, align: 'center', vAlign: 'middle' };
const word = (grp: LaidOutGroup, text: string) => grp.words.find((w) => w.text === text)!;

describe('v2 style fields', () => {
  it('baseSize is a literal fraction of frame width; typeScale sizes and weights are literal', () => {
    const grp = one('you:m never:n control:n anything.:k', {
      style: { ...REEL, baseSize: 0.05, typeScale: tscale([1, 600], [1.6, 800]) },
      region: { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' },
    });
    expect(word(grp, 'never').fontSizePx).toBeCloseTo(54, 1); // 0.05 × 1080, no width compensation
    expect(word(grp, 'never').fontWeight).toBe(600);
    expect(word(grp, 'anything.').fontSizePx).toBeCloseTo(86.4, 1);
    expect(word(grp, 'anything.').fontWeight).toBe(800);
  });

  it('style.scale still multiplies an explicit baseSize; omitted tiers keep the defaults', () => {
    const grp = one('a:m large:k language:n', {
      style: { ...REEL, baseSize: 0.04, scale: 1.5, typeScale: { key: { size: 2, weight: 900 } } },
      region: { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' },
    });
    expect(word(grp, 'language').fontSizePx).toBeCloseTo(64.8, 1);
    expect(word(grp, 'a').fontSizePx).toBeCloseTo(64.8 * 0.75, 1);
    expect(word(grp, 'large').fontSizePx).toBeCloseTo(129.6, 1);
  });

  it('keyUppercase upper-cases key words only, at the literal size', () => {
    const grp = one('so:m it:m looks:n like:m work:k to:m them,:n', {
      style: { ...REEL, baseSize: 0.086, typeScale: tscale([0.8, 700], [3, 900]), keyUppercase: true, keyOwnLine: true },
      region: CHEST,
    });
    expect(grp.words.map((w) => w.text)).toEqual(['so', 'it', 'looks', 'like', 'WORK', 'to', 'them,']);
    expect(lines(grp)).toBe('so it looks like / WORK / to them,');
  });

  it('keyOwnLine puts every key word alone on its line', () => {
    for (const spec of ['but:m to:m you:m it:m feels:n like:m play.:k', 'success:n or:m death.:k', 'the:m whole:n point:k of:m it:n']) {
      const grp = one(spec, { style: { ...REEL, keyOwnLine: true, typeScale: tscale([1, 400], [2.4, 700]) } });
      const key = grp.words.find((w) => w.tier === 'key')!;
      expect(grp.words.filter((w) => w.line === key.line)).toHaveLength(1);
    }
  });

  it('keyItalic=false keeps font2 upright; default is italic', () => {
    const style = { ...REEL, font2: 'Instrument Serif' };
    expect(word(one('you:m never:n control:n anything.:k', { style }), 'anything.').fontStyle).toBe('italic');
    const upright = word(one('you:m never:n control:n anything.:k', { style: { ...style, keyItalic: false } }), 'anything.');
    expect(upright.fontFamily).toBe('Instrument Serif');
    expect(upright.fontStyle).toBe('normal');
  });

  it('lineAlign: auto = left beside a face, centre in a centred region; unset follows the region', () => {
    const spec = 'humans:k telling:n AI:n to:m turn:n against:k';
    const left = one(spec, { sc: LANDSCAPE, region: SIDE, style: { ...REEL, lineAlign: 'auto' } });
    const xs = new Set(left.words.filter((w, i, a) => i === 0 || a[i - 1]!.line !== w.line).map((w) => w.x));
    expect(xs.size).toBe(1);
    expect([...xs][0]).toBeCloseTo(SIDE.x * 1920, 0); // left edge on the region's anchor side
    const centred = one('when:m did:m you:m know:n you:m were:m good?:k', { region: CHEST, style: { ...REEL, lineAlign: 'auto' } });
    const mids = centred.words
      .filter((w, i, a) => i === a.length - 1 || a[i + 1]!.line !== w.line)
      .map((last) => {
        const first = centred.words.find((w) => w.line === last.line)!;
        return (first.x + last.x + last.width) / 2;
      });
    for (const m of mids) expect(m).toBeCloseTo(mids[0]!, 0);
    const right = one(spec, { sc: LANDSCAPE, region: SIDE, style: { ...REEL, lineAlign: 'right' } });
    const ends = right.words.filter((w, i, a) => i === a.length - 1 || a[i + 1]!.line !== w.line).map((w) => w.x + w.width);
    for (const e of ends) expect(e).toBeCloseTo(ends[0]!, 0);
  });

  it("'underline' marks a key word only when it ends its sentence (reel: PLAY. yes, WORK no)", () => {
    const stack = { ...REEL, baseSize: 0.086, typeScale: tscale([0.8, 700], [3, 900]), keyUppercase: true, keyOwnLine: true, keyDecoration: 'underline' as const };
    const work = one('So:m it:m looks:n like:m work:k to:m them,:n', { region: CHEST, style: stack });
    for (const w of work.words) expect(w.decoration).toBe('none');
    expect(word(one('but:m to:m you:m it:m feels:n like:m play.:k', { region: CHEST, style: stack }), 'PLAY.').decoration).toBe('underline');
    // Group-final key without punctuation ends the sentence; with a trailing comma it does not.
    expect(word(one('so:m it:m looks:n like:m work:k', { style: stack }), 'WORK').decoration).toBe('underline');
    expect(word(one('so:m it:m looks:n like:m work,:k', { style: stack }), 'WORK,').decoration).toBe('none');
    expect(word(one('is:m it:m real?:k you:m ask:n', { style: stack }), 'REAL?').decoration).toBe('underline');
    for (const w of one('so:m it:m looks:n like:m work.:k', { style: stack }).words) expect(w.decoration).toBe(w.tier === 'key' ? 'underline' : 'none');
  });

  it("keyDecoration 'underline' / 'box' mark key words only; 'none' elsewhere", () => {
    const u = one('so:m it:m looks:n like:m work:k', { style: { ...REEL, keyDecoration: 'underline' } });
    for (const w of u.words) expect(w.decoration).toBe(w.tier === 'key' ? 'underline' : 'none');
    const b = one('you:m never:n control:n anything.:k', { style: { ...REEL, font2: 'Instrument Serif', keyDecoration: 'box' } });
    expect(word(b, 'anything.').decoration).toBe('box');
    expect(word(b, 'anything.').fontFamily).toBe('Instrument Serif');
  });

  it("'mixed': the key on the first line is heavy font1 + underline, other keys font2 italic", () => {
    const style = { ...REEL, font2: 'Instrument Serif', baseSize: 0.041, typeScale: tscale([1, 700], [1.9, 800]), keyDecoration: 'mixed' as const, lineAlign: 'auto' as const };
    const grp = one('humans:k telling:n AI:n to:m turn:n against:k', { sc: LANDSCAPE, region: SIDE, style });
    const humans = word(grp, 'humans');
    const against = word(grp, 'against');
    expect(humans.line).toBe(0);
    expect([humans.fontFamily, humans.fontWeight, humans.fontStyle, humans.decoration]).toEqual(['Inter', 800, 'normal', 'underline']);
    expect([against.fontFamily, against.fontStyle, against.decoration]).toEqual(['Instrument Serif', 'italic', 'none']);
    // The key's face depends on its line: a small opener above a hero key leaves it on line 1.
    const dys = one('Our:m dystopia:k is:m the:m result:n of:m', { sc: LANDSCAPE, region: SIDE, style });
    expect(lines(dys)).toBe('Our / dystopia / is the result of');
    expect([word(dys, 'dystopia').fontFamily, word(dys, 'dystopia').decoration]).toEqual(['Instrument Serif', 'none']);
  });

  it('reserves room under underlined words and around boxes (no collision with the next line)', () => {
    // A key ending its sentence, followed by another sentence: the underline must clear the next line.
    const grp = one('it:m feels:n like:m play.:k so:m we:m stay.:n', {
      style: { ...REEL, baseSize: 0.086, typeScale: tscale([0.8, 700], [3, 900]), keyUppercase: true, keyOwnLine: true, keyDecoration: 'underline' },
      region: CHEST,
    });
    const play = word(grp, 'PLAY.');
    expect(play.decoration).toBe('underline');
    const below = grp.words.find((w) => w.line === play.line + 1)!;
    const em = play.fontSizePx;
    const underlineBottom = play.y + underlineTop(play.descent, em) + DECORATION.underlineDepth * em;
    expect(below.y - below.ascent).toBeGreaterThan(underlineBottom);
    expect(grp.bbox.y + grp.bbox.h).toBeGreaterThanOrEqual(below.y + below.descent - 0.5);

    const boxed = one('you:m never:n control:n anything.:k', {
      style: { ...REEL, font2: 'Instrument Serif', baseSize: 0.064, typeScale: tscale([1, 600], [1.6, 400]), keyDecoration: 'box' },
      region: CHEST,
    });
    const key = word(boxed, 'anything.');
    const above = boxed.words.filter((w) => w.line === key.line - 1)[0]!;
    const pad = DECORATION.boxPadY * key.fontSizePx;
    expect(key.y - key.ascent - pad).toBeGreaterThan(above.y);
    // The box's horizontal padding stays inside the block.
    expect(key.x - DECORATION.boxPadX * key.fontSizePx).toBeGreaterThanOrEqual(boxed.bbox.x - 0.5);
    expect(key.x + key.width + DECORATION.boxPadX * key.fontSizePx).toBeLessThanOrEqual(boxed.bbox.x + boxed.bbox.w + 0.5);
  });

  it('tightens big heavy sans words by 1–2 % (letterSpacingPx, included in width); small text untouched', () => {
    const grp = one('so:m it:m looks:n like:m work:k', {
      style: { ...REEL, baseSize: 0.086, typeScale: tscale([0.8, 700], [3, 900]), keyOwnLine: true },
      region: CHEST,
    });
    const work = word(grp, 'work');
    expect(work.letterSpacingPx).toBeCloseTo(-0.02 * work.fontSizePx, 1);
    expect(word(grp, 'looks').letterSpacingPx).toBeUndefined();
    const plain = one('so:m it:m looks:n like:m work:k', {
      style: { ...REEL, baseSize: 0.086, typeScale: { ...tscale([0.8, 700], [3, 900]), key: { size: 3, weight: 400 } }, keyOwnLine: true },
      region: CHEST,
    });
    expect(word(plain, 'work').letterSpacingPx).toBeUndefined();
  });

  it('breaks the reel phrases like the reel', () => {
    const glow = { ...REEL, font2: 'Instrument Serif', baseSize: 0.064, typeScale: tscale([1, 600], [1.6, 400]), keyDecoration: 'box' as const };
    expect(lines(one('You:m never:n control:n anything.:k', { region: CHEST, style: glow }))).toBe('You never / control / anything.');
    const stack = { ...REEL, baseSize: 0.086, typeScale: tscale([0.8, 700], [3, 900]), keyUppercase: true, keyOwnLine: true, keyDecoration: 'underline' as const };
    expect(lines(one('but:m to:m you:m it:m feels:n like:m play.:k', { region: CHEST, style: stack }))).toBe('but to you / it feels like / PLAY.');
    const float = { ...REEL, baseSize: 0.036, typeScale: tscale([1, 400], [2.6, 700]), keyOwnLine: true, lineAlign: 'auto' as const };
    expect(lines(one('Success:n or:m death.:k', { sc: LANDSCAPE, region: SIDE, style: float }))).toBe('Success or / death.');
    expect(lines(one('There’s:n no:m option.:n', { sc: LANDSCAPE, region: SIDE, style: float }))).toBe('There’s no option.');
    const floatP = { ...float, baseSize: 0.066 };
    expect(lines(one('There’s:n no:m option.:n', { region: CHEST, style: floatP }))).toBe('There’s no option.');
    const headline = { ...REEL, font2: 'Instrument Serif', baseSize: 0.041, typeScale: tscale([1, 700], [1.9, 800]), keyDecoration: 'mixed' as const, lineAlign: 'auto' as const };
    expect(lines(one('humans:k telling:n AI:n to:m turn:n against:k', { sc: LANDSCAPE, region: SIDE, style: headline }))).toBe('humans / telling AI / to turn / against');
  });

  it('editorial spacing: same-size lines at ≈ 1.0–1.1 of their size, ≈ 0.27 em of air next to big words', () => {
    const minimal = { ...REEL, baseSize: 0.062, typeScale: tscale([1, 400], [1, 700]) };
    const grp = one('When:m did:m you:m know:n you:m were:m good?:k', { region: CHEST, style: minimal });
    const [l0, l1] = [grp.words.find((w) => w.line === 0)!, grp.words.find((w) => w.line === 1)!];
    const step = (l1.y - l0.y) / l1.fontSizePx;
    expect(step).toBeGreaterThan(1.0);
    expect(step).toBeLessThan(1.1);
    // The documentary default stays tight.
    const doc = one('language:k model:k');
    expect((doc.words[1]!.y - doc.words[0]!.y) / doc.words[1]!.fontSizePx).toBeLessThan(1.05);
  });

  it('portrait headline: a small opener never shares the baseline of a display-size key', () => {
    const headline = { ...REEL, font2: 'Instrument Serif', baseSize: 0.075, typeScale: tscale([1, 700], [1.9, 800]), keyDecoration: 'mixed' as const, lineAlign: 'auto' as const };
    expect(lines(one('Our:m dystopia:k is:m the:m result:n of:m', { region: CHEST, style: headline }))).toBe('Our / dystopia / is the result of');
  });

  it('a display-size key word gets its own line even without keyOwnLine (every reel look does)', () => {
    const glow = { ...REEL, font2: 'Instrument Serif', baseSize: 0.064, typeScale: tscale([1, 600], [1.6, 400]), keyDecoration: 'box' as const };
    const grp = one('You:m never:n control:n anything.:k', { region: CHEST, style: glow });
    const key = word(grp, 'anything.');
    expect(grp.words.filter((w) => w.line === key.line)).toHaveLength(1);
  });

  it('sets Timeline.language from the option, or "fr" when detected', () => {
    expect(layoutGroups([g('maybe:n not:k')], [BAND], PORTRAIT, DEFAULT_STYLE, { language: 'en' }).language).toBe('en');
    expect(layoutGroups([g('c’est:n pas:m cher:k !:n')], [BAND], PORTRAIT, DEFAULT_STYLE).language).toBe('fr');
  });
});

describe('v2: lineHeight and underline descenders', () => {
  it('style.lineHeight sets the same-size baseline step; unset keeps the inferred profile', () => {
    const glow = { ...REEL, font2: 'Instrument Serif', baseSize: 0.064, typeScale: tscale([1, 600], [1.6, 400]), keyDecoration: 'box' as const };
    for (const lh of [1.13, 1.02]) {
      const grp = one('You:m never:n control:n anything.:k', { region: CHEST, style: { ...glow, lineHeight: lh } });
      const a = word(grp, 'You');
      const b = word(grp, 'control');
      expect(b.line).toBe(a.line + 1);
      expect((b.y - a.y) / a.fontSizePx).toBeCloseTo(lh, 2);
    }
    const inferred = one('You:m never:n control:n anything.:k', { region: CHEST, style: glow });
    expect((word(inferred, 'control').y - word(inferred, 'You').y) / word(inferred, 'You').fontSizePx).toBeCloseTo(1.04, 2);
    // Different sizes still never collide: the box line keeps its ink clearance.
    const tight = one('You:m never:n control:n anything.:k', { region: CHEST, style: { ...glow, lineHeight: 0.8 } });
    const key = word(tight, 'anything.');
    const above = word(tight, 'control');
    expect(key.y - key.ascent - DECORATION.boxPadY * key.fontSizePx).toBeGreaterThan(above.y);
  });

  it('an underlined word reports its real ink descent; the stroke clears y/p tails', () => {
    const headline = { ...REEL, font2: 'Instrument Serif', baseSize: 0.075, typeScale: tscale([1, 700], [1.9, 800]), keyDecoration: 'mixed' as const };
    const grp = one('dystopia:k is:m the:m result:n of:m', { region: CHEST, style: headline });
    const d = word(grp, 'dystopia');
    expect(d.decoration).toBe('underline');
    // Inter's y/p tails reach ≈ 0.2 em; the stroke starts below them.
    expect(d.descent / d.fontSizePx).toBeGreaterThan(0.15);
    expect(underlineTop(d.descent, d.fontSizePx)).toBeGreaterThanOrEqual(d.descent + DECORATION.underlineInkGap * d.fontSizePx - 0.01);
    const next = grp.words.find((w) => w.line === d.line + 1)!;
    expect(next.y - next.ascent).toBeGreaterThan(d.y + underlineTop(d.descent, d.fontSizePx) + DECORATION.underlineDepth * d.fontSizePx);
    // A word without descenders keeps the stroke close: max(0.12 em, 0 + gap).
    const h = word(one('humans:k telling:n AI:n', { region: CHEST, style: headline }), 'humans');
    expect(h.descent).toBeLessThan(0.02 * h.fontSizePx);
    expect(underlineTop(h.descent, h.fontSizePx) / h.fontSizePx).toBeCloseTo(DECORATION.underlineDrop, 2);
  });
});

// A block beside a face in 16:9 (≈ 656 × 656 px at 1920 × 1080), as vision anchors it.
const BESIDE: Region = { x: 0.05, y: 0.146, w: 0.3417, h: 0.6075, align: 'right', vAlign: 'middle' };
const FLOAT_LOOK = { ...REEL, baseSize: 0.036, typeScale: tscale([1, 400], [3, 800]), keyOwnLine: true, lineAlign: 'auto' as const };

/** Non-key words alone on their line, narrower than half the block's widest other line. */
function strandedWords(grp: LaidOutGroup): string[] {
  const byLine = new Map<number, typeof grp.words>();
  for (const w of grp.words) byLine.set(w.line, [...(byLine.get(w.line) ?? []), w]);
  const width = (ws: typeof grp.words) => Math.max(...ws.map((w) => w.x + w.width)) - Math.min(...ws.map((w) => w.x));
  const out: string[] = [];
  for (const [li, ws] of byLine) {
    if (ws.length !== 1 || ws[0]!.tier === 'key') continue;
    const others = [...byLine].filter(([o, os]) => o !== li && !(os.length === 1 && os[0]!.tier === 'key'));
    const widest = Math.max(0, ...others.map(([, os]) => width(os)));
    if (width(ws) < 0.5 * widest) out.push(ws[0]!.text);
  }
  return out;
}

describe('v3: no stranded words beside a face (demo review, 16:9)', () => {
  it('a short display key does not squeeze the other lines into a one-word column', () => {
    // Was "you could / mostly / try / IT.": the hero cap (0.7 × a short key line) forced one-word lines.
    const grp = one('you:m could:m mostly:n try:n IT.:k', { sc: LANDSCAPE, region: BESIDE, style: FLOAT_LOOK });
    expect(lines(grp)).toBe('you could / mostly try / IT.');
    expect(strandedWords(grp)).toEqual([]);
  });

  it('a short normal word is not left alone between longer lines (glow)', () => {
    const glow = { ...REEL, font2: 'Instrument Serif', baseSize: 0.034, typeScale: tscale([1, 600], [1.9, 400]) };
    const grp = one('So:m we’ll:m see:n very:m big:n moves.:k', { sc: LANDSCAPE, region: BESIDE, style: glow });
    expect(strandedWords(grp)).toEqual([]);
    expect(grp.words.filter((w) => w.line === word(grp, 'see').line).length).toBeGreaterThan(1);
  });

  it('a 2 % shrink beats a lone word; a 5 % shrink does not compete with full-size splits', () => {
    const minimal = { ...DEFAULT_STYLE, ...REEL, baseSize: 0.033, typeScale: tscale([1, 400], [1.25, 700]) };
    const spec = 'making:m something:n better:n than:m before,:k';
    const want = 'making something / better than before,';
    const input = (w: number): GroupLayoutInput => ({
      group: g(spec),
      region: { ...BESIDE, w, h: 0.9 },
      video: LANDSCAPE.video,
      style: minimal,
      baseColor: '#FFFFFF',
      accentColor: null,
      french: false,
      locale: 'en',
    });
    // Size the region so that split needs exactly a 2 % / 5 % shrink (width-limited).
    const fit0 = rankSplits(input(0.5)).find((r) => r.lines.join(' / ') === want)!.fit;
    const at = (shrink: number) => one(spec, { sc: LANDSCAPE, region: { ...BESIDE, w: (0.5 * (1 - shrink)) / fit0, h: 0.9 }, style: minimal });
    expect(lines(at(0.02))).toBe(want);
    expect(lines(at(0.05))).not.toBe(want);
    expect(LINE_BREAK_COST.shrinkTolerance).toBeLessThan(0.05);
  });
});

describe('v3: readable lead-in words when a display key must shrink', () => {
  const stack = { ...REEL, baseSize: 0.045, typeScale: tscale([0.8, 700], [3.4, 900]), keyOwnLine: true, keyUppercase: true };

  it('the key shrinks first: the lead-in keeps ≥ 0.035 × the short side, the key stays ≥ 1.3 × it', () => {
    const grp = one('for:m extraordinary.:k', { sc: LANDSCAPE, region: BESIDE, style: { ...stack, depth: 'auto' } });
    const lead = word(grp, 'for');
    const key = word(grp, 'EXTRAORDINARY.');
    expect(lead.fontSizePx).toBeGreaterThanOrEqual(READABLE.minShare * 1080 - 0.1);
    expect(key.fontSizePx).toBeGreaterThanOrEqual(READABLE.keyOverSmall * lead.fontSizePx);
    expect(key.fontSizePx / lead.fontSizePx).toBeLessThan(3.4 / 0.8); // not a uniform shrink
    // Shrunk below 1.6 × the lead-in's tier, it is still the display key: depth judges the style.
    expect((key.fontSizePx / lead.fontSizePx) * 0.8).toBeLessThan(1.6);
    expect(key.depth).toBe('behind');
    // Still inside the region.
    expect(grp.bbox.w).toBeLessThanOrEqual(BESIDE.w * 1920 + 0.5);
    expect(grp.bbox.x).toBeGreaterThanOrEqual(BESIDE.x * 1920 - 0.5);
  });

  it('never grows a word past its unshrunk size, and leaves blocks that fit alone', () => {
    const roomy = one('for:m it.:k', { sc: LANDSCAPE, region: BESIDE, style: stack });
    const base = 0.045 * 1920;
    expect(word(roomy, 'for').fontSizePx).toBeCloseTo(0.8 * base, 0);
    const tiny = one('for:m extraordinary.:k', { sc: LANDSCAPE, region: BESIDE, style: { ...stack, baseSize: 0.012 } });
    expect(word(tiny, 'for').fontSizePx).toBeLessThanOrEqual(0.8 * 0.012 * 1920 + 0.01);
  });

  // 9:16 demo review (NOTE.md D): stack lead-ins at 0.035 × 1080 (38 px) read like 8 pt on a phone.
  // Regions as vision places them inside the TikTok/Reels/Shorts box (x 120–888).
  const portraitStack = { ...REEL, baseSize: 0.086, typeScale: tscale([0.8, 700], [3.0, 900]), keyOwnLine: true, keyUppercase: true, lineAlign: 'center' as const };
  const ROOMY: Region = { x: 0.111, y: 0.45, w: 0.711, h: 0.2, align: 'center', vAlign: 'middle' };
  const STRIP: Region = { x: 0.111, y: 0.576, w: 0.711, h: 0.074, align: 'center', vAlign: 'middle' };

  it('portrait: lead-ins keep ≥ 0.045 × the frame width, the key stays ≥ 2× them', () => {
    for (const spec of ['for:m blue-collar.:k', 'that’s:m an:m ultra-different:n world.:k']) {
      const grp = one(spec, { sc: PORTRAIT, region: ROOMY, style: portraitStack });
      const leads = grp.words.filter((w) => w.tier !== 'key');
      const key = grp.words.find((w) => w.tier === 'key')!;
      for (const w of leads) expect(w.fontSizePx).toBeGreaterThanOrEqual(READABLE.portrait.minShare * 1080 - 0.1);
      expect(key.fontSizePx).toBeGreaterThanOrEqual(READABLE.portrait.keyOverSmall * Math.max(...leads.map((w) => w.fontSizePx)) - 0.1);
      expect(grp.bbox.x + grp.bbox.w).toBeLessThanOrEqual((ROOMY.x + ROOMY.w) * 1080 + 0.5);
    }
  });

  it('portrait, thin region: never below the base floor; the key keeps 2× when that floor allows', () => {
    const fits = one('you:m should:m mostly:n use:m ai.:k', { sc: PORTRAIT, region: STRIP, style: portraitStack });
    const lead = word(fits, 'you').fontSizePx;
    expect(lead).toBeGreaterThanOrEqual(READABLE.minShare * 1080 - 0.1);
    expect(word(fits, 'AI.').fontSizePx).toBeGreaterThanOrEqual(2 * lead - 0.1);
    // Three lines in 142 px: a 2× key would push lead-ins under 38 px, so the base rule holds.
    const tight = one('amongst:m business:k people:n that:m', { sc: PORTRAIT, region: STRIP, style: portraitStack });
    expect(word(tight, 'amongst').fontSizePx).toBeGreaterThanOrEqual(READABLE.minShare * 1080 - 0.1);
    expect(tight.bbox.h).toBeLessThanOrEqual(STRIP.h * 1920 + 0.5);
  });
});


it('uses the empty area in a wide shot for larger typography without exceeding its bounds', () => {
  const cue = g('meaning:k matters:n');
  const region: Region = { x: 0.05, y: 0.08, w: 0.55, h: 0.70, align: 'left', vAlign: 'middle' };
  const normal = layoutGroups([cue], [region], LANDSCAPE, DEFAULT_STYLE).groups[0]!;
  const expanded = layoutGroups([cue], [region], LANDSCAPE, DEFAULT_STYLE, { adaptiveScale: true }).groups[0]!;
  expect(expanded.words[0]!.fontSizePx).toBeGreaterThan(normal.words[0]!.fontSizePx * 1.15);
  expect(expanded.bbox.x + expanded.bbox.w).toBeLessThanOrEqual((region.x + region.w) * 1920 + 1);
  expect(expanded.bbox.y + expanded.bbox.h).toBeLessThanOrEqual((region.y + region.h) * 1080 + 1);
});

it('does not request an automatic depth matte for a word with no speaker', () => {
  const style: StyleOptions = { ...DEFAULT_STYLE, depth: 'auto', typeScale: { key: { size: 2, weight: 800 } } };
  const timeline = layoutGroups([g('meaning:k matters:n')], [BAND], LANDSCAPE, style, { selectiveDepth: true });
  expect(timeline.groups[0]!.words.some((w) => w.depth === 'behind')).toBe(false);
});


it('uses a fade only where cinematic tracking would hide the whole caption', () => {
  const sc = scene(1280, 720);
  const slot: Region = { x: .2, y: .1, w: .6, h: .4, align: 'center', vAlign: 'middle' };
  const faces = [{ x: 0, y: 0, w: .24, h: 1 }, { x: .76, y: 0, w: .24, h: 1 }];
  const look = { animation: 'cinematic' as const, scale: 1.2 };
  const groups = [g('conservation:k'), g('conservation:k', 1)];
  const result = layoutGroups(groups, [slot, slot], sc, DEFAULT_STYLE, {
    protectedFaces: [faces, []], groupStyles: [look, look],
  });
  const first = result.groups[0]!;
  expect(first.style?.animation).toBe('fade');
  expect(first.words.map(w => w.text)).toEqual(['conservation']);
  expect(first.bbox.x).toBeGreaterThan(sc.video.width * .24);
  expect(first.bbox.x + first.bbox.w).toBeLessThan(sc.video.width * .76);
  expect(result.groups[1]!.style?.animation).toBe('cinematic');
  expect(look.animation).toBe('cinematic');
});

it('omits a visual slice when every possible glyph would cover a protected face', () => {
  const timeline = layoutGroups([g('meaning:k')], [BAND], LANDSCAPE, DEFAULT_STYLE, {
    protectedFaces: [[{ x: 0, y: 0, w: 1, h: 1 }]],
  });
  expect(timeline.groups[0]!.words).toEqual([]);
});


describe('portrait chest fallback typography', () => {
  const stack: StyleOptions = { ...DEFAULT_STYLE, font1: 'Inter', depth: 'auto', baseSize: 0.086,
    typeScale: { minor: { size: 0.8, weight: 700 }, normal: { size: 0.8, weight: 700 }, key: { size: 3, weight: 900 } },
    keyOwnLine: true, keyUppercase: true, animation: 'slam' };
  const cue = g('the:m butterfly:k would:m have:n the:m strength:n');
  const body: Region = { x: 0.123, y: 0.64, w: 0.687, h: 0.168, align: 'center', vAlign: 'top' };

  it('keeps speech visible and comfortably sized on the chest when the strict region is too narrow', () => {
    const strict: Region = { x: 0.111, y: 0.41, w: 0.10, h: 0.24, align: 'center', vAlign: 'middle' };
    const face = { x: 0.22, y: 0.14, w: 0.60, h: 0.46 };
    const result = layoutGroups([cue], [strict], PORTRAIT, stack, { bodyRegions: [body], protectedFaces: [[face]] }).groups[0]!;
    expect(result.placement).toBe('body');
    expect(result.words).toHaveLength(cue.words.length);
    expect(Math.min(...result.words.map((w) => w.fontSizePx))).toBeGreaterThanOrEqual(0.045 * 1080 * 0.95);
    expect(result.bbox.y).toBeGreaterThan((face.y + face.h) * 1920);
    expect(result.bbox.y + result.bbox.h).toBeLessThanOrEqual((body.y + body.h) * 1920 + 1);
    expect(result.words.every((w) => w.depth !== 'behind')).toBe(true);
  });

  it('keeps a roomy primary region instead of moving captions into the chest band', () => {
    const strict: Region = { x: 0.111, y: 0.15, w: 0.711, h: 0.35, align: 'center', vAlign: 'middle' };
    const result = layoutGroups([g('the:m butterfly:k')], [strict], PORTRAIT, stack, { bodyRegions: [body] }).groups[0]!;
    expect(result.placement).toBeUndefined();
    expect(result.region).toEqual(strict);
  });
});


it('keeps the animated stack ink inside the explicit portrait social area', () => {
  const region: Region = { x: 0.111, y: 0.15, w: 0.711, h: 0.50, align: 'center', vAlign: 'middle' };
  const style: StyleOptions = { ...DEFAULT_STYLE, animation: 'slam', baseSize: 0.086, safeArea: SOCIAL_SAFE_AREA,
    typeScale: { minor: { size: 0.8, weight: 700 }, normal: { size: 0.8, weight: 700 }, key: { size: 3, weight: 900 } },
    keyOwnLine: true, keyUppercase: true, keyDecoration: 'underline' };
  const timeline = layoutGroups([g('for:m meaning:k')], [region], PORTRAIT, style, { bodyRegions: [undefined] });
  expect(timeline.groups[0]!.words).toHaveLength(2);
  const canvas = createCanvas(360, 640);
  const ctx = canvas.getContext('2d');
  for (let t = 0; t < 2000; t += 1000 / 30) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, 360, 640);
    ctx.setTransform(1 / 3, 0, 0, 1 / 3, 0, 0);
    drawFrame(ctx, timeline, t, { createLayer: (w, h) => createCanvas(w, h) });
    const rgba = ctx.getImageData(0, 0, 360, 640).data;
    let outside = 0;
    for (let y = 0; y < 640; y++) for (let x = 0; x < 360; x++) {
      if (x >= Math.floor(360 * SOCIAL_SAFE_AREA.left) && x < Math.ceil(360 * (1 - SOCIAL_SAFE_AREA.right)) &&
        y >= Math.floor(640 * SOCIAL_SAFE_AREA.top) && y < Math.ceil(640 * (1 - SOCIAL_SAFE_AREA.bottom))) continue;
      if (rgba[(y * 360 + x) * 4 + 3]! >= 128) outside++;
    }
    expect(outside).toBeLessThan(2);
  }
});

describe('style.minText (smallest ordinary word, share of the short side)', () => {
  it('lifts small ordinary words to the floor, key keeps its ratio; unset changes nothing', () => {
    const spec = 'a:m large:k language:n model:n';
    const plain = one(spec, { sc: LANDSCAPE });
    const floored = one(spec, { sc: LANDSCAPE, style: { minText: 0.06 } });
    const small = (gr: LaidOutGroup) => Math.min(...gr.words.filter((w) => w.tier !== 'key').map((w) => w.fontSizePx));
    const keyOf = (gr: LaidOutGroup) => gr.words.find((w) => w.tier === 'key')!.fontSizePx;
    expect(small(plain)).toBeLessThan(0.06 * 1080);
    expect(small(floored)).toBeGreaterThanOrEqual(0.06 * 1080 - 0.5);
    expect(keyOf(floored) / small(floored)).toBeCloseTo(keyOf(plain) / small(plain), 1);
    // Already above the floor: identical.
    const big = one(spec, { sc: LANDSCAPE, style: { minText: 0.01 } });
    expect(big.words.map((w) => w.fontSizePx)).toEqual(plain.words.map((w) => w.fontSizePx));
  });
});

describe('lockup look (style.lockup)', () => {
  const cascade: Partial<StyleOptions> = { lockup: 'cascade', font1: 'Inter', font2: 'Besley', accentKeyWords: true };
  const side: Region = { x: 0.05, y: 0.2, w: 0.4, h: 0.6, align: 'left', vAlign: 'middle' };

  it('composes the caption as a block: glue words small in the second face, the key word biggest and in the accent', () => {
    const lg = one('even:n rivers:n like:m bridges.:k', { sc: LANDSCAPE, style: cascade, region: side });
    const of = (t: string) => lg.words.find((w) => w.text === t)!;
    expect(lg.words.map((w) => w.text)).toEqual(['even', 'rivers', 'like', 'bridges']); // the stop is dropped
    expect(of('like').fontFamily).toBe('Besley');
    expect(of('bridges').fontFamily).toBe('Inter');
    expect(of('bridges').color).toBe('#F5C542');
    expect(of('even').color).toBe('#FFFFFF');
    expect(of('even').fontSizePx / of('like').fontSizePx).toBeGreaterThan(2);
    for (const w of lg.words) {
      expect(w.x).toBeGreaterThanOrEqual(side.x * 1920 - 1);
      expect(w.x + w.width).toBeLessThanOrEqual((side.x + side.w) * 1920 + 1);
    }
  });

  it('marks the big heavy words as allowed behind the speaker, and only when depth is on', () => {
    const on = one('even:n rivers:n like:m bridges.:k', { sc: LANDSCAPE, style: { ...cascade, depth: 'always' }, region: side });
    expect(on.words.every((w) => w.depth === 'behind')).toBe(true);
    const off = one('even:n rivers:n like:m bridges.:k', { sc: LANDSCAPE, style: { ...cascade, depth: 'off' }, region: side });
    expect(off.words.some((w) => w.depth === 'behind')).toBe(false);
  });

  it('composes the same phrase the same way, and differently for another seed', () => {
    const shape = (seed: number) => JSON.stringify(one('we:m planted:n a:m garden:n that:m feeds:n families:k', { sc: LANDSCAPE, style: { ...cascade, seed }, region: side }).words.map((w) => [w.x, w.y, w.fontSizePx]));
    expect(shape(0)).toBe(shape(0));
    expect(new Set([0, 1, 2, 3, 4, 5].map(shape)).size).toBeGreaterThan(2);
  });
});
