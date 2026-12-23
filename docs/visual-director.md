# Visual director

Use `--visual-director` to give each phrase a typographic role and fit it to the shot. The feature is opt-in. Existing caption commands without visual direction retain their preset behavior.

## Try it

Build once with `pnpm build`. In a checkout, use `node bin/cinecap.mjs` in place of `cinecap`.

```sh
cinecap caption input.mp4 --visual-director --timeline picture.json --srt picture.srt -o picture.mp4
cinecap caption input.mp4 --visual-story off --no-video --timeline rules.json
cinecap render picture.json -o replay.mp4
```

The first command tries the [local story model](../scripts/sound-study/README.md#optional-local-story-model) for clips from 1 to 120 seconds. It uses the timed words, delivery and sampled pictures. Set `CINECAP_LIBRARY` if the model library lives outside `~/Music/Cinecap-Library` and `CINECAP_PYTHON` to override its virtual environment. If the optional model is unavailable or fails, Cinecap logs the fallback and uses transcript and scene cues. `--visual-story off` skips that model and still enables visual direction.

To share an interpretation with the sound designer, pass a score JSON containing story beats from the same edit. This also works without the model installed. Cinecap checks duration and beat order. It only moves emphasis onto a story landmark if the word matches the transcript within 100 ms with sufficient confidence. Duration alone cannot establish that two videos contain the same material.

```sh
cinecap score input.mp4 --story on --short-form -o score.mp4
cinecap caption input.mp4 --visual-story score.json --timeline picture.json -o picture.mp4
cinecap score input.mp4 --story on --short-form --picture picture.mp4 --captions picture.json -o final.mp4
```

The last command mixes from the original recording and copies the captioned picture. This keeps music and effects from being applied twice. Use the same transcript for all three commands when supplying corrected words.

## What changes

| Signal | Editorial choice |
| --- | --- |
| A short comparison such as “quality over quantity” | Give both terms weight and keep the connector small. Read continuing comparisons across nearby caption breaks. |
| An amount or percentage | Emphasize the figure in upright type. Clock readings have a separate check. |
| A pivotal word in an urgent passage | Set the pivotal word on a separate line when there is room, with a longer focus transition. |
| A reflective passage or a question | Use a gentler entrance. A key word can resolve into italic serif type. |
| Protected speech or a quiet aside | Keep the hierarchy shallow and suppress automatic visual effects. |
| Fast delivery or a narrow area | Prefer a compact fade. Recheck the measured size after layout and try simpler type when needed. |
| Bright detail behind the letters | Use dark ink on a consistently light surface or a soft shadow against mixed detail. The automatic treatment adds no stroke. |

### Type and movement

In automatic mode, wide frames use Poppins Bold with Playfair Display Italic. The director can pair repeated clauses across two lines, keep a two-word idea together after a pause and stagger the setup and resolution around a central word. Tall frames use tightly spaced Inter with Instrument Serif Italic for inline emphasis. The layout engine measures the spacing before fitting the words.

The timing and spacing draw on original interview references. We compared cropped letter shapes against the bundled fonts at several weights and spacings. These are visual matches, not verified identities. In the reference clips, “keyframes” gained most of its brightness in roughly four frames at 30 fps and “post” in roughly six. The stacked “wins / every / single / time” used a longer focus transition. Background motion and compression affect these estimates.

The director uses smooth opacity ramps of up to 135 ms for compact text and 205 ms for display type, with a small vertical settle. Short words near the end of a group finish earlier. A narrow vertical stack can continue sharpening as the next word enters. The standalone `--animation focus` uses its own timing outside visual direction.

A backlit landscape interview can use a soft, continuous falloff in exposure on the caption side. This applies across the whole clip, including speech gaps, when at least three groups occupy the same side, cover at least 75% of the duration and show bright detail in at least 55% of groups. Delete the top-level `sideLight` field in the timeline before replay to remove it. Explicit presets and manual positions skip this treatment.

Explicit presets supply their own fonts, palette and depth defaults. Explicit style flags such as `--animation`, `--font2`, `--color`, `--align` and `--depth` take priority. The automatic pairing leaves invert, bar and glitch off by default. Use `--fx auto` to enable them. `--no-director` conflicts with visual direction.

## Review and limits

Each timeline group has a `visual` entry with a source group ID, role, estimated feeling, evidence source and fit decision. The fit records the layout strategy. Inspect `words[].line`, `fontSizePx`, `fontFamily`, `color` and the group style for the final result. A cut may change the available region while retaining the original speech clock. Timings, geometry and style replay from the saved timeline without another model call.

Portrait close-ups can use the lower chest with an 18% bottom margin. Use `--safe-area social` for the stricter 35% bottom margin. With an explicit safe area and automatic portrait placement, the director also tests a shallow strip above or below the detected faces when type is too small. It keeps the alternative only if the smallest word gets larger. If no safe layout fits, the subtitle sidecar retains the words. Check fast speaker changes, occlusions and phone UI overlays before publishing. Face protection depends on successful detection.

The design study reviewed 15 edits through full-clip samples at 2 fps, selected one-second sequences at 10 fps, and speech-matched text boxes. Tutorials and comparison panels were considered separately from full-screen footage. An OCR box can contain several words and does not identify a font or establish its exact size. No reference video or transcript is bundled with this feature.

This is a rule-based typography and motion system with optional local story inference. The reference edits informed its design. No new model weights were trained. The fallback vocabulary focuses on English and French. Emotion labels are estimates, and a short quotation, negation or ironic delivery can mislead the planner. This mode does not cut the video, generate B-roll or remove existing captions.
