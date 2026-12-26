// OWNER: Vision team. Scene cuts via ffmpeg's scene score on a low-res decode.
import { spawn } from 'node:child_process';
import { heldPicture, pictureLead } from '../core/picture.js';

export interface CutOptions {
  /** ffmpeg scene score threshold (0..1). Default 0.3. */
  threshold?: number;
  /** Cuts closer than this to the previous kept cut (or to the start/end) are dropped. Default 100. */
  minShotMs?: number;
  /** Frame rate of the video, for a picture that starts after its sound. Default 30. */
  fps?: number;
}

/** Extract pts_time values (seconds → ms) from ffmpeg showinfo stderr. */
export function parseShowinfo(stderr: string): number[] {
  const out: number[] = [];
  const re = /Parsed_showinfo[^\n]*?\bpts_time:\s*(-?[0-9.]+(?:e[-+]?\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr)) !== null) {
    const t = Number(m[1]);
    if (Number.isFinite(t)) out.push(Math.round(t * 1000));
  }
  return out;
}

/**
 * Enforce a minimum shot length: handheld whip-pans and flashes trigger bursts of scene scores;
 * a short minimum keeps only the first cut of a burst while retaining rapid edits.
 */
export function filterCuts(times: number[], durationMs: number, minShotMs: number): number[] {
  const sorted = [...times].sort((a, b) => a - b);
  const kept: number[] = [];
  let last = 0;
  for (const t of sorted) {
    if (t < minShotMs || t - last < minShotMs) continue;
    if (durationMs > 0 && durationMs - t < minShotMs) continue;
    kept.push(t);
    last = t;
  }
  return kept;
}

export async function detectCuts(path: string, durationMs: number, opts: CutOptions = {}): Promise<number[]> {
  const threshold = opts.threshold ?? 0.3;
  const leadS = await pictureLead(path, opts.fps || 30);
  const proc = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-nostdin', '-nostats', '-v', 'info',
      '-i', path,
      '-an', '-sn', '-dn',
      '-vf', `${leadS ? heldPicture(leadS, opts.fps || 30) + ',' : ''}scale=160:-2,select='gt(scene\\,${threshold})',showinfo`,
      '-f', 'null', '-',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (d: Buffer) => {
    stderr += d.toString();
    // Keep memory bounded on very long videos: drop non-showinfo lines as we go.
    if (stderr.length > 1_000_000) stderr = stderr.split('\n').filter((l) => l.includes('showinfo')).join('\n');
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', resolve);
  });
  if (code !== 0) throw new Error(`ffmpeg scene detection failed (${code}): ${stderr.slice(-2000)}`);
  return filterCuts(parseShowinfo(stderr), durationMs, opts.minShotMs ?? 100);
}
