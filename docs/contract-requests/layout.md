# Contract requests from the layout stage

None of these block anything today; each has a workaround in place.

Status: 1 and 2 were accepted in afb4fac (`LaidOutWord.letterSpacingPx`, `Timeline.language`),
5 in 521fc5a (`StyleOptions.lineHeight`), 6 in f212e8b (preset sizes); all are implemented.

## 1. `LaidOutWord.letterSpacingPx?: number` (optional) — accepted

Heavy display sizes (key words at 900) look better with −1 to −2 % tracking, and upper-case
minor words in condensed faces with +3 to 4 %. Layout would measure with
`ctx.letterSpacing` and emit the value; renderers set `ctx.letterSpacing = `${px}px`` (supported
by browsers and @napi-rs/canvas) before `fillText`. Optional, so existing timelines stay valid.
Today: no tracking.

## 2. Caption language in the contract — accepted

French typography (narrow no-break spaces, « » spacing) and locale-aware upper-casing need the
language, which `Transcript` has but `CaptionGroup` / `SceneAnalysis` / `Timeline` do not.
Proposal: `Timeline.language?: string`, and pass it to layout. Today: `layoutGroups(..., { language })`
as a 5th options argument, or automatic detection from the words.

## 3. Renderers must use `cssFont(word)` from `src/layout`

Not a type change, a convention: build canvas font strings with the exported `cssFont(word)`
(family quoted, e.g. `italic 800 79px "Playfair Display"`). Weights and styles in the timeline
are already snapped to faces that exist, so the canvas never synthesises bold or italic.

## 4. Vision: anchor beside-face regions to their side (`src/vision/regions.ts`)

`style.lineAlign: 'auto'` (headline, float) means "flush left when the block sits beside a face",
which layout reads from `region.align !== 'center'`. The `landscape-beside-right` /
`landscape-beside-left` candidates are built with `align: 'center'` (regions.ts:336–337), so in
the pipeline 'auto' always resolves to centred. Proposal: build `beside-right` with
`align: 'left'` (text starts next to the face) and `beside-left` with `align: 'right'`. Layout
then places the block against that side and sets flush-left (or flush-right) lines. Today the
layout contact sheets use hand-made side regions with `align: 'left'`.

## 5. `StyleOptions.lineHeight?: number` (optional) — accepted

Line spacing is a property of a look, but the contract has no field for it, so layout infers it:
styles that set their own `typeScale` (the reel presets) get the editorial profile (1.06 of the
smaller line, 0.26 em clearance); others the tighter documentary profile (0.84, 0.07 em). An
explicit `lineHeight` (× the smaller line's size, ink clearance derived from it) would remove the
inference. Today: inferred as described.

## 6. Preset values (`src/presets.ts`, integrator)

The briefed `baseSize` values match the reel's cap height, not its font size (× ≈ 1.4). Measured
values and how they were obtained: `docs/layout.md` → "The reel looks: measured preset values".

## 7. Render: place the underline under the word's real descent (`src/render/draw.ts`, drawUnderline)

An underlined word now reports its real ink descent in `LaidOutWord.descent` (0 for "humans",
≈ 0.2 em for "dystopia"). draw.ts puts the stroke at `max(0.12 em, 0.55 × descent)`, which for a
word with y/p/g tails lands at ≈ 0.12 em, through the tails (the reviewer's portrait-headline
finding). One-line change, matching what layout reserves (`DECORATION`, `underlineTop` in
`src/layout`):

```ts
const yb = w.y + st.dy + Math.max(0.12 * em, w.descent + 0.06 * em);
```

Words without descenders keep today's position (0.12 em); the depth below `yb` (≈ 0.11 em with
the second pass) is unchanged and already reserved in line spacing and the block bbox.

## 8. Render: a "behind" word's decoration should follow its word (`src/render`)

With `depth: 'behind'` the letters are cut by the person matte; an underline (stack look) or box
drawn unmasked would then run in front of the head while its word goes behind it (seen in the
`--depth` proof of "PLAY." above the head). Proposal: mask the decoration with the word (same
layer), so the effect reads as one object behind the speaker. Layout already keeps the full
decoration clear of the face box. Today: layout marks and places only; drawing is render's call.

## 9. `layoutGroups` options: `groupStyles` (round 3) — done in layout

Added as `LayoutOptions.groupStyles?: Array<Partial<StyleOptions> | undefined>` on the existing
5th argument (the brief said "6th-arg option"; layout's options object is the 5th argument, so the
pipeline passes `{ language, groupStyles }`). No contract change needed.

## 10. Vision / integrator: depth moves the block off the mouth line (FYI, no change asked)

With `depth` on, the captions of a shot share one vertical slide inside vision's region (≤ 0.75 ×
the key size; measured 0.05–0.10 of the frame height on 16:9) so the key word can reach the
shoulder: beside the face only the head is there and the face box is off limits. The block stays
inside the region and clear of the face. If vision would rather own this, a "depth" variant of
the beside region anchored at chin level would let layout drop the slide.

## 11. Coordinator: let a matte-backed key word enter the top band of the face box (`TUCK.behindFaceTop`)

Render's request 9 is done in layout (tuck against the real matte, `options.mattes`). On the
portrait fixture it still finds no room: the detector's face box starts at the crown (real crown
0–0.09 face heights above it), so with the face box as a hard no-overlap the bottom of a word can
never reach under the crown (gap −9 to 28 px; 15 % of the key needs 29–73 px). Measured with
render's `planDepth`: 0 of 15 candidates cut with the hard rule; **10 of 15 cut and behind their
whole life (max cover 0.037–0.116, no switches) with a 0.2 band**. The band applies only to the
key word, only above the head, only with a matte readable at every sample of the caption's life,
and only where every sample stays ≤ 0.9 × `depthMaxCover` (render's formula), also after a shared
slide (else the caption is laid out again with the box clear). Between samples (≤ 1 s apart,
usually ~115 ms) the guard is not re-checked here; render's per-frame guard still decides. Its
decorations go behind with it (render request 8). Proposal: set `TUCK.behindFaceTop = 0.2`.
Today: 0 (off), as briefed.

Second decision: above the head the instability cap is off (the brief: prefer rows covered in all
samples). The head moves as one piece, so the crown's covered-sometimes ink is a vertical wobble,
not an arm sweeping through: on the fixture the band tucks had reliable ≈ 0.02 vs danger
≈ 0.10–0.13 of the key's ink, yet p95 ≈ max per word (e.g. .073/.071, .109/.100) and 0 switches.
Beside the face the cap stays (arms, hands).

