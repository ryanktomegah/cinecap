# Changelog

## Unreleased

### New
- **Sound effects that read the sentence.** The sound director now looks across captions for lists,
  numbers, prices, danger, camera words, pauses and a closing question, and layers sounds on them.
  A spoken list can speed up into a run of camera shutters. Each choice says why in the `reason`
  field of the cue JSON.
- **A new built-in sound kit.** 136 sounds (keys, typing, camera shutters, impacts, fifteen openings
  and more) replace the 32 synthesized ones. They were generated with OpenAI, then edited for
  cinecap; see `assets/sfx/CREDITS.md`. `scripts/synthesize-sfx.mjs` is gone with the old set.
- **`--sfx-palette`.** `tactile`, the default, is mostly key taps, typing and camera shutters, with a
  rise only at the opening. This also changes timelines saved without a palette and your own sound
  folders; `--sfx-palette cinematic` brings back the wider arrangement of 0.3.0.
- **Your own sounds by default.** Sound files in `~/.config/cinecap/sfx` (or the folder named by
  `CINECAP_SFX_DIR`) replace the built-in ones whenever `--sfx` names no folder.
- **`--sfx-density 1` to `3`.** How full the arrangement is, without a louder mix. Plain `--sfx` now
  gives the full design (2.6); the `cinematic` palette keeps 1.
- **`cinecap mix` takes the sound options** (`--sfx`, `--sfx-palette`, `--sfx-density`, `--sfx-db`,
  `--sound-take`).

### Changed
- **Captions always pass behind the speaker.** Every export masks the person, in every look and in
  saved timelines, and moves or stacks a caption that the person would hide. `--depth off` is
  refused, and a missing mask stops the export. The first render of a video takes longer for it.
- Short clicks are no longer quieter than long sounds at the same setting.
- A word directed with a sound the kit doesn't have (`"sound": "open"`, or a name from the old kit)
  plays the closest sound of the same family instead of nothing.
- An opening sound is chosen among those with time to climb before their word, so it no longer
  peaks late when the first words come early.

### Fixed
- `cinecap mix`: one fast opening phrase no longer leaves the whole video in a single look.
- The sound mix is now the same on every run. With a voice, the effects could miss their short
  fade at the end of a clip, and a voice track shorter than the video could cut the sound short.
  In the separate sound file written beside an overlay, and for a video with no audio track, the
  sounds after the first could be missing, on every run for some arrangements.
- **A video whose sound starts after its picture, or leaves a stretch out** (a screen recording,
  a clip cut out of a longer one). cinecap read such an audio track as if it began with the
  picture and ran on without a break. Captions came early by the delay, the sounds were out of
  step with the picture, and the last of them could be missing. With a transcript cinecap
  makes, words, captions, sounds and voice are now all timed from the picture's first frame.
  This holds in MP4, MOV, Matroska, WebM, MPEG-TS and MPEG-PS.
  - Only silence is ever added, and only where the file says there is none: before a late
    start, and where the timestamps skip a tenth of a second or more and stay ahead. No sample
    is dropped or stretched. Drifting or wobbling timestamps add nothing on their own, and
    neither does one stray timestamp.
  - A voice that is in step as it comes is mixed exactly as before. So is the voice under a
    subtitle file or a transcript from elsewhere. A voice with a stray timestamp gets no
    silence, but is cut to the clip by the count of its samples, not by its timestamps.
  - A damaged file whose timestamps ask for silence more than a second past the end of the
    picture does not get it, where the file says how long its picture runs.
  - A transcript cached by an earlier version is checked on its first use, in a few seconds.
    The video is heard again only if its times were off by more than 50 ms.
  - A timeline saved by an earlier version keeps its old times, and its voice is mixed as
    before. Caption the video again to put it in step.
- **A video whose picture starts after its sound** (many clips cut without re-encoding, a
  recording cut mid-stream). A burn started such a picture at once, so it ran ahead of the
  voice, the captions and the sounds to the end, by up to a second or two. Its first frame is
  now held until its time comes, as players do. Speaker masks, faces, shot cuts and the
  background under waiting words are read at the same times. Starts under a frame late are
  left as they are, and any other video burns exactly as before.
- Sounds are chosen by the right word's loudness after a digitally silent stretch (a muted
  take, a gap between clips). Such stretches were left out of the measurement, so every later
  word was judged by the loudness of a word after it, or by none. The choice and level of
  sounds can change in videos that have them.
- A stretch of audio with nothing recorded in it is no longer given to whisper.
- A transcript cache folder that cannot be written no longer fails a run.

## 0.3.0 (2026-12-22)

### New
- **`cinecap export`: editable captions for editing apps.** From a saved timeline:
  `--to aftereffects` writes a script that rebuilds the captions as live text, one text layer per
  word (typeface, size, colour, tracking, position, timing, fade) under one null per caption, and
  finds each face under either of its names (static or variable font). `--to finalcut` writes an
  FCPXML 1.10 project, valid against Apple's DTD: the recording with one title per word above it,
  each placed by its baseline and sized in Final Cut's 1080-high title space, as measured by
  others against Final Cut renders. `--to resolve` writes the same file for DaVinci Resolve's
  timeline import; it carries the attributes Resolve's own exports use. `--to premiere` writes an `.srt` to upgrade to
  graphics in Premiere (Adobe documents no file that carries per-word styled text on its own; the
  After Effects composition is the full route). Words that pass behind the speaker are marked,
  since those apps need their own matte for that.
- **`cinecap mix`: a few looks woven through one video.** The look changes every caption or two
  (about 1.5 to 3.5 s), to keep the eye. Each turn is read for what is being said (pace, a number,
  a question, a short statement) and takes the look that suits it, judged against the rest of the
  same speaker. Looks that need time get it: a cascade turn is one whole block of 4 to 8 words
  that ends where the speaker pauses, so it is seen finished; karaoke gets 3 to 4.8 s. A home look returns between the others, time on screen is
  shared, and no look plays twice in a row. A mix opens with hero, or cascade when hero is not in
  it; karaoke never opens unless `--open karaoke` asks for it. It is one edit rendered in one pass: `--timeline`
  saves it. `--looks a,b,c` names the looks, `--count 3` lets cinecap choose, `--pace calm`
  changes look every 4 to 11 s instead, `--json` prints the plan.
- **`cinecap looks`: see every look on your own video.** One image with each look drawn on the
  same frame and the same words, numbered, with what it suits. Made for choosing, and for an
  assistant to show a person what cinecap can do before captioning. `cinecap presets --json` and
  `cinecap looks --json` give the list to scripts.
- **`cinecap looks --reel`: every look in one video.** The recording is cut into sections at
  pauses between sentences and each section plays in a different look. A title card announces
  each look as it starts (its number, name and what it suits), with a sound whose loudest moment
  lands on the card, 6 dB under the voice's own peaks; the name then stays small in the corner.
  `--only a,b,c` compares a few; `--title-sound <file>` or `none`, `--no-titles`, `--no-labels`.
- **`cascade`: a look that composes each phrase as one block** (`-p cascade`). Heavy italic words
  are sized by their width, so a short word is set huge and a long one smaller; small serif words
  sit in the gaps; lines interlock and step sideways; one word takes the accent colour from the
  footage. Glue words cut on and heavy words fade in as they are spoken. Big words can pass behind
  the speaker like in the other looks. The rules were measured on professionally edited short-form
  videos (docs/lockups.md). `--seed` gives another arrangement of the same phrases.
- **`editorial`: a second block look** (`-p editorial`). Linking words in a bold sans at one steady
  size, meaning words in a large serif italic, the first of them in red; the whole block fades up
  and rises together and later words cut on inside it.
- **`hero`: a third block look** (`-p hero`). One bold white sans; a single word is set two to
  three times bigger and the other words are tiny lines stepped against it. Words rise in from a
  soft blur.
- **`poster`: a fourth block look** (`-p poster`). Thin white linking words against one heavy
  condensed word in the accent colour from the footage; words slide into place.
- **Block looks and mixes take more room.** The caption area reaches toward the speaker, stopping
  short of the face, and the largest word may be a quarter bigger; big words that overlap the
  person pass behind. A caption keeps the wider area only when it really comes out larger.
- **Block looks read on bright backgrounds.** cinecap samples the picture behind each caption:
  on a light surface white words turn dark and the accent word deepens; where a caption crosses
  an edge between light and dark, each word takes the ink that reads where it sits.
- **Blocks and rests.** In a block look only some captions are composed: a number, a question, a
  strong ending, the opening and the close. The others stay small plain lines that swap with no
  animation, so the blocks land. `--density 0..1` sets the share (default 0.55; 1 composes every
  caption).
- **Every word is captioned.** The speech model tidies as it writes and can skip a hesitant
  opening, a false start or a repeated phrase, leaving speech with no caption. cinecap now checks
  the audio for speech that got no word, hears just those stretches again and puts the words in
  (hesitation sounds like "um" are still left out).
- **Speech is heard right more often.** The default model is now whisper `large-v3-turbo`
  (quantized, 574 MB: about the size of `small`, faster than it on Apple Silicon and far better
  at hearing words). The text is decoded on its own and the words timed separately, which fixed
  misheard phrases and missing punctuation; long recordings are cut at pauses first. `-m small`
  keeps the lighter model for slow CPU-only machines.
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
- **Adaptive sound design.** `--sfx` uses phrase roles, pacing, pauses and measured source
  levels to choose openings, accents, textures and endings. Includes 32 synthesized sounds
  with ten openings. Named alternatives, numbered stacks and custom layers are supported.
  The previous CC0 kit is in `assets/sfx/classic`.
- **Audio auditions.** `cinecap sound` makes a WAV and prints cue JSON. `--sound-take`
  changes sound choices independently of the visual seed. `--sfx-db` trims the effects.
  Word-level `sound` overrides remain available for manual direction.
- **Mixing.** Meter the full stereo source and use static gain, cap transient peaks,
  compensate for limiter latency and share gain across layers. A caption that moves at
  a camera cut no longer triggers duplicate sounds.
- **Effects behind the speaker.** The inversion now goes behind the person like bar and glitch
  already did: the person's matte cuts the negative too.
- **Directed effects.** A word in a timeline JSON can carry its own `fx` (`["glitch"]`, `[]` for
  none), overriding `style.fx`: put each effect, and its sound, on the one word it fits, then
  `cinecap render` the timeline. All effects on every key word reads as noise; one per idea reads
  as editing.
### Removed
- **Music is out.** cinecap adds sound effects, and leaves music to you. The `--music` bed and the
  experimental `cinecap score` and `learn-sound` commands, with their Python scripts, are gone.
  They were on `main` after 0.2.0 and never in a release; the last commit that has them is
  `fa5d59a`. `--visual-story auto` now uses the director's rules alone (it could call the
  scorer's optional story model before); a story JSON is still accepted.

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
