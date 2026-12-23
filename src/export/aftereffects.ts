// Editable export for After Effects: a script (.jsx) that rebuilds the captions as live text.
//
// Every word becomes its own text layer (its typeface, size, colour, tracking, position and
// timing), parented to one null per caption, so an editor can retype a word, restyle it, move a
// whole caption, or retime it. Run it in After Effects with File > Scripts > Run Script File.
//
// The script uses only calls documented in the After Effects Scripting Guide
// (ae-scripting.docsforadobe.dev): ItemCollection.addComp, Project.importFile, LayerCollection
// add / addNull / addText, TextDocument font / fontSize / fillColor / tracking / justification,
// Layer inPoint / outPoint / parent, Property setValue / setValueAtTime. It is written in ES3,
// the dialect ExtendScript runs.
import type { LaidOutGroup, LaidOutWord, Timeline } from '../core/types.js';
import { exitStartMs, groupStyle, showsWholeGroup, wordAppearMs, wordState } from '../render/animate.js';

export interface AeWord {
  text: string;
  /** PostScript name After Effects is asked for. */
  font: string;
  /** The same face as family, weight and style, for formats that name fonts that way. */
  family: string;
  weight: number;
  italic: boolean;
  /** Advance width in px, to find the word's centre. */
  width: number;
  size: number;
  /** [r, g, b], 0..1. */
  color: [number, number, number];
  /** Thousandths of an em. */
  tracking: number;
  x: number;
  y: number;
  /** Seconds in the composition. */
  in: number;
  out: number;
  /** Opacity keyframes: [seconds, percent]. Empty = always 100. */
  fade: Array<[number, number]>;
  /** Drawn behind the speaker in cinecap's own render (After Effects needs a matte for that). */
  behind: boolean;
}

export interface AeCaption {
  name: string;
  in: number;
  out: number;
  words: AeWord[];
}

const WEIGHT_NAME: Array<[number, string]> = [[100, 'Thin'], [200, 'ExtraLight'], [300, 'Light'], [400, 'Regular'], [500, 'Medium'], [600, 'SemiBold'], [700, 'Bold'], [800, 'ExtraBold'], [900, 'Black']];

/**
 * The PostScript name of the static font an editor installs for this face, as the foundries name
 * them: "Inter-BoldItalic", "PlayfairDisplay-SemiBoldItalic", "Anton-Regular". Variable weights
 * (cinecap draws 650, 560…) go to the nearest named weight.
 */
export function postScriptName(family: string, weight: number, style: 'normal' | 'italic'): string {
  const name = WEIGHT_NAME.reduce((best, w) => (Math.abs(w[0] - weight) < Math.abs(best[0] - weight) ? w : best))[1];
  const styleName = style === 'italic' ? (name === 'Regular' ? 'Italic' : `${name}Italic`) : name;
  return `${family.replace(/\s+/g, '')}-${styleName}`;
}

/**
 * The families cinecap ships as variable fonts whose named weights carry their own PostScript
 * names (read from the font files): someone who installs those files gets "BesleyRoman-Bold",
 * someone who installs the static fonts gets "Besley-Bold". Inter's variable italic names none;
 * the name there follows Adobe's rule for variable fonts (prefix, hyphen, style name).
 */
const VARIABLE_NAMES: Record<string, { roman: string; italic: string; italicInStyle: boolean }> = {
  Besley: { roman: 'BesleyRoman', italic: 'BesleyItalic', italicInStyle: false },
  'Playfair Display': { roman: 'PlayfairDisplayRoman', italic: 'PlayfairDisplayItalic', italicInStyle: false },
  Inter: { roman: 'Inter', italic: 'InterItalic', italicInStyle: true },
};

/** Every PostScript name a face may be installed under, the static font's first. */
export function fontCandidates(family: string, weight: number, style: 'normal' | 'italic'): string[] {
  const first = postScriptName(family, weight, style);
  const v = VARIABLE_NAMES[family];
  if (!v) return [first];
  const name = WEIGHT_NAME.reduce((best, w) => (Math.abs(w[0] - weight) < Math.abs(best[0] - weight) ? w : best))[1];
  const other = style === 'italic'
    ? `${v.italic}-${v.italicInStyle ? (name === 'Regular' ? 'Italic' : `${name}Italic`) : name}`
    : `${v.roman}-${name}`;
  return [...new Set([first, other])];
}

function rgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [1, 1, 1];
  const n = parseInt(m[1]!, 16);
  const c = (v: number) => Math.round((v / 255) * 1000) / 1000;
  return [c((n >> 16) & 255), c((n >> 8) & 255), c(n & 255)];
}

const sec = (ms: number) => Math.round(ms) / 1000;

/** A word's opacity over its life, as the keyframes that reproduce cinecap's own animation. */
function fadeOf(timeline: Timeline, g: LaidOutGroup, w: LaidOutWord): Array<[number, number]> {
  const style = groupStyle(timeline.style, g);
  if (style.plain) return [];
  const appear = showsWholeGroup(style) ? g.startMs : wordAppearMs(w, g);
  const exit = exitStartMs(g);
  const at = (ms: number) => Math.round(wordState(style, w, g, ms).opacity * 100);
  // When the entrance has finished: the first moment the word is fully there.
  let settled = appear;
  while (settled < exit && at(settled) < 99) settled += 20;
  const keys: Array<[number, number]> = [];
  if (settled > appear + 30) {
    keys.push([sec(appear), 0]);
    const mid = (appear + settled) / 2;
    keys.push([sec(mid), at(mid)]);
    keys.push([sec(settled), 100]);
  }
  if (g.endMs - exit > 30) {
    if (keys.length === 0) keys.push([sec(appear), 100]);
    keys.push([sec(exit), 100]);
    keys.push([sec(g.endMs), 0]);
  }
  return keys;
}

/** The timeline as plain data for the script: captions, each with its words. */
export function aeCaptions(timeline: Timeline): AeCaption[] {
  const out: AeCaption[] = [];
  for (const g of timeline.groups) {
    if (g.words.length === 0) continue;
    const style = groupStyle(timeline.style, g);
    const whole = showsWholeGroup(style);
    const text = g.words.map((w) => w.text).join(' ');
    out.push({
      name: `${String(out.length + 1).padStart(3, '0')} ${text.length > 40 ? `${text.slice(0, 39)}…` : text}`,
      in: sec(g.startMs),
      out: sec(g.endMs),
      words: g.words.map((w) => ({
        text: w.text,
        font: postScriptName(w.fontFamily, w.fontWeight, w.fontStyle),
        family: w.fontFamily,
        weight: w.fontWeight,
        italic: w.fontStyle === 'italic',
        width: Math.round(w.width * 100) / 100,
        size: Math.round(w.fontSizePx * 100) / 100,
        color: rgb(w.color),
        tracking: Math.round(((w.letterSpacingPx ?? 0) / w.fontSizePx) * 1000),
        x: Math.round(w.x * 100) / 100,
        y: Math.round(w.y * 100) / 100,
        in: sec(Math.max(g.startMs, whole ? g.startMs : wordAppearMs(w, g))),
        out: sec(g.endMs),
        fade: fadeOf(timeline, g, w),
        behind: w.depth === 'behind',
      })),
    });
  }
  return out;
}

/** The fonts the script asks for, so a person can install them before running it. */
export function aeFonts(captions: AeCaption[]): string[] {
  return [...new Set(captions.flatMap((c) => c.words.map((w) => w.font)))].sort();
}

/**
 * The After Effects script for a timeline. `videoPath`: the recording to place under the
 * captions (the script asks for it when the file is not where it was).
 */
export function afterEffectsScript(timeline: Timeline, videoPath?: string): string {
  const captions = aeCaptions(timeline);
  const { width, height, fps, durationMs } = timeline.video;
  const data = {
    name: 'cinecap captions',
    width,
    height,
    fps: Math.round(fps * 1000) / 1000,
    duration: Math.round(durationMs) / 1000,
    video: videoPath ?? timeline.video.path ?? '',
    fonts: Object.fromEntries(
      timeline.groups.flatMap((g) => g.words.map((w) => [postScriptName(w.fontFamily, w.fontWeight, w.fontStyle), fontCandidates(w.fontFamily, w.fontWeight, w.fontStyle)] as const)),
    ),
    captions,
  };
  const fonts = aeFonts(captions);
  return `// cinecap captions for After Effects.
// Run with File > Scripts > Run Script File. It makes a new composition: your video at the
// bottom, one null per caption (move or scale it to move the whole caption), and one text layer
// per word under it (retype it, restyle it, retime it).
//
// Fonts used (install them first, or After Effects substitutes its default):
${fonts.map((f) => `//   ${f}`).join('\n')}
// All are free under the SIL Open Font License: the files are in cinecap's assets/fonts folder,
// and on fonts.google.com. Either set works: the script looks for each face under both names.
//
// Words marked [behind] pass behind the speaker in cinecap's own render. After Effects needs a
// matte of the person for that (Roto Brush on a copy of the video above those layers).
(function () {
  var DATA = ${JSON.stringify(data)};

  app.beginUndoGroup('cinecap captions');
  var comp = app.project.items.addComp(DATA.name, DATA.width, DATA.height, 1, DATA.duration, DATA.fps);

  // The recording, under everything.
  var file = DATA.video ? new File(DATA.video) : null;
  if (!file || !file.exists) file = File.openDialog('Choose the video these captions belong to');
  if (file) {
    try {
      var footage = app.project.importFile(new ImportOptions(file));
      comp.layers.add(footage);
    } catch (e) {
      alert('cinecap: the video could not be imported (' + e.toString() + '). The captions are built without it.');
    }
  }

  var missing = {};
  var made = 0;
  // A face has one name as a static font and another inside a variable font. Use the one this
  // machine has: After Effects keeps a font it knows and swaps one it does not.
  var chosen = {};
  function fontFor(source, doc, name) {
    if (chosen.hasOwnProperty(name)) return chosen[name];
    var list = DATA.fonts[name] || [name];
    for (var i = 0; i < list.length; i++) {
      doc.font = list[i];
      source.setValue(doc);
      if (source.value.font === list[i]) { chosen[name] = list[i]; return list[i]; }
    }
    missing[name] = true;
    chosen[name] = name;
    return name;
  }
  for (var c = 0; c < DATA.captions.length; c++) {
    var cap = DATA.captions[c];
    // One null per caption: its children follow it.
    var holder = comp.layers.addNull(DATA.duration);
    holder.name = cap.name;
    holder.inPoint = cap['in'];
    holder.outPoint = cap.out;
    for (var k = 0; k < cap.words.length; k++) {
      var w = cap.words[k];
      var layer = comp.layers.addText(w.text);
      layer.name = w.text + (w.behind ? ' [behind]' : '');
      var source = layer.property('Source Text');
      var doc = source.value;
      doc.font = fontFor(source, doc, w.font);
      doc.fontSize = w.size;
      doc.fillColor = w.color;
      doc.applyStroke = false;
      doc.tracking = w.tracking;
      doc.justification = ParagraphJustification.LEFT_JUSTIFY;
      source.setValue(doc);
      var transform = layer.property('ADBE Transform Group');
      // Point text is placed by the start of its baseline, which is how cinecap places a word.
      transform.property('ADBE Position').setValue([w.x, w.y]);
      var opacity = transform.property('ADBE Opacity');
      for (var f = 0; f < w.fade.length; f++) opacity.setValueAtTime(w.fade[f][0], w.fade[f][1]);
      layer.inPoint = w['in'];
      layer.outPoint = w.out;
      layer.parent = holder;
      made++;
    }
  }
  app.endUndoGroup();
  try { comp.openInViewer(); } catch (e2) {}

  var lost = [];
  for (var name in missing) if (missing.hasOwnProperty(name)) lost.push(name);
  alert('cinecap: ' + DATA.captions.length + ' captions, ' + made + ' words.' +
    (lost.length ? '\\n\\nThese fonts are not installed, so After Effects used another:\\n' + lost.join('\\n') : ''));
})();
`;
}
