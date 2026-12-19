import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dtwPresetFor, ensureModel, isModelPath } from './models.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'cinecap-models-test-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function streamResponse(chunks: Uint8Array[], contentLength?: number): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  const headers = new Headers();
  if (contentLength != null) headers.set('content-length', String(contentLength));
  return new Response(body, { status: 200, headers });
}

describe('dtwPresetFor', () => {
  it('maps model names and files to whisper.cpp DTW presets', () => {
    expect(dtwPresetFor('small')).toBe('small');
    expect(dtwPresetFor('base.en')).toBe('base.en');
    expect(dtwPresetFor('large-v3-turbo')).toBe('large.v3.turbo');
    expect(dtwPresetFor('/models/ggml-large-v3-turbo-q5_0.bin')).toBe('large.v3.turbo');
    expect(dtwPresetFor('/models/ggml-medium-q8_0.bin')).toBe('medium');
    expect(dtwPresetFor('my-finetune.bin')).toBeNull();
  });

  it('tells paths from names', () => {
    expect(isModelPath('small')).toBe(false);
    expect(isModelPath('./ggml-small.bin')).toBe(true);
  });
});

describe('ensureModel', () => {
  it('downloads once with progress, renames atomically, then reuses the file', async () => {
    const dir = tmp();
    const chunk = new Uint8Array(700_000).fill(1);
    const fetch = vi.fn(async (_url: string | URL | Request) => streamResponse([chunk, chunk], 1_400_000));
    const progress: number[] = [];
    const path = await ensureModel('tiny', dir, (p) => progress.push(p.receivedBytes), fetch as unknown as typeof globalThis.fetch);
    expect(path).toBe(join(dir, 'models', 'ggml-tiny.bin'));
    expect(fetch.mock.calls[0]![0]).toBe('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin');
    expect(progress).toEqual([700_000, 1_400_000]);
    expect(readFileSync(path).length).toBe(1_400_000);
    expect(readdirSync(join(dir, 'models'))).toEqual(['ggml-tiny.bin']);
    await ensureModel('tiny', dir, undefined, fetch as unknown as typeof globalThis.fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves no partial file behind on a truncated download', async () => {
    const dir = tmp();
    const fetch = vi.fn(async () => streamResponse([new Uint8Array(10)], 5000));
    await expect(ensureModel('tiny', dir, undefined, fetch as unknown as typeof globalThis.fetch)).rejects.toThrow(/truncated/);
    expect(readdirSync(join(dir, 'models'))).toEqual([]);
  });

  it('reports HTTP errors and rejects unsafe names', async () => {
    const dir = tmp();
    const fetch = vi.fn(async () => new Response('nope', { status: 404 }));
    await expect(ensureModel('nope', dir, undefined, fetch as unknown as typeof globalThis.fetch)).rejects.toThrow(/HTTP 404/);
    await expect(ensureModel('../../etc', dir, undefined, fetch as unknown as typeof globalThis.fetch)).rejects.toThrow();
  });

  it('accepts an existing model path without downloading', async () => {
    const dir = tmp();
    const file = join(dir, 'ggml-custom.bin');
    writeFileSync(file, 'x');
    const fetch = vi.fn();
    expect(await ensureModel(file, dir, undefined, fetch as unknown as typeof globalThis.fetch)).toBe(file);
    expect(fetch).not.toHaveBeenCalled();
    await expect(ensureModel(join(dir, 'missing.bin'), dir)).rejects.toThrow(/not found/);
    expect(existsSync(join(dir, 'models'))).toBe(false);
  });
});
