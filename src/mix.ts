// The mixing director: a few looks woven through one video. The speech is cut into passages at
// the ends of sentences, each passage is read for what it is doing (how fast, a number, a
// question, a short hard statement), and takes the look that suits it. One look is home and
// keeps coming back; no look plays twice in a row; every chosen look gets its turn.
import type { StyleOptions, Word } from './core/types.js';
import { captionVideo, getTranscript, type CaptionJob } from './pipeline.js';
import { PRESETS } from './presets.js';
import { groupWords } from './speech/group.js';
import { endsSentence, hasDigit } from './speech/text.js';

export interface Passage {
  fromMs: number;
  toMs: number;
  words: number;
  /** Words per second of speech. */
  rate: number;
  number: boolean;
  question: boolean;
  /** Short sentences: said like statements, not explained. */
  punchy: boolean;
  /** 0 (quiet) to 1 (loud): what the passage asks of its look. */
  energy: number;
}

export interface MixChoice extends Passage {
  look: string;
  why: string;
}

/** Passage lengths: long enough for a look to register, short enough that the mix keeps moving. */
export const PASSAGE = { minMs: 4000, maxMs: 11000, targets: [5500, 8500, 4500, 9500, 6500] };

/** Deterministic 0..1 from an integer. */
const hash01 = (n: number) => {
  let t = (n + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * Cut the speech into passages. A passage ends with a sentence (or at a real pause) and runs
 * between PASSAGE.minMs and maxMs; the length it aims for changes from one to the next, so the
 * looks do not change on a beat.
 */
export function planPassages(words: Word[], durationMs: number, seed = 0): Passage[] {
  if (words.length === 0) return [];
  // 1. sentences
  const sentences: Array<{ from: number; to: number }> = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    const pause = next ? next.startMs - words[i]!.endMs : Infinity;
    // a sentence end, or a pause long enough that the captions break there anyway
    if (!next || endsSentence(words[i]!.text) || pause >= 450) {
      sentences.push({ from: start, to: i + 1 });
      start = i + 1;
    }
  }
  // 2. passages: sentences gathered up to a target that varies
  const spans: Array<{ from: number; to: number }> = [];
  let cur: { from: number; to: number } | null = null;
  let k = Math.floor(hash01(seed) * PASSAGE.targets.length);
  const ms = (a: number, b: number) => words[b - 1]!.endMs - words[a]!.startMs;
  for (const s of sentences) {
    if (!cur) {
      cur = { ...s };
      continue;
    }
    const target = PASSAGE.targets[k % PASSAGE.targets.length]!;
    const joined = ms(cur.from, s.to);
    const now = ms(cur.from, cur.to);
    if (now >= PASSAGE.minMs && (joined > PASSAGE.maxMs || now >= target || Math.abs(joined - target) > Math.abs(now - target))) {
      spans.push(cur);
      cur = { ...s };
      k++;
    } else cur.to = s.to;
  }
  if (cur) {
    // a short tail joins the passage before it
    const prev = spans[spans.length - 1];
    if (prev && ms(cur.from, cur.to) < PASSAGE.minMs) prev.to = cur.to;
    else spans.push(cur);
  }
  // 3. times and what each passage is doing
  return spans.map((p, i) => {
    const ws = words.slice(p.from, p.to);
    const fromMs = i === 0 ? 0 : Math.round((words[p.from - 1]!.endMs + ws[0]!.startMs) / 2);
    const toMs = i === spans.length - 1 ? durationMs : Math.round((ws[ws.length - 1]!.endMs + words[p.to]!.startMs) / 2);
    const spoken = Math.max(400, ws.reduce((t, w) => t + (w.endMs - w.startMs), 0));
    const rate = ws.length / (spoken / 1000);
    const stops = ws.filter((w) => endsSentence(w.text)).length || 1;
    const number = ws.some((w) => hasDigit(w.text) || /^(hundred|thousand|million|billion|percent|cent|mille|million|milliard)s?[.,!?]*$/i.test(w.text));
    const question = ws.some((w) => /\?["”’»)]*$/.test(w.text));
    const punchy = ws.length / stops <= 7;
    const loud = ws.some((w) => /!["”’»)]*$/.test(w.text));
    const energy = Math.max(0, Math.min(1, 0.3 + 0.45 * ((rate - 3) / 2.2) + (punchy ? 0.2 : 0) + (number ? 0.12 : 0) + (question ? 0.08 : 0) + (loud ? 0.15 : 0)));
    return { fromMs, toMs, words: ws.length, rate: Math.round(rate * 10) / 10, number, question, punchy, energy: Math.round(energy * 100) / 100 };
  });
}

/**
 * Give each passage a look from `looks`. The fit is the distance between what the passage asks
 * and how loud the look is, eased where the look is good at what the passage holds. The home
 * look (the one nearest the middle) returns between the others; no look plays twice in a row;
 * a look that fell out of the plan is given the passage it suits best.
 */
export function directMix(passages: Passage[], looks: string[], open?: string): MixChoice[] {
  for (const n of looks) if (!PRESETS[n]) throw new Error(`Unknown look "${n}". Known: ${Object.keys(PRESETS).join(', ')}`);
  if (looks.length === 0 || passages.length === 0) return [];
  // Both sides are ranked, not taken at face value: a calm speaker still has loudest passages,
  // and they get the loudest of the chosen looks.
  const rank = (values: number[]) => {
    const order = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = new Array<number>(values.length).fill(0.5);
    order.forEach(([, i], k) => { out[i] = values.length > 1 ? k / (values.length - 1) : 0.5; });
    return out;
  };
  const lookLevel = new Map(rank(looks.map((n) => PRESETS[n]!.energy)).map((r, i) => [looks[i]!, r]));
  const passageLevel = rank(passages.map((p) => p.energy));
  // home: the steadiest of the chosen looks
  const home = looks.length > 2 ? [...looks].sort((a, b) => Math.abs(PRESETS[a]!.energy - 0.5) - Math.abs(PRESETS[b]!.energy - 0.5))[0]! : null;
  const uses = new Map(looks.map((n) => [n, 0]));
  const fit = (n: string, p: Passage, i: number): { cost: number; why: string } => {
    const look = PRESETS[n]!;
    const suits = look.suits ?? [];
    const level = passageLevel[i]!;
    let cost = Math.abs(lookLevel.get(n)! - level);
    const why: string[] = [];
    if (p.number && suits.includes('number')) { cost -= 0.3; why.push('a number'); }
    if (p.rate >= 3.6 && suits.includes('fast')) { cost -= 0.25; why.push('fast speech'); }
    if (p.question && suits.includes('question')) { cost -= 0.18; why.push('a question'); }
    if (p.punchy && suits.includes('statement')) { cost -= 0.15; why.push('short statements'); }
    if (level < 0.3 && suits.includes('calm')) { cost -= 0.15; why.push('a calm passage'); }
    // the opening is a hook: lean to the louder looks
    if (i === 0) cost -= 0.25 * look.energy;
    if (n === home) cost -= 0.08;
    return { cost, why: why.length ? why.join(', ') : level >= 0.66 ? 'one of the liveliest passages' : level <= 0.33 ? 'one of the quietest passages' : 'steady speech' };
  };
  const out: MixChoice[] = [];
  passages.forEach((p, i) => {
    const prev = out[i - 1]?.look;
    let best: { n: string; cost: number; why: string } | null = null;
    const opener = i === 0 ? openingLook(looks, open) : null;
    for (const n of looks) {
      if (n === prev && looks.length > 1) continue;
      if (i === 0 && looks.length > 1 && (opener ? n !== opener : (PRESETS[n]!.opens ?? 0) < 0 && looks.some((m) => (PRESETS[m]!.opens ?? 0) >= 0))) continue;
      const f = fit(n, p, i);
      // spread the looks: one used more than its share waits
      const cost = f.cost + 0.14 * (uses.get(n)! - Math.min(...uses.values())) + (out[i - 2]?.look === n && n !== home ? 0.1 : 0);
      if (!best || cost < best.cost) best = { n, cost, why: f.why };
    }
    uses.set(best!.n, uses.get(best!.n)! + 1);
    out.push({ ...p, look: best!.n, why: best!.why });
  });
  // every chosen look appears, when there are passages enough
  for (const n of looks) {
    if (uses.get(n)! > 0 || passages.length < looks.length) continue;
    let pick = -1;
    let cost = Infinity;
    out.forEach((c, i) => {
      if (uses.get(c.look)! < 2 || out[i - 1]?.look === n || out[i + 1]?.look === n) return;
      const f = fit(n, c, i).cost;
      if (f < cost) [pick, cost] = [i, f];
    });
    if (pick >= 0) {
      uses.set(out[pick]!.look, uses.get(out[pick]!.look)! - 1);
      out[pick] = { ...out[pick]!, look: n, why: fit(n, out[pick]!, pick).why };
      uses.set(n, 1);
    }
  }
  return out;
}

// ───────────────────────────── Attention pace ─────────────────────────────

/** A look's turn when the preset does not say: one or two captions. */
export const TURN = { minMs: 1300, maxMs: 3300 };

export interface Turn {
  fromMs: number;
  toMs: number;
  look: string;
  words: number;
  why: string;
}

interface Beat {
  startMs: number;
  endMs: number;
  words: Word[];
  /** Silence after it, before the next beat. */
  pauseMs: number;
}

/** What a stretch of words is doing: the same reading as a passage's. */
function read(ws: Word[]): { rate: number; number: boolean; question: boolean; punchy: boolean; energy: number } {
  const spoken = Math.max(300, ws.reduce((t, w) => t + (w.endMs - w.startMs), 0));
  const rate = ws.length / (spoken / 1000);
  const stops = ws.filter((w) => endsSentence(w.text)).length || 1;
  const number = ws.some((w) => hasDigit(w.text) || /^(hundred|thousand|million|billion|percent|cent|mille|million|milliard)s?[.,!?]*$/i.test(w.text));
  const question = ws.some((w) => /\?["”’»)]*$/.test(w.text));
  const punchy = ws.length / stops <= 7 && ws.some((w) => endsSentence(w.text));
  const loud = ws.some((w) => /!["”’»)]*$/.test(w.text));
  const energy = Math.max(0, Math.min(1, 0.3 + 0.45 * ((rate - 3) / 2.2) + (punchy ? 0.2 : 0) + (number ? 0.12 : 0) + (question ? 0.08 : 0) + (loud ? 0.15 : 0)));
  return { rate, number, question, punchy, energy };
}

/**
 * The mix at the pace of attention: the look changes every caption or two. The speech is first cut
 * into phrases (the caption engine's own phrase breaks, so no cut lands inside one); then, from
 * the start, each turn picks a look for what comes next and takes as many phrases as that look
 * needs to play out: 1.5 to 3.5 s for most, longer for a look whose preset says so (`turn`).
 * A look that wants to end on a pause is stretched or shortened to the nearest one in its range.
 */
export function directTurns(words: Word[], durationMs: number, looks: string[], language = 'en', seed = 0, open?: string): Turn[] {
  for (const n of looks) if (!PRESETS[n]) throw new Error(`Unknown look "${n}". Known: ${Object.keys(PRESETS).join(', ')}`);
  if (words.length === 0 || looks.length === 0) return [];
  const pages = groupWords(words, { minWords: 2, maxWords: 5, maxChars: 30, language });
  const beats: Beat[] = pages.map((g, i) => {
    const next = pages[i + 1]?.words[0];
    const last = g.words[g.words.length - 1]!;
    return { startMs: g.words[0]!.startMs, endMs: last.endMs, words: g.words, pauseMs: next ? Math.max(0, next.startMs - last.endMs) : 2000 };
  });
  const rank = (values: number[]) => {
    const order = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = new Array<number>(values.length).fill(0.5);
    order.forEach(([, i], k) => { out[i] = values.length > 1 ? k / (values.length - 1) : 0.5; });
    return out;
  };
  const lookLevel = new Map(rank(looks.map((n) => PRESETS[n]!.energy)).map((r, i) => [looks[i]!, r]));
  // how lively each beat is against the rest of this speaker's beats
  const beatEnergy = beats.map((b) => read(b.words).energy).sort((a, b) => a - b);
  const levelOf = (e: number) => {
    let k = 0;
    while (k < beatEnergy.length && beatEnergy[k]! <= e) k++;
    return beatEnergy.length > 1 ? Math.min(1, k / beatEnergy.length) : 0.5;
  };
  const home = looks.length > 2 ? [...looks].sort((a, b) => Math.abs(PRESETS[a]!.energy - 0.5) - Math.abs(PRESETS[b]!.energy - 0.5))[0]! : null;
  // time on screen per look: the long-turn looks must not end up owning the video
  const shown = new Map(looks.map((n) => [n, 0]));
  const ends = (b: Beat) => b.pauseMs >= 250 || endsSentence(b.words[b.words.length - 1]!.text);

  // How many beats a look takes from beat i: enough for its minimum, toward a target that varies
  // from turn to turn, never past its maximum; on a pause when it asks for one.
  const take = (n: string, i: number, turn: number): { to: number; holdMs: number } | null => {
    const t = PRESETS[n]!.turn ?? TURN;
    const minWords = PRESETS[n]!.turn?.minWords ?? 1;
    const maxWords = PRESETS[n]!.turn?.maxWords ?? Infinity;
    // toward the short end: the speaker's pauses add to a turn's time on screen
    const target = t.minMs + (t.maxMs - t.minMs) * (0.5 * hash01(seed * 7919 + turn * 104729 + looks.indexOf(n) * 131 + 7));
    const span = (j: number) => beats[j - 1]!.endMs - beats[i]!.startMs;
    const count = (j: number) => beats.slice(i, j).reduce((c, b) => c + b.words.length, 0);
    const fits = (j: number) => j <= beats.length && span(j) <= t.maxMs && count(j) <= maxWords;
    let j = i + 1;
    while (j < beats.length && (span(j) < t.minMs || count(j) < minWords)) j++;
    if (j === beats.length && (span(j) < t.minMs * 0.7 || count(j) < minWords)) return null; // not enough speech left for this look
    if (count(j) > maxWords) return null; // the next phrase is too long for one composition
    while (fits(j + 1) && Math.abs(span(j + 1) - target) < Math.abs(span(j) - target)) j++;
    const hold = (k: number) => (ends(beats[k - 1]!) ? Math.max(beats[k - 1]!.pauseMs, 250) : 0);
    if (!PRESETS[n]!.turn?.endOnPause) return { to: j, holdMs: hold(j) };
    // the end in range with the longest silence after it: that silence is the block's time on screen
    let best = j;
    for (let k = i + 1; fits(k); k++) {
      if (span(k) < t.minMs || count(k) < minWords) continue;
      if (hold(k) > hold(best) + 100) best = k;
    }
    return { to: best, holdMs: hold(best) };
  };

  const out: Turn[] = [];
  let i = 0;
  while (i < beats.length) {
    const prev = out[out.length - 1]?.look;
    let best: { n: string; to: number; cost: number; why: string } | null = null;
    const opener = out.length === 0 ? openingLook(looks, open) : null;
    for (const n of looks) {
      if (n === prev && looks.length > 1) continue;
      // the opening: the look named for it; failing that, never one that is barred from opening
      if (out.length === 0 && looks.length > 1 && (opener ? n !== opener : (PRESETS[n]!.opens ?? 0) < 0 && looks.some((m) => (PRESETS[m]!.opens ?? 0) >= 0))) continue;
      const got = take(n, i, out.length);
      if (!got) continue;
      const look = PRESETS[n]!;
      const suits = look.suits ?? [];
      const ws = beats.slice(i, got.to).flatMap((b) => b.words);
      const r = read(ws);
      const level = levelOf(r.energy);
      let cost = Math.abs(lookLevel.get(n)! - level);
      const why: string[] = [];
      if (r.number && suits.includes('number')) { cost -= 0.3; why.push('a number'); }
      if (r.rate >= 3.6 && suits.includes('fast')) { cost -= 0.25; why.push('fast speech'); }
      if (r.question && suits.includes('question')) { cost -= 0.18; why.push('a question'); }
      if (r.punchy && suits.includes('statement')) { cost -= 0.15; why.push('a short statement'); }
      if (level < 0.3 && suits.includes('calm')) { cost -= 0.15; why.push('a calm moment'); }
      if (look.turn?.endOnPause) {
        // a composition wants to be seen finished: half a second of silence is the measure
        if (got.holdMs >= 450) { cost -= 0.12; why.push('lands on a pause'); }
        else if (got.holdMs >= 250) cost += 0.05;
        else cost += 0.4;
      }
      if (out.length === 0) cost -= 0.25 * look.energy;
      if (n === home) cost -= 0.06;
      // spread the looks, and do not bounce straight back to the one before last unless it is home
      cost += 0.16 * ((shown.get(n)! - Math.min(...shown.values())) / 3000) + (out[out.length - 2]?.look === n && n !== home ? 0.12 : 0);
      // a little chance, fixed by the seed: close calls fall differently in another take
      cost += 0.08 * hash01(seed * 7919 + out.length * 104729 + looks.indexOf(n) * 31);
      if (out.length === 0 && opener === n) why.unshift('opens the video');
      const reason = why.length ? why.join(', ') : level >= 0.66 ? 'a lively moment' : level <= 0.33 ? 'a quiet moment' : 'steady speech';
      if (!best || cost < best.cost) best = { n, to: got.to, cost, why: reason };
    }
    if (!best) {
      // A fast page can exceed a composition's word limit before its minimum
      // duration. Keep only that page with the opener or previous look, then
      // retry at the next boundary rather than giving up on the rest of the clip.
      if (looks.length > 1 && beats.at(-1)!.endMs - beats[i]!.endMs >= TURN.minMs) {
        const page = beats[i]!;
        const look = prev ?? opener ?? looks[0]!;
        if (prev) out.at(-1)!.words += page.words.length;
        else out.push({ fromMs: page.startMs, toMs: 0, look, words: page.words.length, why: 'short opening phrase' });
        shown.set(look, shown.get(look)! + beats[i + 1]!.startMs - page.startMs);
        i++;
        continue;
      }
      // too little speech left for any look to take a turn: the last turn keeps it
      if (out.length) out[out.length - 1]!.words += beats.slice(i).reduce((c, b) => c + b.words.length, 0);
      else out.push({ fromMs: 0, toMs: durationMs, look: looks[0]!, words: words.length, why: 'the whole clip' });
      break;
    }
    shown.set(best.n, shown.get(best.n)! + (beats[Math.min(best.to, beats.length - 1)]!.startMs - beats[i]!.startMs || beats[best.to - 1]!.endMs - beats[i]!.startMs));
    out.push({ fromMs: beats[i]!.startMs, toMs: 0, look: best.n, words: beats.slice(i, best.to).reduce((c, b) => c + b.words.length, 0), why: best.why });
    i = best.to;
  }
  // Times: a turn starts just before its first word and runs until the next one starts, so a
  // finished caption stays through the speaker's pause.
  out.forEach((t, k) => {
    t.fromMs = k === 0 ? 0 : Math.max(0, t.fromMs - 40);
    t.toMs = k + 1 < out.length ? Math.max(0, out[k + 1]!.fromMs - 40) : durationMs;
  });
  return out;
}

/**
 * The look that opens a mix: the one asked for, else the highest-ranked opener among the chosen
 * looks (hero, then cascade), else any look that is not barred from opening.
 */
export function openingLook(looks: string[], asked?: string): string | null {
  if (asked) {
    if (!looks.includes(asked)) throw new Error(`The opening look "${asked}" is not one of the looks in the mix (${looks.join(', ')}).`);
    return asked;
  }
  const ranked = looks.filter((n) => (PRESETS[n]?.opens ?? 0) > 0).sort((a, b) => PRESETS[b]!.opens! - PRESETS[a]!.opens!);
  if (ranked.length) return ranked[0]!;
  return null;
}

/** Looks the director reaches for when it is only told how many: a steady one, then range. */
export const MIX_ORDER = ['headline', 'hero', 'cascade', 'karaoke', 'film', 'editorial', 'poster', 'float', 'documentary', 'punch', 'stack', 'glow', 'minimal'];

export interface MixJob {
  input: string;
  output: string;
  /** The looks to weave, or how many (the director then picks them). */
  looks: string[] | number;
  transcript?: string;
  model?: string;
  language?: string;
  vocab?: string;
  seed?: number;
  /**
   * 'attention' (default): the look changes every caption or two, 1.5 to 3.5 s, longer for looks
   * that need it. 'calm': passages of 4 to 11 s.
   */
  pace?: 'attention' | 'calm';
  /** The look that opens the video. Default: hero, else cascade; never karaoke unless named here. */
  open?: string;
  /** Also write the timeline here: the mix is one edit, editable and replayable. */
  timelineOut?: string;
  sound?: Pick<StyleOptions, 'sfx' | 'soundTake' | 'sfxDb' | 'sfxDensity' | 'sfxPalette'>;
  log?: CaptionJob['log'];
}

export async function mixVideo(job: MixJob): Promise<{ output: string; looks: string[]; plan: Turn[] }> {
  const looks = typeof job.looks === 'number' ? MIX_ORDER.slice(0, Math.max(1, Math.min(MIX_ORDER.length, job.looks))) : job.looks;
  const base = { input: job.input, transcript: job.transcript, model: job.model, language: job.language, vocab: job.vocab };
  const { transcript } = await getTranscript(base);
  if (transcript.words.length === 0) throw new Error('No speech found in this video.');
  const probe = await captionVideo({ ...base, preset: looks[0], fromMs: 0, toMs: 2000, style: { depth: 'always' }, log: () => {} }).catch(() => null);
  const durationMs = probe?.scene.video.durationMs ?? transcript.words[transcript.words.length - 1]!.endMs + 600;
  const words = transcript.words.filter((w) => w.startMs < durationMs);
  const plan: Turn[] = job.pace === 'calm'
    ? directMix(planPassages(words, durationMs, job.seed ?? 0), looks, job.open).map((c) => ({ fromMs: c.fromMs, toMs: c.toMs, look: c.look, words: c.words, why: c.why }))
    : directTurns(words, durationMs, looks, transcript.language, job.seed ?? 0, job.open);
  const count = new Map<string, number>();
  for (const t of plan) count.set(t.look, (count.get(t.look) ?? 0) + 1);
  job.log?.('mix', `${plan.length} turns: ${[...count].map(([n, c]) => `${n} ${c}`).join(', ')}`);
  // One edit, one pass: every caption carries its own look in a single timeline.
  const style = { ...job.sound, ...(job.seed == null ? {} : { seed: job.seed }) };
  if (style.soundTake != null || style.sfxDb != null || style.sfxDensity != null || style.sfxPalette) style.sfx ??= true;
  await captionVideo({ ...base, output: job.output, timelineOut: job.timelineOut, mix: plan.map((t) => ({ fromMs: t.fromMs, toMs: t.toMs, preset: t.look })),
    style, log: job.log });
  return { output: job.output, looks, plan };
}
