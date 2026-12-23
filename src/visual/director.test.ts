import { describe, expect, it } from 'vitest';
import type { CaptionGroup, Region, SceneAnalysis, Timeline } from '../core/types.js';
import { compactRegion, safeRect } from '../vision/regions.js';
import { DEFAULT_STYLE, SOCIAL_SAFE_AREA } from '../core/types.js';
import { layoutGroups } from '../layout/engine.js';
import { mergeStyle } from '../pipeline.js';
import { directEffects } from '../render/fx-director.js';
import { groupStyle, wordState } from '../render/animate.js';
import { adaptInk, blockInk, roomyRegion, ROOM, composeVisual, editorialRegion, interviewLight, planVisual } from './director.js';
import type { LaidOutGroup, LaidOutWord } from '../core/types.js';
import { passages, type Passage } from './story.js';

const scene: SceneAnalysis = {
  video: { path: '', width: 720, height: 1280, durationMs: 6000, hasAudio: true, fps: 30 },
  cuts: [], faces: [], baseColor: '#FFFFFF', accentColor: '#FFCA80', palette: [],
};
const room: Region = { x: 0.1, y: 0.45, w: 0.75, h: 0.32, align: 'center', vAlign: 'middle' };
const line = (text: string, startMs = 0): CaptionGroup => ({
  id: startMs, startMs, endMs: startMs + 2000,
  words: text.split(' ').map((text, i) => ({ text, startMs: startMs + i * 320, endMs: startMs + i * 320 + 300,
    tier: i === 0 ? 'key' : 'normal', confidence: 0.94 })),
});
const arc: Passage = { startMs: 0, endMs: 2000, feeling: 'suspense', quiet: false, focusMs: 320 };
const plan = (g: CaptionGroup, beats: Passage[] = []) => planVisual([g], 'en', beats)[0]!;

describe('visual direction', () => {
  it('fits a shallow strip inside the reserved controls only if the whole shot is clear', () => {
    const safe = safeRect(true, SOCIAL_SAFE_AREA);
    const face = { x: 0.2, y: 0.12, w: 0.5, h: 0.46 };
    const moving = [face, { ...face, h: 0.48 }];
    const strip = compactRegion(safe, moving, [])!;
    expect(strip.y).toBeGreaterThan(0.6);
    expect(strip.y + strip.h).toBeLessThan(safe.b);
    expect(strip.w).toBeGreaterThan(0.6);
    expect(compactRegion(safe, moving, [strip])).toBeUndefined();
    expect(compactRegion(safe, [{ ...face, h: 0.53 }], [])).toBeUndefined();
    expect(compactRegion(safe, [{ ...face, y: 0.24 }], [])!.y).toBeLessThan(0.24);
  });

  it('uses only a matching timed word and rejects another edit or malformed beats', () => {
    const beat = { start: 0, end: 2, feeling: 'suspense', at: 0.32, focus: 'vanished', gesture: 'land', anchor: 'spoken word' };
    const data = { duration: 6, story: { beats: [beat] } };
    const g = line('Everything vanished.');
    expect(passages(data, 6000, g.words)).toEqual([arc]);
    expect(passages(data, 6000, line('Everything changed.').words)[0]?.focusMs).toBeUndefined();
    expect(() => passages(data, 8000, g.words)).toThrow(/same edit/);
    expect(() => passages({ duration: 6, story: { beats: [beat, beat] } }, 6000, g.words)).toThrow(/overlapping/);
    expect(() => passages({ duration: 6, story: { beats: [{ ...beat, feeling: 'bad' }] } }, 6000, [])).toThrow();
  });

  it('lets a measured story word override emphasis without changing the transcript', () => {
    const g = line('Everything vanished.');
    const p = plan(g, [arc]);
    expect(p.group.words.map(w => w.tier)).toEqual(['normal', 'key']);
    expect(g.words[0]?.tier).toBe('key');
    expect(composeVisual(p, room, scene, false).style.animation).toBe('focus');
    expect(composeVisual(p, room, scene, true).style.animation).toBe('slam');
    const warm = plan(g, [{ ...arc, feeling: 'warmth' }]);
    expect(composeVisual(warm, room, scene, false).style).toMatchObject({ animation: 'focus', font2: 'Instrument Serif' });
    expect(composeVisual(warm, room, scene, true).style.font2).toBeUndefined();
  });

  it('makes a matched comparison, a figure and fast speech visually distinct', () => {
    const pair = plan(line('Quality over quantity'));
    expect(pair.intent.role).toBe('contrast');
    expect(pair.group.words.map(w => w.tier)).toEqual(['key', 'minor', 'key']);
    const figure = plan(line('Only 17% agreed'));
    expect(figure.group.words[1]?.tier).toBe('key');
    const whole = composeVisual(figure, room, scene, false);
    const narrow = composeVisual(figure, { ...room, h: 0.08 }, scene, false);
    expect(whole.style.typeScale!.key!.size).toBeGreaterThan(narrow.style.typeScale!.key!.size);
    expect(narrow.decision.fit).toBe('tight');
    expect(composeVisual(plan({ ...line('One two'), endMs: 680 }), room, scene, false).decision.fit).toBe('fast');
    expect(plan(line('At 9 am')).intent.role).not.toBe('figure');
  });

  it('reads comparison and negation across a close page boundary, respecting sentences', () => {
    const role = (left: string, startMs: number) =>
      planVisual([line(left), line('than last year', startMs)], 'en', [])[1]!.intent.role;
    expect(role('We spent more', 1200)).toBe('contrast');
    expect(role('We spent more.', 1200)).toBe('speech');
    expect(role('We spent more', 2500)).toBe('speech');
    expect(planVisual([line('This is no'), line('danger', 1200)], 'en', [])[1]!.intent.feeling).toBe('neutral');
    const stat = plan(line('At 9 am 40%'));
    expect(stat.group.words.find(w => w.tier === 'key')?.text).toBe('40%');
  });

  it('respects quiet beats, background cues, French and negation', () => {
    expect(plan(line('Danger!'), [{ ...arc, quiet: true }]).intent.role).toBe('quiet');
    expect(plan(line('*Music*')).intent.role).toBe('quiet');
    expect(planVisual([line('Avec amour')], 'fr', [])[0]!.intent.role).toBe('reflection');
    expect(plan(line('No danger')).intent.feeling).toBe('neutral');
    expect(plan(line('Grief')).intent.role).toBe('quiet');
    const pair = planVisual([line('Danger!'), line('Crisis!', 2000)], 'en', []);
    expect(pair.map(p => p.restrained)).toEqual([false, true]);
  });

  it('replays a saved decision and preserves explicit styling and quiet passages', () => {
    const p = plan({ ...line('Everything changed.'), treatment: 'punch' }, [{ ...arc, quiet: true }]);
    const choice = composeVisual(p, room, scene, false);
    const style = mergeStyle(DEFAULT_STYLE, choice.style, { colorOverride: '#ABCDEF', animation: 'fade' });
    const timeline = layoutGroups([p.group], [room], scene, style);
    const g = timeline.groups[0]!;
    g.visual = choice.decision;
    directEffects(timeline);
    expect(g.words.every(w => w.fx?.length === 0 && w.color === '#ABCDEF')).toBe(true);
    const copy = JSON.parse(JSON.stringify(timeline)) as Timeline;
    expect(groupStyle(copy.style, copy.groups[0]!).animation).toBe('fade');
    expect(copy.groups[0]!.visual).toEqual(choice.decision);
    expect(adaptInk(g, {})).toBe(g);
    expect(adaptInk(g, { '0:0': { ring: 0.84, fill: 0.55 } }).style?.stroke?.enabled).not.toBe(true);
  });

  it('pairs clauses on two lines and keeps a compound focus intact after a pause', () => {
    const wide = { ...scene, video: { ...scene.video, width: 1920, height: 1080 } };
    const echo = plan(line('every artist, every writer.'));
    expect(echo.group.words.map(w => w.tier)).toEqual(['normal', 'key', 'normal', 'key']);
    const { style } = composeVisual(echo, room, wide, false);
    expect(style).toMatchObject({ font1: 'Poppins', font2: 'Playfair Display', phraseLines: [0, 2] });
    const t = layoutGroups([echo.group], [room], wide, mergeStyle(DEFAULT_STYLE, style));
    expect(t.groups[0]!.words.map(w => w.line)).toEqual([0, 0, 1, 1]);
    const g = line('So open source is');
    g.words[0]!.endMs = 90;
    for (const w of g.words.slice(1)) { w.startMs += 350; w.endMs += 350; }
    const compound = plan(g, [{...arc, focusMs: 670}]);
    expect(compound.group.words.map(w => w.tier)).toEqual(['normal', 'key', 'key', 'normal']);
    expect(compound.phraseLines).toEqual([0, 1, 3]);
  });

  it('keeps portrait anchors and uses a continuous shade only on a consistently bright side', () => {
    const wide = { ...scene, video: { ...scene.video, width: 1920, height: 1080 } };
    const r = { ...room, x: 0.05, w: 0.48, h: 0.58 };
    expect(editorialRegion(r, scene)).toBe(r);
    const t = layoutGroups([0, 2000, 4000].map(ms => line('Light', ms)), [editorialRegion(r, wide)], wide, DEFAULT_STYLE);
    const bright = { ring: 0.91, fill: 0.81 };
    const samples = { '0:0': bright, '2000:0': bright };
    expect(interviewLight(t, {})).toBeUndefined();
    expect(interviewLight(t, samples)).toBe('left');
    expect(adaptInk(t.groups[0]!, samples).words[0]!.color).toBe('#211D21');
    t.groups[1]!.region = room;
    expect(interviewLight(t, samples)).toBeUndefined();
  });

  it('lets display focus settle after the opacity ramp and holds the original timings', () => {
    const style = mergeStyle(DEFAULT_STYLE, { editorial: 'display', animation: 'focus', upcoming: 'hidden' });
    const g = layoutGroups([line('Remember')], [room], scene, style).groups[0]!;
    const w = g.words[0]!;
    const half = wordState(style, w, g, 100);
    expect(half.opacity).toBeCloseTo(0.48, 1);
    expect(half.dy).toBeLessThan(0);
    expect(wordState(style, w, g, 215).opacity).toBe(1);
    expect(wordState(style, w, g, 215).blur).toBeGreaterThan(0);
    expect(wordState(style, w, g, 510).blur).toBe(0);
    expect(wordState({ ...style, editorial: 'compact' }, w, g, 140).opacity).toBe(1);
    expect(w.startMs).toBe(0);
  });

  it('pulls into focus without growing outside the box or restarting at a cut', () => {
    const t = layoutGroups([line('Suddenly')], [room], scene, { ...DEFAULT_STYLE, animation: 'focus' });
    const g = t.groups[0]!, w = g.words[0]!;
    const a = wordState(t.style, w, g, 50);
    const b = wordState(t.style, w, { ...g, startMs: 250, animationStartMs: 0 }, 255);
    expect(a.blur).toBeGreaterThan(b.blur);
    expect(a.scale).toBeLessThan(1);
    expect(b.scale).toBe(1);
    expect(b.opacity).toBe(1);
    expect(b.dy).toBe(0);
  });
});

describe('block ink', () => {
  const w = (index: number, color: string): LaidOutWord => ({ text: 'word', tier: 'normal', startMs: 0, endMs: 1, x: 0, y: 0, width: 10, ascent: 1, descent: 1,
    fontFamily: 'Inter', fontWeight: 700, fontStyle: 'normal', fontSizePx: 40, color, line: 0, index });
  const g: LaidOutGroup = { id: 0, startMs: 0, endMs: 1000, words: [w(0, '#FFFFFF'), w(1, '#FDC773'), w(2, '#FFFFFF')], bbox: { x: 0, y: 0, w: 1, h: 1 },
    region: { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' } };
  const light = { ring: 0.8, fill: 0.8 };
  const dark = { ring: 0.1, fill: 0.1 };

  it('leaves a caption over a dark picture alone', () => {
    expect(blockInk(g, { '0:0': dark, '0:1': dark, '0:2': dark })).toBe(g);
  });

  it('on a light surface: white goes dark, the accent keeps its hue but deepens', () => {
    const out = blockInk(g, { '0:0': light, '0:1': light, '0:2': light });
    expect(out.words[0]!.color).toBe('#211D21');
    expect(out.words[2]!.color).toBe('#211D21');
    const [r, gr, b] = [1, 3, 5].map((i) => parseInt(out.words[1]!.color.slice(i, i + 2), 16));
    expect(r!).toBeGreaterThan(gr!); // still a warm colour
    expect(gr!).toBeGreaterThan(b!);
    expect(0.2126 * r! + 0.7152 * gr! + 0.0722 * b!).toBeLessThan(0.25 * 255);
  });

  it('across an edge: each word takes the ink that reads where it sits', () => {
    const out = blockInk(g, { '0:0': light, '0:1': dark, '0:2': dark });
    expect(out.words[0]!.color).toBe('#211D21');
    expect(out.words[1]!.color).toBe('#FDC773');
    expect(out.words[2]!.color).toBe('#FFFFFF');
    expect(out.style?.shadow?.enabled).toBe(true);
  });
});

describe('more room beside the speaker', () => {
  const face = { x: 0.55, y: 0.2, w: 0.14, h: 0.3 };
  it('reaches toward the speaker and stops short of the face', () => {
    const r: Region = { x: 0.05, y: 0.15, w: 0.3, h: 0.7, align: 'right', vAlign: 'middle' };
    const out = roomyRegion(r, [face]);
    expect(out.x).toBe(0.05);
    expect(out.w).toBeCloseTo(0.3 * (1 + ROOM.grow), 5); // 0.402: still clear of the face at 0.55
    const near = roomyRegion({ ...r, w: 0.45 }, [face]);
    expect(near.x + near.w).toBeCloseTo(face.x - ROOM.faceGap, 5);
  });
  it('grows to the left when the speaker is on the left', () => {
    const r: Region = { x: 0.6, y: 0.15, w: 0.3, h: 0.7, align: 'left', vAlign: 'middle' };
    const out = roomyRegion(r, [{ x: 0.2, y: 0.2, w: 0.14, h: 0.3 }]);
    expect(out.x).toBeLessThan(0.6);
    expect(out.x + out.w).toBeCloseTo(0.9, 5);
    expect(out.x).toBeGreaterThanOrEqual(0.34 + ROOM.faceGap - 1e-9);
  });
  it('leaves centred regions, and regions with no face to reach for, alone', () => {
    const centred: Region = { x: 0.1, y: 0.05, w: 0.8, h: 0.2, align: 'center', vAlign: 'top' };
    expect(roomyRegion(centred, [face])).toBe(centred);
    const side: Region = { x: 0.05, y: 0.15, w: 0.3, h: 0.7, align: 'right', vAlign: 'middle' };
    expect(roomyRegion(side, [])).toBe(side);
  });
});
