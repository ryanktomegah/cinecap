# cinecap

Cinematic captions for talking-head video, fully open source and run on your own machine.

<p align="center">
  <a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.1.0/demo-169.mp4"><img src="https://github.com/ryanktomegah/cinecap/releases/download/v0.1.0/loop-readme.gif" alt="cinecap output: word-timed captions, the key word tucked behind the speaker's fingers" width="800"></a>
</p>
<p align="center"><a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.1.0/demo-169.mp4">Watch the 49-second demo</a> · <a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.1.0/demo-916.mp4">9:16 version</a> · every caption is real cinecap output. Nobody in the demo footage is connected to cinecap.</p>

```
cinecap talk.mp4
```

You get `talk.captioned.mp4`:

- **Word-timed.** Each word appears as it is spoken. whisper.cpp writes the word timings locally, so nothing is uploaded.
- **One key word per content caption.** Captions are short phrases. One word carries the meaning, and it gets the look's treatment: serif italic, a heavy word with a hand-drawn underline, a word lit inside a box, or one huge capitalised word. English and French rules are built in, or an LLM can pick the word (`--llm`).
- **A director, not a template.** Each caption gets a role from what is said:
  - a number is shown big and upright;
  - a punchline gets the big moment, at most one every 5 seconds;
  - a question and an aside each get their own treatment;
  - ordinary lines keep the look's default.

  One look holds for the whole video, and the same treatment never comes twice in a row. `--seed` gives another variation you can reproduce, and `--no-director` turns this off.
- **Text behind the speaker.** In every look, the big key word can tuck behind the person's shoulder or the top of their head, cut along their outline by a person matte. A legibility guard measures, frame by frame, how much of each word is covered. If the speaker would hide more than 25%, the word moves in front with a short fade, so it never pops.
- **Keeps clear of faces, on-screen text and products.** Captions never cover a face, text already in the footage (titles, stickers, captions burned in by another tool), or a product or prop such as a phone, bottle or screen; they also prefer calm areas of the frame over eye-catching ones (`--avoid` picks which, faces are always on). In 9:16 the block sits below the chin, or above the head when there is no room; in 16:9 it sits in the empty space beside the face. Placement follows shot changes and sustained speaker movement; the caption can carry across a cut without changing its word timing. Type grows in roomy regions and fits smaller spaces. On a tight portrait close-up, the default tries a lower chest band before shrinking captions to an unreadable size; it retains the right-side margin and at least 18% at the bottom. Explicit `--safe-area social` keeps the stricter 35% bottom margin. If a shot has no face-clear space at all, the tool reports the omitted visual slice and preserves its subtitle cue.
- **Editable and portable.** Save the layout as JSON (`--timeline`), edit any word, size or colour, and re-render it (`cinecap render`). You can also export:
  - a transparent overlay for Premiere, Resolve or Final Cut (`--overlay`), with the depth cutout baked into the alpha;
  - SRT or VTT sidecars, the VTT with word timings;
  - a portable HTML preview with a style switcher.

## Install

You need Node ≥ 20, `ffmpeg`, `ffprobe` and `whisper.cpp`:

```bash
brew install ffmpeg whisper-cpp
```

```bash
pnpm install && pnpm build
```

Put `cinecap` on your PATH (it links this folder, so a later `pnpm build` updates it):

```bash
npm install --global .
```

```bash
cinecap --help
```

The first run downloads the speech model (whisper `large-v3-turbo`, quantized, 574 MB) into `~/.cache/cinecap/models`. The face, text and person-matte models ship in `assets/models/` (about 29 MB).

## Use it with your AI agent

cinecap ships an [agent skill](skills/cinecap/SKILL.md) that teaches Claude Code, Codex and other agents that read `SKILL.md` how to use it well. The agent:

- fixes names and jargon the speech recognition gets wrong, because it knows who is talking;
- picks the look for where the video will be posted;
- renders a short test, checks the frames and fixes captions before handing over.

From the cinecap folder, link the skill for your agent:

```bash
mkdir -p ~/.claude/skills && ln -s "$PWD/skills/cinecap" ~/.claude/skills/cinecap
```

```bash
mkdir -p ~/.agents/skills && ln -s "$PWD/skills/cinecap" ~/.agents/skills/cinecap
```

The first line is for Claude Code and the second for Codex. Then ask in plain words, for example: *"Caption ~/Desktop/talk.mp4 for Reels. The speaker is Ama Mensah from Kitepoint and talks about SWEs."*

New to all this? Paste this into Claude Code or Codex and it does the setup for you:

> Install cinecap from https://github.com/ryanktomegah/cinecap following its README, including its agent skill, then caption ~/Desktop/talk.mp4.

The agent has to run on your computer: chat apps in a browser can't reach your files or run cinecap.

## Usage

```bash
cinecap talk.mp4                                   # stack for 9:16, headline for 16:9
cinecap talk.mp4 -p glow                           # words lit as spoken, key word in a box
cinecap talk.mp4 -p float --depth always           # let any word tuck behind the speaker
cinecap talk.mp4 --seed 2                          # another take of the per-caption variety
cinecap talk.mp4 --overlay -o captions.mov         # transparent ProRes 4444 for your editor
cinecap talk.mp4 --no-video --timeline t.json --preview preview/   # review before rendering
cinecap render t.json -o final.mp4                 # re-render an edited timeline
cinecap talk.mp4 -t subtitles.srt                  # reuse an existing transcript
cinecap talk.mp4 --llm anthropic:claude-haiku-5-5  # LLM picks key words (ANTHROPIC_API_KEY)
cinecap presets                                    # list looks
cinecap fonts                                      # list fonts
```

Text behind the speaker costs about 8 s of computing per second of caption that uses it, the first time only (person mattes are cached in `~/.cache/cinecap/mattes`). Use `--depth off` for a fast draft.

### Visual director

Try the [experimental visual director](docs/visual-director.md) to vary type, emphasis and motion with the story and available space. Review each decision in the timeline or reuse an existing sound plan from the same edit.

```sh
cinecap caption talk.mp4 --visual-director --timeline directed.json -o directed.mp4
cinecap caption talk.mp4 --visual-story score.json -o coordinated.mp4
```

### Looks

### Hand it to an editor

`--timeline edit.json` saves the edit. From it:

| Editor | What to give them | How editable |
| --- | --- | --- |
| After Effects | `cinecap export edit.json --to aftereffects` writes a script (`.jsx`); they run it with File > Scripts > Run Script File | Fully: one live text layer per word (typeface, size, colour, tracking, position, timing, fade), one null per caption to move or scale it whole |
| Final Cut Pro | `cinecap export edit.json --to finalcut` writes an FCPXML project; File > Import > XML | Fully: the recording on the timeline and one title per word above it (text, typeface, size, colour, kerning, position, timing, fades) |
| DaVinci Resolve | `--to resolve` writes the same FCPXML; File > Import > Timeline | The titles arrive as editable text that can be moved and retimed. Which style details Resolve keeps is not documented by Blackmagic: check the first few |
| Premiere Pro | `--to aftereffects`, then bring the After Effects composition into Premiere; or `--to premiere` for an `.srt` and Graphics and Titles > Upgrade Captions to Graphics | Through After Effects: fully. Through the `.srt`: editable text with one style for the whole track. Adobe documents no file that carries per-word styled text into Premiere on its own |
| Any editor | `--overlay` writes a transparent captions-only `.mov` to lay over the footage | Move, scale, trim, grade; not retype |
| cinecap itself | edit `edit.json` (words, colours, positions, times) and run `cinecap render edit.json -o out.mp4` | Fully |

How these were checked. cinecap's maintainers do not have these apps, so the exports are checked
against what the apps themselves write and against published measurements, and none has been
opened in the real app by us yet:

- **Final Cut Pro:** the file is valid against Apple's FCPXML DTD, and every element and
  attribute in it also appears in projects exported by Final Cut. A title is placed by the
  baseline of its text and sized in Final Cut's 1080-high title space (pixels x 1080 / frame
  height), as two open-source exporters measured against Final Cut renders, upright and wide.
- **DaVinci Resolve:** Resolve's own FCPXML exports use the same title element, the same
  position unit (percent of frame height) and the same font, size, colour, bold and italic
  attributes, so those are what the file carries. How Resolve scales a font size on import is
  not something we could confirm.
- **After Effects:** the script uses the same calls, in the same order, as the widely used
  Lottie importer for After Effects, and it runs in a test stand-in that only allows documented
  calls. A face is looked up under both of its names (the static font's and the variable font's).
- **Premiere Pro:** people who tested its XML import report that it drops text generators, and
  its own text graphics are stored as an opaque block Adobe does not document. Hence the two
  routes above.

If you open one of these in the real app and something is off, an issue with a screenshot is the
most useful thing you can send.

Not sure which look fits? `cinecap looks talk.mp4` draws every look on a frame of your own video,
numbered, in one image (`talk.looks.jpg`). `cinecap looks talk.mp4 --reel` makes a video instead:
the whole recording, a different look in each section, each announced by a title card and a
sound (`--title-sound <file>` or `none`), then named in the corner.
`cinecap mix talk.mp4 --looks hero,cascade,headline` weaves a few looks through one video: each
passage takes the look that suits it, and they come and go (`--count 3` lets cinecap pick them).
`cinecap presets` lists them with what each suits;
`--json` on either gives the list to a script or an assistant.

| Preset | Key word | Depth |
|---|---|---|
| `headline` | Bold sans block; serif italic or heavy and underlined | auto |
| `float` | Light sans; key word large and bold on its own line | auto |
| `glow` | Words appear as spoken; serif italic key word in a white box | auto |
| `stack` | Bold lines; one huge upper-case word, underlined | auto |
| `minimal` | Quiet regular weight, words appear as spoken; key word bold | always |
| `documentary` | Montserrat, mixed sizes, key words in the accent colour | auto |
| `film` | Serif italic key words that settle in from a soft blur | auto |
| `punch` | Condensed capitals, key words in the accent colour | auto |
| `cascade` | Each phrase composed as one block: heavy italic words sized by their width, small serif words in the gaps, one word in the accent colour, big words fading in as spoken | auto |
| `editorial` | Each phrase composed as a stack: linking words in a bold sans, meaning words in a large serif italic, one in red; the block fades up together | auto |
| `hero` | One bold white sans; in each composed caption a single word is two to three times bigger and the others are tiny lines stepped against it; words rise in from a soft blur | auto |
| `poster` | Thin white linking words against one heavy condensed word in the accent colour; words slide into place | auto |
| `karaoke` | Whole caption shown, the spoken word lit in an accent box (white box with dark text when the word itself is in the accent colour) | auto |

The accent colour is picked from the footage (its strongest colour, lightened); `--accent` sets your own.

### Options

| Option | Meaning |
|---|---|
| `-p, --preset` | look (see above); default `stack` for 9:16 and `headline` for 16:9 |
| `--visual-director` | adapt typography, animation and composition to each phrase and shot |
| `--visual-story <source>` | enable visual direction with `auto`, `off` (rules only), or a matching score JSON file |
| `-a, --animation` | `focus`, `float`, `slam`, `pop`, `slide`, `fade`, `bounce`, `typewriter`, `wave`, `cinematic`, `highlight` |
| `--depth` | text behind the speaker: `off`, `auto` (big key words), `always` |
| `--no-director`, `--seed` | turn off per-caption variety, or pick another take |
| `--safe-area` | `social` (strict), `none`, or `top,right,bottom,left` fractions; automatic portrait uses a lower chest fallback when needed |
| `--position` | `auto`, or `top-left` … `bottom-right` |
| `--align` | line alignment: `auto`, `left`, `center`, `right` |
| `--ghost` | show upcoming words dim before they are spoken |
| `--font1`, `--font2`, `--font-file` | fonts for normal and key words; register your own TTF/OTF |
| `--color`, `--no-accent` | one fixed colour, or no accent on key words |
| `--accent yellow` | key-word and highlight colour (hex or yellow, white, orange, red, pink, green, blue, cyan, purple) instead of the one picked from the footage |
| `--fx <list>` | key-word effects. **`auto` (default):** an editor mixes them by meaning, keeping one look for the whole video: a punchline inverts (the picture's negative inside the letters), a number gets a bar, a question glitches, a key word that ends an ordinary sentence may get a bar or a glitch; asides get none. Each effect at most twice in any 30 s, never twice in a row, accents at least 4 s apart. The choice is written to each word's `fx` in the timeline JSON, so you can change it by hand and `cinecap render`. `none`: no effects. A list (`invert,bar,glitch`, `all`): those effects on every key word |
| `--sfx [folder]` | Choose sound effects using speech rhythm, phrase endings, pauses and source levels. Use the built-in kit or a local sound folder. |
| `--sound-take <n>` | Try another repeatable arrangement without changing the picture. Starts at 0 and enables sound effects. |
| `--sfx-db <dB>` | Adjust the effects from −24 to +6 dB relative to the automatic mix. Enables sound effects. |
| `--music <file>` | Loop and fade a music bed, cutting bass and lowering it during speech. Overlays write a separate `<output>.sound.wav` stem. |
| `--avoid` | what captions keep clear of besides faces: `text`, `objects`, `salient` (comma list), `all` or `none` |
| `--bg [hex]`, `--stroke [hex]`, `--no-shadow` | text box, outline, shadow |
| `--uniform`, `--single-line`, `--uppercase`, `--scale` | layout controls |
| `--min-words`, `--max-words` | caption length |
| `-m, --model`, `-l, --language` | whisper.cpp model and language |
| `--from`, `--to` | only caption part of the video (seconds) |

### Audition a sound edit

Save a timeline once. Compare audio takes as WAV files, then render the one you like.

```bash
cinecap talk.mp4 --timeline talk.json --sfx -o first.mp4
cinecap sound talk.json --sound-take 0 -o first.wav > first-cues.json
cinecap sound talk.json --sound-take 1 -o second.wav > second-cues.json
cinecap render talk.json --sound-take 1 -o second.mp4
```

The sound director runs locally. It uses timing, text rules, caption roles and 400 ms loudness
measurements. It can leave a personal introduction clear, build into a question, punctuate
a number, or skip a closing effect on an unfinished thought. A cut that moves a caption
doesn't play its sound again. The same source, timeline, kit and take reproduce the same choices.
A different take can reuse a sound, especially in a small kit.

The automatic mix targets −16 LUFS for the source with a single gain adjustment bounded
between −12 and +24 dB. It measures everything in the source track, including existing
music and noise. The output can differ from that target. Effects and music are opt-in.
An overlay stem leaves out the source and is balanced for the original source level.

**Custom kits.** Use `--sfx ./sounds` with WAV, FLAC, OGG, MP3 or M4A files. Named
alternatives such as `open.air.wav` and `open.pulse.wav` give the director choices.
Numbered files such as `type.2.wav` rotate on repeated use. Layers such as `hit-boom.wav`
play with `hit.wav` and share its gain budget. The folder can also contain `close`, `glitch`,
`whoosh`, `pop`, `text`, `typeline`, `count`, `suspend`, `resolve` and `lift`.
The previous CC0 sounds are in `assets/sfx/classic`.

**Direct a word yourself.** Set a word's `"sound": "open.air"` or another exact recipe
name in the timeline to take over the main cues. Set `style.sfxText` to `false` to silence
automatic ticks and typing too. Save `style.soundTake` and `style.sfxDb` in the JSON to
keep your choices across renders.

### Learn sound preferences locally

The experimental `score` command ranks music, sound effects and an original-only mix
for videos of 1–120 seconds. It needs the [optional local models and sound index](scripts/sound-study/README.md).
Use the input video or a finished caption render without extra effects.

```bash
cinecap score clip.mp4 -o scored.mp4 --review choices.html
cinecap learn-sound ~/Downloads/cinecap-choices.json
cinecap score another.mp4 -o another-scored.mp4
cinecap score source.mp4 --picture captions.mp4 --captions captions.timeline.json -o final.mp4
```

By default, an eligible music track runs through the final words with a short 120 ms fade.
The scorer avoids doubling detected background music. Use `--music-coverage adaptive` to allow
late entries, early exits and voice-only passages. To time built-in effects to captions,
supply the timeline and a matching rendered picture as in the last command. The scorer
takes audio and story cues from the source. Try `--dramatic` for a stronger opening.

Add `--short-form` to try the [short-form effects pilot](docs/short-form-training.md).
It uses timing and picture changes to adjust dramatic accents and layers, and can skip
typing sounds or ticks under ordinary speech. Add `--captions` for caption effects.
The pilot is opt-in while cross-creator listening tests are pending.

With the [optional story model](scripts/sound-study/README.md#optional-local-story-model), `score` can read timed speech and shape the music and layered accents around changes in the argument. Try `--story on --brief "quiet, uncertain, slowly building tension"` or use `--story off` for the earlier audiovisual scorer.

Open the offline comparison, rate the alternatives and save before running the second command.
New scores use saved preferences. See the [study and limitations](docs/sound-study.md).
The regular caption and sound commands work independently.

## How it works

```
video ─► speech: ffmpeg → whisper.cpp → words → caption groups → key words → director
      └► vision: ffprobe → YuNet faces, PP-OCR text, scene cuts → palette → placement regions
groups + regions + style ─► layout: line-break search, type scale, fit to region, depth tuck
          └► vision: MODNet person mattes (only where a word may go behind) → layout again
Timeline ─► render: per-word animation, legibility guard, matte cut → canvas → ffmpeg
```

Each stage talks only through the types in `src/core/types.ts`, so any stage can be replaced. You could bring another speech recogniser (a WhisperX or ElevenLabs Scribe JSON with `-t`), another detector or another renderer. Design notes for each stage are in `docs/`.

## Licences

cinecap is Apache-2.0. Every runtime dependency and model has a permissive licence:

- whisper.cpp and the Whisper models: MIT
- OpenCV YuNet faces: MIT
- PP-OCRv3 text detection: Apache-2.0
- NanoDet-Plus objects and U²-Net-p saliency: Apache-2.0
- MODNet person matting: Apache-2.0 (the official export; older third-party conversions are non-commercial and are not used)
- onnxruntime, @napi-rs/canvas, commander and esbuild: MIT
- bundled fonts: SIL Open Font License

There is no Remotion and no GSAP, and no proprietary service is required. The full list, with checksums, is in `docs/THIRD_PARTY.md` and `docs/vision.md`.

This is an independent, clean-room implementation of a common caption style, built from observed output only. It is not affiliated with any commercial product.
