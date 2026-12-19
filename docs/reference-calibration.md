# Reference calibration (v2 looks)

Notes from studying a public demo reel of a commercial "cinematic subtitles" feature, frame by
frame at 4 fps, with 15 fps bursts around key-word entrances. **Clean-room:** these are only
observations of output. No code, assets or files from that product are used or committed. The
reel and frame grabs stay outside the repo.

## What the reel shows (five looks)

| Look | Frame | Type | Key word | Upcoming words | Placement |
|---|---|---|---|---|---|
| Box glow | 9:16 | neutral sans 600 (font size ≈ 6.4 % of width) | serif *italic*, dark ink in a light rounded box with a soft white glow, ≈ 1.6× | ghost (dim, ≈ 0.35) | centred on the chest |
| Kinetic stack | 9:16 | sans 700, small lines | heavy sans 900 UPPER-CASE, ≈ 3× and on its own line, then a hand-drawn underline drawn left→right | hidden | centred, chest |
| Minimal float | 9:16 | sans 400, small | same size, bold 700 | ghost | centred under the chin |
| Float & scale | 16:9 | sans 400, ≈ 2.4 % of width | bold 700, ≈ 2.4× on its own line ("Success or / **death.**") | hidden | beside the face, lines left-aligned, mouth height |
| Headline slam | 16:9 | sans 700, ≈ 3 % of width | mixed: first-line key = heavy sans + underline ("**humans**"), other keys = serif italic ≈ 2× ("*dystopia*", "*against*") | hidden | beside the face, left-aligned, top near eye level |

Constants across all five:
- Text is **white only**. There is no accent colour; hierarchy comes from size, weight, the serif
  italic, the box and the underline. A very soft shadow is used only where the background is busy.
- Groups are **longer** than the 2–4 TikTok words: 4–7 words, laid out in 2–4 lines.
- About **one key word per group**, sometimes two in long groups. It is the meaning-carrying
  noun or adjective, usually phrase-final ("anything.", "PLAY.", "good?", "option.", "death.").
- Lines are tight (line-height ≈ 1.0–1.05 of the small size; big words sit close under small
  lines).

## Motion (15 fps bursts → ~67 ms per frame)

- Words appear as spoken: opacity 0→1 over about 2 frames (130 ms), with a small blur that clears.
  There is no bounce.
- The big key word (PLAY., death.) lands over about 3 frames (200 ms): blur, then sharp, with
  opacity rising. "Float & scale" adds a slight scale-up.
- The underline draws left→right over about 3 frames after the word has landed (starting about 150 ms
  later). It is a single slightly curved stroke with a thinner second pass.
- Ghost words flip from dim to full white as they are spoken, over about 100 ms.
- Exit: the whole group fades out (about 150–200 ms) at the next group or a cut.

## How cinecap maps this

The optional `StyleOptions` fields added in `src/core/types.ts`:

- `upcoming` / `ghostOpacity`
- `keyDecoration` (`underline` | `box` | `mixed`)
- `keyUppercase`, `keyItalic`, `keyOwnLine`
- `typeScale`, `lineAlign`, `baseSize`, `boxInk`

New animations: `float` and `slam`. The new presets are in `src/presets.ts`: `glow`, `stack`,
`minimal`, `float` and `headline`. Fonts: **Inter** for the sans and **Instrument Serif** (OFL)
for the italic.

## Measured font sizes (backed out of ink widths, not cap heights)

| Look | Portrait size (× width) | Landscape size (× width) | Key × |
|---|---|---|---|
| glow | 0.064 | 0.034 | 1.6 |
| stack | 0.086 | 0.045 | 3.0 |
| minimal | 0.062 | 0.033 | 1 |
| float | 0.066 | 0.036 | 2.6 |
| headline | 0.075 | 0.041 | 1.9 |

Values for an orientation the reel does not show are scaled by the same factor. The presets use these values.
