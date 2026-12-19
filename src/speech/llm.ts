// OWNER: Speech team. Optional LLM tiers. One batched request per ≤ 60 groups, strict JSON,
// validated; any failure (network, timeout, bad JSON, wrong length) falls back to the heuristic
// for exactly the groups affected. API keys are only ever sent in request headers, never logged
// or included in errors.
import type { CaptionGroup, EmphasisProvider, Tier } from '../core/types.js';
import { DEFAULT_MAX_KEY_WORDS, assignHeuristic, scoreGroups } from './emphasis.js';

export interface LlmEmphasisConfig {
  provider: 'openai' | 'anthropic';
  model: string;
  apiKey: string;
  /** OpenAI-compatible base (default https://api.openai.com/v1; Ollama: http://localhost:11434/v1). Anthropic default https://api.anthropic.com. */
  baseUrl?: string;
  /** Per-request timeout. Default 15 000 ms. */
  timeoutMs?: number;
  /** Groups per request. Default 60. */
  chunkSize?: number;
  /** Injectable for tests. Default global fetch. */
  fetch?: typeof fetch;
  /** Default key budget when assign() gets none (contract default 2). */
  maxKeyWords?: number;
  /** Called once per chunk that fell back to the heuristic (message has no secrets). */
  onFallback?: (reason: string) => void;
}

const TIERS = new Set<Tier>(['minor', 'normal', 'key']);

export const SYSTEM_PROMPT = `You style captions for talking-head videos in the "YouTube documentary" look.
Each caption group is 1-4 spoken words. Give every word a visual tier:
- "minor": function words (articles, prepositions, pronouns, auxiliaries, conjunctions, fillers) shown small and light.
- "key": the 1 word (2 when the group has 4+ words and two strong ones) that carries the meaning: numbers, names, the surprising or emphatic word. Shown huge.
- "normal": every other content word.
Rules: every group with a content word has at least 1 "key" word, within the per-request limit; never mark a function word "key" unless the group has no content word. Keep the order and count of words exactly.
Answer with JSON only, no prose: {"groups":[{"id":<id>,"tiers":["minor"|"normal"|"key", ...]}]}`;

export function buildUserPrompt(groups: CaptionGroup[], language: string, maxKeyWords: number = DEFAULT_MAX_KEY_WORDS): string {
  const payload = { language, groups: groups.map((g) => ({ id: g.id, words: g.words.map((w) => w.text) })) };
  const budget =
    maxKeyWords <= 1
      ? 'Use at most 1 "key" word per group (exactly 1 when the group has any word).'
      : `Use at most ${maxKeyWords} "key" words per group, and only 1 in groups under 4 words.`;
  return `Assign tiers for these caption groups (language: ${language}). ${budget}\n${JSON.stringify(payload)}`;
}

/** Pull {groups:[...]} out of a model reply (tolerates code fences / text around the JSON). */
export function parseTierReply(reply: string): Map<number, Tier[]> {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in reply');
  const data = JSON.parse(reply.slice(start, end + 1)) as unknown;
  const out = new Map<number, Tier[]>();
  if (typeof data !== 'object' || data === null || !Array.isArray((data as { groups?: unknown }).groups)) throw new Error('reply has no groups array');
  for (const g of (data as { groups: unknown[] }).groups) {
    if (typeof g !== 'object' || g === null) continue;
    const { id, tiers } = g as { id?: unknown; tiers?: unknown };
    if (typeof id !== 'number' || !Array.isArray(tiers)) continue;
    if (!tiers.every((t): t is Tier => typeof t === 'string' && TIERS.has(t as Tier))) continue;
    out.set(id, tiers);
  }
  return out;
}

async function callModel(cfg: LlmEmphasisConfig, user: string): Promise<string> {
  const f = cfg.fetch ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs ?? 15_000);
  try {
    if (cfg.provider === 'anthropic') {
      const base = (cfg.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
      const res = await f(`${base}/v1/messages`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: cfg.model, max_tokens: 8192, temperature: 0, system: SYSTEM_PROMPT, messages: [{ role: 'user', content: user }] }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
      return (data.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
    }
    const base = (cfg.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await f(`${base}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? '';
  } catch (err) {
    // never echo request details (headers carry the key)
    const msg = (err as Error)?.name === 'AbortError' ? 'timeout' : String((err as Error)?.message ?? err).split(cfg.apiKey || '\u0000').join('***');
    throw new Error(msg);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The model's tiers for a group when they match its word count, else null (→ heuristic).
 * The key budget is enforced here, not trusted: extra keys are demoted (the heuristic's strongest
 * survive), and a page left without a key gets the heuristic's one.
 */
function accept(g: CaptionGroup, tiers: Tier[] | undefined, budget: number, heuristic: CaptionGroup, scores: number[]): Tier[] | null {
  if (!tiers || tiers.length !== g.words.length) return null;
  const out = [...tiers];
  const cap = g.words.length < 4 ? Math.min(budget, 1) : budget;
  const keys = out.map((t, i) => (t === 'key' ? i : -1)).filter((i) => i >= 0);
  if (keys.length > cap) {
    const keep = new Set([...keys].sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0) || a - b).slice(0, cap));
    for (const i of keys) if (!keep.has(i)) out[i] = 'normal';
  }
  if (cap > 0 && keys.length === 0) {
    const h = heuristic.words.findIndex((w) => w.tier === 'key');
    if (h >= 0) out[h] = 'key';
  }
  return out;
}

export function llmEmphasis(cfg: LlmEmphasisConfig): EmphasisProvider {
  return {
    name: `llm:${cfg.provider}:${cfg.model}`,
    async assign(groups: CaptionGroup[], language: string, opts?: { maxKeyWords?: number }): Promise<CaptionGroup[]> {
      const budget = Math.max(0, Math.floor(opts?.maxKeyWords ?? cfg.maxKeyWords ?? DEFAULT_MAX_KEY_WORDS));
      const fallback = assignHeuristic(groups, language, budget);
      const scores = scoreGroups(groups, language).map((fs) => fs.map((f) => f.score));
      const out = fallback.map((g) => g);
      const size = Math.max(1, Math.min(60, cfg.chunkSize ?? 60));
      for (let c = 0; c < groups.length; c += size) {
        const chunk = groups.slice(c, c + size);
        let got: Map<number, Tier[]>;
        try {
          got = parseTierReply(await callModel(cfg, buildUserPrompt(chunk, language, budget)));
        } catch (err) {
          cfg.onFallback?.(`groups ${c}-${c + chunk.length - 1}: ${(err as Error).message}`);
          continue;
        }
        chunk.forEach((g, k) => {
          const tiers = accept(g, got.get(g.id), budget, fallback[c + k]!, scores[c + k]!);
          if (!tiers) {
            cfg.onFallback?.(`group ${g.id}: invalid or missing tiers`);
            return;
          }
          out[c + k] = { ...g, words: g.words.map((w, i) => ({ ...w, tier: tiers[i]! })) };
        });
      }
      return out;
    },
  };
}
