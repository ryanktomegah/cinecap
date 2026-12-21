# Changelog

## Unreleased

### New
- **An editor mixes the effects (`--fx auto`, the default).** One look per video; the accents
  are chosen by what each caption is doing: a punchline inverts, a number gets a bar, a question
  glitches, an ordinary sentence that lands hard may get a bar or a glitch, asides get nothing.
  Each effect stays rare (at most twice in any 30 s, never twice in a row, accents 4 s apart), and
  sounds follow the effects. The choices are written to the timeline JSON, where a person can
  change them. `--fx none` turns effects off; a list puts those effects on every key word.
- **`--fx`: key-word effects.** `invert` (the picture's negative inside the letters: dark over a
  bright wall, light over a dark shirt), `bar` (a bar lands where the word goes and wipes away to
  reveal it), `glitch` (typeface flicker and sliced shake as the word lands). `invert` works in
  burned-in video only; overlays and the preview draw those words normally.
- **`--sfx`: a sound mix in three layers, placed like an editor's.**
  - *Hooks.* A folder's `open` plays as the first word lands and `close` as the last word ends:
    the video opens on a short riser into a shutter and a ringing boom, and ends on a fast whoosh
    into a boom. Whooshes belong at the start, the end and real transitions, never mid-sentence.
  - *Beats.* Effect words get the big sound (`hit` on `invert`, `glitch` on `glitch`, `whoosh` on
    `bar` when the folder has one, `pop` on other key words): punchlines first (sentence ends), at
    least 8 s apart and 1 s clear of the hooks. A sound rings until the next one takes over.
  - *Texture,* between them, on by default when the folder has the files (`style.sfxText: false`
    turns it off): a long highlighted word gets a short burst of real typing (`type`, `type.2`…),
    a short one (4 letters or fewer) a tick (`text`), never the same three times running; captions
    with no highlight tick. A `typeline` (a fast typewriter) plays on a highlighted word from the
    moment it lands until it ends, and stays rare: at most three in any 30 s, 7.5 s apart. The
    texture sits about 10 dB under the voice.
- **Directed sound.** A word in a timeline JSON can name its own sound (`"sound": "tension"`, a
  recipe in the folder). Once any word does, the beats are only those words; hooks are named
  (`intro`, `outro`) and the texture still plays around them. `intro`, `tension`, `release` and
  `outro` carry their own levels.
- **Recipes and placement.** A kind is a stack played together (`hit.wav` + `hit-riser.wav` +
  `hit-boom.wav`); numbered stacks (`hit.2.wav`…) take turns. Each file is measured once: its
  loudest 50 ms sets its level and lands on the picture's event (a typeline starts on it
  instead). Every reuse is re-pitched (texture by a semitone at most) so nothing repeats,
  whooshes and texture are high-passed, and the mix is limited at 4× oversampling so AAC never
  passes 0 dBFS. A small CC0 set ships in `assets/sfx` (Kenney, artisticdude).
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
