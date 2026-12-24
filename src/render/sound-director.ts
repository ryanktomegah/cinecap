// Select gestures on the speech timeline, independent of caption styling. The same
// take can be auditioned, rendered or trimmed without changing the arrangement.
import type { LaidOutGroup, Timeline } from '../core/types.js';
import { tieHash } from '../speech/director.js';
import { LEAD_MS, wordAppearMs } from './animate.js';
import { enrichFoley, hasTactile, planFoley, relativeLevel, tactileFoley } from './foley.js';
import type { SfxCue } from './sfx.js';

/** How full the default (tactile) arrangement is: one command gives the whole design, with no option to know. */
export const TACTILE_DENSITY = 2.6;

export interface SourceLevels {
  voiceDb: number;
  /** Momentary LUFS, 400 ms trailing windows on a 100 ms grid. */
  momentary: number[];
}

export function soundGroups(timeline: Timeline): LaidOutGroup[] {
  const starts = new Set<number>();
  return timeline.groups.filter((g) => {
    if (!g.words.length) return false;
    if (g.animationStartMs == null) return true;
    if (starts.has(g.animationStartMs)) return false;
    starts.add(g.animationStartMs);
    return true;
  });
}

function phrase(g: LaidOutGroup, next: LaidOutGroup | undefined, levels: SourceLevels) {
  const first = g.words[0]!, last = g.words.at(-1)!;
  const anchor = [...g.words].reverse().find((w) => w.tier === 'key') ?? last;
  const text = g.words.map((w) => w.text).join(' ');
  const pause = next ? next.words[0]!.startMs - last.endMs : 0;
  const rate = g.words.length * 1000 / Math.max(400, last.endMs - first.startMs);
  const atMs = Math.max(0, Math.round(wordAppearMs(anchor, g)));
  const center = (anchor.startMs + anchor.endMs) / 2;
  const relative = relativeLevel(levels, center);
  const question = g.treatment === 'question' || /\?/.test(text);
  const stat = g.treatment === 'stat' || /\d|%/.test(text);
  const stop = /[.!?…]["”’»)]*$/.test(text);
  const aside = g.treatment === 'aside' || /^\s*[*[(]/.test(text);
  const introduction = /\b(my name is|i['’]m called|je m['’]appelle|mon nom est)\b/i.test(text);
  const score = (stop ? 2 : 0) + (pause > 350 ? 2 : 0) + (stat ? 2 : 0)
    + (g.treatment === 'punch' ? 1 : 0) + (anchor.tier === 'key' ? 1 : 0)
    + Math.max(-2, Math.min(1, relative / 4));
  return { text, atMs, start: first.startMs, end: last.endMs, pause, rate, relative, question, stat, stop, aside, introduction, score };
}

/** Preference order reflects the first spoken thought. A quiet question should
 * not draw the same sounds as a fast list of numbers. */
function gestures(lines: ReturnType<typeof phrase>[]): string[] {
  if (lines[0]!.introduction) return ['bloom', 'air'];
  if (lines.some((p) => p.question)) return ['hush', 'pulse', 'air'];
  if (lines.some((p) => p.stat)) return ['ratchet', 'machine', 'twice'];
  if (lines.some((p) => /\b(never|cannot|lost|fear|struggle|danger|peur|jamais|perdu|difficile)\b/i.test(p.text)))
    return ['pulse', 'groan', 'hush'];
  if (lines[0]!.aside) return ['machine', 'ratchet'];
  if (lines.some((p) => p.relative < -5) || lines[0]!.rate < 2) return ['air', 'swell', 'hush'];
  if (lines[0]!.rate >= 3.4) return ['twice', 'ratchet', 'stomp'];
  if (lines[0]!.relative > 2) return ['pulse', 'stomp', 'swell'];
  return ['swell', 'air', 'pulse'];
}

/** `climbs`: how long each opening takes to reach its peak, in ms. */
export function arrangeSound(
  timeline: Timeline, candidates: SfxCue[], names: Set<string>, levels: SourceLevels, climbs: Record<string, number> = {},
): SfxCue[] {
  const groups = soundGroups(timeline);
  if (!groups.length || groups.some((g) => g.words.some((w) => w.sound))) return candidates;
  const lines = groups.map((g, i) => phrase(g, groups[i + 1], levels));
  const take = timeline.style.soundTake ?? 0;
  if (!Number.isSafeInteger(take) || take < 0) throw new Error('soundTake must be a non-negative integer');
  const signature = lines.map((p) => p.text + '@' + p.start).join('|');
  const seed = Math.floor(tieHash(0, signature) * 1e9);
  const choose = (keys: string[], index: number) => keys[(Math.floor(tieHash(seed, keys.join('|')) * keys.length) + take + index) % keys.length]!;
  const options = (kind: string) => [...names].filter((k) => k === kind || k.startsWith(kind + '.')).sort();
  const opening = lines.filter((p) => p.start - lines[0]!.start < 3200 && p.atMs - lines[0]!.start < 4200);
  if (!opening.length) opening.push(lines[0]!);
  const preferred = gestures(opening).map((x) => 'open.' + x).filter((k) => names.has(k));
  const last = lines.at(-1)!;
  const out = planFoley(groups, names, levels, timeline.style.sfxText !== false, take);
  const available = (at: number, gap: number) => out.every((c) => Math.abs(c.atMs - at) >= gap);
  const count = new Map<string, number>();
  function vary(c: SfxCue) {
    const variants = options(c.kind);
    const n = count.get(c.kind) ?? 0;
    count.set(c.kind, n + 1);
    return variants.length ? { ...c, kind: choose(variants, n) } : c;
  }

  const isTexture = (c: SfxCue) => ['text', 'type', 'typeline', 'shutter'].includes(c.kind);
  const response = (p: typeof last) => p.question ? 'suspend' : p.stat ? 'count' : p.pause > 350 ? 'lift' : 'resolve';
  for (const c of candidates) {
    if (c.kind === 'open') {
      // Let an aside pass before the first entry. A question hangs on its keyword.
      const anchor = opening.find((p) => p.question) ?? opening.find((p) => !p.introduction && !p.aside && !/\b(you know|i mean|tu sais)\b/i.test(p.text));
      if (!anchor && (lines[0]!.aside || lines[0]!.introduction)) continue;
      const introduction = lines[0]!.introduction;
      // In a personal introduction, leave both the name and the first statement
      // clear. Let the swell resolve in the breath after it when there is room.
      const landing = (kind: string) => introduction && anchor && anchor.pause >= 350 ? anchor.end + 120
        : anchor && kind !== 'open.door' && kind !== 'open.stomp' ? anchor.atMs : c.atMs;
      // A long rise over an early word would peak after it, on top of the next sound.
      const fits = (kind: string) => (climbs[kind] ?? 0) <= landing(kind);
      const every = [...new Set([...preferred, ...options('open')])];
      const choices = every.some(fits) ? every.filter(fits) : every;
      const first = choices.filter((k) => preferred.includes(k)).length;
      const offset = Math.floor(tieHash(seed, preferred.join('|')) * (first || choices.length));
      const kind = choices[(offset + take) % choices.length]!;
      const land = landing(kind);
      const gain = introduction ? 0.48 : anchor?.question ? 0.72 : 1;
      if (available(land, 850)) out.push({ ...c, kind, atMs: land, gain });
    } else if (c.kind === 'close') {
      // Unfinished thoughts get an open ending. Never force two hooks on a short clip.
      if (available(c.atMs, 2600) && (last.stop || last.score >= 2 || last.question)) {
        const kind = last.question && names.has('close.ring') ? 'close.ring' : c.kind;
        out.push({ ...c, kind, atMs: Math.min(c.atMs, Math.max(0, timeline.video.durationMs - 180)) });
      }
    } else if (!isTexture(c) && available(c.atMs, 1100)) {
      const p = lines.find((line) => line.atMs === c.atMs);
      if (c.kind === 'pop' && p) {
        if (p.introduction || p.aside || p.score < 2) continue;
        const kind = response(p);
        if (options(kind).length) {
          out.push({ ...c, kind, gain: 0.68 });
          continue;
        }
      }
      out.push(c);
    }
  }

  // Give the strongest unscored turns a response. A sentence that opens a
  // long silence can breathe. Never fill the pause with metronomic ticks.
  for (const p of [...lines].sort((a, b) => b.score - a.score)) {
    if (p.relative < -9 || p.introduction || p.aside || p.score < 3 || !available(p.atMs, 4200)) continue;
    const kind = response(p);
    if (options(kind).length) out.push({ atMs: p.atMs, kind, gain: p.relative < -3 ? 0.46 : 0.73 });
  }
  // Give fast speech wider gaps. Thin out filler and pull back on quieter syllables.
  let i = 0;
  for (const c of candidates) {
    if (!isTexture(c)) continue;
    while (i + 1 < lines.length && lines[i + 1]!.start - LEAD_MS <= c.atMs) i++;
    const p = lines[i]!;
    const gap = p.rate > 3.5 ? 2300 : p.stat || p.stop ? 1050 : 1550;
    if (p.introduction || p.aside || p.relative < -9 || !available(c.atMs, gap)) continue;
    if (p.score < 2 && tieHash(seed + take, p.text) < 0.38) continue;
    const db = Math.max(-6, Math.min(2, p.relative * 0.65));
    // Reserve shutters for a camera or a spoken list. A generic click can
    // still fill this slot when the candidate generator suggested a shutter.
    const kind = c.kind === 'shutter' ? 'text' : c.kind;
    if (options(kind).length) out.push({ ...c, kind, gain: c.gain * 10 ** (db / 20) });
  }
  // Leave room for a final hit, including one that the scoring pass found.
  const close = out.find((c) => c.kind.split('.')[0] === 'close');
  const standard = out.filter((c) => c === close || !close || Math.abs(c.atMs - close.atMs) >= 1100)
    .sort((a, b) => a.atMs - b.atMs)
    .map((c) => c.reason || c.kind === 'open' || c.kind.includes('.') ? c : vary(c));
  // The fuller default belongs to the tactile arrangement. A kit without keys or shutters, or a
  // timeline with the text layer off, keeps the wider arrangement at its own density.
  const tactile = timeline.style.sfxPalette !== 'cinematic' && timeline.style.sfxText !== false && hasTactile(names);
  const density = timeline.style.sfxDensity ?? (tactile ? TACTILE_DENSITY : 1);
  const rich = enrichFoley(standard, groups, names, levels, density, timeline.style.sfxText !== false, take);
  return tactile ? tactileFoley(rich, names, take) : rich;
}
