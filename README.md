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

The first run downloads the whisper model (`small`, 466 MB) into `~/.cache/cinecap/models`. The face, text and person-matte models ship in `assets/models/` (about 29 MB).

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

### Looks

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
| `karaoke` | Whole caption shown, the spoken word lit in an accent box (white box with dark text when the word itself is in the accent colour) | auto |

The accent colour is picked from the footage (its strongest colour, lightened); `--accent` sets your own.

### Options

| Option | Meaning |
|---|---|
| `-p, --preset` | look (see above); default `stack` for 9:16 and `headline` for 16:9 |
| `-a, --animation` | `float`, `slam`, `pop`, `slide`, `fade`, `bounce`, `typewriter`, `wave`, `cinematic`, `highlight` |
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
| `--sfx [folder]` | a sound mix in three layers. **Hooks:** a folder's `open` as the first word lands, `close` as the last word ends. **Beats:** a `hit` on `invert`, a `glitch` on `glitch`, a `whoosh` on `bar`, a `pop` on other key words, punchlines first and at least 8 s apart, each ringing until the next. **Texture** between them: a burst of typing (`type`) on long highlighted words, a tick (`text`) on short ones and on captions with no highlight, never three alike in a row, and a fast typewriter (`typeline`) on a highlighted word, at most three in any 30 s; about 10 dB under the voice. Each file can be a stack (`hit.wav` + `hit-riser.wav` + `hit-boom.wav`), numbered stacks take turns (`hit.2.wav`…), every reuse is re-pitched, and each file's loudest moment lands on its event. No folder: the bundled CC0 set (`assets/sfx`). In a timeline JSON a word can name its own sound (`"sound": "tension"`), and then only named words carry the big sounds |
| `--music <file>` | music bed under the whole clip: looped, faded in and out, bass cut so it stays out of the voice, and ducked (it dips while someone talks and swells in the pauses, about 7 dB under the voice). With `--overlay`, sounds and bed go to a separate `<output>.sound.wav` |
| `--avoid` | what captions keep clear of besides faces: `text`, `objects`, `salient` (comma list), `all` or `none` |
| `--bg [hex]`, `--stroke [hex]`, `--no-shadow` | text box, outline, shadow |
| `--uniform`, `--single-line`, `--uppercase`, `--scale` | layout controls |
| `--min-words`, `--max-words` | caption length |
| `-m, --model`, `-l, --language` | whisper.cpp model and language |
| `--from`, `--to` | only caption part of the video (seconds) |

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
