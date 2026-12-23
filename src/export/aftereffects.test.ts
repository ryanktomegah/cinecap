import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STYLE } from '../core/types.js';
import type { LaidOutGroup, LaidOutWord, Timeline } from '../core/types.js';
import { aeCaptions, aeFonts, afterEffectsScript, fontCandidates, postScriptName } from './aftereffects.js';

const word = (index: number, text: string, over: Partial<LaidOutWord> = {}): LaidOutWord => ({
  text, tier: 'normal', startMs: 1000 + index * 300, endMs: 1250 + index * 300, x: 100 + index * 90, y: 500, width: 80, ascent: 40, descent: 10,
  fontFamily: 'Inter', fontWeight: 700, fontStyle: 'italic', fontSizePx: 96, color: '#FFFFFF', line: 0, index, ...over,
});
const group = (id: number, startMs: number, words: LaidOutWord[], style?: LaidOutGroup['style']): LaidOutGroup => ({
  id, startMs, endMs: startMs + 2400, words, bbox: { x: 0, y: 0, w: 1, h: 1 }, region: { x: 0, y: 0, w: 1, h: 1, align: 'center', vAlign: 'middle' }, ...(style ? { style } : {}),
});
const timeline = (groups: LaidOutGroup[]): Timeline => ({
  version: 1, video: { path: '/clips/talk.mp4', width: 1920, height: 1080, fps: 30, durationMs: 12000, hasAudio: true },
  style: { ...DEFAULT_STYLE, animation: 'fade', upcoming: 'hidden' }, baseColor: '#FFFFFF', accentColor: '#F5C542', groups,
}) as unknown as Timeline;

const tl = timeline([
  group(0, 1000, [word(0, 'every'), word(1, 'garden', { fontSizePx: 180, color: '#F5C542', letterSpacingPx: -9, depth: 'behind' }), word(2, 'grows', { fontFamily: 'Besley', fontWeight: 400, fontStyle: 'normal', fontSizePx: 40, tier: 'minor' })], { lockup: 'cascade', animation: 'fade' }),
  group(1, 4000, [word(0, 'plain', { startMs: 4000, endMs: 4300 }), word(1, 'line', { startMs: 4300, endMs: 4600 })], { lockup: 'none', plain: true }),
  group(2, 7000, []),
]);

/** A stand-in for After Effects: records what the script builds. Only documented calls exist. */
function fakeAfterEffects(installed?: Set<string>) {
  const layers: any[] = [];
  const prop = (store: any, key: string) => ({
    get value() { return store[key]; },
    setValue: (v: any) => { store[key] = v; },
    setValueAtTime: (t: number, v: any) => { (store[`${key}Keys`] ??= []).push([t, v]); },
  });
  const layer = (kind: string, text?: string) => {
    const l: any = { kind, name: '', inPoint: 0, outPoint: 0, parent: null, doc: { text, font: 'Default', fontSize: 36 }, pos: null, opacityKeys: [] as any[] };
    l.property = (name: string) => {
      if (name === 'Source Text') return { get value() { return { ...l.doc }; }, setValue: (d: any) => { l.doc = installed && !installed.has(d.font) ? { ...d, font: 'Default' } : { ...d }; } };
      if (name === 'ADBE Transform Group') return { property: (p: string) => (p === 'ADBE Position' ? prop(l, 'pos') : p === 'ADBE Opacity' ? { setValueAtTime: (t: number, v: number) => l.opacityKeys.push([t, v]) } : null) };
      throw new Error(`unknown property ${name}`);
    };
    layers.push(l);
    return l;
  };
  const comp: any = { layers: { add: () => layer('footage'), addNull: () => layer('null'), addText: (t: string) => layer('text', t) }, openInViewer: () => {} };
  const alerts: string[] = [];
  const sandbox: any = {
    app: { beginUndoGroup: () => {}, endUndoGroup: () => {}, project: { items: { addComp: (...a: any[]) => { comp.args = a; return comp; } }, importFile: () => ({}) } },
    File: Object.assign(function (this: any, p: string) { this.exists = true; this.path = p; }, { openDialog: () => null }),
    ImportOptions: function (this: any, f: any) { this.file = f; },
    ParagraphJustification: { LEFT_JUSTIFY: 'left' },
    alert: (m: string) => alerts.push(m),
  };
  return { sandbox, layers, comp, alerts };
}

describe('After Effects export', () => {
  it('names fonts the way the static fonts are named', () => {
    expect(postScriptName('Inter', 700, 'italic')).toBe('Inter-BoldItalic');
    expect(postScriptName('Playfair Display', 600, 'italic')).toBe('PlayfairDisplay-SemiBoldItalic');
    expect(postScriptName('Besley', 400, 'normal')).toBe('Besley-Regular');
    expect(postScriptName('Instrument Serif', 400, 'italic')).toBe('InstrumentSerif-Italic');
    expect(postScriptName('Inter', 650, 'normal')).toBe('Inter-SemiBold'); // nearest named weight, lighter on a tie
  });

  it('turns a timeline into captions of words with type, place and timing', () => {
    const caps = aeCaptions(tl);
    expect(caps).toHaveLength(2); // the empty caption is left out
    const garden = caps[0]!.words[1]!;
    expect(garden).toMatchObject({ text: 'garden', font: 'Inter-BoldItalic', size: 180, color: [0.961, 0.773, 0.259], tracking: -50, x: 190, y: 500, behind: true });
    expect(garden.in).toBeGreaterThan(caps[0]!.in); // it appears when it is spoken
    expect(garden.fade[0]![1]).toBe(0); // and fades in
    expect(garden.fade.some(([, v]) => v === 100)).toBe(true);
    expect(caps[0]!.words[2]!.fade[0]![1]).toBe(100); // a glue word cuts on, then leaves with the block
    expect(caps[1]!.words.every((w) => w.fade.length === 0 && w.in === 4)).toBe(true); // a plain caption swaps whole
    expect(aeFonts(caps)).toEqual(['Besley-Regular', 'Inter-BoldItalic']);
  });

  it('is a script After Effects can run: old-style JavaScript that builds the layers', () => {
    const script = afterEffectsScript(tl);
    const code = script.replace(/\/\/.*$/gm, '').replace(/"(?:[^"\\]|\\.)*"/g, '""');
    expect(code).not.toMatch(/\b(let|const)\b|=>|`/); // ExtendScript is ES3
    const ae = fakeAfterEffects();
    vm.runInNewContext(script, ae.sandbox);
    expect(ae.comp.args).toEqual(['cinecap captions', 1920, 1080, 1, 12, 30]);
    const nulls = ae.layers.filter((l) => l.kind === 'null');
    const texts = ae.layers.filter((l) => l.kind === 'text');
    expect(ae.layers[0]!.kind).toBe('footage');
    expect(nulls).toHaveLength(2);
    expect(texts).toHaveLength(5);
    const garden = texts[1]!;
    expect(garden.doc).toMatchObject({ font: 'Inter-BoldItalic', fontSize: 180, fillColor: [0.961, 0.773, 0.259], tracking: -50, justification: 'left' });
    expect(garden.pos).toEqual([190, 500]);
    expect(garden.name).toBe('garden [behind]');
    expect(garden.parent).toBe(nulls[0]);
    expect(garden.outPoint).toBe(3.4);
    expect(garden.opacityKeys.length).toBeGreaterThanOrEqual(3);
    expect(ae.alerts[0]).toMatch(/2 captions, 5 words/);
  });

  it('finds a face under either of its names: the static font or cinecap\'s variable font', () => {
    expect(fontCandidates('Besley', 400, 'normal')).toEqual(['Besley-Regular', 'BesleyRoman-Regular']);
    expect(fontCandidates('Besley', 700, 'italic')).toEqual(['Besley-BoldItalic', 'BesleyItalic-Bold']);
    expect(fontCandidates('Playfair Display', 600, 'italic')).toEqual(['PlayfairDisplay-SemiBoldItalic', 'PlayfairDisplayItalic-SemiBold']);
    expect(fontCandidates('Inter', 700, 'italic')).toEqual(['Inter-BoldItalic', 'InterItalic-BoldItalic']);
    expect(fontCandidates('Inter', 700, 'normal')).toEqual(['Inter-Bold']);
    expect(fontCandidates('Anton', 400, 'normal')).toEqual(['Anton-Regular']);

    // a machine with the variable files installed
    const ae = fakeAfterEffects(new Set(['InterItalic-BoldItalic', 'BesleyRoman-Regular']));
    vm.runInNewContext(afterEffectsScript(tl), ae.sandbox);
    const fonts = new Set(ae.layers.filter((l) => l.kind === 'text').map((l) => l.doc.font));
    expect([...fonts].sort()).toEqual(['BesleyRoman-Regular', 'InterItalic-BoldItalic']);
    expect(ae.alerts[0]).not.toContain('not installed');

    // a machine with neither: the script says which faces are missing
    const bare = fakeAfterEffects(new Set());
    vm.runInNewContext(afterEffectsScript(tl), bare.sandbox);
    expect(bare.alerts[0]).toContain('not installed');
    expect(bare.alerts[0]).toContain('Besley-Regular');
  });

  it('survives awkward text and a missing video', () => {
    const odd = timeline([group(0, 1000, [word(0, 'don’t'), word(1, '"quote"'), word(2, 'back\\slash')])]);
    const ae = fakeAfterEffects();
    ae.sandbox.File = Object.assign(function (this: any) { this.exists = false; }, { openDialog: () => null });
    vm.runInNewContext(afterEffectsScript(odd), ae.sandbox);
    expect(ae.layers.filter((l) => l.kind === 'text').map((l) => l.doc.text)).toEqual(['don’t', '"quote"', 'back\\slash']);
    expect(ae.layers.some((l) => l.kind === 'footage')).toBe(false);
  });
});
