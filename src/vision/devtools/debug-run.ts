// Dev tool (not part of the public API): run the vision stage on clips and write proof artefacts.
//   pnpm exec tsx src/vision/devtools/debug-run.ts <outDir> <clip.mp4>...
// Per clip: <name>.scene.json, <name>.debug.jpg (frames with face boxes + auto Region + palette +
// base/accent sample), and timings in timings.json.
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import type { CaptionGroup, Region, SceneAnalysis } from '../../core/types.js';
import { analyzeScene, lastColorReason } from '../analyze.js';
import { sampleSize } from '../frames.js';
import { planAuto, chooseRegions } from '../regions.js';

async function grabFrame(path: string, tMs: number, w: number, h: number): Promise<Uint8Array> {
  const proc = spawn('ffmpeg', [
    '-v', 'error', '-ss', (tMs / 1000).toFixed(3), '-i', path, '-frames:v', '1',
    '-vf', `scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ]);
  const chunks: Buffer[] = [];
  for await (const c of proc.stdout as AsyncIterable<Buffer>) chunks.push(c);
  const buf = Buffer.concat(chunks);
  if (buf.length !== w * h * 3) throw new Error(`grabFrame got ${buf.length} bytes`);
  return new Uint8Array(buf);
}

function syntheticGroups(durationMs: number, every = 1500): CaptionGroup[] {
  const gs: CaptionGroup[] = [];
  for (let t = 0, id = 0; t < durationMs; t += every, id++) {
    gs.push({ id, startMs: t, endMs: Math.min(durationMs, t + every), words: [] });
  }
  return gs;
}

async function renderDebug(scene: SceneAnalysis, out: string, reason: string): Promise<void> {
  const { width: fw, height: fh } = sampleSize(scene.video.width, scene.video.height, 480);
  const n = 4;
  const gap = 8;
  const footer = 150;
  const W = n * fw + (n + 1) * gap;
  const H = fh + 2 * gap + footer;
  const cv = createCanvas(W, H);
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, W, H);
  const plan = planAuto(scene);
  const times = Array.from({ length: n }, (_, i) => Math.round(((i + 0.5) * scene.video.durationMs) / n));
  for (let i = 0; i < n; i++) {
    const t = times[i]!;
    const rgb = await grabFrame(scene.video.path, t, fw, fh);
    const rgba = new Uint8ClampedArray(fw * fh * 4);
    for (let p = 0; p < fw * fh; p++) {
      rgba[p * 4] = rgb[p * 3]!;
      rgba[p * 4 + 1] = rgb[p * 3 + 1]!;
      rgba[p * 4 + 2] = rgb[p * 3 + 2]!;
      rgba[p * 4 + 3] = 255;
    }
    const ox = gap + i * (fw + gap);
    const oy = gap;
    ctx.putImageData(new ImageData(rgba, fw, fh), ox, oy);
    // Nearest face sample.
    const sample = scene.faces.reduce((a, b) => (Math.abs(b.tMs - t) < Math.abs(a.tMs - t) ? b : a), scene.faces[0]!);
    ctx.lineWidth = 3;
    for (const f of sample?.faces ?? []) {
      ctx.strokeStyle = '#00ff66';
      ctx.strokeRect(ox + f.x * fw, oy + f.y * fh, f.w * fw, f.h * fh);
      ctx.fillStyle = '#00ff66';
      ctx.font = 'bold 14px sans-serif';
      ctx.fillText(f.score.toFixed(2), ox + f.x * fw + 2, oy + f.y * fh - 4);
    }
    ctx.lineWidth = 2;
    for (const tr of (scene.textRegions ?? []).filter((r) => t >= r.fromMs && t < r.toMs)) {
      ctx.strokeStyle = '#00e5ff';
      ctx.strokeRect(ox + tr.x * fw, oy + tr.y * fh, tr.w * fw, tr.h * fh);
      ctx.fillStyle = '#00e5ff';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText('text', ox + tr.x * fw + 2, oy + (tr.y + tr.h) * fh + 12);
    }
    ctx.lineWidth = 3;
    const seg = plan.find((s) => t >= s.startMs && t < s.endMs) ?? plan[plan.length - 1];
    if (seg) {
      const r: Region = seg.region;
      ctx.setLineDash([8, 5]);
      ctx.strokeStyle = '#ff3b30';
      ctx.strokeRect(ox + r.x * fw, oy + r.y * fh, r.w * fw, r.h * fh);
      ctx.setLineDash([]);
      // Sample caption inside the region honouring align/vAlign.
      // Reference "float" look sizes: base 0.066 × width (portrait) / 0.036 (landscape), key 2.6×.
      const size = fw * (fh > fw ? 0.066 : 0.036);
      const lines: Array<[string, string, number]> = [
        ['Success or', scene.baseColor, size],
        ['death.', scene.accentColor ?? scene.baseColor, size * 2.6],
      ];
      const blockH = lines.reduce((a, l) => a + l[2] * 1.1, 0);
      let y = oy + r.y * fh + (r.vAlign === 'top' ? 0 : r.vAlign === 'bottom' ? r.h * fh - blockH : (r.h * fh - blockH) / 2);
      for (const [txt, col, sz] of lines) {
        ctx.font = `${col === scene.baseColor && sz === size ? 500 : 800} ${sz}px sans-serif`;
        const tw = ctx.measureText(txt).width;
        const x = r.align === 'left' ? ox + r.x * fw : r.align === 'right' ? ox + (r.x + r.w) * fw - tw : ox + (r.x + r.w / 2) * fw - tw / 2;
        y += sz;
        ctx.shadowColor = 'rgba(0,0,0,0.6)';
        ctx.shadowBlur = 10;
        ctx.fillStyle = col;
        ctx.fillText(txt, x, y);
        ctx.shadowBlur = 0;
        y += sz * 0.1;
      }
      ctx.fillStyle = '#fff';
      ctx.font = '12px sans-serif';
      ctx.fillText(`t=${t}ms  ${seg.rule}`, ox + 4, oy + fh - 6);
    }
  }
  // Footer: palette + colours.
  const fy = fh + 2 * gap;
  let x = gap;
  const sw = (W - 2 * gap) * 0.55;
  for (const s of scene.palette) {
    const w = Math.max(2, s.weight * sw);
    ctx.fillStyle = s.hex;
    ctx.fillRect(x, fy, w, 50);
    ctx.fillStyle = '#ddd';
    ctx.font = '11px sans-serif';
    ctx.fillText(`${s.hex} ${(s.weight * 100).toFixed(0)}%`, x, fy + 64);
    x += w;
  }
  const cx = gap + sw + 30;
  ctx.fillStyle = scene.baseColor;
  ctx.fillRect(cx, fy, 60, 50);
  ctx.fillStyle = scene.accentColor ?? '#111';
  ctx.fillRect(cx + 70, fy, 60, 50);
  if (!scene.accentColor) {
    ctx.strokeStyle = '#666';
    ctx.strokeRect(cx + 70, fy, 60, 50);
  }
  ctx.fillStyle = '#ddd';
  ctx.font = '12px sans-serif';
  ctx.fillText(`base ${scene.baseColor}`, cx, fy + 64);
  ctx.fillText(`accent ${scene.accentColor ?? 'null'}`, cx + 70, fy + 80);
  ctx.fillText(`cuts: ${scene.cuts.join(', ') || 'none'}   text regions: ${(scene.textRegions ?? []).map((r) => `${r.fromMs}-${r.toMs} y${r.y.toFixed(2)}-${(r.y + r.h).toFixed(2)}`).join(', ') || 'none'}`.slice(0, 230), gap, fy + 100);
  ctx.fillText(reason, gap, fy + 120);
  ctx.fillText(`segments: ${plan.map((s) => `${s.startMs}-${s.endMs} ${s.rule}`).join(' | ')}`.slice(0, 260), gap, fy + 140);
  await writeFile(out, await cv.encode('jpeg', 88));
}

const [outDir, ...clips] = process.argv.slice(2);
if (!outDir || clips.length === 0) {
  console.error('usage: debug-run.ts <outDir> <clip>...');
  process.exit(1);
}
await mkdir(outDir, { recursive: true });
const timings: Record<string, unknown> = {};
for (const clip of clips) {
  const name = basename(clip).replace(/\.[^.]+$/, '');
  const t0 = performance.now();
  const scene = await analyzeScene(clip, { noCache: true });
  const coldMs = Math.round(performance.now() - t0);
  const reason = lastColorReason;
  const t1 = performance.now();
  const cacheDir = join(outDir, '.cache');
  await analyzeScene(clip, { cacheDir }); // populate
  const t2 = performance.now();
  await analyzeScene(clip, { cacheDir }); // hit
  const warmMs = Math.round(performance.now() - t2);
  const groups = syntheticGroups(scene.video.durationMs);
  const t3 = performance.now();
  const regions = chooseRegions(groups, scene, 'auto');
  const regionsMs = Math.round((performance.now() - t3) * 1000) / 1000;
  const withFace = scene.faces.filter((f) => f.faces.length > 0).length;
  timings[name] = {
    coldAnalyzeMs: coldMs,
    cacheHitMs: warmMs,
    cacheFillMs: Math.round(t2 - t1),
    chooseRegionsMs: regionsMs,
    videoMs: scene.video.durationMs,
    samples: scene.faces.length,
    samplesWithFace: withFace,
  };
  await writeFile(join(outDir, `${name}.scene.json`), JSON.stringify(scene, null, 2));
  await writeFile(
    join(outDir, `${name}.regions.json`),
    JSON.stringify({ plan: planAuto(scene).map(({ startMs, endMs, rule, region, speaker }) => ({ startMs, endMs, rule, region, speaker })), groups: groups.map((g, i) => ({ id: g.id, startMs: g.startMs, region: regions[i] })) }, null, 2),
  );
  await renderDebug(scene, join(outDir, `${name}.debug.jpg`), reason);
  console.log(name, JSON.stringify(timings[name]), 'base', scene.baseColor, 'accent', scene.accentColor, reason);
}
await writeFile(join(outDir, 'timings.json'), JSON.stringify(timings, null, 2));
