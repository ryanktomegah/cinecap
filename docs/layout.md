# Layout: typography and placement

The layout stage turns `CaptionGroup[]` + `Region[]` + `StyleOptions` into a pixel-exact
`Timeline`. It decides **the look**: the line breaks, sizes, weights, faces, colours and
positions of every word. Code: `src/layout/`. Contact sheets: `pnpm exec tsx scripts/layout-sheet.ts [outDir]`
(`--looks` draws the five reel looks through the real renderer; `--depth` draws the depth tuck
against a mock speaker, with vision's own region choice and the real presets).

```ts
import { registerFonts, layoutGroups, cssFont } from './src/layout/index.js';

registerFonts(['./my-fonts']);                  // → ['Montserrat', …, 'My Family']; idempotent
const timeline = layoutGroups(groups, regions, scene, style, { language: 'fr' });
ctx.font = cssFont(word);                       // renderers MUST build font strings with this
```

`layoutGroups(groups, regions, scene, style, options?)`

- `regions[i]` is the region of `groups[i]`. A shorter array reuses its last region; an empty
  array uses a lower-middle band (`defaultRegion`).
- `options.language`: `fr*` turns on French typography. When omitted it is detected from the
  words (« » present, or ≥ 12 % French function words).
- Line alignment = `options.lineAlign ?? style.lineAlign`: `'auto'` = flush left when the
  region is anchored to a side (`region.align !== 'center'`, a block beside a face), centred
  otherwise; `'left'` / `'right'` / `'center'` are honoured. **Unset follows `region.align`**
  (for a centred region that is the contract default `'center'`; a block anchored left with
  centred lines would hang off its edge). The block itself is always placed by `region.align`,
  so a flush-left block keeps its left edge on the region's anchor side.
- `options.typeScale` overrides any value of the type scale below (tuning); `options.maxLines`
  (default 4).
- `options.groupStyles[i]` (director overrides, index-aligned with `groups`): group i is laid out
  with `mergeGroupStyle(style, groupStyles[i])`, the same merge as the pipeline's `mergeStyle`
  (shallow, with `textBg` / `stroke` / `shadow` / `typeScale` merged key by key, so a
  `{ typeScale: { key: … } }` override keeps the timeline's normal and minor tiers). Every
  style-driven rule follows the merged style: sizes, `keyDecoration`, `keyUppercase`,
  `keyOwnLine`, `lineHeight`, `depth`, colours. The override is copied to `LaidOutGroup.style` and
  `CaptionGroup.treatment` to `LaidOutGroup.treatment`; `Timeline.style` stays the base style.
- `Timeline.language` is set from `options.language`, or `'fr'` when French was detected.
- Throws if `style.font1` / `style.font2` is not registered (a silent fallback font would make
  every measured width wrong).

Other exports: `layoutGroup`, `rankSplits` (every candidate split with its cost, for tuning),
`autoBaseSize`, `baseSizePx`, `resolveLineAlign`, `baseTracking`, `DECORATION`, `mergeGroupStyle`,
`silhouette`, `speakerFor`, `tuck`, `depthCandidate`, `SILHOUETTE`, `TUCK`,
`EDITORIAL_SPACING`, `defaultRegion`, `DEFAULT_TYPE_SCALE`, `LINE_BREAK_COST`, `fontsDir`,
`BUNDLED_FONTS`, `listBundledFonts` (for the CLI), `resolveFace`, `resolveFamily`,
`frenchSpacing`, `typeset`, `looksFrench`.

## Type scale

| Tier   | Size        | Weight (font1) | Face                                        |
| ------ | ----------- | -------------- | ------------------------------------------- |
| minor  | 0.75 × base | 500            | font1                                       |
| normal | 1.00 × base | 700            | font1                                       |
| key    | 1.50 × base | 900            | font1, or font2 (its **italic** if it has one) at 800 |

- **Base size** = 5 % of frame width in portrait (≤ 4:5), 3 % in landscape (≥ 5:4), linear
  between; × `style.scale`. 1080×1920 → 54 px, 1920×1080 → 57.6 px. The region then may
  **shrink** it (never grow).
- `uniformSize` sets every tier to 1.0 (weights and colours still differ).
- **font2** is optically matched to font1's cap height (clamped 0.75–1.3×). Key words that
  contain figures, and units bound to a number ("11 500 F"), stay in font1: serif display faces
  default to old-style numerals that bounce on the baseline.
- **uppercase** sets caps so their height lands halfway between font1's x-height and cap
  height (≈ 0.88× for Montserrat, 0.93× for Anton, 1× for Bebas Neue). Case mapping uses the
  caption locale.
- **Condensed compensation**: font1 is scaled by (Montserrat alphabet width / font1 alphabet
  width)^0.4, clamped 0.9–1.2, so a condensed face (Anton) reads at a similar size.
- **Word space** = 0.85 × font1's space at the normal size, constant inside a line, so a big
  word does not open a bigger gap.
- **Leading** (baseline to baseline), optical on the real ink (documentary profile):
  `max(0.84 × lowerLineSize, inkDescent(upper) + inkAscent(lower) + 0.07 × min(sizes) + 0.15 × max(0, lower − upper))`.
  Lines without descenders pack tighter; a bigger line under a smaller one gets a little air.
  This lands at ≈ 0.92–1.04 of the larger size for typical text.
- Mixed sizes on one line share one baseline.

### Style-driven type (v2 fields, calibrated on the reference reel)

- **`style.baseSize`**: the normal-tier size as a fraction of frame **width**, taken literally
  (× `style.scale`): no auto size, no condensed compensation. There is no portrait/landscape
  rule on top of it: presets carry a `baseSize` per orientation (`portrait` / `landscape`
  blocks in `src/presets.ts`), which is cleaner than guessing from the aspect.
- **`style.typeScale`**: per-tier `{ size, weight }`, literal: sizes are × baseSize, weights
  snap to existing faces, and the key weight also applies to font2 (Instrument Serif → 400).
  With an explicit typeScale font2 is **not** cap-height matched (Instrument Serif and Inter
  have the same cap height anyway), and the **editorial** profile (`EDITORIAL_SPACING`) is used:
  leading 1.04 × the *smaller* of two lines, ink clearance 0.07 em plus 0.2 em between lines
  whose sizes differ by ≥ 1.25× (0.1 em when the big line is serif italic, whose tall ascenders
  and descenders already carry some air: reel ≈ 0.27 / 0.17 em), no step-up extra, and a 1.28× wider measure (the reel measures
  1.01–1.09 em between same-size lines, ≈ 0.27 em of air next to big words, and portrait lines
  up to 45–59 % of the width).
- **`style.lineHeight`**: when set, the minimum baseline step is `lineHeight ×` the smaller of
  two lines (glow 1.13, minimal 1.02 in the presets); lines of different size still keep the ink
  clearance below, so a big word never touches its neighbour. Unset: the inferred profile.
- **`keyUppercase`**: key words only, locale-aware, at the literal size (no caps reduction).
- **`keyItalic`** (default true): font2 key words use its italic when it has one.
- **`keyOwnLine`**: a hard rule in the line search (every key word alone on its line), relaxed
  only when no arrangement within `maxLines` can honour it.
- **`keyDecoration`** → `LaidOutWord.decoration` (`'none'` on every other word):
  - `'box'`: every key word.
  - `'underline'`: a key word that **ends its sentence** (terminal . ! ? …, or the group's last
    word without a trailing , ; : —). The reel underlines "PLAY." but not "WORK" (followed by
    "to them,"). Other key words keep their face with `'none'`.
  - `'mixed'`: the first key word on the block's **first line** is set in font1 at the key
    weight with `'underline'`; every other key word in font2 (italic) with `'none'`. Because the
    face changes the width, both variants are measured and chosen per candidate split.
  - Room is reserved with the renderer's geometry (`DECORATION`, `underlineTop`): an underlined
    word reports its **real ink descent** as `descent` (0 for "humans", the y/p tails for
    "dystopia"), the stroke starts at `max(0.12 em, descent + 0.06 em)` and reaches 0.11 em
    further down, so it clears descenders instead of cutting through them (render adopted this
    in 58af210, `DECORATION_GEOMETRY.underline`). A box pads `0.2 em` left/right (counted in the
    line width) and `0.03 em` above/below the font's ascender/descender ink, mirroring render's
    tight reel-measured box (`DECORATION_GEOMETRY.box`).
- **Tracking** (`letterSpacingPx`, already in `width` as (graphemes − 1) × spacing): −1 % on
  sans words ≥ 700 from 1.5× the normal size, −2 % at ≥ 800 from 2.2×. Capitals are not
  tightened (the reel's WORK / PLAY. set at or slightly above Inter Display's own spacing);
  serif / italic faces keep their own spacing.

### The reel looks: measured preset values

Font sizes backed out of the reel's ink widths (Inter / Instrument Serif rendered at 1000 px,
compared to the measured ink extents; height-based estimates agree within ≈ 5 %):

| Look | Body size (% W) | Key / body | Briefed `baseSize` | Measured |
| --- | --- | --- | --- | --- |
| glow (9:16) | 6.4 | 1.6 (serif italic, boxed) | 0.045, key 1.2 | **0.064**, key **1.6** |
| stack (9:16) | 6.9 (tier 0.8) | 3.0–3.6 | 0.05, key 2.6 | **0.086** (×0.8), key **3.0** |
| minimal (9:16) | 6.2 | 1 (bold) | 0.042 | **0.062** |
| float (16:9) | 3.65 | 2.6 | 0.024, key 2.4 | **0.036**, key **2.6** |
| headline (16:9) | 4.15 | 1.65–2.2 | 0.03, key 2.1 | **0.041**, key **1.9** |

The briefed numbers are ≈ 1/1.4 of the measured ones, i.e. the reel's **cap height**
(Inter cap = 0.73 em), not its font size. Orientations the reel does not show were scaled by
the same factor (glow 0.034, stack 0.045, minimal 0.033 landscape; float 0.066, headline 0.075
portrait). `--looks` renders both sets (`looks-briefed-*`, `looks-calibrated-*`).

All measurement is done at a 1000 px reference and scaled linearly (canvas ink bounds are
rounded to whole pixels at real sizes); results are cached, so layout is deterministic.

`LaidOutWord`: `x, y` = left end of the baseline in px. `ascent` / `descent` are the **face's**
ascender / descender (cap height when upper-case) × size, identical for every word of the same
face and size, so highlight boxes line up. `bbox` = union of those boxes (no effects).

## Line breaking

Every way to cut the tokens into ≤ `maxLines` lines is scored (4 words, ≤ 3 lines → 7 candidates).
Ranking: (1) candidates that fit the region at full size, or need ≤ 3 % shrinking (paying
25 × −ln fit, ≈ 0.5 for 2 %), by cost; (2) otherwise the one that needs the least shrinking
(25 × −ln fit, + cost); (3) candidates that break a hard rule only when nothing else exists. A 2 %
shrink is invisible, a lone word on its line is not ("having something / smarter / than humans,"
lost to "having something / smarter than humans,", 2.2 % too wide, only through rule 1); beyond
3 % a tall stack could win over a wider block by shrinking into a short region. Ties keep enumeration order. All lengths are in "normal size" units.

| Term | Value | |
| --- | --- | --- |
| Line count | portrait `[1:0, 2:0.15, 3:0.4]`, landscape `[1:0, 2:1.1, 3:2.8]` | interpolated by frame aspect |
| Over measure | 4 × (width / measure − 1)² per line | measure: 7.5 portrait → 19 landscape |
| Balance | 1.2 × Σ ((widest − line) / widest)² | multi-line only |
| Aspect | 0.2 × ln(block w/h ÷ target)² | target 1.6 portrait → 6 landscape |
| Line ends on a forward-binding word | +1.6 | articles, prepositions, conjunctions, possessives, elisions (l’, d’, qu’), EN + FR |
| Line ends on another minor word | +0.35 | |
| Line made only of minor words | +0.5 | |
| Minor word alone on a line | **∞** | |
| Normal word alone | +0.6 + 3 × (1 − its width / the widest other non-hero line) | a short word stranded between longer lines ("see", "use") ≈ +2.6 |
| Key word alone | −0.2 | |
| Key word ends a longer line | −0.25 | |
| Break after `.` `!` `?` `…` / `,` `;` `:` | −0.8 / −0.45 | |
| Clause punctuation inside a line | +0.3 | |
| Break inside a number ("11 \| 500", "500 \| F", "20 \| %") | **∞** | |

Reference results (portrait unless noted): `a large / language / model` · `maybe not` ·
`until late` · `maybe not / until late` · `this arc / to life` · landscape `this arc to life`
· `It was incredible.` · `11 500 F / par mois` · `les laveuses / professionnelles`.
`But just, you / know,`: a comma after a short opener with no key word before it ("But just,",
"So,", "Well,") is a breath, not a clause end, so it neither rewards a break nor counts as
punctuation inside a line.

### Rules added for the reel looks

- **Measure is a share of the frame**: the comfortable measure is defined at the auto size, so
  an explicit, bigger `baseSize` gets proportionally fewer words per line (≈ 38 % of width in
  portrait). Single-word lines never pay for running long (they cannot break).
- **Cost tables follow the region's shape**, not the frame's: a narrow column beside a face in
  16:9 (w/h ≈ 1.1) breaks like a portrait caption, a wide lower band (w/h ≈ 6) like landscape
  (log-interpolated between region w/h 2 and 6). Checked against the round-1 engine (0cb3f1a)
  on every sample × Montserrat / Playfair / Anton caps / Bebas: all splits in the standard
  portrait and landscape bands are unchanged; only side columns (now stacked instead of one long,
  shrunk line) and short wide strips (now one line instead of two shrunk ones) differ.
- **Hero line**: a display-size key word (tier multiplier ≥ 1.55, judged before the condensed /
  caps compensation, so an Anton or Bebas default key is not one) alone on its line sets the block's
  width; other multi-word lines wider than max(0.7 × that line, 0.6 × the measure) pay
  `8 × (w / cap − 1)²`. The floor matters for a short hero ("AI.", "shifts."): 0.7 × it is
  shorter than any two-word line, so the cap squeezed the block into one-word lines ("you should /
  mostly / use / AI." beside a face in 16:9); the reel's heroes are long (0.85 × the measure for
  "anything."), so the floor leaves them alone. Line
  line balance is judged among the non-hero lines only (a hero is meant to be wider). The reel
  keeps body lines at 0.57–0.76 of the key line in every look ("but to you / it feels like /
  PLAY."). With an explicit typeScale a display-size key word is always alone on its line (the
`keyOwnLine` rule, with its fallback; every reel look isolates it), and elsewhere a display-size
key sharing its line costs 2.5. A kicker line is also left out of the balance. The
  default 1.5 emphasis is deliberately below the threshold, so documentary captions are unchanged.
- **Kicker**: a minor word may sit alone on the first line (cost 0.8, no binder penalty) only
  directly above a hero line in a 3+ line block ("Our / *dystopia* / is the result of").
  Everywhere else a lone minor word stays forbidden.
- **Readable lead-in** (`READABLE`): when a block must shrink to fit (a display key wider than its
  region, like the stack look's "for / BLUE-COLLAR." beside a face in 16:9), the key words shrink
  first, keeping the chosen line breaks: the other words keep ≥ 0.035 × the frame's short side
  (37.8 px at 1080p; never more than their unshrunk size) while the key stays ≥ 1.3 × them. A
  uniform shrink had set that "for" at 21 px; now 37.8 px, the key unchanged at its width limit.
- **Portrait floor** (`READABLE.portrait`): 9:16 is watched on a phone, where 38 px reads like
  8 pt (demo review, NOTE.md D). In portrait the lead-ins keep ≥ 0.045 × the frame width (48.6 px
  at 1080) and the key stays ≥ 2× them, so it still dominates. Placement and line breaks are
  unchanged. A thin region (vision's 136–160 px strips under the face) cannot hold both, so the
  floor steps down: (1) 0.045 × width with a 2× key; (2) otherwise the largest lead-in a 2× key
  allows, if it reaches 0.035 × width; (3) otherwise the base rule (0.035, key ≥ 1.3×). Lead-ins
  never end below the base floor. On the 9:16 demo (stack, the TikTok/Reels/Shorts safe box), 42
  of 54 captions change and none gets smaller lead-ins: 31 reach 49 px ("for / BLUE-COLLAR."
  38 → 49 px with the key unchanged at 105 px; "That's an ultra-different / WORLD." 38 → 49, key
  124 → 112), while the thin strips sit at 40–46 px with a 2× key ("FOUR", "SIX" 38 → 40–42, key
  88/98 → 80/84). On `talk-portrait-25s` (720 wide) 10 of 11 changed captions reach 0.045 × width.

Demo review (16:9 podcast, beside the face): "you should / mostly use / AI." (was "… / mostly /
use / AI."), "Then you'll see / very large / shifts." (was "Then you'll / see / very large /
shifts."), "having something / smarter than humans,". A sweep of every group of the demo's 16:9
and 9:16 renders changed only these and one 9:16 reshuffle ("Then you'll see / very large /
shifts."). A separate narrow-column term was not needed: the one-word columns came from the hero
cap and the flat lone-word cost; with the 3 % shrink limit no wide region picks a tall stack.

Reel phrases (pinned in tests): "You never / control / anything." · "So it looks like / WORK /
to them," · "but to you / it feels like / PLAY." · "Success or / death." · "There’s no option." ·
"Our / dystopia / is the result of" · "humans / telling AI / to turn / against". One differs
from the reel and is kept on purpose: "When did you know / you were good?" (reel: "When did
you / know you were good?", which splits "you | know"; ours breaks at the clause).

## Automatic placement around graphics

Use the default automatic position and `--avoid all` for interviews, slides and screen shares.
The `text` option also controls graphics analysis. A pinned position bypasses automatic
placement. Old timelines retain their saved positions and detections. Run captioning on
the source again to analyse graphics that an earlier job skipped.

- Cinecap samples the picture alongside text detection, normally every 500 ms. It keeps
  spaced chart labels separate, tracks strong panel boundaries and allows a high-confidence
  nameplate to count even if it appears in just one sample.
- On a flat slide or post, Cinecap marks cells that match the dominant background colour.
  Bars, pictures and contrasting lines interrupt the free space. It intersects the clear
  cells across the phrase, excludes detected faces, text, small products and panel seams,
  and looks for a wide enough rectangle within the safe area.
- A selected patch becomes the group's `region` with `surface` set to `light` or `dark`.
  The director keeps the lettering inside that patch and adjusts contrast unless the
  user has chosen colours. The final speaker fit checks timed exclusions again, including
  when a timeline needs new mattes. If the animation needs too much room, the fit can
  simplify its entrance, reposition the phrase or scale it down.
- If no clear patch is found, ordinary placement still checks detected obstacles.
  A phrase without a safe fit can remain subtitle-only. The placement log reports omissions.

These checks depend on what the detector sees. Review very brief overlays, gradients,
low-contrast plots and rapid transitions. A missed mark or an object outside the detector's
classes may still be covered.

## Depth: words behind the speaker

Cinecap exports every word behind the speaker. `foregroundTimeline` upgrades older layouts,
including per-caption overrides. `fitForeground` samples the silhouette during the caption
and searches for a readable position, size or stack. The renderer cuts the text along the
person's outline. A missing mask stops the export.

The low-level layout functions still accept the legacy hints `off` and `auto` when planning
which words to tuck. These hints only affect the initial layout.

**Tuck.** When the caption has a speaker (the largest face in `scene.faces`
during the caption, or the nearest sample within 1 s), layout moves the biggest "behind" word, the
key, so a little of it tucks behind the person, as the reel does: the "d" of "death." is cut along
the shoulder curve, the "a" of "against" sits under the arm.

**The person** (`PersonField`, on a grid of long side 480, ≈ 4 frame px per cell at 1080p):

- **With mattes** (`options.mattes`, vision's `openMattes` when passed to `layoutGroups`):
  6–24 samples (about every other frame) over the caption's on-screen life, 200 ms before
  `startMs` to `endMs` (the span the pipeline computes mattes for), block-averaged onto the grid.
  **Reliable** = covered (≥ 50 %) in every sample: what hides a letter for the caption's whole
  life; it drives the reach. **Danger** = covered in any sample: where a word may be hidden at
  some moment; it drives the guard estimate and the instability rule. Arms and hands are in it.
- **Without** (no mattes, or fewer than 60 % of the samples readable): the face-box estimate
  below, rasterised on the same grid (reliable = danger), so both paths share one tuck.

```
             ╭───╮      head top: 0.2 fh above the face box (fw / fh: face width / height)
            ╭─────╮     head: ellipse to the chin, half-width 0.55 fw
            │ face│
            ╰──┬──╯     chin = bottom of the face box; neck half-width 0.35 fw
       ╭───────┴───────╮  shoulders round out to 1.4 fw from the centre,
       │               │  reached 0.5 fh under the chin, constant below
```

The estimate's head top was 0.35 fh; real mattes put the crown 0–0.09 fh above a detector's box
on the portrait fixture (render measured more on its proof speaker), so 0.2.

**Measured like render's guard.** The key word and its leading letter are drawn on the grid the
way `src/render/depth.ts` measures coverage (alpha-weighted ink, `fillText` at the baseline,
letter spacing, the advance box ± 0.3 em), so "cover" means the same number in both stages.

Two placements (`tuck`, `TUCK`):

- **Beside** (block wholly on one side of the face centre, key word leading its line on the
  speaker side): the key line may hang toward the speaker, or pull back, by ≤ 25 % of its width,
  and the block may slide up or down **inside its region** by ≤ 0.75 × the key size. Beside the
  face only the head is there (barely wider than the face box), so the tuck usually happens at
  chin level and below, on the shoulder curve, as in the reel. How deep: the share of the
  **leading letter's ink** reliably behind the person (punctuation before it, like “, skipped),
  0.15–0.5, aim 0.3. The reel cuts ≈ 0.4 of the "d" of "death." (≈ 6 % of the word). A letter is
  the unit because legibility depends on whether the first letter survives. Against the brief's
  "10–25 % of the word's width": that holds at the deepest (baseline) row, where the shoulder is
  widest (tested); averaged over the word's ink the cover is 5–9 % in the proofs, the reel's own
  measure. **Instability:** an arm or hand sweeping through the word makes the cut flicker, so
  the ink covered only sometimes (danger − reliable) may not exceed the ink covered all the time
  (floor 0.04), and the leading letter may be covered at most 0.25 beyond the band in any sample.
- **Above the head** (block over the face, key word on the last line over the head's centre):
  the block moves vertically by ≤ one ink height of the key word so 15–35 % (aim 25 %) of it is
  under the reliable crown (magazine cover), at most 50 % under the highest crown of any sample.
  The occluder here is the head, which moves coherently, so the instability cap is not applied
  (its cost stays in the score).

**One slide per shot.** The vertical slide is what makes a side tuck possible at all (beside the
face only the head is there, and the face box is off limits), but decided per caption it would
make the block jump between captions of one shot. So consecutive captions with the same region
(vision snaps a shot to one region) and the same speaker share one slide: the median of the
slides their tucks wanted, applied to every caption of the run (also those without a big key),
after which each caption only hangs its key line. Measured on 16:9 float / headline with three
face sizes: 54–107 px (0.05–0.10 of the height) for the whole shot, instead of 0–121 px from one
caption to the next. This moves the block off vision's mouth-line anchor toward chest level when
depth is on; the reel's own "Success or death." sits at chest level.

The layout stage can skip a tuck for a text background. The final mask still applies to
the caption, including its background and highlight pill.

If the usual placements leave a phrase empty, Cinecap retries that phrase with a simple
fade and no lockup. The protected faces, safe area and final speaker mask still apply.
If the phrase still cannot fit, its words remain in the transcript.

Among the moves in range, the one nearest the aim with the least movement wins (scored in
half-bands + key sizes + 4 × unstable ink, on a grid of 2.5 % of the size or one cell). Hard
limits on every move: no word, decorations included, may touch the face box (the union of the
speaker's boxes during the caption, plus max(1 % of frame width, 8 % of face width)); every word
stays 1.5 % of the width inside the frame; the danger cover stays ≤ 0.8 × `depthMaxCover`. The
best candidates are then checked **exactly against every sample** (render's formula) and the
first whose worst sample stays ≤ 0.9 × `depthMaxCover` wins. If no candidate qualifies, this pass
keeps the original position. The final fit and mask still apply. `bbox` follows the moved words.

**Face-top band (`TUCK.behindFaceTop`, 0.2; 0 = off).** Face detectors put the box top at the crown on
close-ups, so with the face box as a hard no-overlap an above-head tuck has no room: on the
portrait fixture the crown is −9 to 28 px from the box top while 15 % of the key needs 29–73 px
(margin and the stack look's underline included). A word that stays behind the person never
covers the face, and the box's top band is hair and forehead, so the key may enter the top
`behindFaceTop` × face height of the box (other words and lines never), only when the matte was
readable at every sample of its life and
every sample stays ≤ 0.9 × `depthMaxCover`, also where a shared slide put it there (otherwise
that caption is laid out again with the box wholly clear). The coordinator set it to 0.2
(22ad8cb, contract request 11).

**Measured on the fixtures** (`talk-*-25s.mp4`, vision's MODNet mattes, render's `planDepth`):

| | candidates | cut and behind their whole life | max cover | switches |
| --- | --- | --- | --- | --- |
| portrait, face-box estimate | 15 | 0 | 0 | 0 |
| portrait, mattes, face box hard | 15 | 0 | 0 | 0 |
| portrait, mattes + 0.2 band | 15 | 10 | 0.037–0.116 (p95 ≈ max) | 0 |
| landscape, any | 24 | 0 | 0 | 0 |

Landscape: the speaker is a pillarboxed selfie; beside the text column the only reliably covered
rows are the chin and neck (inside the face box's span), the wider shapes lower down are a moving
hand (danger, not reliable). Nothing moves there with mattes, which also removes the estimate's
false hangs toward a shoulder that is not in the frame.

## Text

- Straight apostrophes → `’`. Digit groups "11 500" → narrow no-break space (U+202F), never split.
- Words that are only punctuation ("?", "»", "«", as some ASR output) are glued to their
  neighbour (timing merged) instead of being laid out as words.
- **French**: U+202F before `? ! : ;` (not inside "10:30"); U+00A0 inside `« »` (the
  traditional espace insécable; a thin space looks glued at caption sizes), narrowed to U+202F
  on key words so the 1.5× space does not open a hole and both sides look even.

## Colours

`colorOverride` → every word. Otherwise key words take `scene.accentColor` when
`style.accentKeyWords` and an accent exists; everything else `scene.baseColor`. The timeline
carries the resolved `baseColor` and `accentColor` (null when overridden or disabled).

## Fonts

`registerFonts(extra?)` reads each `.ttf` / `.otf` (sfnt `name`, `OS/2`, `fvar` tables) and
registers it with `@napi-rs/canvas` under its **typographic family name** with exact
`{ weight, style }` descriptors (variable fonts get their full `wght` range). Folders are
scanned recursively. Returns plain family names: bundled first, then user families.

**Weight handling.** Verified by rendering and measuring: registered with a weight-range
descriptor, variable fonts get the real `wght` axis instance at every weight (100–900).
A family without a weight (Anton at 900) or without an italic face would be **synthesised** by
the canvas (smeared fake bold, sheared fake italic), so layout snaps every word to an existing
face (CSS-like nearest weight) and emits that weight/style. Anton, Bebas Neue and DM Serif
Display therefore always come out at 400; their hierarchy is size and colour only.

| Family | Files | Weights | Italic | Size | Licence / copyright |
| --- | --- | --- | --- | --- | --- |
| Montserrat (default) | variable | 100–900 | yes | 1.5 MB | OFL 1.1, © 2024 The Montserrat.Git Project Authors |
| Inter | variable (wght, opsz) | 100–900 | yes | 1.7 MB | OFL 1.1, © 2020 The Inter Project Authors |
| Poppins | static | 400–900 | 500–900 | 1.8 MB | OFL 1.1, © 2020 The Poppins Project Authors |
| Anton | static | 400 | no | 0.2 MB | OFL 1.1, © 2020 The Anton Project Authors |
| Bebas Neue | static | 400 | no | 0.07 MB | OFL 1.1, © 2010 Dharma Type |
| Besley | variable | 400–900 | yes | 0.2 MB | OFL 1.1, © 2020 The Besley Project Authors |
| Playfair Display | variable | 400–900 | yes | 0.6 MB | OFL 1.1, © 2017 The Playfair Display Project Authors (RFN "Playfair Display") |
| DM Serif Display | static | 400 | yes | 0.15 MB | OFL 1.1, © 2014-2018 Adobe, © 2019 Google LLC |
| Instrument Serif | static | 400 | yes | 0.14 MB | OFL 1.1, © 2022 The Instrument Serif Project Authors |

Total 6.3 MB.

**Inter's optical size.** Inter's variable font has an `opsz` axis (14–32); @napi-rs/canvas applies
it automatically from the font size (measured: "humans telling" is 6 % wider at 14 px than at
≥ 40 px, identical from 40 px up), so caption sizes get Inter Display's tighter spacing and
shapes for free. Layout measures at 1000 px, i.e. the display cut: captions drawn below
≈ 32 px (thumbnails, small previews) come out up to ≈ 6 % wider than measured. All from `github.com/google/fonts` (`ofl/<family>/`); each folder in
`assets/fonts/` carries its `OFL.txt`. The OFL allows bundling and redistribution with software
(the fonts may not be sold on their own; Reserved Font Names apply to modified versions).

## Known limitations

- Depth tuck: see "Depth" above (face-box silhouette, no arms, per caption).
- Upper-case *minor* words get no positive tracking yet (only big heavy words are tightened).
- A guillemet is glued into its word, so it takes that word's size, colour and face (gold and
  big next to a key word; Anton draws « » as plain chevrons).
- The canvas cannot enable OpenType features (`lnum`, `kern` toggles), hence the figures-in-font1 rule.
- `lineAlign: 'auto'` relies on `region.align`; the vision stage currently builds its
  beside-face regions with `align: 'center'`, so in the pipeline `'auto'` resolves to centred
  until vision anchors them (see `docs/contract-requests/layout.md`, request 4).
- Inter below ≈ 32 px is measured with its display optical size (see Fonts).
- Glyphs missing from a font (CJK, emoji) fall back to a system font; measurement follows what
  the canvas draws, but the look is not curated for those scripts.
- Groups longer than about 12 words with `maxLines` > 3 are searched exhaustively; fine for
  captions, slow for paragraphs.

## Minimum text size (`style.minText`, 0.2.0)

Ordinary words (minor and normal tiers) never start below `minText` × the frame's short side; the
base size is raised and the key keeps its ratio. The readable floor used when a block must shrink
also respects it. Set to 0.06 in `stack` (landscape; 0.05 portrait), `glow`, `minimal`,
`documentary`, `film`, `punch` and `karaoke`; unset in `headline` and `float`, whose ordinary words
are already that big. On a 1180 px tall 16:9 clip the lead-ins of those looks went from 41–55 px
to at least 71 px.
