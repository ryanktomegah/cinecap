// Read across caption boundaries. A phrase can change look halfway through a list.
import type { LaidOutGroup } from '../core/types.js';
import { coreOf, endsSentence, hasDigit } from '../speech/text.js';
import { wordAppearMs } from './animate.js';
import type { SfxCue } from './sfx.js';
import type { SourceLevels } from './sound-director.js';

export function relativeLevel(levels: SourceLevels, center: number): number {
  // The first three windows are unfilled, even on loud material.
  const loudness = levels.momentary[Math.max(3, Math.floor(center / 100) + 1)];
  return loudness == null ? 0 : loudness + levels.voiceDb + 16;
}

function tokens(groups: LaidOutGroup[], levels: SourceLevels) {
  return groups.flatMap((g) => g.words.map((w) => ({
    text: coreOf(w.text), stop: endsSentence(w.text), key: w.tier === 'key',
    question: g.treatment === 'question' || w.text.includes('?'),
    start: w.startMs, end: w.endMs, at: Math.max(0, Math.round(wordAppearMs(w, g))),
    level: relativeLevel(levels, (w.startMs + w.endMs) / 2),
  })));
}
type Token = ReturnType<typeof tokens>[number];

function marker(text: string) {
  if (/^(every|each|any|chaque|tout|toute)$/.test(text)) return 'each';
  if (/^(first|second|third|fourth|premier|deuxième|troisième|quatrième)$/.test(text)) return 'ordinal';
  return '';
}

// Three spaced parallel clauses, never a stutter. Stop the run at a breath,
// including when the last item is shorter than the two before it.
function listAt(words: Token[], i: number) {
  const first = words[i]!;
  const tag = marker(first.text);
  if (!tag) return;
  const items = [first];
  for (let j = i + 1; j < words.length; j++) {
    const w = words[j]!, prev = words[j - 1]!;
    const elapsed = w.start - items.at(-1)!.start;
    if (elapsed > 3300 || w.start - prev.end > 900) break;
    if (marker(w.text) !== tag) continue;
    if (elapsed < 650 || w.level < -9 || marker(prev.text) === tag) break;
    items.push(w);
    if (items.length < 3) continue;
    const limit = w.start + Math.min(1900, elapsed);
    let end = w.end;
    for (const next of words.slice(j + 1, j + 12)) {
      if (next.start - end > 300 || next.start >= limit) break;
      end = Math.min(limit, next.end);
      if (next.stop || end >= limit) break;
    }
    return { items, end };
  }
}

type Layer = [choices: string[], db: number, delay?: number, pan?: number];
const texture = /^(text|type|typeline|shutter)(\.|$)/;

/** Place intentional overlapping layers first. Only spend space on sounds this kit has.
 * dB offsets are relative to the mixer's normalized 50 ms peak, not to full scale. */
export function planFoley(
  groups: LaidOutGroup[], names: Set<string>, levels: SourceLevels, allowText: boolean, take: number,
): SfxCue[] {
  const words = tokens(groups, levels);
  const cues: SfxCue[] = [];
  const recent = new Map<string, number>();
  let freeAt = 0;
  const uses = new Map<string, number>();
  const choose = (choices: string[], reason: string) => {
    const available = choices.filter((k) => names.has(k) && (allowText || !texture.test(k)));
    return available.length ? available[(take + (uses.get(reason) ?? 0)) % available.length] : undefined;
  };
  function place(w: Token, reason: string, gap: number, ...layers: Layer[]) {
    if (w.at < freeAt || w.at - (recent.get(reason) ?? -Infinity) < gap) return;
    const used = new Set<string>();
    for (const [choices, db, delay = 0, pan = 0] of layers) {
      const kind = choose(choices, reason);
      if (!kind || used.has(kind)) continue;
      used.add(kind);
      const gain = 10 ** ((db + Math.min(0, w.level * 0.4)) / 20);
      cues.push({ atMs: w.at + delay, kind, gain, reason, ...(pan ? { pan } : {}) });
    }
    if (used.size) {
      freeAt = w.at + 850;
      recent.set(reason, w.at);
      uses.set(reason, (uses.get(reason) ?? 0) + 1);
    }
  }

  const closing = words.at(-1);
  if (!closing) return cues;
  for (const [i, w] of words.entries()) {
    if (w.level < -9 || w.at < freeAt) continue;
    const prev = words[i - 1], next = words[i + 1];
    const pause = next ? next.start - w.end : 0;
    const pair = next && !w.stop && next.start - w.end < 400 ? w.text + ' ' + next.text : '';
    // Avoid a dramatic hit on explicit reassurances such as “no danger”.
    const negated = prev && !prev.stop && w.start - prev.end < 500
      && /^(no|not|without|aucun|aucune|sans|pas)$/.test(prev.text);
    const list = allowText && w.at - (recent.get('list') ?? -Infinity) > 12000 && listAt(words, i);
    if (list && (names.has('shutter') || names.has('text'))) {
      const snap = names.has('shutter') ? 'shutter' : 'text';
      const { items, end } = list;
      for (const [j, item] of items.entries()) {
        place(item, 'list', 0, [[snap], -6, 0, j % 2 ? 0.25 : -0.25]);
        freeAt = item.at + 500;
      }
      const last = items.at(-1)!;
      const span = end - last.at;
      if (snap === 'shutter' && span >= 850) {
        // Accelerate into the end of the third clause. Leave a gap for the release.
        const count = Math.min(7, Math.floor(span / 210));
        for (let j = 1; j <= count; j++) {
          const u = j / count;
          cues.push({ atMs: last.at + Math.round((span - 105) * u * (1.6 - 0.6 * u)),
            kind: snap, reason: 'list build', gain: 0.29 - u * 0.09, pan: u * 0.5 - 0.25, durMs: 145 });
        }
        place({ ...last, at: end }, 'list release', 0,
          [['texture.rotor', 'texture.flutter'], -11], [['shutter.stop', 'hit.clasp'], -9]);
      }
      freeAt = end + 450;
      continue;
    }

    if (closing.question && closing.end - w.start <= 6500) {
      if (/^(why|how|what|when|where|who|pourquoi|comment|quand|où|qui)$/.test(w.text)
        && closing.end - w.start > 1300) {
        place(w, 'question turn', 5200, [['whoosh.reverse', 'whoosh.soft', 'suspend'], -12]);
      } else if (w.key && w.question && closing.end - w.start <= 950) {
        place(w, 'question landing', 3500, [['hit.ring', 'suspend', 'hit'], -6], [['hit.tail'], -10, 60]);
      }
      if (w.at < freeAt) continue;
    }

    if (/^(lock|lock-in|locked|unlock|click|snap|verrou|verrouiller|déclic)$/.test(w.text)) {
      const echo = w.at - (recent.get('mechanism') ?? -Infinity) < 6000;
      if (echo) place(w, 'echo', 4000, [['text.lock', 'text'], -7], [['hit.clasp'], -10, 60]);
      else place(w, 'mechanism', 5500, [['suspend.pull'], -12], [['text.lock', 'text'], -6, 25],
        [['hit.press', 'hit.snap', 'hit'], -4, 65], [['hit.tail'], -10, 105]);
    } else if (/^(abyss|danger|disaster|collapse|crisis|nightmare|extinction|panic|catastrophe|abîme|effondrement|crise)$/.test(w.text)
      || /^(black hole|trou noir|fall apart|break down)$/.test(pair)) {
      if (!negated) place(w, 'danger', 4500, [['texture.rise', 'lift'], -9], [['suspend.pull'], -13],
        [['hit', 'hit.press'], -4, 35], [['hit.boom', 'whoosh.deep'], -9, 130]);
    } else if (/^(risk|fear|worried|worrisome|afraid|uncertain|lost|struggle|peur|risque|inquiet|perdu)$/.test(w.text)) {
      if (!negated) place(w, 'uncertainty', 5200, [['texture.drift', 'suspend'], -10], [['whoosh.deep', 'whoosh.soft'], -11, 50]);
    } else if (/^[$€£]|^(money|cash|spend|cost|price|dollars?|euros?|argent|prix|dépenser)$/.test(w.text)) {
      place(w, 'money', 4200, [['cash', 'count'], -10, 0, -0.18]);
    } else if (hasDigit(w.text) || /^(ten|hundred|thousand|million|billion|dix|cent|mille|milliard)s?$/.test(w.text)) {
      // Don't double a numeric opening, or turn a phone number into a roll.
      if (prev && !hasDigit(prev.text)) place(w, 'quantity', 1800,
        [w.text.length >= 5 ? ['count.drawer', 'count'] : ['count', 'text'], -7, 0, i % 2 ? 0.2 : -0.2]);
    } else if (/^(ai|algorithm|code|math|equation|data|software|intelligence|digital|computer|ia|algorithme|données|logiciel|ordinateur)$/.test(w.text)) {
      place(w, 'technology', 4100, [['typeline', 'type', 'text'], -10], [['glitch.grain', 'glitch.data'], -14, 95, 0.2]);
    } else if (/^(photo|camera|photograph|picture|snapshot|caméra|cliché)$/.test(w.text)) {
      place(w, 'camera', 3000, [['shutter', 'text.cam'], -5], [['hit.clasp'], -11, 55]);
    } else if (w.key && prev && w.start - prev.end > 600 && pause > 460) {
      place(w, 'isolated emphasis', 4200, [['lift', 'suspend'], -9], [['hit.ring', 'hit'], -6, 45]);
    } else if (w.key && pause > 550 && w.level >= -4 && prev && w.start - prev.end < 450) {
      place(w, 'pause', 4500, [['whoosh.soft', 'whoosh.mid'], -11], [['hit.ring', 'resolve.felt', 'resolve'], -9, 55]);
    }
  }
  return cues;
}

/** Higher density fills open moments first. Never restart a shutter run, or
 * raise the whole effects bus just because the editor requested more detail. */
export function enrichFoley(
  base: SfxCue[], groups: LaidOutGroup[], names: Set<string>, levels: SourceLevels,
  density: number, allowText: boolean, take: number,
): SfxCue[] {
  if (!Number.isFinite(density) || density < 1 || density > 3) throw new Error('sfxDensity must be between 1 and 3');
  if (density === 1 || !base.length) return base;
  const target = Math.round(density * base.length);
  const extra: SfxCue[] = [];
  const words = tokens(groups, levels);
  const gap = Math.round(1060 - 240 * (density - 1));
  const impacts = ['hit.press', 'hit.clasp', 'hit.air', 'hit.snap', 'hit'];
  const air = ['whoosh.soft', 'whoosh.slice', 'whoosh.mid', 'whoosh.pass', 'whoosh'];
  const tactile = ['text', 'text.solid', 'text.lock', 'typeline', 'type', 'text.felt', 'text.paper', 'type.paper', 'type.riffle'];
  // Candidates are ranked by emphasis rather than time. Check both sides of
  // each word so a less prominent word cannot echo the next headline.
  const used = new Map<string, Set<number>>();
  const remember = (kind: string, at: number) => {
    const bins = used.get(kind) ?? new Set<number>();
    bins.add(Math.floor(at / 500));
    used.set(kind, bins);
  };
  for (const c of base) remember(c.kind, c.atMs);
  const pick = (pool: string[], i: number, at: number) => {
    const found = pool.filter(k => names.has(k) && (allowText || !texture.test(k)));
    const bin = Math.floor(at / 500);
    for (let j = 0; j < found.length; j++) {
      const kind = found[(i + take + j) % found.length]!;
      const times = used.get(kind);
      let nearby = false;
      if (times) for (let k = bin - 8; k <= bin + 8; k++) {
        if (times.has(k)) { nearby = true; break; }
      }
      if (!nearby) return kind;
    }
    return undefined;
  };
  // Index by time so the density pass stays cheap even for a long interview.
  const occupied = new Set<number>();
  const reserve = (t: number, radius: number) => {
    for (let k = Math.floor((t - radius) / 40); k <= Math.floor((t + radius) / 40); k++) occupied.add(k);
  };
  for (const c of base) reserve(c.atMs, c.reason?.startsWith('list') ? 950 : gap);
  const ranked = words.map((w, i) => {
    const prev = words[i - 1], next = words[i + 1];
    const entrance = !!prev && w.start - prev.end >= 300;
    const ending = w.stop || (!!next && next.start - w.end >= 270);
    const contrast = /^(but|except|instead|yet|never|mais|sauf|pourtant|jamais)$/.test(w.text);
    const score = +w.key * 3 + +ending * 2 + +entrance * 2 + +contrast * 3 + Math.min(2, w.level / 4);
    return { w, entrance, ending, contrast, score };
  }).sort((a, b) => b.score - a.score);
  for (const { w, entrance, ending, contrast, score } of ranked) {
    if (base.length + extra.length >= target) break;
    if (score < 0 || w.level < -8 || w.text.length < 2 || occupied.has(Math.floor(w.at / 40))) continue;
    if (!w.key && !contrast && !entrance && !ending) continue;
    if (/^(uh|um|erm|euh|the|an|of|or|de|la|le|les|des|du|et)$/.test(w.text)) continue;
    const i = extra.length;
    const pool = entrance || contrast ? air : ending && w.key ? impacts : tactile;
    const kind = pick(pool, i, w.at) ?? (w.key ? pick(air, i, w.at) : undefined);
    if (!kind) continue;
    remember(kind, w.at);
    const gain = (kind.startsWith('whoosh') ? 0.20 : pool === tactile ? 0.37 : 0.32) * 10 ** (Math.min(0, w.level) / 32);
    extra.push({ kind, atMs: w.at, reason: contrast ? 'contrast' : entrance ? 'return' : ending ? 'punctuation' : 'word detail',
      gain, pan: i % 2 ? 0.18 : -0.18 });
    reserve(w.at, gap);
  }
  // If the speech is already dense, pair a low body with a short attack or
  // an airy lead with a low impact. Never stack under a list or a quiet aside.
  const ordered = [...base, ...extra].sort((a, b) => a.atMs - b.atMs);
  let last = -Infinity;
  for (const [i, c] of ordered.entries()) {
    if (base.length + extra.length >= target) break;
    if (c.atMs - last < 1350 || c.gain < 0.24 || c.reason?.startsWith('list') ||
        c.atMs - (ordered[i - 1]?.atMs ?? -Infinity) < 470 ||
        (ordered[i + 1]?.atMs ?? Infinity) - c.atMs < 470) continue;
    const low = /^(hit|lift|open|close|resolve|suspend)/.test(c.kind);
    const kind = pick(low ? air : ['hit.ring', 'hit.press', 'whoosh.deep', 'resolve.felt', 'hit'], i, c.atMs);
    if (!kind || kind === c.kind) continue;
    last = c.atMs;
    remember(kind, c.atMs);
    extra.push({ atMs: Math.max(0, c.atMs + (low ? -80 : 42)), kind, gain: Math.min(0.25, c.gain * 0.65),
      reason: low ? 'air layer' : 'body layer' });
  }
  return [...base, ...extra].sort((a, b) => a.atMs - b.atMs);
}

const KEYS = ['type', 'text.lock', 'typeline', 'text', 'text.solid'];
const CAMERAS = ['shutter', 'text.cam', 'shutter.stop'];
/** Whether this kit has any of the key or camera sounds the tactile arrangement is made of. */
export const hasTactile = (names: Set<string>) => [...KEYS, ...CAMERAS].some((k) => names.has(k));

/** Use the director's timing and phrase roles, but restrict sustained movement
 * to the opening. Deliberate list runs retain their mechanical rhythm. */
export function tactileFoley(cues: SfxCue[], names: Set<string>, take: number): SfxCue[] {
  const keys = KEYS.filter(k => names.has(k));
  const cameras = CAMERAS.filter(k => names.has(k));
  const impacts = ['hit.clasp', 'hit.press', 'hit.ring', 'hit'].filter(k => names.has(k));
  if (!keys.length && !cameras.length) return cues;
  const out: SfxCue[] = [];
  let lastCamera = -Infinity, lastHit = -Infinity, lastMove = 0, opened = false;
  const turns = new Map<string[], number>();
  for (const c of cues) {
    const t = c.atMs;
    // The director makes one opening and may land it late: after an introduction, on the key
    // word of a first question, or when the speaker starts late. It is still the opening.
    if (/^open(\.|$)/.test(c.kind) && !opened) {
      out.push({ ...c, gain: c.gain * .74 }); opened = true; continue;
    }
    if (c.reason?.startsWith('list') && c.kind === 'shutter') {
      lastCamera = t; out.push(c); continue;
    }
    const accent = /^(hit|count|cash|shutter|lift|close|resolve|suspend|pop)(\.|$)/.test(c.kind)
      || c.reason === 'contrast' || c.reason === 'punctuation';
    const camera = cameras.length && t - lastCamera > 5200 && (accent || t - lastCamera > 9000);
    const body = impacts.length && t - lastHit > 6200 && accent && !camera;
    const move = !camera && !body && t - lastMove >= 32000 && c.reason === 'contrast' && names.has('whoosh.slice');
    if (move) {
      lastMove = t; out.push({ ...c, kind: 'whoosh.slice', gain: .13, reason: 'short transition' }); continue;
    }
    const pool = camera || !keys.length ? cameras : body ? impacts : keys;
    const n = turns.get(pool) ?? take;
    const kind = pool[n % pool.length]!;
    turns.set(pool, n + 1);
    if (pool === cameras) lastCamera = t;
    if (pool === impacts) lastHit = t;
    const layer = out.length && t - out.at(-1)!.atMs < 180;
    const strength = layer ? .18 : pool === cameras ? .42 : pool === impacts ? .33 : .34;
    const gain = strength * Math.min(1, c.gain / .32);
    out.push({ kind, atMs: t, gain, pan: c.pan,
      reason: pool === cameras ? 'camera' : pool === impacts ? 'accent' : 'keys' });
  }
  return out;
}
