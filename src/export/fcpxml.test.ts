import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from '../core/types.js';
import type { LaidOutGroup, LaidOutWord, Timeline } from '../core/types.js';
import { TEXT_MIDDLE_EM, faceName, fcpxml, frameDuration } from './fcpxml.js';

const word = (index: number, text: string, over: Partial<LaidOutWord> = {}): LaidOutWord => ({
  text, tier: 'normal', startMs: 1000 + index * 300, endMs: 1250 + index * 300, x: 860, y: 540, width: 200, ascent: 40, descent: 10,
  fontFamily: 'Inter', fontWeight: 700, fontStyle: 'italic', fontSizePx: 100, color: '#FFFFFF', line: 0, index, ...over,
});
const timeline = (fps: number, words: LaidOutWord[], style?: LaidOutGroup['style']): Timeline => ({
  version: 1, video: { path: '/clips/my talk.mp4', width: 1920, height: 1080, fps, durationMs: 10000, hasAudio: true },
  style: { ...DEFAULT_STYLE, animation: 'fade', upcoming: 'hidden' }, baseColor: '#FFFFFF', accentColor: null,
  groups: [{ id: 0, startMs: 1000, endMs: 3400, words, bbox: { x: 0, y: 0, w: 1, h: 1 }, region: { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' }, ...(style ? { style } : {}) }],
}) as unknown as Timeline;

describe('Final Cut export', () => {
  it('writes frame rates the way FCPXML does', () => {
    expect(frameDuration(29.97)).toEqual([1001, 30000]);
    expect(frameDuration(23.976)).toEqual([1001, 24000]);
    expect(frameDuration(59.94)).toEqual([1001, 60000]);
    expect(frameDuration(25)).toEqual([100, 2500]);
    expect(frameDuration(30)).toEqual([100, 3000]);
  });

  it('names faces', () => {
    expect(faceName(700, true)).toBe('Bold Italic');
    expect(faceName(400, true)).toBe('Italic');
    expect(faceName(400, false)).toBe('Regular');
    expect(faceName(650, false)).toBe('SemiBold');
  });

  it('makes one title per word: live text with its type, colour, tracking, place and time', () => {
    const xml = fcpxml(timeline(30, [word(0, 'garden', { color: '#F5C542', letterSpacingPx: -5 }), word(1, 'grows', { x: 100, y: 200, width: 100 })]));
    expect(xml.match(/<title /g)).toHaveLength(2);
    expect(xml).toContain('<fcpxml version="1.10">');
    expect(xml).toContain('src="file:///clips/my%20talk.mp4"');
    expect(xml).toContain('frameDuration="100/3000s" width="1920" height="1080"');
    expect(xml).toContain('font="Inter" fontSize="100" fontFace="Bold Italic" fontColor="0.961 0.773 0.259 1" bold="1" italic="1" kerning="-5" alignment="center"');
    // a word centred in the frame, its middle 0.35 em above the baseline
    expect(xml).toContain(`<adjust-transform position="0 ${(TEXT_MIDDLE_EM * 100 / 1080 * 100).toFixed(3).replace(/0+$/, '')}"/>`);
    // percent of the frame HEIGHT on both axes, from the centre, y up
    expect(xml).toContain('<adjust-transform position="-75 34.722"/>'); // x: (150 − 960) / 1080; y: (540 − 165) / 1080
    expect(xml).toMatch(/lane="1" offset="\d+\/3000s"/);
    expect(xml).toContain('lane="2"'); // words of one caption overlap in time: one lane each
    expect(xml).toContain('<fadeIn type="linear"');
    expect(xml).toContain('<fadeOut type="linear"');
  });

  it('keeps every time on the frame grid', () => {
    const xml = fcpxml(timeline(29.97, [word(0, 'frame')]));
    const times = [...xml.matchAll(/(?:offset|duration|start)="(\d+)\/30000s"/g)].map((m) => Number(m[1]));
    expect(times.length).toBeGreaterThan(4);
    for (const t of times) expect(t % 1001).toBe(0);
  });

  it('escapes what XML must escape, and is well formed', () => {
    const xml = fcpxml(timeline(30, [word(0, 'R&D'), word(1, '<now>'), word(2, '"quoted"'), word(3, 'don’t')]));
    expect(xml).toContain('R&amp;D');
    expect(xml).toContain('&lt;now&gt;');
    expect(xml).not.toMatch(/name="[^"]*"quoted""/);
    if (spawnSync('xmllint', ['--version']).status === 0) {
      const dir = mkdtempSync(join(tmpdir(), 'cinecap-fcpxml-'));
      try {
        const file = join(dir, 'a.fcpxml');
        writeFileSync(file, xml);
        expect(() => execFileSync('xmllint', ['--noout', file], { stdio: 'pipe' })).not.toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('a plain caption has no fades: it swaps whole', () => {
    const xml = fcpxml(timeline(30, [word(0, 'plain'), word(1, 'line')], { plain: true }));
    expect(xml).not.toContain('<adjust-blend>');
  });
});
