# Changelog

## Unreleased

### New
- **`--fx`: key-word effects.** `invert` (the picture's negative inside the letters: dark over a
  bright wall, light over a dark shirt), `bar` (a bar lands where the word goes and wipes away to
  reveal it), `glitch` (typeface flicker and sliced shake as the word lands). `invert` works in
  burned-in video only; overlays and the preview draw those words normally.
- **`--sfx`: key-word sounds.** Each effect gets its sound, timed to the picture: a glitch stutter,
  a whoosh as the bar wipes away, a hit under an inverted word, a pop on other key words. Sounds go
  on punchlines first (sentence ends) and never two within 2.5 s. Levels were calibrated against a
  professionally mixed podcast edit: each sound peaks about as loud as the voice's own peaks,
  8-10 dB over the moment around it. Sounds are high-passed: phone speakers play nothing under
  ~200 Hz. A small CC0 set ships in `assets/sfx` (Kenney, artisticdude); `--sfx <folder>` uses
  your own `whoosh`/`glitch`/`hit`/`pop` files.
- **Sounds sit like an editor's.** Each sound file is measured: its loudest 50 ms sets its level
  (any folder mixes evenly) and that peak lands on the picture's event (a whoosh that swells
  0.5 s in starts 0.5 s early). Layers: `hit.wav` + `hit-sub.wav` play together. The mix is
  limited at 4× oversampling, so AAC never pushes it over 0 dBFS.
- **Sound recipes.** A kind can hold several stacks (`whoosh.wav` + layers, `whoosh.2.wav` +
  layers…) that successive cues take in turn, and a folder can add `open` / `close` transitions:
  the video opens on one as its first word lands and closes on a riser hit as its last word ends.
- **A sound mix directed by emotion.** A word in a timeline JSON can name its own sound
  (`"sound": "intro"`, a recipe in the folder). Once any word does, only those words play: an
  opening hook, a tension, a release, an ending hook, and silence where nothing needs saying. A
  sound rings until the next one takes over; the last one rings out.
- **Three layers.** Hooks and beats (directed `sound`s) over a texture: with `style.sfxText` the
  same quiet click on every caption (a semitone of movement at most, ~12 dB under the voice), the
  pulse music would otherwise give. A folder with keystrokes (`type.wav`, `type.2.wav`…) types out each
  highlighted word, one key per letter as it lands; captions without a highlight keep the click. Emotion names `intro`, `tension`, `release`, `outro` carry
  their own levels.
- **Sounds placed the way motion editors do.** Each reuse of a sound is pitch-shifted (so one
  whoosh never repeats), whooshes are high-passed lighter, and booms ring for 3 s (the closing one
  for longer). An optional click on each caption pop-up (`style.sfxText`, a folder's `text` file).
- **Effects behind the speaker.** The inversion now goes behind the person like bar and glitch
  already did: the person's matte cuts the negative too.
- **Directed effects.** A word in a timeline JSON can carry its own `fx` (`["glitch"]`, `[]` for
  none), overriding `style.fx`: put each effect, and its sound, on the one word it fits, then
  `cinecap render` the timeline. All effects on every key word reads as noise; one per idea reads
  as editing.
- **`--music <file>`: music bed.** Looped under the clip, faded in and out, bass cut, levelled and
  ducked under the voice by a sidechain compressor (about 7 dB under the voice in the pauses, as
  in the reference edit). Overlays write sounds and bed to `<output>.sound.wav`.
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
