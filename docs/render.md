# Render stage: motion, frames, encoding, preview

`src/render` turns a `Timeline` into pixels. Same drawing code everywhere: the final MP4/MOV, the
web preview, and the proof strips.

| File | Runs in | Job |
| --- | --- | --- |
| `easing.ts` | anywhere | Pure curves: expo-out (normalised to hit 1), cubic/quart/quad, analytic under-damped spring with a chosen overshoot. |
| `animate.ts` | anywhere | `wordState(style, word, group, tMs)`: pure, deterministic per-word state. |
| `draw.ts` | Node + browser | `drawFrame(ctx, timeline, tMs, opts?)`: standard Canvas 2D only. |
| `depth.ts` | Node + browser | `planDepth(timeline, mattes)`: which words sit behind the speaker, when (legibility guard). |
| `encode.ts` | Node | `renderVideo(timeline, opts)`: @napi-rs/canvas frames piped to ffmpeg. |
| `preview.ts` + `preview-client.ts` | Node / browser | `writePreview(timeline, outDir, opts?)`: self-contained HTML player. |

Public API (`src/render/index.ts`): `wordState`, `drawFrame`, `isFrameEmpty`, `renderVideo`,
`writePreview`, `planDepth`, `matteMasks`, `depthStrength`, plus `ANIMATION_STYLES`, `ENTER_MS`,
`EXIT_MS`, `LEAD_MS`, `activeGroups`.

**Per-group style.** Every group is drawn with `LaidOutGroup.style` merged over `timeline.style`
(`groupStyle`, nested `textBg`/`stroke`/`shadow`/`typeScale` merged key by key, memoised per
group). Visibility (ghost words show early), `wordState`, drawing, depth and the encoder's frame
reuse key all use the merged style. The preview's style switcher and ghost toggle apply on top of
it; the switcher starts on "as authored", so the preview never silently restyles every caption.

## Timing model (all styles)

- **Appear:** `max(group.startMs, word.startMs − 40 ms)`. A word starts entering 40 ms before it is
  heard, so it feels on time. It never appears before its own group.
- **Upcoming words** (`style.upcoming`): `'hidden'` (default) keeps a word off screen until it
  appears. `'ghost'` shows the whole group from its start at `style.ghostOpacity` (default 0.35,
  fading in over 130 ms); a word flips to full over 100 ms as it is spoken. In ghost mode only
  opacity and blur animate: the block is already placed, so there is no rise, scale or tracking
  jump. Waiting words carry at most 0.02 em of the style's entrance blur, and their shadow alpha
  follows opacity again (≈ opacity²), so dim words stay light instead of grey. Highlight ignores it
  (it already shows the group dimmed). `glow` and `minimal` set `ghostOpacity` 0.03: coming words
  are barely there, then light up when spoken. The readability floor below is opt-in only.
- **Hold:** a word stays until its group ends.
- **Highlight pill colour:** the accent; under a word that is itself in the accent colour, a white
  pill with the word re-inked dark (the old dark pill is gone). The pill reaches 0.05 em higher than
  the word box so an i/j dot never pokes out; karaoke uses line height 1.3 so it clears the next line.
- **Exit:** the whole group leaves together and is gone *by* `group.endMs`, so back-to-back groups
  never overlap in one region. The exit takes 180 ms (the reel measures 150–200 ms): opacity
  ease-in (quad). The motion styles also scale to 0.96 and drift up by 0.08 em; `float`, `slam` and
  every ghost group only fade, as in the reel. Cinematic also blurs out by 0.06 em.
  - **Exit compression:** the exit never starts while the last word is still being spoken, and the
    last word is held fully for at least 160 ms after it appears. When either pushes past
    `endMs − EXIT_MS`, the exit shrinks to fit, down to 60 ms (`MIN_EXIT_MS`). Speech keeps a group
    up about 180 ms after its last word's end (speech contract request 2). A long final word, such
    as one spoken over 630 ms that ends 70 ms before the group, gets a 70 ms exit that starts at
    its end. Every style uses this rule, and so does the preview.
  - The exit is composited as **one layer** (the group is drawn opaque offscreen, then blended
    once). A fading word therefore never shows its own shadow or stroke through itself.
- **Hierarchy in motion:** key words get a longer, stronger entrance than normal words, and minor
  words a shorter, softer one.

`WordFrameState.chars` may be fractional (typewriter). The integer part is the glyphs fully shown;
the fraction is the opacity of the next glyph.

## Styles

All durations in ms, given as minor / normal / key. em = the word's font size.

| Style | Motion | Curve | Duration |
| --- | --- | --- | --- |
| `pop` (default) | scale 0.72 → 1.06 → 1 (minor 0.80→1.04, key 0.68→1.07); opacity 0→1 in 90 ms | analytic spring: one overshoot, damping from the overshoot, envelope e^-4.6 at the end, residual blended out over the last 20 % | 260 / 320 / 380 |
| `slide` | rises from +0.28 / 0.35 / 0.42 em; opacity over the first 55 % | expo-out k=7 (so the rise stays visible, not done in 3 frames); opacity cubic-out | 360 / 420 / 480 |
| `fade` | opacity only | cubic-out | 140 / 160 / 200 |
| `bounce` | drops from −0.18 / 0.22 / 0.26 em, passes rest once by 16 %, settles; opacity 110 ms | spring (overshoot 0.16, e^-5.2) | 380 / 440 / 500 |
| `typewriter` | glyphs reveal across the spoken word; each glyph fades in over its slot | linear in time (per-glyph fade gives the softness) | 0.85 × spoken + 40 ms, clamped to 22–60 ms per glyph |
| `wave` | pop entrance, then a sine bob of 0.035 em, 1.8 s period, phase +0.45 rad per word, easing in after the landing | smoothstep ramp | pop timings |
| `cinematic` | blur 0.2 em → 0 (≈14 px at 70 px type) and tracking +0.18 em → 0, both resolved in the first 65 %; scale 1.06 → 1 over the full duration; opacity quart-out over 60 %; shadow fades in as focus lands | expo-out k=8 | 400 / 480 / 560 |
| `float` | rises 0.12 em (key 0.08 em) while blur 0.065 em → 0 (≈4 px at 60 px type) and opacity fade in; key words also scale 0.94 → 1. Normal words are mostly opaque by 100 ms (opacity 130 ms, focus 180 ms); key words land in about 200 ms | expo-out k=7 (rise), k=6 (focus); opacity cubic-out | 280 / 320 / 380 |
| `slam` | scale 1.10 / 1.12 / 1.16 → 1, no undershoot; opacity in the first 60 %; opaque within 50 ms (the oversized frame is seen); every word clears a small blur (0.06 em, key 0.05 em) that is under the draw threshold by about 80 ms | expo-out k=7 (scale), k=6 (focus); opacity quad-out | 140 / 160 / 200 |
| `highlight` | group fades in dimmed (0.45) with scale 0.98 → 1 over 160 ms; a spoken word brightens in 120 ms; a rounded pill sweeps in behind it from its left edge, or glides from the previous pill word on the same line | expo-out k=8 | pill 140 / 160 / 180 |

Highlight details:

- Minor words brighten but never take the pill; it glides past them.
- On a normal word the pill uses the accent colour (`timeline.accentColor`, falling back to
  `#FFD43B`). The text under it is re-inked (`#111` or white, whichever reads better), and the ink is
  clipped to the moving pill so the colour change travels with the sweep.
- Accent-coloured (key) words get a dark pill (`#111` at 0.78) and keep their colour.
- When the pill glides between the two kinds, its colour blends from one to the other.

### Measured against the reference reel

Frame-stepped the reel bursts (observation only, nothing copied):

- Small words fade in over about 4 frames (≈130 ms) with a slight blur clearing, with no bounce.
  That is `float` at normal tier.
- Big key words show one blurred, dim frame, then land sharp in 1–2 more (≈200 ms). That is `slam`
  for the headline and stack looks, and `float` key for the float look.
- Groups leave by fading over 150–200 ms, so the exit is now 180 ms for everyone, fade-only for the
  calm looks.

The older styles keep their round-1 entrance timings (the 180 ms exit applies to all).

## Key decorations

`LaidOutWord.decoration` comes from layout, which resolves `keyDecoration: 'mixed'`. The
progress is in `WordFrameState.underline` / `.box`, and both are timed from the word's appearance.

Geometry lives in `DECORATION_GEOMETRY` (exported from `draw.ts`). Layout mirrors it in
`DECORATION` (`src/layout/engine.ts`) to reserve room, so change both together. Both decorations
are drawn from the word's **ink** (`measureText` actual bounds; base tracking counts the gaps
between glyphs only, as layout's `width` does), never from the advance box or a trailing gap.

- **`underline`:** measured on the reel's PLAY. and humans cards at frame scale.
  - **Width:** about 8 px at a 1080 px short side (the reel is 7–9 px), kept within 0.025–0.07 em,
    with round caps.
  - **Span:** from the ink's left edge to its right edge, round caps included.
  - **Curve:** a quadratic that starts a touch low, sags slightly and ends 0.03 em higher on the
    right.
  - **Position:** the stroke top sits at `max(0.12 em, descent + 0.06 em)` under the baseline, the
    same formula layout reserves (layout contract request 7). Layout reports an underlined word's
    real ink descent, so the stroke clears y/p/g tails. A pixel test proves it, and it fails if the
    rule is removed. The reel's stroke top measures 0.16–0.18 em; 0.12 em is the agreed value.
  - **Depth:** at most 0.11 em under the stroke top, including a hairline second pass (0.4× width,
    60 % alpha, 0.035 em lower, over 15–85 %).
  - **Timing:** draws left → right from +150 ms over 200 ms (cubic-out, like a pen) and carries the
    soft shadow.
- **`box`:** measured on the reel's "anything." card.
  - **Shape:** a near-square box (radius 0.03 em) in the word colour. Its height is the font's
    ascender-to-descender ink plus 0.03 em top and bottom, the same for every boxed word. It
    extends 0.2 em past the word's ink on both sides, so the padding is even.
  - **Glow:** a soft glow (blur 0.6 em, alpha 0.55).
  - **Before the fix** the box was 2–3× the reel's padding with a 0.18 em radius.
  - The box scales 0.94 → 1 and fades in over 140 ms (expo-out) from the word's appearance.
  - The word's ink switches to `style.boxInk` (default `#111111`) early, by box 0.1–0.5. A grey
    word on a half-opaque box reads as mud. Boxed words drop their text shadow.
  - It is drawn before the word's blur clip, so the glow is never cut off.
  - Ghost box words wait plainly (no box) and take the box when spoken.

## Drawing

- **Font string:** `[italic ]<weight> <size>px "<family>"`. This is the same shape as layout's
  `cssFont(word)`. Fonts are a caller concern: `renderVideo` never registers fonts, the layout stage
  does.
- **Transform:** scale is applied around the word's visual centre, after the dx/dy motion.
- **Tracking:** uses `ctx.letterSpacing` (@napi-rs/canvas 1.2 and current browsers), with the
  added gaps centred on the word. Without it, glyphs are drawn one by one.
  `LaidOutWord.letterSpacingPx` is honoured as base tracking; it is already inside `width`, so it
  is not re-centred.
- **Blur:** uses `ctx.filter = blur()` inside a clip around the word. A full-canvas filter cost
  about 20 ms per frame; clipped it is about 2.5 ms. Blur under 0.35 px is skipped. Without
  `ctx.filter` (older Safari) the word fades instead.
- **Shadow:** two layers.
  - Soft: `style.shadow.blur`, offset y 0.04 em.
  - Tight contact: blur 0.035 em at 60 % opacity, which keeps thin minor words legible on bright
    walls.
  - Both are scaled by the context transform, so the scaled-down preview matches the render.
- **Stroke:** drawn under the fill at 2 × width with round joins, carrying the shadow.
- **Text background:** a rounded rectangle that grows with the words. It is the union of the shown
  words' boxes, each easing in from 70 %, padded 0.36 em × 0.14 em.
- **Units:** pixel sizes in `StyleOptions` (`stroke.width`, `shadow.blur`, `textBg.radius`) are read
  at a 1080 px short side and scaled to the frame.

## Dim words: readability floor (`contrast.ts`, `backdrop.ts`)

Ghost words wait at 35 % opacity with a shadow that fades with them. Over a bright background they
dropped far under 3:1 against what is right around their glyphs: on the podcast's bookshelves
(minimal look, 88–94 s) the dim words measured 1.0–1.7:1; 29 of 31 dim words sampled at 29–32 s
and 88–94 s were under 3:1. Most spoken words there were under 3:1 too (14 of 25, down to 1.9:1).

**Metric.** Glyph-edge contrast, the demo's label gate: the median luminance of the word's fill
against the p95 luminance of the ring 1–3 px outside it, on the caption composited over the real
frame. Some dim words had a fill darker than their ring (the ratio is then ring over fill). It is
harsher than an average over the word box (the coordinator's note had 2.1–2.5:1 for
the same words); every number in this section uses it.

**Opt-in since 0.2.0** (`ghostFloor: true`). The founder review found its glyph shadow read as a
dark glow around the words (and inside the glow look's box), so it is off by default and the dim
looks use a 3 % ghost instead.

**What renderVideo does** (`ghostFloor: true`; only when some group draws ghost words). It
is the least intervention that reaches 3:1, word by word:
1. `sampleBackdrop`: one ffmpeg pass at half the video size, 5 frames/s, read with the burn's
   colour matrix, over each word's dim window (group start → its appear time). Per word: the box's
   p97 luminance (stands in for the ring; p95 at a quarter size let a thin "so" through at 2.9:1)
   and its median (under the fill). 2.5–3.4 s for the whole 115 s podcast, 0.4 s for an 8 s span.
2. `planGhostContrast`, per dim word, aiming at 3.5:1 (margin over 3:1):
   - it already passes → nothing (a group whose words all pass is not in the plan);
   - else a higher dim opacity, from the style's 0.35 up to `GHOST_MAX_OPACITY` 0.5 (model);
   - only if still short at the cap, a glyph-hugging soft shadow ("halo"): the word's own letters
     thickened by a 0.2 em round stroke, blurred 0.1 em, black at strength h, with the letters
     knocked out of it so the dim fill keeps the picture behind it. h is found by drawing the word
     (bisection, fill over the median gray, ring over the p97 gray), so it is proportional to the
     shortfall. No boxes or bands.
3. Drawing (`DrawOptions.ghost`): opacity goes through `style.ghostOpacity` per word, so the 100 ms
   flip to full is unchanged. The halo holds for the word's whole life in the group (it fades only
   with the group), so nothing pops when it is spoken; words that never failed never get one.
   Placement never changes: nothing reads or writes word geometry, and pipeline, layout and CLI
   never read the plan.

A first version (9efc034) put a blurred band behind the whole group and shaded every group with
one failing word; on the panel that drew a dark rectangle behind captions that already passed. It
was replaced by the per-word rule above.

**Model** (`ghostContrast`, opacity step only): blends happen on gamma-encoded values (canvas,
then ffmpeg's overlay). With a shadow the fill is drawn twice (soft and contact passes), so the ink
covers A = 1 − (1 − a)², not a. Against drawn words over flat grays (0.6–0.9) it is within 0–8 % and
on the low side (test). The halo step is measured on the drawn word, not modelled.

**Results** (scratch sheets, not committed: third-party footage):

| Clip, frames | Dim words | Under 3:1 before | Worst before | Under 3:1 after | Worst after |
| --- | --- | --- | --- | --- | --- |
| Podcast `-p minimal`, canvas composite (29–32 s, 88–94 s) | 31 | 29 | 1.0:1 | 0 | 3.40:1 |
| Podcast, burned (renderVideo 86–94.5 s; 88.2, 90.0, 93.0 s) | 10 | 10 | 1.1:1 | 0 | 3.91:1 |
| Panel `-p minimal`, canvas composite (one time per group) | 48 | 2 | 1.2:1 | 0 | 3.66:1 |
| Panel, burned (renderVideo 11.5–16.5 s; 12.3, 15.58 s) | 6 | 2 | 1.2:1 | 0 | 3.61:1 |

The burned rows measure the decoded x264 4:2:0 output (read bt709, tv → full range) with the span's
own plan; the canvas rows composite drawFrame over the decoded source with a whole-clip plan. Some
words had a fill darker than their ring (the ratio is then ring over fill).

- How much is touched: panel 2 of 19 groups, 6 words, all with a halo (strength 0.13–0.68). Podcast:
  every group (bookshelves behind every caption), 220 words: 15 by opacity alone, 205 with a halo
  (median strength 0.47; 21 at full strength).
- Dim vs spoken stays obvious: dim fills stay at most 0.5 opacity (spoken 1).
- Spoken words get nothing extra unless they failed while dim (then they keep their halo). On the
  podcast 1 of 6 sampled spoken words stays under 3:1 (2.5:1, "smarter" at 90 s): it never waited
  dim over a bright patch, and spoken words are outside this floor.
- Cost: sampling as above, plus planning (drawing failing words): 1.0 s on the panel, 5.3 s on the
  podcast (205 halo words). Drawing adds a stroke + fill shadow pass per haloed word.
- Workers draw the same bytes as the main thread with the plan (test), and `ghostFloor: false`
  gives the old frames.
- Limits: the plan also raises an explicit `style.ghostOpacity` (up to 0.5). The preview samples
  and plans the whole video for every look.

## Depth: words behind the speaker

**Always on for exports.** `foregroundTimeline` (`src/render/foreground.ts`) sets `depth: 'always'` on the
timeline and on every caption, and marks every word `behind`, including in old timelines that say
`off`. `fitForeground` first moves, scales or stacks the caption into free space around the
silhouette. The guard below then no longer brings a word back in front, and a missing matte stops
the export instead of drawing a flat caption. The rules for `off` and `auto` below describe
`planDepth` when it is called directly.

Layout marks candidates `depth: 'behind'` and places them (its "tuck"); render decides, frame by
frame, how much of each one the person matte (`MatteSource`, vision's `openMattes`) covers, and
cuts it.

**Compositing.** In a group with behind words, those words are drawn (shadow, stroke, underline and
box included) on a second offscreen layer. The matte, as an image whose alpha is the coverage and
upsampled bilinearly to the frame, is cut out of that layer with `destination-out` at
`globalAlpha = s`. The result is `word × (1 − s · matte)`, composited at the group's exit alpha.
Front words are then drawn on top. `s` is the occlusion strength from the plan (1 = behind, 0 =
front).
- It is linear in `s`, so a crossfade never dips: the word is drawn once. Two copies at
  complementary alphas would give 0.75 coverage at the midpoint.
- Shadows and decorations are cut with their word because they are on the same layer. There is no
  ghost shadow over the speaker, and a behind word's underline goes behind with it (layout's
  contract request 8). The test is mutation-checked: clipping the cut to the word's ink rect makes
  it fail.
- Burn and overlay use the same pixels. In overlay mode the cutout is in the alpha channel.
- Words stay in front, whatever the matte says, in four cases:
  - `style.depth: 'off'`.
  - Text backgrounds: a box in front of a word that sits behind reads as broken layering. (The
    highlight pill is drawn on its lit word's layer, so it goes behind with the word.)
  - Any word whose life has a frame without a matte, because the cut would pop in at the span
    edge.
  - No layers are available.

**Legibility guard (`planDepth`).**
- Each behind word's ink is rasterised once, at its rest position and at matte resolution. Using
  the rest position means entrance motion can't trip the guard.
- Coverage (Σ ink·matte / Σ ink) is measured at every video frame on which the word is drawn, at
  the exact times the encoder draws. Frames before it appears (or past the end of the video) are
  not counted: a hand that leaves before the word arrives hides nothing. Counting them made the
  16:9 "WORLD." report 37.8 % max / 35.7 % p95 (front→behind) from a hand gone 100 ms before the
  word appeared; on its drawn frames it is 10.0 % / 8.5 % (behind). The demo's own measurement
  was 9.5–10.7 %. A test pins it: a word covered only before it appears plans behind, at full
  strength on its first drawn frame (no crossfade during its entrance).
- The guard makes one decision per word:

| Coverage over `depthMaxCover` (default 0.25) | Decision |
| --- | --- |
| Never | Behind for its whole life |
| For most of its life, or before 400 ms behind | Front for its whole life |
| Only from some point on | Behind, then one switch to front |
| Only at first, then under 0.6 × the limit (hysteresis) for at least 400 ms | Front, then one switch to behind |

- A switch is a 120 ms crossfade of `s`. The plan looks ahead, so a switch to front *finishes* 1 ms
  before the frame where the speaker would cross the limit. The reader never sees more than 25 %
  of the word covered.
- The plan is plain data (`{ version, words: { "<group id>:<word index>": { keys, decision,
  maxCover, p95Cover } } }`). It is deterministic and seekable: `s(t)` is a linear lookup in the
  keys. `renderVideo({ onDepthPlan })` hands it out for inspection.

**Wiring.**
- `RenderOptions.mattes?: MatteSource`. When it is absent and `timeline.mattes` is set,
  `renderVideo` opens the mattes itself with vision's `openMattes`, imported lazily so vision stays
  out of the render module graph.
  - If they can't be opened, it throws a clear error rather than silently drawing every word in
    front.
  - It closes only sources it opened itself.
- Frames with a cut word are never reused (the cutout follows the person), so depth costs some
  speed. See Performance.
- The matte image is refilled (`putImageData`) only when the frame time changes, and only under
  the encoder's caption rectangle (plus 2 matte pixels for bilinear sampling). A test checks that
  the cut pixels are identical to a full refill.
- Each layer pass (clear, draw, matte cut, composite) covers only the group's own rectangle, not
  the frame.

**Proof** (scratch, not committed; private footage stays local):
- **Synthetic.** A silhouette walks into a key word at 0.12 px/ms. Visible ink at 30 fps:
  0.784 → 0.829 → 0.885 → 0.946 → 1.0. The switch is linear, takes 120 ms, and finishes before
  coverage crosses 0.25. A word that stays behind while the edge sways ±8 px changes by at most
  1.1 % of its ink per 15 fps frame: no crawl, no pop.
- **Real pipeline, face-box silhouette matte.** The silhouette follows the face track (layout's own
  `silhouette()` shape, anti-aliased, ¼ resolution). On portrait, 14 of 24 candidates stay behind
  and the guard sends 10 to front. The tucked key word is cut along the crown arc, its underline
  with it. The 15 fps strip shows a steady edge.
- **Real MODNet mattes** (vision's `computeMattes`, 540×960 at 15 fps, about 80 s per 25 s clip).
  Every candidate stays behind, but on these clips the real person barely reaches the tucked
  words: max cover is 0 on portrait and 0.009 on landscape. The real crown is 9–50 px below the
  tucked words' ink. Layout's face-box crown estimate runs high for this speaker. See contract
  request 9.
- **Real MODNet edge on a word.** One tucked group is moved down by the measured gap plus 0.3 of
  the cap height, so the real crown cuts its key word (max cover 0.071, stays behind). Visible ink
  at 30 fps: 0.915 → 0.879 during the slam entrance, then steady, then 0.926 by the exit. Steps
  are at most 0.006 per frame once it settles. vision's 15 fps mattes, interpolated in time, show
  no crawl or pop at the letter edge. The strip over the real frames shows the hair occluding the
  bottoms of the letters, steady from frame to frame.

## Encoding (`renderVideo`)

- **Caption rectangle:** `captionBounds(timeline)` is the union of every group's `groupBounds`.
  Each is the group's words grown by the largest motion and effect any style applies: scale ≤ 1.3,
  ±0.6 em travel, blur, shadow, stroke, box glow, cinematic tracking, text background.
  - Frames are drawn and piped only for this rectangle (a canvas of its size, translated). On a
    1080p landscape clip it is 40 % of the frame.
  - The width is rounded up to a multiple of 16. ffmpeg 8.1's swscale takes a less precise path
    for YUV↔RGB rows of other widths. On 1080p, a 1196 px wide crop came back 44.6 dB against the
    source (±2 levels on half the samples); 1200 px gave 53.1 dB, like the whole frame.
  - A test draws every style, the decorations, ghost words and text backgrounds full-frame at
    15 fps, and finds no ink outside the visible groups' bounds. Mutation-checked: tighter padding
    fails 3–9 of the 14 looks.
- **Frames:** rendered at the video's fps (`30000/1001` kept exact) and piped to ffmpeg as raw
  **straight** RGBA.
  - `getImageData` un-premultiplies natively for the same cost as `canvas.data()` (0.6 ms for
    1196×696). ffmpeg's `unpremultiply` filter cost 2.9 s per 27 s of 1080p60.
  - Frames with no caption and frames whose quantised word states equal the previous drawn frame
    are sent as one-word messages; the feeder re-sends the buffer it already holds.
  - **Draw workers** (`drawThreads`, default 2 when a word goes behind the speaker, else 0). Each
    worker runs the same `frameDrawer` (`frames.ts`) with its own canvas and its own opened mattes,
    and posts pixels straight to the feeder over a `MessageChannel`. The feeder writes one slot per
    frame, strictly in order. Fonts need no setup: @napi-rs/canvas keeps one font collection per
    process (checked: Montserrat text byte-identical in a worker). Workers open `timeline.mattes`
    for depth. The pipeline also passes the source it opened from that same reference: workers
    then stand in only if their mattes fingerprint the same (FNV-1a of `at()` at up to three span
    midpoints). With no `timeline.mattes`, a fingerprint mismatch, or a worker that fails to start,
    drawing stays on the main thread. From source the worker is the `.ts` file, run under tsx; the build has the
    `.js`. Tests: 3 workers give byte-identical decoded frames to the main thread (a feeder that
    stops waiting for a late frame fails it); on the 1080p60 clip with real mattes, three lossless
    spans have identical MD5s, from src and from a build.
  - **Feeder thread.** ffmpeg is spawned and written to by a small `worker_threads` worker (plain JS,
    `eval`, so it runs the same from src and dist). Node moves pipe data only while its event loop
    is free, and a macOS pipe holds 64 KB, so during a synchronous draw ffmpeg can get at most 64 KB
    of a 3.3 MB frame. With one frame in flight, wall time was draw + encode (drawing and encoding
    took turns). Queueing frames ahead fixed most of it. The thread keeps ffmpeg fed through slow
    frames; on this clip its own effect was within run-to-run noise.
    Up to 6 frames are in flight.
  - Abort and errors kill ffmpeg by pid (it is a child of the process, not of the thread) and
    terminate the worker; otherwise its message port would keep the process alive.
- **Burn:** the source is normalised to limited-range `yuv420p` in the output matrix (a no-op for
  most sources) and split.
  - The caption rectangle is cropped, converted to planar RGB, composited with a straight-alpha
    `overlay` in `gbrp`, converted back, and pasted over the untouched frame.
  - Outside the rectangle the output is the source's own bytes (lossless test: bit-exact). The old
    whole-frame RGB round trip moved 0.3 % of samples by up to 39 levels (saturated chroma).
  - Composited pixels match the old whole-frame path: max 1 level, 99.94 % identical, box PSNR
    79–81 dB, SSIM 0.999999, over three 1080p60 spans with depth cuts, exits and slam entrances.
  - **Untagged sources** (phone and web exports often are) are read with the matrix the output is
    tagged with. `in_color_matrix=auto` means BT.601 to swscale when there is no tag. Untagged HD
    used to burn about 2 levels darker and redder: mean Y 53.1 → 51.3 and V 119.0 → 121.2 against
    the source on a 1080p clip. A test renders an untagged 1280×720 source losslessly and finds
    every sampled pixel outside the captions unchanged; it fails without the fix.
  - Pitfall: `overlay … alpha=premultiplied` in `gbrp` darkens the base by about 16 levels even at
    alpha 0 (ffmpeg 8.1), so straight pixels are piped. Had premultiplied pixels been piped,
    `unpremultiply` would need `setparams=alpha_mode=premultiplied` first: untagged, ffmpeg 8.1
    skips the division.
  - Regression tests push a solid straight `[255,128,0,128]` frame through the exact `ffmpegArgs`.
    They expect ≈255,128,0 at alpha 128 in the MOV and ≈128,64,0 burned over black. With a caption
    rectangle: whole-frame result inside (±1), source bytes outside.
  - Encoding: libx264 preset `veryfast`, CRF 15, `+faststart`, colour tags written. This pair matches
    the former `medium`/18: 49.7 vs 50.0 dB against the source, SSIM 0.9962 vs 0.9965, on a plain
    1080p60 transcode. It uses 41 % of the CPU (39 s vs 94 s user), and files are about 30 % larger.
    Pass `preset: 'medium', crf: 18` for the old encode. A CRF alone means less under `veryfast`.
  - Hardware `h264_videotoolbox` was measured and not added. At the same bitrate (4.6 Mb/s) it
    scored 44.7 dB against libx264's 50.0; even at 8 Mb/s it was 47.8 dB, with a 27 MB file.
  - Audio: `-c:a copy` when the codec fits MP4 and there is no trim; otherwise AAC 192k.
  - Trims seek the source with `-ss` before `-i`; caption times stay absolute.
  - Pitfall found: ffmpeg 8.1's `overlay … alpha=premultiplied` in `gbrp` darkens the base by about
    16 levels even at alpha 0, and left-to-negotiation range handling did the same. Both are avoided
    above, and the check (sampling background pixels, source vs output) is in the proof notes below.
- **Overlay:** captions only, straight alpha; the caption rectangle is padded back to the full
  frame with transparent pixels (`pad`).
  - `.mov` uses Apple's hardware ProRes 4444 (`prores_videotoolbox`) when this ffmpeg has it and it
    gets the colours right at this frame size. On 1080p60 it measured 72 dB against `prores_ks` on
    the caption area (min 61 dB), alpha within 1 level, the same file size, 8.4 s against 33.8 s.
  - The check: one frame of 50 % orange is encoded and read back, once per binary and size. Below
    720 px of height macOS's encoder converts with the SD matrix whatever the tags say (255,128,0
    came back 244,124,7), so those sizes keep `prores_ks`. `encoder: 'software'` always uses it.
  - Software `.mov`: `prores_ks -profile:v 4` (4444), `yuva444p10le`, `-alpha_bits 16`.
  - `.webm`: `libvpx-vp9 yuva420p`, CRF ≥ 24, `-auto-alt-ref 0`.
  - Any other extension is rejected with a clear error.
- **Options:** `crf`, `fromMs`, `toMs`, `onProgress(0..1)` (reaches 1 only after ffmpeg exits),
  `preset`, `encoder` (`auto` | `software`), `drawThreads`, `ffmpegPath` (or `$CINECAP_FFMPEG` /
  `$FFMPEG_PATH`), `ffprobePath`, `signal` (abort), `onStats`, `ghostFloor` / `onGhostPlan` (dim-word
  readability floor), `onDepthPlan`. Stats include `waitMs` (main thread
  waiting on ffmpeg: high means the encoder is the bottleneck), `encoder` and `drawThreads`.
- **Errors:** if ffmpeg exits non-zero, the call rejects with the last 25 stderr lines and the full
  command. An EPIPE from a dying ffmpeg is reported the same way.

### Performance

**Speed pass (1080p60).** Measured on an 8 GB M2 Air, one render at a time (`scripts/heavy.sh`),
other teams' jobs running in between. The clip is a third-party 1920×1080 60 fps H.264, 27.05 s,
untagged colour, 19 groups in the `slam` look, 20 words planned behind the speaker with real
mattes. The caption rectangle is 1200×696, 40 % of the frame. Before = HEAD's render code (with
the same vision code), after = this code with default options (what the CLI runs). Paired: before
and after ran back to back, two rounds.

| Render | Before | After | Speed-up (round 1 / 2) |
| --- | --- | --- | --- |
| burn, depth on (1539 drawn, 30 reused) | 28.1 / 29.8 s | 13.1 / 13.6 s | **2.15× / 2.19×** |
| burn, depth off (992 drawn, 577 reused) | 22.4 / 24.4 s | 9.8 / 9.6 s | **2.29× / 2.54×** |
| overlay `.mov`, depth on (hardware ProRes) | 39.3 / 39.9 s | 8.6 / 8.6 s | **4.59× / 4.64×** |
| overlay `.mov`, `encoder: 'software'` | 39.3 / 39.9 s | 32.7 / 38.1 s | 1.20× / 1.05× |

The `.webm` overlay was not benchmarked. Its encoder (libvpx-vp9) is unchanged; it gets the
caption rectangle and the draw workers only.

**The 3× target is met for the `.mov` overlay on a Mac with hardware ProRes, not for the burn,
and not for a software overlay** (prores_ks alone takes 33.8 s here). The burn is now CPU-bound: depth on used 79 s
of CPU in 13.7 s (5.8 cores, all this machine gives). libx264 is most of it: a plain
`veryfast` transcode of this clip alone takes 39 s of CPU, and the composite graph with no
captions to draw takes 7.9–8.2 s of wall. Faster presets would need a lower CRF to keep the
quality, and the files grow 2–6× (superfast CRF 14: 38.5 MB against 14 MB).

Each lever, measured:

| Lever | Result |
| --- | --- |
| Draw and composite only the caption rectangle | ffmpeg graph 11.7 → 4.9 s without encode. Outside the rectangle the output is the source's bytes |
| Straight pixels from `getImageData`; no `unpremultiply` filter | Same cost in Node (0.6 ms per frame); saves 2.9 s of filter time |
| Frames queued ahead of ffmpeg (6), writes on a feeder thread | Drawing and encoding overlap: depth off 17.2 → 10.6–11.8 s, depth on 26.1 → 15.6 s at equal settings. The queue made the difference; the thread keeps ffmpeg fed while a slow frame draws |
| libx264 `veryfast` CRF 15 (was `medium` 18) | 41 % of the encoder CPU at matched quality (49.7 vs 50.0 dB, SSIM 0.9962 vs 0.9965); files about 30 % larger (19.3 vs 15.3 MB here) |
| Layer passes and matte refill limited to the group or caption rectangle | Small: depth drawing 7.7 → 7.3 s; mask refill 1.51 → 1.41 s. Most of the mask time is vision's matte interpolation (`at`, 1.6 s), not the refill |
| Hardware ProRes 4444 for `.mov` | 33.8 s → 8.4 s for the encode alone; equal quality (see Overlay) |
| Draw workers (2) | Overlay 15.9 → 8.4 s. Burn with depth: no change (14.0 vs 14.1 s): the CPU is already full. A CLI-like call (mattes passed in, opened from `timeline.mattes`) gets them through the fingerprint check; a different source gets 0 |
| Reuse identical frames | Already in place: 577 of 1623 frames reused with depth off. With depth, frames with a cut word are never reused (the cutout follows the speaker) |
| Pass uncaptioned spans through untouched | Not done: 54 of 1623 frames here have no caption. A segment splice would save at most 3 % and risks GOP joins |
| VideoToolbox H.264 | Not added: 44.7 dB at the same bitrate against libx264's 50.0 |
| Hardware H.264 decode | Not added: bit-identical frames and 1.2 s of CPU instead of 4.8 s, but no wall gain in the full graph (7.9–8.2 s vs 8.3–8.5 s) |

Look (proofs are in the scratchpad; the clip is third-party and never committed):
- Caption pixels, lossless, HEAD vs this code over three spans (a slam entrance with a behind word,
  an exit, a behind group): max 1 level, 99.94 % identical, box PSNR 79–81 dB, SSIM 0.999999.
  HEAD was given the colour fix first, so the difference shown is only the speed path's.
- The same comparison repeated with the final code (frames.ts, draw workers, matte region) and
  the same vision code on both sides: still max 1 level on all three spans.
- The full default outputs, caption box: PSNR 46.3 dB, SSIM 0.994 against HEAD's medium/18
  output with the same mattes. That is two different lossy encodes, each about 50 dB from the
  source. Amplified ×8, the difference frames (2.0 s, 11.0 s, 17.8 s) show only encoder noise
  along edges.
- The colour fix deliberately changes pixels outside the captions for untagged sources. It brings
  them back to the source rather than to the old output.
- Caption-free area against the source: HEAD's output was 43.5 dB with a mean shift of Y −1.74,
  V +2.14 (the untagged-colour bug). This code gives 53.8 dB with no shift (0.02 / 0.01 / 0.00).

**Earlier measurements** (before the speed pass: whole-frame compositing, preset `medium`).
Source is the 720×1280 30 fps HEVC fixture, 25.07 s with real word timings, 75 words in about
24 groups.

| Render | Wall | Realtime | Caption drawing |
| --- | --- | --- | --- |
| burn, pop | 8.9–9.8 s | **2.5–2.8×** | 1.0 s (608 drawn, 138 reused, 6 empty) |
| burn, cinematic (blur) | 9.3–10.8 s | **2.3–2.7×** | 4.0–4.2 s (blur costs about 6 ms per drawn frame) |
| burn, highlight | 7.6–11.1 s | **2.2–3.3×** | 0.75 s (316 reused) |
| overlay ProRes 4444 .mov, pop | 7.3–8.0 s | **3.1–3.4×** | 1.1–1.3 s |
| overlay VP9 .webm, pop | 7.3 s | **3.4×** | 0.6 s |
| burn 1280×720, slide (sparse captions) | 6.1 s | **4.1×** | 0.14 s |
| burn, `stack` look (slam with blur clear + underline), after the alpha fix | 9.5–11.5 s | **2.2–2.6×** | 1.9–2.4 s (510 drawn, 236 reused) |
| overlay ProRes 4444 .mov, `stack` look | 6.8–7.6 s | **3.3–3.7×** | 1.9 s |
| burn, `minimal` look (ghost + float; blur on waiting words) | 8.6–11.2 s | **2.2–2.9×** | 0.8–0.9 s (283 reused) |
| burn 1280×720, `glow` look (ghost + fade + box) | 6.0–9.7 s | **2.6–4.1×** | 0.7–0.9 s |
| burn, `headline` with depth, face-box matte ¼ res (24 behind candidates) | 9.8–10.0 s | **2.5–2.6×** | 5.1–5.3 s (0–12 reused) |
| burn, `headline` with depth, MODNet mattes 540×960 | 13.2 s | **1.9×** | 7.0 s (13 reused) |
| burn 1280×720, `float` with depth, MODNet mattes 960×540 | 8.4–9.3 s | **2.7–3.0×** | 4.4–5.0 s |

Depth rows: frames with a cut word are never reused. Each group with behind words costs one
extra layer pass: clear, draw, matte cut, composite (since the speed pass, only over the group's
rectangle). A frame with a cut word costs
about 7–10 ms to draw, against 1.5–4 ms without depth. Planning (one coverage pass over every
word's life) takes well under a second for 25 s. The time to compute the mattes themselves
(vision, about 80 s per 25 s clip) is not included.

(The spread between runs comes from other processes on the machine. The fastest of every row is
well above 1× realtime and so is the slowest.)

In those runs the ffmpeg decode, composite and encode chain was the bottleneck. Caption drawing
was 10–40 % of wall time. (Then, drawing and encoding took turns rather than overlapping: see the
feeder thread above.)

Note: plain ffmpeg transcodes of the portrait fixture also give 751 frames for its 752, so the
25.033 s video stream of the burned file is a property of that source, not of this renderer.

## Web preview (`writePreview`)

Writes a folder that opens from `file://`. Chrome blocks `fetch` and module scripts there, so
everything is a classic script:

- `index.html`: a minimal dark UI. Play/pause, a scrubber, a time readout, a style switcher for
  all 10 styles, and a "Ghost words" toggle (starts from `style.upcoming`). The page gets the
  dim-word readability plan for every word (planned as the render does, best effort: without
  ffmpeg it is skipped with a warning), so the toggle shows the floor on any look. Both re-render live. Space toggles play; ←/→ steps one frame; Shift+←/→ jumps
  one second; clicking the canvas toggles play.
- `cinecap-preview.js`: an esbuild IIFE bundle of `animate` + `draw` + `depth` + the client, about 21 KB. It is
  the same drawing code as the render.
- `timeline.json`: the data. `timeline.js` holds the same data as `window.__CINECAP__`, with `<` escaped.
- `depth/` and the depth plan (when a word may go behind the speaker):
  - `writePreview` plans depth in Node, exactly as `renderVideo` does. It ships the plan in
    `timeline.js`, plus one gray+alpha PNG (alpha = matte) per video frame that has a word behind,
    sampled at the render's frame times. The PNGs use the "Up" row filter, which is lossless.
    - For the 25 s portrait fixture with real MODNet mattes (540×960): 731 files, 14.1 MB
      (19 KB each), written in about 23 s.
    - With the ¼-resolution face-box mock: 683 files, 2.7 MB.
    - Follow-up: cropping each frame to the behind words' padded area would shrink the files
      several times over. The render would then have to apply the same crop, so the two stay
      identical.
  - The page picks the PNG of the frame on screen and composites it with the same `drawFrame`.
    This is exact when seeking, works on `file://` (a tainted image can still be composited), and
    is decoded on demand.
  - A "Depth" toggle compares the cut against all words in front.
  - The page never silently differs from the render. If the mattes can't be read or loaded, a
    badge says **Depth not shown in preview**, with the reason on hover. When the video has no
    mattes at all, the render draws every word in front too, and the badge says **Depth off: no
    person mattes**.
  - Mattes come from `opts.mattes`, or are opened from `timeline.mattes` with vision's
    `openMattes`.
- `fonts/`: each family used is resolved from the `fonts` option, then `fontDirs/<Family>/`, then
  the bundled `assets/fonts/<Family without spaces>/`. The files are copied and declared with
  `@font-face`. Variable files get `font-weight: 100 900`; static files take their weight and style
  from the file name. The canvas draws only after `document.fonts.load(...)` resolves for every
  face used.
- **Video:** linked by absolute `file://` URL, or copied next to the page with `copyVideo: true`.
  If the video can't be read, the captions still play on their own clock and a note says why.
- **Sync:** uses `requestVideoFrameCallback`, drawing for the exact presented frame (`mediaTime`),
  with an rAF fallback. The canvas is sized for devicePixelRatio and fitted to the viewport at the
  video's aspect ratio.

Verified in the Browser pane (Chromium) after the round-2 changes. It was served over local
http (a small Range-capable static server, needed for seeking) with `copyVideo`, using a `glow`
look timeline on the landscape fixture:

- Inter and Instrument Serif italic were loaded (`document.fonts.check` was true for both).
- Seeking to 2.5 s / 3.2 s / 2.2 s landed exactly.
- The style list showed all 10 styles.
- Ghost started checked from the timeline. Unchecking it hid the upcoming words.
- Switching to slam re-rendered with the glowing box on the key word.

Not verified: opening from `file://` in that pane, because it cannot navigate to local files.
The page is built for it (classic scripts, relative font URLs). If a browser refuses local fonts
there, the canvas falls back to the system face; the captions still draw, but in the wrong font.

Depth verified in the Browser pane on the portrait fixture, with the face-box mock mattes at ¼
resolution: 683 matte frames loaded, the badge
hidden and the toggle shown. At 3.72 s, toggling Depth off and on round-tripped exactly. The cut
covered 9,854 canvas pixels (mean alpha cut 117), against 9,823 (mean 118) for Node's `drawFrame`
of the same frame at the same size: a 0.3 % difference from the two Skia rasterisers. Both badge
cases (no mattes; unreadable mattes) showed their text.

## Proofs and scripts (not part of the package)

- `pnpm tsx test/render/strips.ts <outDir>`: one PNG contact sheet per style plus the text-background
  and stroke variants.
  - Rows 1–2: a group's whole life, from entrances through the hold to the exit.
  - Rows 3–4: the key word's entrance at +0/33/67/100/133/200/300/450 ms.
- `pnpm tsx test/render/burn.ts <outDir> [words.json] [style] [--landscape] [--only=burn|mov|webm] [--preset=…]`:
  writes the burned MP4 and overlay MOV/WEBM and prints speed stats. Word timings from a local
  whisper run stay outside the repo because the fixtures are private footage.
- `pnpm tsx test/render/looks.ts <outDir>`: the v2 looks (float, slam, ghost + float, underline,
  box, and an underline over a descender key, "playing"), styled exactly like `src/presets.ts`, on
  both the portrait and landscape fixtures.
  - Rows 1–2: the group's life.
  - Rows 3–4: the key word's own entrance at +0…400 ms.
- `burn.ts --look=<preset>` renders a v2 look onto real footage.
- `test/render/fixtures.ts`: hand-built Timelines for 720×1280 and 1280×720 (2–3 lines). This is a
  stand-in for layout. It honours the v2 style fields the renderer needs: `typeScale`, `baseSize`,
  font2 italic and `keyUppercase` key words, `keyDecoration` (with layout's `'mixed'` rule),
  `colorOverride`, `lineAlign: 'left' | 'auto'` beside the face, and weight snapping via layout's
  `resolveFace`.
  - Layout's real v2 timelines (since a4fc07e) were also rendered end to end: the `stack` look gave
    underlines and the `glow` look gave boxes on both fixtures.

Fresh-eyed motion review (a subagent, on the first strips) led to these changes:

- The exit is now a layer composite.
- A two-layer shadow was added.
- Highlight: no pill on minor words, key words keep their colour, and the sweep is faster.
- Cinematic focus now resolves early, with no word collisions.
- Slide uses a gentler curve, bounce drops less, the wave phase step was halved, and the
  typewriter finishes before the word ends.
- The text background grows with the words.
- The spec'd base values (pop 0.72→1.06→1, cinematic 14 px / +0.18 em, highlight dim 0.45) were kept.

Round-2 review (same reviewer; v2 strips beside the reel bursts): float and ghost-float were
judged finished, slam nearly, underline and box not yet. These changes were applied:

- Slam is opaque in 50 ms and sharp by about 80 ms.
- The underline draws cubic-out and was rebuilt on the measured reel geometry (later polish, below).
- The box comes in over 140 ms.
- Ghost words get a shadow scaled to their opacity.

Two suggestions were declined:

- Float blur in em: it already is (0.065 em ≈ 4 px at 60 px type).
- Box padding 0.08 em vertical: the brief fixed 0.12 × 0.22 em at the time.

Final polish (typography reviewer, integrator lifted the box brief): the box and underline were
rebuilt from reel measurements and ink metrics, as described under Key decorations. Compare:
a local side-by-side of reel crops and our frames (observation only, not committed).

The box touching the line above is a layout spacing issue (contract request 7).

### Variable-rate source footage

Burned captions preserve the source video filter timestamps using VFR output mode and the filter time base. This keeps native phone-video frames rather than converting to the nominal `r_frame_rate`, which may differ from the actual average rate. Caption animation continues to use the timeline sampling rate.
