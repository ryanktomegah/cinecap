import { describe, expect, it, vi } from 'vitest';
import type { CaptionGroup, Tier } from '../core/types.js';
import { assignHeuristic } from './emphasis.js';
import { llmEmphasis, parseTierReply } from './llm.js';

const KEY = 'sk-test-SECRET-123';

function group(id: number, text: string): CaptionGroup {
  const words = text.split(' ').map((t, i) => ({ text: t, startMs: id * 1000 + i * 200, endMs: id * 1000 + i * 200 + 150, confidence: null, tier: 'normal' as Tier }));
  return { id, startMs: words[0]!.startMs, endMs: words.at(-1)!.endMs, words };
}

const groups = [group(0, 'a large language model'), group(1, 'this arc to life'), group(2, 'and you pay her.')];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const openaiReply = (content: string) => jsonResponse({ choices: [{ message: { content } }] });
const anthropicReply = (text: string) => jsonResponse({ content: [{ type: 'text', text }] });

const goodTiers = {
  groups: [
    { id: 0, tiers: ['minor', 'key', 'normal', 'key'] },
    { id: 1, tiers: ['minor', 'key', 'minor', 'key'] },
    { id: 2, tiers: ['minor', 'minor', 'key', 'minor'] },
  ],
};

const tiersOf = (gs: CaptionGroup[]) => gs.map((g) => g.words.map((w) => w.tier));

describe('llmEmphasis', () => {
  it('OpenAI-compatible: one request, applies tiers, sends key only as a Bearer header', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => openaiReply(JSON.stringify(goodTiers)));
    const p = llmEmphasis({ provider: 'openai', model: 'gpt-x', apiKey: KEY, baseUrl: 'http://localhost:11434/v1/', fetch: fetch as unknown as typeof globalThis.fetch });
    const out = await p.assign(groups, 'en');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(String(init!.body)).not.toContain(KEY);
    const body = JSON.parse(String(init!.body));
    expect(body.model).toBe('gpt-x');
    expect(body.messages[1].content).toContain('"words":["a","large","language","model"]');
    expect(tiersOf(out)).toEqual(goodTiers.groups.map((g) => g.tiers));
    expect(p.name).toBe('llm:openai:gpt-x');
    // timing untouched
    expect(out.map((g) => g.words.map((w) => w.startMs))).toEqual(groups.map((g) => g.words.map((w) => w.startMs)));
  });

  it('Anthropic Messages API: headers, endpoint, fenced JSON tolerated', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => anthropicReply('```json\n' + JSON.stringify(goodTiers) + '\n```'));
    const out = await llmEmphasis({ provider: 'anthropic', model: 'claude-x', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch }).assign(groups, 'en');
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const h = init!.headers as Record<string, string>;
    expect(h['x-api-key']).toBe(KEY);
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(JSON.parse(String(init!.body)).system).toMatch(/minor/);
    expect(tiersOf(out)[0]).toEqual(['minor', 'key', 'normal', 'key']);
  });

  it('chunks requests at 60 groups', async () => {
    const many = Array.from({ length: 130 }, (_, i) => group(i, 'big house'));
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const ids: number[] = JSON.parse(JSON.parse(String(init!.body)).messages[1].content.split('\n')[1]).groups.map((g: { id: number }) => g.id);
      return openaiReply(JSON.stringify({ groups: ids.map((id) => ({ id, tiers: ['normal', 'key'] })) }));
    });
    const out = await llmEmphasis({ provider: 'openai', model: 'm', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch }).assign(many, 'en');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(out.every((g) => g.words[1]!.tier === 'key')).toBe(true);
  });

  it('falls back to the heuristic per group when lengths or values are wrong', async () => {
    const bad = { groups: [{ id: 0, tiers: ['minor', 'key'] }, { id: 1, tiers: ['minor', 'huge', 'minor', 'key'] }, goodTiers.groups[2]] };
    const fallbacks: string[] = [];
    const fetch = vi.fn(async () => openaiReply(JSON.stringify(bad)));
    const out = await llmEmphasis({ provider: 'openai', model: 'm', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch, onFallback: (r) => fallbacks.push(r) }).assign(groups, 'en');
    const h = assignHeuristic(groups, 'en');
    expect(tiersOf(out)[0]).toEqual(tiersOf(h)[0]);
    expect(tiersOf(out)[1]).toEqual(tiersOf(h)[1]);
    expect(tiersOf(out)[2]).toEqual(goodTiers.groups[2]!.tiers);
    expect(fallbacks.length).toBe(2);
  });

  it('falls back on HTTP errors and invalid JSON without leaking the key', async () => {
    for (const res of [jsonResponse({ error: `bad key ${KEY}` }, 401), openaiReply('not json at all')]) {
      const fallbacks: string[] = [];
      const fetch = vi.fn(async () => res);
      const out = await llmEmphasis({ provider: 'openai', model: 'm', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch, onFallback: (r) => fallbacks.push(r) }).assign(groups, 'en');
      expect(tiersOf(out)).toEqual(tiersOf(assignHeuristic(groups, 'en')));
      expect(fallbacks.join(' ')).not.toContain(KEY);
    }
  });

  it('redacts the key from network error messages', async () => {
    const fallbacks: string[] = [];
    const fetch = vi.fn(async () => {
      throw new Error(`connect failed for ${KEY}`);
    });
    await llmEmphasis({ provider: 'anthropic', model: 'm', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch, onFallback: (r) => fallbacks.push(r) }).assign(groups, 'en');
    expect(fallbacks[0]).toContain('***');
    expect(fallbacks[0]).not.toContain(KEY);
  });

  it('times out and falls back', async () => {
    const fallbacks: string[] = [];
    const fetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    );
    const out = await llmEmphasis({ provider: 'openai', model: 'm', apiKey: KEY, timeoutMs: 20, fetch: fetch as unknown as typeof globalThis.fetch, onFallback: (r) => fallbacks.push(r) }).assign(groups, 'en');
    expect(fallbacks[0]).toMatch(/timeout/);
    expect(tiersOf(out)).toEqual(tiersOf(assignHeuristic(groups, 'en')));
  });

  it('passes the key budget to the model and enforces it on the reply', async () => {
    const greedy = { groups: [{ id: 0, tiers: ['key', 'key', 'key', 'key'] }, { id: 1, tiers: ['minor', 'normal', 'minor', 'normal'] }, goodTiers.groups[2]] };
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => openaiReply(JSON.stringify(greedy)));
    const out = await llmEmphasis({ provider: 'openai', model: 'm', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch }).assign(groups, 'en', { maxKeyWords: 1 });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).messages[1].content).toMatch(/at most 1 "key"/);
    // four keys demoted to the heuristic's strongest one
    expect(out[0]!.words.filter((w) => w.tier === 'key').map((w) => w.text)).toEqual(
      assignHeuristic([groups[0]!], 'en', 1)[0]!.words.filter((w) => w.tier === 'key').map((w) => w.text),
    );
    // a page the model left without a key gets the heuristic's key
    expect(out[1]!.words.filter((w) => w.tier === 'key').length).toBe(1);
    expect(out[2]!.words.map((w) => w.tier)).toEqual(goodTiers.groups[2]!.tiers);
  });

  it('does not call the network for zero groups', async () => {
    const fetch = vi.fn();
    expect(await llmEmphasis({ provider: 'openai', model: 'm', apiKey: KEY, fetch: fetch as unknown as typeof globalThis.fetch }).assign([], 'en')).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('parseTierReply', () => {
  it('extracts the JSON object and skips malformed entries', () => {
    const m = parseTierReply('Sure! {"groups":[{"id":3,"tiers":["key"]},{"id":"x","tiers":[]},{"id":4,"tiers":["loud"]}]} done');
    expect([...m.entries()]).toEqual([[3, ['key']]]);
  });
  it('throws when there is no JSON', () => {
    expect(() => parseTierReply('nope')).toThrow();
  });
});
