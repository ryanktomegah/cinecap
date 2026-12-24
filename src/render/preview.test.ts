import { foregroundTimeline } from './foreground.js';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PORTRAIT, sampleTimeline } from '../../test/render/fixtures.js';
import { loadImage } from '@napi-rs/canvas';
import { mockMatte } from '../../test/render/mock-matte.js';
import { alphaPng, describeFontFile, writePreview } from './preview.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'cinecap-preview-'));
  dirs.push(d);
  return d;
};

describe('describeFontFile', () => {
  it('reads weight and style from file names', () => {
    expect(describeFontFile('Montserrat-Variable.ttf')).toEqual({ weight: '100 900', style: 'normal' });
    expect(describeFontFile('Montserrat-Italic-Variable.ttf')).toEqual({ weight: '100 900', style: 'italic' });
    expect(describeFontFile('Inter-SemiBold.ttf')).toEqual({ weight: '600', style: 'normal' });
    expect(describeFontFile('Inter-ExtraBoldItalic.otf')).toEqual({ weight: '800', style: 'italic' });
    expect(describeFontFile('Anton-Regular.ttf')).toEqual({ weight: '400', style: 'normal' });
    expect(describeFontFile('Geist-Bold.ttf')).toEqual({ weight: '700', style: 'normal' });
  });
});

describe('writePreview', () => {
  it('writes a self-contained folder: html, bundle, timeline (json + script), bundled fonts', async () => {
    const tl = sampleTimeline(PORTRAIT, 'cinematic');
    const out = tmp();
    const html = await writePreview(tl, out);
    expect(html).toBe(join(out, 'index.html'));
    const page = readFileSync(html, 'utf8');
    expect(page).toContain('src="timeline.js"');
    expect(page).toContain('src="cinecap-preview.js"');
    expect(page).toContain('id="style"');
    expect(page).toContain('id="ghost" type="checkbox"');
    expect(page).toMatch(/<video id="video" src="file:\/\/\/.*talk-portrait-25s\.mp4"/);
    // Montserrat resolved from assets/fonts/Montserrat without a fonts map.
    expect(page).toContain('@font-face{font-family:"Montserrat";src:url("fonts/Montserrat-Variable.ttf")');
    expect(readdirSync(join(out, 'fonts'))).toContain('Montserrat-Variable.ttf');
    expect(JSON.parse(readFileSync(join(out, 'timeline.json'), 'utf8'))).toEqual(foregroundTimeline(tl));
    const script = readFileSync(join(out, 'timeline.js'), 'utf8');
    expect(script.startsWith('window.__CINECAP__=')).toBe(true);
    const bundle = readFileSync(join(out, 'cinecap-preview.js'), 'utf8');
    expect(bundle.length).toBeGreaterThan(2000);
    expect(bundle).not.toMatch(/require\(|from"node:|@napi-rs/); // browser-only code
  });

  it('accepts a fonts map and can copy the video', async () => {
    const tl = sampleTimeline(PORTRAIT, 'pop', { family: 'My Font' });
    tl.video.path = join(process.cwd(), 'package.json'); // any file stands in for the video
    const out = tmp();
    const fontFile = join(process.cwd(), 'assets/fonts/Montserrat/Montserrat-Variable.ttf');
    await writePreview(tl, out, { fonts: { 'My Font': [{ path: fontFile, weight: '100 900' }] }, copyVideo: true });
    const page = readFileSync(join(out, 'index.html'), 'utf8');
    expect(page).toContain('font-family:"My Font"');
    expect(page).toContain('src="source.json"');
    expect(existsSync(join(out, 'source.json'))).toBe(true);
  });

  it('escapes "<" in the embedded timeline script', async () => {
    const tl = sampleTimeline(PORTRAIT, 'pop');
    tl.groups[0]!.words[0]!.text = '</script><b>';
    const out = tmp();
    await writePreview(tl, out);
    expect(readFileSync(join(out, 'timeline.js'), 'utf8')).not.toContain('</script>');
  });
});

describe('preview depth', () => {
  const behind = () => {
    const tl = sampleTimeline(PORTRAIT, 'fade');
    return { ...tl, groups: tl.groups.map((g) => ({ ...g, words: g.words.map((w) => ({ ...w, depth: 'behind' as const })) })) };
  };
  const readData = (out: string) => {
    const js = readFileSync(join(out, 'timeline.js'), 'utf8');
    return JSON.parse(js.slice(js.indexOf('=') + 1, js.lastIndexOf(';')));
  };

  it('alphaPng decodes to gray 255 with alpha = matte', async () => {
    const m = new Uint8Array([0, 64, 128, 255, 7, 200]);
    const img = await loadImage(alphaPng(m, 3, 2));
    expect([img.width, img.height]).toEqual([3, 2]);
    const { createCanvas } = await import('@napi-rs/canvas');
    const c = createCanvas(3, 2);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, 3, 2).data;
    expect([...m].map((_, i) => d[i * 4 + 3])).toEqual([...m]);
    expect(d[3 * 4]).toBe(255); // gray channel (opaque pixel)
  });

  it('ships the plan and one matte per frame with a word behind (same sample times as the render)', async () => {
    const tl = behind();
    const out = tmp();
    const mattes = mockMatte({ videoWidth: tl.video.width, videoHeight: tl.video.height, x: () => tl.video.width * 0.05 });
    await writePreview(tl, out, { mattes });
    const page = readFileSync(join(out, 'index.html'), 'utf8');
    expect(page).toContain('id="depth" type="checkbox" checked disabled');
    expect(page).toContain('id="depthBadge"');
    const { depth } = readData(out);
    expect(depth.plan.version).toBe(1);
    expect(depth.frames.length).toBeGreaterThan(10);
    expect(depth.frameMs).toBeCloseTo(1000 / tl.video.fps, 6);
    const files = readdirSync(join(out, 'depth'));
    expect(files.length).toBe(depth.frames.length);
    expect(files).toContain(`m${depth.frames[0]}.png`);
  }, 30_000); // decodes real frames + mattes; the default 5 s times out when the full suite runs in parallel

  it('says why depth is absent instead of silently drawing everything in front', async () => {
    const tl = behind();
    const out = tmp();
    await writePreview(tl, out);
    expect(readData(out).depth).toEqual({ unavailable: 'no person mattes for this video', inRender: false });
    // Mattes referenced but unreadable (vision openMattes missing / broken file): the render has
    // depth, the preview can't: say so.
    const ref = { path: join(out, 'missing.mattes'), width: 10, height: 10, fps: 30, spans: [] };
    const out2 = tmp();
    await writePreview({ ...tl, mattes: ref }, out2);
    expect(readData(out2).depth.inRender).toBe(true);
    const plain = tmp();
    await writePreview(sampleTimeline(PORTRAIT, 'fade'), plain);
    expect(readData(plain).depth.unavailable).toMatch(/no person mattes/);
  });
});
