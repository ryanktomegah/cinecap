# Export: captions an editor can change

`cinecap export <timeline.json> --to <app>` turns a saved edit (`--timeline edit.json`) into
captions that are live text in an editing app: retype a word, change its typeface, move it,
retime it. The code is in `src/export/`.

| `--to` | File | In the app |
| --- | --- | --- |
| `aftereffects` | `.jsx` script | File > Scripts > Run Script File |
| `finalcut` | `.fcpxml` project | File > Import > XML |
| `resolve` | the same `.fcpxml` | File > Import > Timeline |
| `premiere` | `.srt` subtitles | import, drag to the sequence, Graphics and Titles > Upgrade Captions to Graphics |

`-o` names the output; `--video` points at the recording if it has moved.

## What each file holds

**After Effects.** The script makes a composition the size and length of the video, puts the
recording at the bottom, then one null per caption and one text layer per word under it. Each
word has its typeface, size, colour, tracking, position (the start of its baseline), in and out
points, and opacity keyframes that repeat cinecap's own fade. Move or scale a null to move the
whole caption. A typeface is looked up under two PostScript names, because the static fonts and
the variable fonts in `assets/fonts` name the same face differently (`Besley-Bold`,
`BesleyRoman-Bold`); the script ends by listing any face the machine does not have.

**Final Cut Pro and DaVinci Resolve.** An FCPXML 1.10 project: the recording on the timeline and
one Basic Title per word connected above it, each in its own lane. A title carries the word,
font, face, size, colour, kerning, position and linear fades.

- Position is `adjust-transform`, in percent of the frame height on both axes, from the centre,
  y up. It places the baseline of the text, at the middle of the word.
- Font size and kerning are written in the 1080-high space titles are authored in:
  pixels x 1080 / frame height. A 96 px word in a 1920-high video is `fontSize="54"`.
- Times are whole frames, as rational seconds (`1700/2500s`).

**Premiere Pro.** Adobe documents no file that brings per-word styled text into Premiere on its
own: its XML import drops text generators, and its own text graphics are stored in a block it
does not document. So there are two routes. The `.srt` gives editable text with one style for the
whole track. For every word styled and placed, run the After Effects script and bring that
composition into Premiere.

**Words behind the speaker** are marked `[behind]` in their layer or title name. These apps need
their own matte of the person for that effect. `--overlay` remains the way to keep cinecap's own
cut-out: a transparent captions-only video with the cut-out in its alpha.

## How this was checked

The maintainers do not have these apps, so nothing here has been opened in the real app by us.
What was done instead:

- The FCPXML is validated against Apple's DTD in development, and every element, attribute and
  nesting it uses was found in projects exported by Final Cut Pro itself.
- A project exported by DaVinci Resolve uses the same title element, writes positions in the same
  percent-of-height unit, and carries font, size, colour, bold, italic, alignment and stroke. The
  file carries those, plus `anchor` and `scale` beside the position as Resolve writes them. How
  Resolve scales a font size on import is not confirmed.
- The baseline anchor and the 1080-high size space come from two open-source exporters whose
  authors measured Final Cut's renders, one in both orientations.
- The After Effects script uses the same calls as the widely used Lottie importer for After
  Effects, and the tests run it in a stand-in that only allows documented calls.

If a file does not open as described, an issue with a screenshot and the app's version is the
most useful report.
