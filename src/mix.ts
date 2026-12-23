// The mixing director: a few looks woven through one video. The speech is cut into passages at
// the ends of sentences, each passage is read for what it is doing (how fast, a number, a
// question, a short hard statement), and takes the look that suits it. One look is home and
// keeps coming back; no look plays twice in a row; every chosen look gets its turn.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Word } from './core/types.js';
import { ffmpeg } from './looks.js';
import { captionVideo, getTranscript, type CaptionJob } from './pipeline.js';
import { PRESETS } from './presets.js';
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
export function directMix(passages: Passage[], looks: string[]): MixChoice[] {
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
    for (const n of looks) {
      if (n === prev && looks.length > 1) continue;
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
  log?: CaptionJob['log'];
}

export async function mixVideo(job: MixJob): Promise<{ output: string; looks: string[]; plan: MixChoice[] }> {
  const looks = typeof job.looks === 'number' ? MIX_ORDER.slice(0, Math.max(1, Math.min(MIX_ORDER.length, job.looks))) : job.looks;
  const base = { input: job.input, transcript: job.transcript, model: job.model, language: job.language, vocab: job.vocab };
  const { transcript } = await getTranscript(base);
  if (transcript.words.length === 0) throw new Error('No speech found in this video.');
  const probe = await captionVideo({ ...base, preset: looks[0], fromMs: 0, toMs: 2000, style: { depth: 'off' }, log: () => {} }).catch(() => null);
  const durationMs = probe?.scene.video.durationMs ?? transcript.words[transcript.words.length - 1]!.endMs + 600;
  const plan = directMix(planPassages(transcript.words, durationMs, job.seed ?? 0), looks);
  const work = await mkdtemp(join(tmpdir(), 'cinecap-mix-'));
  try {
    const files: string[] = [];
    for (const [i, c] of plan.entries()) {
      job.log?.('mix', `${i + 1}/${plan.length}  ${(c.fromMs / 1000).toFixed(1)}–${(c.toMs / 1000).toFixed(1)} s  ${c.look}  (${c.why})`);
      const file = join(work, `passage-${i}.mp4`);
      await captionVideo({ ...base, preset: c.look, fromMs: c.fromMs, toMs: c.toMs, output: file, style: job.seed === undefined ? undefined : { seed: job.seed }, log: () => {} });
      files.push(file);
    }
    const n = files.length;
    const graph = `${Array.from({ length: n }, (_, i) => `[${i}:v]setsar=1[v${i}]`).join(';')};${Array.from({ length: n }, (_, i) => `[v${i}][${i}:a]`).join('')}concat=n=${n}:v=1:a=1[v][a]`;
    await ffmpeg([...files.flatMap((f) => ['-i', f]), '-filter_complex', graph, '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', job.output]);
    return { output: job.output, looks, plan };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
