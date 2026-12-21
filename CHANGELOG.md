# Changelog

## Unreleased

### New
- **`--fx`: key-word effects.** `invert` (the picture's negative inside the letters: dark over a
  bright wall, light over a dark shirt), `bar` (a bar lands where the word goes and wipes away to
  reveal it), `glitch` (typeface flicker and sliced shake as the word lands). `invert` works in
  burned-in video only; overlays and the preview draw those words normally.
- **`--sfx`: key-word sounds.** Each effect gets its sound, timed to the picture: a glitch stutter,
  a whoosh as the bar wipes away, a low hit under an inverted word, a soft pop on other key words.
  Sounds go only on punchlines (sentence ends first) and never two within 4 s, mixed under the
  voice. A small CC0 set ships in `assets/sfx` (Kenney, artisticdude); `--sfx <folder>` uses your
  own `whoosh`/`glitch`/`hit`/`pop` files. Overlays write the sounds to `<output>.sfx.wav`.

## 0.2.0 (2026-12-20)

### New
- **Captions keep clear of products, props and logos.** A small object detector (NanoDet-Plus,
  Apache-2.0) finds phones, bottles, laptops, screens and similar objects once per shot, and
  captions are kept off them. An eye-catch map (U²-Net-p, Apache-2.0) makes captions prefer calm
  parts of the frame. About +1.7 s on a 27 s clip.
- **`--avoid`** picks what captions keep clear of besides faces: `text`, `objects`, `salient`,
  `all` or `none`.
- **Text behind the speaker in every look.** `glow`, `documentary`, `film`, `punch` and `karaoke`
  now tuck their big key word behind the person too; `minimal` lets any word tuck. In `karaoke`
  the highlight box goes behind together with its word.
- **`--accent <colour>`** sets the key-word and highlight colour (hex, or yellow, white, orange,
  red, pink, green, blue, cyan, purple) instead of the one picked from the footage.

### Changed
- **No dark glow around words.** The readability shadow on dim upcoming words is now opt-in;
  `glow` and `minimal` show coming words at 3 % and light them up when spoken. `punch` lost its
  black outline. Nothing dark is drawn inside the `glow` box any more.
- **Readable small words.** `stack`, `glow`, `minimal`, `documentary`, `film`, `punch` and
  `karaoke` never start ordinary words below 6 % of the frame's short side (5 % for 9:16 `stack`).
  `headline` and `float` are unchanged.
- **Karaoke:** a spoken word that is itself in the accent colour gets a white box with dark text
  instead of a dark box; the box clears i/j dots and the next line.

### Fixed
- **`film` dropped whole captions** next to a face: the face check reserved twice the room the
  blur-in animation really uses, so captions were left out (3 of 18 on one test clip). None are
  dropped now.

## 0.1.0 (2026-12-18)

First public release.
