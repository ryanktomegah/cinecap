// OWNER: Speech team. whisper.cpp ggml model management: resolve, download once, cache.
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/**
 * Turbo, quantized: about the size of `small` (574 MB against 488 MB), faster than it on Apple
 * Silicon and far better at hearing words. `-m small` remains for slow, CPU-only machines.
 */
export const DEFAULT_MODEL = 'large-v3-turbo-q5_0';
export const MODEL_BASE_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

/** whisper.cpp `--dtw` presets (alignment heads per model). */
const DTW_PRESETS = new Set([
  'tiny', 'tiny.en', 'base', 'base.en', 'small', 'small.en', 'medium', 'medium.en',
  'large.v1', 'large.v2', 'large.v3', 'large.v3.turbo',
]);

export function defaultCacheDir(): string {
  return process.env.CINECAP_CACHE_DIR || join(homedir(), '.cache', 'cinecap');
}

/** True when `model` names a file rather than a model name. */
export function isModelPath(model: string): boolean {
  return model.includes('/') || model.includes('\\') || model.endsWith('.bin');
}

/**
 * The `--dtw` preset matching a model name or file ("small", "ggml-large-v3-turbo-q5_0.bin" →
 * "large.v3.turbo"), or null when unknown (DTW is then skipped and legacy timestamps are used).
 */
export function dtwPresetFor(model: string): string | null {
  let name = basename(model).replace(/\.bin$/, '').replace(/^ggml-/, '');
  name = name.replace(/-q\d(_\d|_k)?$/i, '').replace(/-(f16|f32)$/i, '');
  const preset = name.replace(/-/g, '.');
  return DTW_PRESETS.has(preset) ? preset : null;
}

export interface ModelProgress {
  receivedBytes: number;
  totalBytes: number | null;
}

/**
 * Path to the ggml model, downloading `ggml-<name>.bin` into `<cacheDir>/models` on first use.
 * Download streams to a `.part` file and is renamed into place only when complete.
 */
export async function ensureModel(
  model: string,
  cacheDir: string,
  onProgress?: (p: ModelProgress) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (isModelPath(model)) {
    if (!existsSync(model)) throw new Error(`Whisper model file not found: ${model}`);
    return model;
  }
  if (!/^[a-z0-9][a-z0-9.\-_]*$/i.test(model)) throw new Error(`Invalid whisper model name: ${model}`);
  const dir = join(cacheDir, 'models');
  const file = join(dir, `ggml-${model}.bin`);
  if (existsSync(file) && (await stat(file)).size > 1_000_000) return file;
  await mkdir(dir, { recursive: true });

  const url = `${MODEL_BASE_URL}/ggml-${model}.bin`;
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Could not download whisper model "${model}" (HTTP ${res.status}) from ${url}`);
  const total = Number(res.headers.get('content-length')) || null;
  const part = `${file}.${process.pid}.part`;
  const out = createWriteStream(part);
  let received = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
      onProgress?.({ receivedBytes: received, totalBytes: total });
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    if (total != null && received !== total) throw new Error(`Model download truncated (${received}/${total} bytes)`);
    await rename(part, file);
  } catch (err) {
    out.destroy();
    await rm(part, { force: true });
    throw err;
  }
  return file;
}

/** Default progress printer for model downloads (stderr, one line, throttled). */
export function stderrDownloadProgress(model: string): (p: ModelProgress) => void {
  let last = -1;
  return ({ receivedBytes, totalBytes }) => {
    const mb = (b: number) => (b / 1e6).toFixed(0);
    const pct = totalBytes ? Math.floor((receivedBytes / totalBytes) * 100) : -1;
    if (pct === last) return;
    if (pct >= 0 && !process.stderr.isTTY && pct % 10 !== 0) return;
    if (pct < 0 && receivedBytes - last * 1e6 < 5e6) return;
    last = pct < 0 ? receivedBytes / 1e6 : pct;
    const line = totalBytes
      ? `cinecap: downloading whisper model ${model}: ${pct}% (${mb(receivedBytes)}/${mb(totalBytes)} MB)`
      : `cinecap: downloading whisper model ${model}: ${mb(receivedBytes)} MB`;
    process.stderr.write(process.stderr.isTTY ? `\r${line}` : `${line}\n`);
    if (pct === 100 && process.stderr.isTTY) process.stderr.write('\n');
  };
}
