// Editable export for Final Cut Pro, also read by DaVinci Resolve: an FCPXML 1.10 project with the
// recording on the timeline and every word above it as a title (live text: retype, restyle, move,
// retime). Written from Apple's FCPXML reference; validated against Apple's DTD.
//
// Where each choice comes from:
//  - a title's text, font, face, size, colour, kerning and fades: Apple's reference (text-style,
//    adjust-blend with fadeIn / fadeOut), and the same elements in projects Final Cut exported;
//  - position: adjust-transform, in percent of the frame HEIGHT on both axes, from the centre,
//    y up (Apple's reference). DaVinci Resolve writes the same unit in its own FCPXML exports
//    (a clip moved 556 px in a 1080-high timeline is written -51.4815), and writes
//    anchor="0 0" scale="1 1" beside it, so those are written here too;
//  - what the position places: the BASELINE of the title's first line, at the point its
//    alignment names (the middle of the line for centred text). Not documented by Apple; two
//    open-source exporters measured it against Final Cut renders, in both orientations;
//  - font size: titles are authored in a 1080-high space that Final Cut scales to the project,
//    so a size is written as pixels x 1080 / frame height (same two measurements: at 1920 high,
//    a title's em comes out 1920/1080 times its fontSize). Kerning is in the same unit.
// Resolve's own exports carry font, fontSize, fontColor, bold, italic, alignment and stroke, and
// no fontFace: bold and italic are written as flags as well as in the face name.
import type { Timeline } from '../core/types.js';
import { aeCaptions, type AeCaption } from './aftereffects.js';

const BASIC_TITLE = '.../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti';
/** The height of the space Final Cut's titles are authored in; sizes scale from it to the project. */
export const TITLE_SPACE_HEIGHT = 1080;

/** A size in the video's pixels as a title's fontSize (or kerning). */
export function titleUnits(px: number, frameHeight: number): number {
  return (px * TITLE_SPACE_HEIGHT) / frameHeight;
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A frame rate as FCPXML's frame duration: [numerator, denominator] seconds. */
export function frameDuration(fps: number): [number, number] {
  for (const base of [24, 30, 48, 60, 120]) if (Math.abs(fps - (base * 1000) / 1001) < 0.01) return [1001, base * 1000];
  const whole = Math.round(fps);
  if (Math.abs(fps - whole) < 0.01) return [100, whole * 100];
  return [1000, Math.round(fps * 1000)];
}

const FACE: Array<[number, string]> = [[100, 'Thin'], [200, 'ExtraLight'], [300, 'Light'], [400, 'Regular'], [500, 'Medium'], [600, 'SemiBold'], [700, 'Bold'], [800, 'ExtraBold'], [900, 'Black']];

/** The face name of a weight and style: "Bold Italic", "SemiBold", "Italic". */
export function faceName(weight: number, italic: boolean): string {
  const name = FACE.reduce((best, w) => (Math.abs(w[0] - weight) < Math.abs(best[0] - weight) ? w : best))[1];
  return italic ? (name === 'Regular' ? 'Italic' : `${name} Italic`) : name;
}

export interface FcpxmlOptions {
  /** The recording's file path, written as a file:// URL. */
  videoPath?: string;
  projectName?: string;
}

export function fcpxml(timeline: Timeline, opts: FcpxmlOptions = {}): string {
  const { width, height, fps, durationMs } = timeline.video;
  const [num, den] = frameDuration(fps);
  const frames = (seconds: number) => Math.max(0, Math.round((seconds * den) / num));
  const time = (f: number) => (f === 0 ? '0s' : `${f * num}/${den}s`);
  const total = Math.max(1, frames(durationMs / 1000));
  const path = opts.videoPath ?? timeline.video.path ?? 'video.mp4';
  const url = `file://${path.split('/').map(encodeURIComponent).join('/')}`;
  const name = opts.projectName ?? 'cinecap captions';
  const captions: AeCaption[] = aeCaptions(timeline);
  // a title's own clock conventionally starts an hour in; kept on the frame grid
  const titleStart = time(Math.round((3600 * den) / num));
  const n = (v: number) => (Math.round(v * 1000) / 1000).toString();

  const titles: string[] = [];
  let id = 0;
  for (const cap of captions) {
    cap.words.forEach((w, k) => {
      const from = frames(w.in);
      const length = Math.max(1, frames(w.out) - from);
      if (from >= total) return;
      id++;
      // the middle of the word's baseline, as percent of the frame height from the centre, y up
      const x = ((w.x + w.width / 2 - width / 2) / height) * 100;
      const y = ((height / 2 - w.y) / height) * 100;
      const size = titleUnits(w.size, height);
      const fadeIn = w.fade.length && w.fade[0]![1] === 0 ? frames(w.fade.find(([, v]) => v === 100)![0] - w.fade[0]![0]) : 0;
      const last = w.fade[w.fade.length - 1];
      const fadeOut = last && last[1] === 0 && w.fade.length >= 2 ? frames(last[0] - w.fade[w.fade.length - 2]![0]) : 0;
      const fades = [
        fadeIn > 0 ? `<fadeIn type="linear" duration="${time(Math.min(fadeIn, length))}"/>` : '',
        fadeOut > 0 ? `<fadeOut type="linear" duration="${time(Math.min(fadeOut, length))}"/>` : '',
      ].filter(Boolean);
      const [r, g, b] = w.color;
      titles.push(
        `          <title ref="r3" lane="${k + 1}" offset="${time(from)}" start="${titleStart}" duration="${time(length)}" name="${esc(w.text)}${w.behind ? ' [behind]' : ''}">\n` +
        `            <text><text-style ref="ts${id}">${esc(w.text)}</text-style></text>\n` +
        `            <text-style-def id="ts${id}"><text-style font="${esc(w.family)}" fontSize="${n(size)}" fontFace="${faceName(w.weight, w.italic)}" fontColor="${n(r)} ${n(g)} ${n(b)} 1"` +
        `${w.weight >= 600 ? ' bold="1"' : ''}${w.italic ? ' italic="1"' : ''}${w.tracking ? ` kerning="${n((w.tracking / 1000) * size)}"` : ''} alignment="center"/></text-style-def>\n` +
        `            <adjust-transform position="${n(x)} ${n(y)}" anchor="0 0" scale="1 1"/>\n` +
        (fades.length ? `            <adjust-blend><param name="amount">${fades.join('')}</param></adjust-blend>\n` : '') +
        `          </title>`,
      );
    });
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="r1" frameDuration="${num}/${den}s" width="${width}" height="${height}" colorSpace="1-1-1 (Rec. 709)"/>
    <asset id="r2" name="${esc(path.split('/').pop() ?? 'video')}" start="0s" duration="${time(total)}" hasVideo="1" format="r1"${timeline.video.hasAudio === false ? '' : ' hasAudio="1"'} videoSources="1"${timeline.video.hasAudio === false ? '' : ' audioSources="1" audioChannels="2" audioRate="48000"'}>
      <media-rep kind="original-media" src="${esc(url)}"/>
    </asset>
    <effect id="r3" name="Basic Title" uid="${BASIC_TITLE}"/>
  </resources>
  <library>
    <event name="${esc(name)}">
      <project name="${esc(name)}">
        <sequence format="r1" duration="${time(total)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
            <asset-clip ref="r2" offset="0s" start="0s" duration="${time(total)}" name="${esc(path.split('/').pop() ?? 'video')}" tcFormat="NDF">
${titles.join('\n')}
            </asset-clip>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}
