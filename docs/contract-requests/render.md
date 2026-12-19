# Contract requests and notes from the render stage

Nothing here blocks the render. Each item already has a workaround.

## 1. `WordFrameState.chars` doc: fractional values

The typewriter now returns fractional `chars`. The integer part is the glyphs fully shown, and the
fraction is the opacity of the next glyph, which gives a soft reveal instead of a blink. Please
update the field's comment in `types.ts` to:

> Characters to show (code points); a fractional part is the next glyph's opacity. Infinity = all.

## 2. Speech/grouping: leave the last word time on screen

In fast speech, `group.endMs` equals the next group's start, which is often right after the last
word ends. The render reserves the last word 160 ms fully on screen and compresses the exit to as
little as 60 ms. It still reads better when the grouping ends a group at least about 250 ms after
its last word *starts* (or ends it on a pause). Grouping that ends groups on punctuation and pauses
helps most.

## 3. Layout: `letterSpacingPx`: resolved

Layout's `width` counts base tracking in the gaps between glyphs only (`(n − 1) × track`), so it
ends at the last glyph's advance, not after a trailing gap. `drawFrame` applies `letterSpacingPx`
as base tracking without re-centring it. Decorations span the measured ink (inner gaps included),
never the trailing gap that `ctx.letterSpacing` adds after the last glyph.

## 4. Layout/vision: ascent/descent and placement

- The highlight pill and the text background use `ascent`/`descent`. Font-level metrics (the same
  for every word of a given face and size) give even pills. Per-glyph ink boxes would make "a" and
  "hold" pills different heights.
- A fresh-eyed motion review of real frames asked for:
  - lower-third placement that clears the mouth and chin;
  - line breaks that keep a minor word with the word after it ("owns / a machine", not
    "owns a / machine");
  - groups that don't split a noun phrase ("only one household / in twenty").

## 5. Font registration (for whoever registers fonts)

@napi-rs/canvas 1.2: when several static files are registered under one family **without**
`{ weight, style }` descriptors, the newest face wins for every weight. Every weight then
renders identically, which was verified with Geist and Avenir Next. Pass descriptors, or use
variable fonts (the weight axis works). The layout stage already does this; the note is for
callers who register their own fonts before `renderVideo`.

## 6. Layout v2: resolved

Since layout commit a4fc07e, real pipeline timelines carry `decoration` and the tier type scale.
Checked 2026-12-18 on both fixtures: `stack` gives underline, `glow` gives box, and `headline`
gives mixed. They render end to end through `renderVideo` at 2.5× (portrait stack) and 3.5×
(landscape glow) realtime. `test/render/fixtures.ts` stays as a fast stand-in for the unit tests
and strips.

## 7. Decoration geometry (keep layout's `DECORATION` in sync with `DECORATION_GEOMETRY`)

- **Underline:**
  - The stroke top is `max(0.12 em, descent + 0.06 em)` with `descent` = the word's real ink
    descent (layout's request 7, adopted).
  - Its depth under the stroke top is ≤ 0.11 em. Layout already reserves exactly this.
  - The stroke now spans the word's ink, nothing outside it horizontally.
- **Box:** tightened to the reel. Layout can shrink what it reserves:
  - Vertical: the font's ascender/descender ink (reference glyphs `Hbdfhklgjpqy`) + 0.03 em top
    and bottom. This is less than the nominal ascent/descent + 0.12 em reserved today.
  - Horizontal: the word's ink ± 0.2 em. That is within the 0.22 em of padding reserved after the
    advance width in nearly every face; the italic overhang is the exception.
  - Plus a 0.6 em soft glow, which may overlap neighbours (it is light).

## 8. Layout's request 8 (a behind word's decoration follows its word): done in render

The underline, box, glow, stroke and shadows of a behind word are drawn on the same layer as the
word, and the matte cuts that whole layer. A decoration goes behind the speaker with its word, and
the shadow is cut too (no ghost shadow over the person). This is mutation-tested in
`src/render/depth.test.ts`.

## 9. Layout (+ pipeline/vision): the tuck misses the real person: tuck against the real matte

Measured with vision's MODNet mattes (`computeMattes` + `openMattes`, 15 fps) on both fixtures,
through the real pipeline (`headline` portrait, `float` landscape):
- Every candidate stayed behind, but the real person barely reaches the tucked words. Max cover was
  0 on portrait (24 candidates) and 0.009 on landscape (15 candidates). So the "cut `d` of
  `death.`" effect is not visible in the output.
- On portrait, the real crown sits **9–50 px below the ink bottom** of the tucked lower lines, and
  80–145 px below the upper lines, at 720×1280. Layout's face-box crown estimate
  (`SILHOUETTE.headTop` 0.35 face heights above the box) runs high for this speaker.
- With the face-box silhouette as a mock matte the cuts do appear, along the crown arc. That proves
  render's side but not the look.

Proposal:
- The pipeline computes mattes for the spans of groups that have candidates. Grouping is known
  before layout, so the mattes can exist before the tuck.
- Layout then tucks against `MatteSource.at()` (the median over the group's life) instead of the
  face-box estimate, with `depthMaxCover × 0.8` as today.
- Render's guard stays the safety net.
- Until then, a lower `headTop` (about 0.2 face heights) and a less generous shoulder would land
  more tucks on the real person.

## 10. Vision: matte spans should cover the whole life of a group (and the pipeline passes them)

Render puts a word in front for its **whole** life if any frame of that life has no matte (`at()`
returns null), because a cut that pops in at a span edge is worse than no cut. Render samples
mattes at every video frame from `min(group visible from, word appear)` (ghost words show from the
group start) to the group's end. So spans should run from about 200 ms before `group.startMs` to
`group.endMs`, as the proof script does. Render already ignores times past the end of the video
(the last group often ends after it).

## 11. CLI: encoder flags after the render speed pass

`renderVideo`'s burn defaults changed from libx264 `medium`/CRF 18 to `veryfast`/CRF 15. The two
are quality-matched (49.7 vs 50.0 dB against the source on 1080p60) for 41 % of the CPU, and files
are about 30 % larger. Two consequences for the CLI (`src/cli/main.ts`, not render's file):
- `--crf N` now means lower quality than before: CRF 18 under `veryfast` is not CRF 18 under
  `medium`. The help text ("H.264 quality (lower = better)") is still true, but a user who tuned
  `--crf` will see different results.
- There is no way back to the old encode from the CLI. Proposal: an `--x264-preset <name>` flag
  passed as `renderVideo({ preset })`, and `--encoder software` passed as `encoder: 'software'`
  (turns off hardware ProRes for `.mov`).
- Checked: the CLI's `--preset` is the look preset and does not reach `renderVideo` (the pipeline
  passes only `crf`), so a look name never reaches x264.

## 12. Vision: `at()` is now the largest single cost of drawing depth frames

In a CPU profile of all 1623 frames of the 1080p60 benchmark with depth, vision's `at()` took
1.6 s and `openThin` 0.5 s, against 2.6 s for every canvas `drawImage` together. `at()` blends two
960×540 samples in JS for each video frame (60 fps from 15 fps samples). Render only reads the
part under the caption rectangle (40 % here). Two possible speed-ups, vision's call:
- `at(tMs, region?)` that interpolates only a sub-rectangle.
- An integer blend (`(a * (256 - f) + b * f) >> 8`) instead of `Math.round` on floats.
With draw workers each worker opens its own source, so the decode and thinning (`openThin`) run
once per worker for the frames it draws.

