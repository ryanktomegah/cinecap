// Proof script: burn captions onto a fixture clip + write a ProRes 4444 overlay, report speed.
//   pnpm tsx test/render/burn.ts <outDir> [words.json] [animation] [--landscape] [--preset=medium]
//     [--look=<preset name from src/presets.ts>] [--only=burn|mov|webm]
// words.json: [{ text, startMs, endMs }] (e.g. from a local whisper run; never commit footage-derived
// transcripts). Without it the synthetic SAMPLE_GROUPS are used.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_STYLE, type AnimationStyle, type StyleOptions, type Tier } from '../../src/core/types.js';
import { PRESETS } from '../../src/presets.js';
import { renderVideo, type RenderStats } from '../../src/render/encode.js';
import { buildTimeline, LANDSCAPE, PORTRAIT, SAMPLE_GROUPS, type FixtureGroup } from './fixtures.js';
import { canvasMeasure, REPO, registerBundledFonts, registerTestFonts } from './canvas-env.js';

const pos = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flags = process.argv.slice(2).filter((a) => a.startsWith('--'));
const outDir = resolve(pos[0] ?? 'out/burn');
const wordsFile = pos[1];
const animation = (pos[2] ?? 'pop') as AnimationStyle;
const landscape = flags.includes('--landscape');
const preset = flags.find((f) => f.startsWith('--preset='))?.slice(9) ?? 'medium';
const only = flags.find((f) => f.startsWith('--only='))?.slice(7);
const look = flags.find((f) => f.startsWith('--look='))?.slice(7);
mkdirSync(outDir, { recursive: true });

const STOP = new Set(
  'a an the of to in on at by for and or but is are was were be am i my we our you your she he her his it its that which this with as from into than more only'.split(' '),
);

function autoGroups(words: { text: string; startMs: number; endMs: number }[]): FixtureGroup[] {
  const groups: { text: string; startMs: number; endMs: number }[][] = [];
  let cur: typeof words = [];
  for (const w of words) {
    const prev = cur[cur.length - 1];
    const chars = cur.reduce((s, x) => s + x.text.length + 1, 0) + w.text.length;
    const brk =
      prev && (cur.length >= 4 || chars > 22 || w.startMs - prev.endMs > 450 || (/[.,!?]$/.test(prev.text) && cur.length >= 2));
    if (brk) {
      groups.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) groups.push(cur);
  return groups.map((ws, gi) => {
    const next = groups[gi + 1]?.[0];
    const last = ws[ws.length - 1]!;
    const endMs = next ? next.startMs : last.endMs + 600;
    const plain = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}%]/gu, '');
    let keyIdx = -1;
    let best = 0;
    ws.forEach((w, i) => {
      const p = plain(w.text);
      if (STOP.has(p)) return;
      const score = p.length + (/\d/.test(p) ? 10 : 0);
      if (score >= 5 && score > best) {
        best = score;
        keyIdx = i;
      }
    });
    const tiers: Tier[] = ws.map((w, i) => (i === keyIdx ? 'key' : STOP.has(plain(w.text)) ? 'minor' : 'normal'));
    const lines = ws.map((_, i) => {
      if (keyIdx < 0) return ws.length <= 2 ? 0 : i < 2 ? 0 : 1;
      return i < keyIdx ? 0 : i === keyIdx ? (keyIdx === 0 ? 0 : 1) : (keyIdx === 0 ? 1 : 2);
    });
    return {
      startMs: ws[0]!.startMs,
      endMs,
      words: ws.map((w, i) => [w.text, tiers[i]!, w.startMs, w.endMs, lines[i]!] as FixtureGroup['words'][number]),
    };
  });
}

let family = registerTestFonts();
let style: Partial<StyleOptions> = { animation };
let resolveWeight: ((f: string, w: number, i: boolean) => number) | undefined;
if (look) {
  // A v2 look: the preset's style for this frame shape, fonts registered like the pipeline does.
  const p = PRESETS[look];
  if (!p) throw new Error(`Unknown look ${look}`);
  await registerBundledFonts();
  const { resolveFace } = await import('../../src/layout/fonts.js');
  resolveWeight = (f, w, i) => resolveFace(f, w, i).weight;
  let s: StyleOptions = { ...DEFAULT_STYLE };
  for (const l of [p.style, landscape ? p.landscape : p.portrait]) if (l) s = { ...s, ...l, shadow: { ...s.shadow, ...l.shadow } };
  style = s;
  family = s.font1;
}
const video = { ...(landscape ? LANDSCAPE : PORTRAIT) };
video.path = join(REPO, video.path);
if (!existsSync(video.path)) throw new Error(`Fixture missing: ${video.path}`);
const groups =
  wordsFile && existsSync(wordsFile)
    ? autoGroups(JSON.parse(readFileSync(wordsFile, 'utf8')) as { text: string; startMs: number; endMs: number }[])
    : SAMPLE_GROUPS;
const timeline = buildTimeline(groups, {
  video,
  measure: canvasMeasure(),
  family,
  style,
  resolveWeight,
  ...(look && landscape ? { centerX: 0.7, centerY: 0.5 } : {}),
});
const name = look ?? animation;
writeFileSync(join(outDir, `timeline-${landscape ? 'landscape' : 'portrait'}-${name}.json`), JSON.stringify(timeline, null, 2));

async function run(output: string, mode: 'burn' | 'overlay') {
  let stats: RenderStats | undefined;
  await renderVideo(timeline, { output, mode, preset, onStats: (s) => (stats = s) });
  console.log(`${mode.padEnd(7)} ${output}\n        ${JSON.stringify(stats)}`);
}

const tag = `${landscape ? 'landscape' : 'portrait'}-${name}`;
if (!only || only === 'burn') await run(join(outDir, `burn-${tag}.mp4`), 'burn');
if (!only || only === 'mov') await run(join(outDir, `overlay-${tag}.mov`), 'overlay');
if (only === 'webm') await run(join(outDir, `overlay-${tag}.webm`), 'overlay');
