# cinecap

Cinematic captions for talking-head video, fully open source and run on your own machine.

<p align="center">
  <a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/mix.mp4"><img src="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/mix.gif" alt="cinecap output: one talk captioned with five looks that take turns, each word appearing as it is spoken" width="800"></a>
</p>
<p align="center"><a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/mix.mp4">Watch the full 2 min 41 s video</a> · <a href="#examples">more examples</a> · every caption is real cinecap output. Nobody in the demo footage is connected to cinecap.</p>

```
cinecap talk.mp4
```

You get `talk.captioned.mp4`:

- **Every word, timed.** Each word appears as it is spoken. whisper.cpp runs locally, so nothing is uploaded. Speech the model skips (a hesitant opening, a false start) is found in the audio and listened to again, so the captions start when the speaker does.
- **Thirteen looks.** From quiet subtitles to phrases composed as one typographic block: a key word two to four times bigger than the rest, small words set into the gaps around it. `cinecap looks talk.mp4` shows all of them on a frame of your own video.
- **A few looks in one video.** `cinecap mix` weaves three to five looks through a talk: the look changes every caption or two, each passage takes the look that suits what is being said, and no look plays twice in a row.
- **One key word per caption.** One word carries the meaning and gets the look's treatment. English and French rules are built in, or an LLM can pick the word (`--llm`).
- **A director, not a template.** Each caption gets a role from what is said: a number is shown big, a punchline gets the big moment, a question and an aside each get their own treatment, and ordinary lines stay plain so the big ones count.
- **Text behind the speaker.** Cinecap moves, scales or stacks captions around the speaker. When letters reach a shoulder or the top of a head, the person stays in front. This applies to every look and to saved timelines.
- **Keeps clear of faces, on-screen text and products.** Cinecap looks for space around detected faces, names, logos and objects. On charts and screenshots it looks for a clear patch that lasts through the phrase and adjusts the lettering for light or dark backgrounds. [How placement works](docs/layout.md#automatic-placement-around-graphics).
- **Editable in your editor.** `cinecap export` hands the captions to After Effects, Final Cut Pro, DaVinci Resolve or Premiere Pro as live text. A transparent overlay (`--overlay`), SRT and VTT are there too, and the edit itself is plain JSON you can change and re-render.

## Examples

Each of these is a recording captioned by one command, with no manual touch-up.

<p align="center">
  <a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-hero.mp4"><img src="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-hero.gif" alt="the hero look: one word much bigger than the rest, rising in from a soft blur" width="400"></a>
  <a href="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-cascade.mp4"><img src="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-cascade.gif" alt="the cascade look: a phrase composed as one block of heavy italic words and small serif words" width="400"></a>
</p>

| Example | Command | Watch |
| --- | --- | --- |
| Five looks taking turns, 2 min 41 s | `cinecap mix talk.mp4 --looks hero,karaoke,headline,cascade,film` | [mix.mp4](https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/mix.mp4) |
| `hero`, two-camera interview | `cinecap talk.mp4 -p hero` | [look-hero.mp4](https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-hero.mp4) |
| `cascade`, interview | `cinecap talk.mp4 -p cascade` | [look-cascade.mp4](https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-cascade.mp4) |
| `editorial`, interview | `cinecap talk.mp4 -p editorial` | [look-editorial.mp4](https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-editorial.mp4) |
| `poster`, stage talk | `cinecap talk.mp4 -p poster` | [look-poster.mp4](https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/look-poster.mp4) |
| Every look in one video, each announced by a title | `cinecap looks talk.mp4 --reel` | [looks-reel.mp4](https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/looks-reel.mp4) |

`cinecap looks talk.mp4` draws every look on one frame of your video, so you can choose before rendering:

<p align="center">
  <img src="https://github.com/ryanktomegah/cinecap/releases/download/v0.3.0/looks-menu.jpg" alt="the thirteen looks drawn on the same frame, numbered, each with what it suits" width="800">
</p>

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
cinecap talk.mp4 -p float                          # subject stays in the foreground
cinecap talk.mp4 --seed 2                          # another take of the per-caption variety
cinecap talk.mp4 --overlay -o captions.mov         # transparent ProRes 4444 for your editor
cinecap talk.mp4 --no-video --timeline t.json --preview preview/   # review before rendering
cinecap render t.json -o final.mp4                 # re-render an edited timeline
cinecap talk.mp4 -t subtitles.srt                  # reuse an existing transcript
cinecap talk.mp4 --llm anthropic:claude-haiku-5-5  # LLM picks key words (ANTHROPIC_API_KEY)
cinecap looks talk.mp4                             # every look on a frame of your video
cinecap mix talk.mp4 --looks hero,cascade,headline # a few looks taking turns
cinecap export t.json --to finalcut                # editable captions for an editing app
cinecap presets                                    # list looks
cinecap fonts                                      # list fonts
```

Cinecap masks captions behind the speaker on every export. It checks the subject's silhouette across each caption and moves or scales the block to keep it readable. Legacy timelines also get this protection. Rendering requires the source video when the person masks need to be calculated. The masks cost about 8 s of computing per second of caption, the first time only: Cinecap caches them in `~/.cache/cinecap/mattes`. For a quick look at a long video, caption a short part with `--from` and `--to`.

### Looks

`-p <look>` picks one. `cinecap presets` lists them with what each suits, and `cinecap looks talk.mp4` draws them all on a frame of your own video, numbered, in one image (`talk.looks.jpg`). Add `--reel` for a video instead: the whole recording, a different look in each section, each announced by a title card and a sound (`--title-sound <file>` or `none`). `--json` on either gives the list to a script or an assistant.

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


The four block looks (`cascade`, `editorial`, `hero`, `poster`) compose only the phrases that deserve it and keep the rest as plain lines, so the big moments stand out; `--density` moves that balance. How a block is built is in [docs/lockups.md](docs/lockups.md).

### A few looks in one video

```bash
cinecap mix talk.mp4 --looks hero,karaoke,headline,cascade,film -o mixed.mp4
cinecap mix talk.mp4 --count 3                     # let cinecap choose three
```

The look changes every caption or two (about 1.5 to 3.5 s), which keeps the eye. Each turn takes the look that suits what is being said, judged against the rest of the same speaker. Looks that need time get it: a cascade block is 4 to 8 words that end where the speaker pauses, and karaoke gets 3 to 4.8 s. A mix opens with `hero`, or `cascade` when hero is not in it; `--open <look>` chooses another opening. `--pace calm` changes look every 4 to 11 s instead, `--seed` gives another arrangement, `--timeline` saves the edit and `--json` prints the plan.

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

What each file holds, in detail: [docs/export.md](docs/export.md).

### Visual director

Try the [experimental visual director](docs/visual-director.md) to vary type, emphasis and motion with what is said and the space available. Each decision is written into the timeline for review.

```sh
cinecap caption talk.mp4 --visual-director --timeline directed.json -o directed.mp4
```

### Options

| Option | Meaning |
|---|---|
| `-p, --preset` | look (see above); default `stack` for 9:16 and `headline` for 16:9 |
| `--density <0..1>` | for the block looks: how many captions are composed as blocks (default 0.55) |
| `--visual-director` | adapt typography, animation and composition to each phrase and shot |
| `--visual-story <source>` | visual direction with `auto` or `off` (its rules alone), or a story JSON for the same edit |
| `-a, --animation` | `focus`, `float`, `slam`, `pop`, `slide`, `fade`, `bounce`, `typewriter`, `wave`, `cinematic`, `highlight` |
| `--depth` | Always on. Legacy `auto` maps to `always`. The CLI rejects `off`. |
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
| `--sfx-palette <name>` | `tactile` (default): mostly key taps, typing and camera shutters, with a rise only at the opening. `cinematic`: the wider range, with rises, whooshes and impacts throughout. |
| `--sfx-density <factor>` | How full the arrangement is, from 1 (sparse) to 3. Defaults to 2.6, or 1 with the `cinematic` palette. Enables effects. |
| `--sfx-db <dB>` | Adjust the effects from −24 to +6 dB relative to the automatic mix. Enables sound effects. |
| `--avoid` | Defaults to `all`. Use a comma list of `text` (includes charts and split screens), `objects` and `salient`, or `none`. Face protection stays on. |
| `--bg [hex]`, `--stroke [hex]`, `--no-shadow` | text box, outline, shadow |
| `--uniform`, `--single-line`, `--uppercase`, `--scale` | layout controls |
| `--min-words`, `--max-words` | caption length |
| `-m, --model`, `-l, --language` | whisper.cpp model and language |
| `--from`, `--to` | only caption part of the video (seconds) |

### Sound effects

`--sfx` adds sound effects timed to the captions: a rise to open, then key taps, typing and camera shutters on the words that matter, with a few impacts. The 136 built-in sounds were generated with OpenAI and edited for cinecap ([credits](assets/sfx/CREDITS.md)). There is no music: cinecap adds effects only, and leaves any music to you.

Save a timeline once. Compare audio takes as WAV files, then render the one you like.

```bash
cinecap talk.mp4 --timeline talk.json --sfx -o first.mp4
cinecap sound talk.json --sound-take 0 -o first.wav > first-cues.json
cinecap sound talk.json --sound-take 1 -o second.wav > second-cues.json
cinecap render talk.json --sound-take 1 -o second.mp4
```

Use `mix` to choose caption styles and sound effects in one pass. The same sound options
work with `caption`, `mix`, `render` and `sound`.

```bash
cinecap mix talk.mp4 --sfx ./sounds --sfx-density 2.5 --timeline edit.json -o edited.mp4
cinecap sound edit.json --sound-take 1 -o alternate.wav > cues.json
```

`--sfx-density` adds or removes detail without changing the level of the mix. The director
prioritizes key words, contrasts, pauses and returns, then adds supporting layers
to isolated sounds. Quiet passages, sparse kits and tight timing can limit the
count. The saved timeline stores this setting as `style.sfxDensity`. Explicit
word sounds retain control over the arrangement.

The director reads across caption boundaries. It looks for repeated list markers, isolated
words between pauses, a closing question, and cues for topics such as prices or danger.
It uses English and French word rules, so it can miss implied meaning. Each automatic
layer carries its decision in the audition JSON's `reason` field. A timed lift, impact and
decay can share a word. Short effects can move slightly across the stereo field.

A list with three spaced clauses speeds up into a run of shutter clicks. In your own kit,
`shutter.wav` enables it; `texture.rotor` and `shutter.stop` add a low layer and a release.
Other optional names include `cash`, `count.drawer`, `texture.rise`, `hit.boom`,
`hit.ring`, `hit.tail`, `hit.press`, `text.lock` and `suspend.pull`. Missing layers
are skipped or replaced with compatible sounds from the same folder.

The sound director runs locally. It uses timing, text rules, caption roles and 400 ms loudness
measurements. It can leave a personal introduction clear, build into a question, punctuate
a number, or skip a closing effect on an unfinished thought. A cut that moves a caption
doesn't play its sound again. The same source, timeline, kit and take reproduce the same choices.
A different take can reuse a sound, especially in a small kit.

The automatic mix targets −16 LUFS for the source with a single gain adjustment bounded
between −12 and +24 dB. It measures everything in the source track, including existing
music and noise. The output can differ from that target. Effects are opt-in.
An overlay stem leaves out the source and is balanced for the original source level.

**Custom kits.** Use `--sfx ./sounds` with WAV, FLAC, OGG, MP3 or M4A files. Named
alternatives such as `open.air.wav` and `open.pulse.wav` give the director choices.
Numbered files such as `type.2.wav` rotate on repeated use. Layers such as `hit-boom.wav`
play with `hit.wav` and share its gain budget. The folder can also contain `close`, `glitch`,
`whoosh`, `pop`, `text`, `typeline`, `count`, `suspend`, `resolve` and `lift`.
The previous CC0 sounds are in `assets/sfx/classic`.

**Your own sounds by default.** Put your sound files in `~/.config/cinecap/sfx` and every command
that uses `--sfx` without a folder plays them instead of the built-in ones; cinecap prints the
folder it used (not with `--quiet`). This way one machine always gets the same sounds, whoever or
whatever runs the command. `CINECAP_SFX_DIR=/some/folder` names another folder.

`CINECAP_SFX_DIR=builtin` goes back to the built-in sounds for one command. Use it for anything
you publish as an example of cinecap itself, or whenever your own folder holds sounds you may not
share: they end up inside every video and WAV made with them.

**Direct a word yourself.** Set a word's `"sound": "open.air"` or another recipe name
in the timeline to take over the main cues. A name the kit doesn't have plays the closest
sound of the same family. Set `style.sfxText` to `false` to silence
automatic ticks and typing too. Save `style.soundTake` and `style.sfxDb` in the JSON to
keep your choices across renders.

## How it works

```
video ─► speech: ffmpeg → whisper.cpp → words → caption groups → key words → director
      └► vision: ffprobe → YuNet faces, PP-OCR text, scene cuts → palette → placement regions
groups + regions + style ─► layout: line-break search, type scale, fit to region, depth tuck
          └► vision: MODNet person mattes for visible captions → fit around the speaker
Timeline ─► render: per-word animation, legibility guard, matte cut → canvas → ffmpeg
```

Each stage talks only through the types in `src/core/types.ts`, so any stage can be replaced. You could bring another speech recogniser (a WhisperX or ElevenLabs Scribe JSON with `-t`), another detector or another renderer. Design notes for each stage are in `docs/`: [speech](docs/speech.md), [vision](docs/vision.md), [layout](docs/layout.md), [block looks, rhythm and mixing](docs/lockups.md), [render](docs/render.md), [export](docs/export.md), [visual director](docs/visual-director.md).

## Licences

cinecap is Apache-2.0, copyright 2026 Ryan Tomegah. Every runtime dependency and model has a permissive licence:

- whisper.cpp and the Whisper models: MIT
- OpenCV YuNet faces: MIT
- PP-OCRv3 text detection: Apache-2.0
- NanoDet-Plus objects and U²-Net-p saliency: Apache-2.0
- MODNet person matting: Apache-2.0 (the official export; older third-party conversions are non-commercial and are not used)
- onnxruntime, @napi-rs/canvas, commander and esbuild: MIT
- bundled fonts: SIL Open Font License

There is no Remotion and no GSAP, and no proprietary service is required. The full list, with checksums, is in `docs/THIRD_PARTY.md` and `docs/vision.md`.

This is an independent, clean-room implementation of a common caption style, built from observed output only. It is not affiliated with any commercial product.
