// Rhythm: which captions are composed as a block and which stay plain. Professional edits
// alternate the two (docs/lockups.md): the plain captions are rests, and the blocks land because
// of them. The choice comes from what each caption says, then a few rules keep the alternation.
import type { CaptionGroup } from '../core/types.js';
import { directWithTrace, type DirectOptions } from '../speech/director.js';
import { endsSentence } from '../speech/text.js';

export type Weight = 'block' | 'rest';

export interface RhythmOptions {
  /** Share of captions composed as blocks, 0..1. 1 = every caption that can be. */
  density: number;
  /** Most blocks in a row before a rest. */
  maxBlocks?: number;
  /** Most rests in a row before a block. */
  maxRests?: number;
}

export interface RhythmTrace {
  id: number;
  weight: Weight;
  score: number;
  /** Why it scored: the content cue, or 'plain'. */
  cue: string;
}

/** Shortest caption that can hold a block: its heavy word needs time to land. */
const MIN_BLOCK_MS = 450;

/**
 * Decide block or rest for every caption. A caption scores by its content (a punchline, a number
 * or a question outranks ordinary speech; an aside never asks for a block), the opening and the
 * closing captions get a lift, and the best `density` share become blocks (0 = none, 1 = all).
 * Runs are then broken:
 * never more than `maxBlocks` blocks or `maxRests` rests in a row, where the captions allow it.
 */
export function scoreRhythm(groups: CaptionGroup[], language: string, opts: RhythmOptions, direct: DirectOptions = {}): RhythmTrace[] {
  const n = groups.length;
  const density = Math.max(0, Math.min(1, opts.density));
  const maxBlocks = opts.maxBlocks ?? 3;
  const maxRests = opts.maxRests ?? 3;
  const { trace } = directWithTrace(groups, language, direct);

  const able = groups.map((g) => g.words.some((w) => w.tier !== 'minor') && g.endMs - g.startMs >= MIN_BLOCK_MS);
  const scored = groups.map((g, i) => {
    const t = trace[i]!;
    const last = g.words[g.words.length - 1];
    let score: number;
    let cue: string;
    // A number or a question is rarer than a strong ending, and reads best composed.
    if (t.candidates.includes('stat')) [score, cue] = [3.2, 'number'];
    else if (t.candidates.includes('question')) [score, cue] = [3.1, 'question'];
    else if (t.punchScore != null) [score, cue] = [2 + Math.min(1, Math.max(0, t.punchScore) / 6), 'punchline'];
    else if (t.treatment === 'aside') [score, cue] = [-1, 'aside'];
    else {
      score = 1 + (g.words.some((w) => w.tier === 'key') ? 0.4 : 0) + (last && endsSentence(last.text) ? 0.4 : 0) + (g.words.length >= 3 ? 0.2 : 0);
      cue = 'plain';
    }
    if (i === 0) [score, cue] = [score + 2, `${cue}, opening`];
    else if (i === n - 1) [score, cue] = [score + 2, `${cue}, closing`];
    return { score, cue };
  });

  const eligible = groups.map((_, i) => i).filter((i) => able[i]);
  const want = density >= 1 ? eligible.length : Math.round(density * eligible.length);
  const ranked = [...eligible].sort((a, b) => scored[b]!.score - scored[a]!.score || a - b);
  const block = new Set(ranked.slice(0, want));
  if (density >= 1 || density <= 0) return groups.map((g, i) => ({ id: g.id, weight: block.has(i) ? 'block' : 'rest', score: scored[i]!.score, cue: scored[i]!.cue }));

  // Break long runs, weakest block out and strongest rest in, a few passes until stable.
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (let i = 0; i < n; ) {
      const on = block.has(i);
      let j = i;
      while (j < n && block.has(j) === on) j++;
      const run = Array.from({ length: j - i }, (_, k) => i + k);
      if (on && run.length > maxBlocks) {
        // Keep the run's ends; rest the weakest caption inside it.
        const inner = run.slice(1, -1).sort((a, b) => scored[a]!.score - scored[b]!.score || a - b)[0]!;
        block.delete(inner);
        changed = true;
      } else if (!on && run.length > maxRests) {
        const best = run.filter((k) => able[k] && scored[k]!.score > 0).sort((a, b) => scored[b]!.score - scored[a]!.score || Math.abs(a - (i + j - 1) / 2) - Math.abs(b - (i + j - 1) / 2))[0];
        if (best !== undefined) {
          block.add(best);
          changed = true;
        }
      }
      i = j;
    }
    if (!changed) break;
  }
  return groups.map((g, i) => ({ id: g.id, weight: block.has(i) ? 'block' : 'rest', score: Math.round(scored[i]!.score * 100) / 100, cue: scored[i]!.cue }));
}
