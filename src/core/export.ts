import type { CaptionGroup } from './types.js';

function stamp(ms: number, sep: ',' | '.'): string {
  const t = Math.max(0, Math.round(ms));
  const h = Math.floor(t / 3_600_000);
  const m = Math.floor((t % 3_600_000) / 60_000);
  const s = Math.floor((t % 60_000) / 1000);
  const r = t % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}${sep}${p(r, 3)}`;
}

const groupText = (g: CaptionGroup) => g.words.map((w) => w.text).join(' ');

/** Plain SRT, one cue per caption group (for platforms that want a sidecar file). */
export function toSrt(groups: CaptionGroup[]): string {
  return groups
    .map((g, i) => `${i + 1}\n${stamp(g.startMs, ',')} --> ${stamp(g.endMs, ',')}\n${groupText(g)}\n`)
    .join('\n');
}

/** WebVTT with per-word timestamps (karaoke tags) so players can highlight words. */
export function toVtt(groups: CaptionGroup[]): string {
  const cues = groups.map((g) => {
    const body = g.words
      .map((w, i) => (i === 0 ? w.text : `<${stamp(w.startMs, '.')}>${w.text}`))
      .join(' ');
    return `${stamp(g.startMs, '.')} --> ${stamp(g.endMs, '.')}\n${body}\n`;
  });
  return `WEBVTT\n\n${cues.join('\n')}`;
}
