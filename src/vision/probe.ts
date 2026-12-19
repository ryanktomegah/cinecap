// OWNER: Vision team. ffprobe → VideoInfo.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VideoInfo } from '../core/types.js';

const execFileAsync = promisify(execFile);

interface ProbeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  tags?: Record<string, string | undefined>;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number | string }>;
  disposition?: { attached_pic?: number };
}

export interface ProbeJson {
  streams?: ProbeStream[];
  format?: { duration?: string };
}

/** "30000/1001" → 29.97; "0/0" or garbage → null. */
export function parseRate(rate: string | undefined): number | null {
  if (!rate) return null;
  const [n, d] = rate.split('/');
  const num = Number(n);
  const den = d === undefined ? 1 : Number(d);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0 || num <= 0) return null;
  return num / den;
}

/** Rotation in degrees from display-matrix side data (preferred) or the legacy `rotate` tag. */
export function streamRotation(s: ProbeStream): number {
  for (const sd of s.side_data_list ?? []) {
    if (sd.rotation !== undefined && sd.rotation !== null) {
      const r = Number(sd.rotation);
      if (Number.isFinite(r)) return r;
    }
  }
  const tag = s.tags?.rotate;
  if (tag !== undefined) {
    const r = Number(tag);
    if (Number.isFinite(r)) return r;
  }
  return 0;
}

/** Pure part of probeVideo, unit-testable with synthetic ffprobe JSON. */
export function videoInfoFromProbe(path: string, j: ProbeJson): VideoInfo {
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!v || !v.width || !v.height) throw new Error(`No video stream found in ${path}`);
  const rot = ((Math.round(streamRotation(v) / 90) % 4) + 4) % 4; // quarter turns
  const swap = rot === 1 || rot === 3;
  const width = swap ? v.height : v.width;
  const height = swap ? v.width : v.height;
  const fps = parseRate(v.avg_frame_rate) ?? parseRate(v.r_frame_rate) ?? 30;
  const durS = Number(j.format?.duration ?? v.duration ?? NaN);
  const vDur = Number(v.duration ?? NaN);
  // Prefer the container duration; fall back to the video stream's.
  const seconds = Number.isFinite(durS) && durS > 0 ? durS : Number.isFinite(vDur) ? vDur : 0;
  return {
    path,
    width,
    height,
    fps: Math.round(fps * 1000) / 1000,
    durationMs: Math.round(seconds * 1000),
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  };
}

export async function probeVideo(path: string): Promise<VideoInfo> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path],
      { maxBuffer: 16 * 1024 * 1024 },
    ));
  } catch (err) {
    throw new Error(`ffprobe failed for ${path}: ${(err as Error).message}`);
  }
  return videoInfoFromProbe(path, JSON.parse(stdout) as ProbeJson);
}
