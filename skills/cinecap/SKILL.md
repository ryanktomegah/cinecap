---
name: cinecap
description: Burn cinematic, word-timed captions into talking-head video (interviews, podcasts, reels, TikTok/Shorts, talks) with the free cinecap CLI, running locally. Use when the user wants captions or subtitles on a video, a captioned reel or short, an SRT/VTT, or a transparent captions overlay for an editor. Covers install, getting names and jargon right in the transcript, choosing a look, checking frames and fixing captions.
license: Apache-2.0
compatibility: macOS or Linux with Node 20+, ffmpeg/ffprobe and whisper.cpp. Runs offline; nothing is uploaded.
---

# cinecap

cinecap turns a talking-head video into a captioned one: it transcribes the speech locally (whisper.cpp),
groups words into short captions with one key word each, places them around the speaker's face, and can
tuck a big key word behind the speaker. Everything runs on the user's machine.

You are the quality layer. cinecap's speech recognition does not know who is talking or what their
company is called; you do. Follow the steps below in order and don't skip the transcript check.

## 1. Make sure it's installed

```bash
cinecap --version
```

If that fails, install it (tell the user first: whisper.cpp's Turbo speech model, 574 MB, is
downloaded on the first run):

```bash
brew install ffmpeg whisper-cpp            # Linux: your package manager, or build whisper.cpp
git clone https://github.com/ryanktomegah/cinecap && cd cinecap
pnpm install && pnpm build && npm install --global .
```

## 2. Get the context (ask only what you can't infer)

- **Where will it be posted?** Tall 9:16 (TikTok, Reels, Shorts) or wide 16:9 (YouTube, LinkedIn,
  a website). cinecap picks the look and keeps 9:16 captions clear of the apps' buttons by itself.
- **Who is speaking, and which names or terms will come up?** People, companies, products, places,
  acronyms, jargon. Use the user's message, the file name and what you hear in the transcript.
- **Language**, if it isn't obvious.

## 3. Transcribe first, then fix what the recognition got wrong

```bash
cinecap transcribe talk.mp4 --vocab "Name One, Company, Product, ACRONYM" -o talk.transcript.json
```

The command prints the transcript, one line per sentence, in about 5–10 s for a minute of speech.
`--vocab` hints at spellings, but it often isn't enough on its own, so **always read the whole transcript**.
Look for:
- misheard names, brands, jargon and numbers ("Anthropa" for "Anthropic", "squeeze, do, and tend" for
  "SWEs do end to end");
- words that were never said, which recognition sometimes adds at the end.

Fix only recognition errors. Don't paraphrase, tidy grammar, translate or remove filler words: the
captions must say what was said.

Run the same command again with one `--fix "wrong words=right words"` per error. It is instant
because the speech is cached:

```bash
cinecap transcribe talk.mp4 --vocab "Name One, Company, Product, ACRONYM" \
  --fix "Anthropa=Anthropic" --fix "do and tend=do end to end" --fix "Not.=" -o talk.transcript.json
```

- Copy the wrong words exactly as printed. Case and punctuation don't matter, and only whole words match.
- The word count can change.
- A fix that matches nothing fails with a message, so you know.
- `wrong=` with nothing after the `=` deletes those words.
- Untouched words keep their exact timing.
- Repeat the same `--vocab`, `-m` and `-l` as the first run. Anything different means a new recognition
  run, with different words.

You can also edit the `text` of words in `talk.transcript.json`, which has one word per line. Words
you insert without times are placed between their neighbours. Use either `--fix` or hand edits on a
given file, not both: a re-run overwrites the file.

If a passage is unintelligible, leave it as it is and tell the user.

## 4. Choose a look

**Show the user the looks on their own video before choosing for them.** Most people do not know
what cinecap can do, and a name like "editorial" means nothing to them. One command draws every
look on a frame of their video, numbered, in one image:

```
cinecap looks talk.mp4 -t talk.transcript.json --json
```

It writes `talk.looks.jpg` and prints each look's name, tile number and what it suits. It reuses
the transcript and takes a few seconds. Then:

1. Show the user the image.
2. Recommend two or three looks for this video in one line each, saying why (who is speaking, the
   mood, where it will be posted), and name the one you would pick.
3. Ask which they want. If they say "you choose", use your pick and say which it is.

`--only cascade,editorial,hero` limits the image to a short list; `--at 42` shows another moment.
A still cannot show motion. When the user hesitates between two or three looks, make a short reel
of just those: `cinecap looks talk.mp4 --reel --only cascade,hero -t talk.transcript.json` plays
the recording with each look in turn, named in the corner (it renders the whole video, so it
takes as long as captioning it).
Skip this step when the user already named a look, or asked for a quick result with no questions.

| Look | Use it for |
|---|---|
| `headline` (default for 16:9) | Interviews, podcasts. A bold block beside the face, with a heavy, underlined or serif-italic key word. |
| `stack` (default for 9:16) | Reels and shorts. Small lines and one huge capitalised key word. |
| `float` | Calm, premium talks. Light text, and the key word floats in large and bold. |
| `glow` | Upbeat content. Words appear as spoken, and the key word sits in a white box. |
| `minimal` | Quiet or serious content. Small text, and the key word is set in bold. |
| `cascade` | Motivational clips, punchy interviews, quotes. Each phrase is composed as one block like a title: big heavy words, tiny words tucked between them, one word in a colour from the footage. |
| `editorial` | Thoughtful interviews, advice, founder talk. A stacked block: bold sans linking words and one or two large serif italic words, one in red. |
| `hero` | Clean, modern podcasts and explainers. All white, one typeface: a single huge word per caption with tiny words stepped around it. |
| `poster` | Talks, keynotes, bold statements. Thin white words and one heavy condensed word in a colour from the footage. |
| `documentary`, `film`, `punch`, `karaoke` | Colour looks: key words in a colour picked from the footage (`--accent` to choose it). Run `cinecap presets` to see them all. |

Captions always pass behind the speaker, in every look: the person is never covered. This can't be turned off, and `--depth off` is refused.

### When the user will keep editing

If the user, or their editor, will finish the video in another app, save the edit with
`--timeline edit.json` and hand over the form that app can change:

- After Effects: `cinecap export edit.json --to aftereffects` (a `.jsx` script that builds one
  live text layer per word; tell them which fonts it lists).
- Final Cut Pro: `--to finalcut` (an FCPXML project: one title per word over the recording).
- DaVinci Resolve: `--to resolve` (the same FCPXML, imported as a timeline; tell them to check
  the first titles, since Resolve may change fonts or sizes).
- Premiere Pro: `--to aftereffects` and bring that composition into Premiere for full styling,
  or `--to premiere` for an `.srt` they can upgrade to graphics (one style for all the text).
- Any editor: `--overlay` gives a transparent captions-only video to lay over the footage.

Say plainly that none of these has been opened in the real app by cinecap's maintainers. They
are checked against files the apps wrote themselves and against published measurements (see
"How these were checked" in the README), and the first import is still the test.

### More than one look in a video

A video can carry several looks, woven together: each passage takes the look that suits what is
being said, one look is home and keeps coming back, and no look plays twice in a row. **Ask the
user how many looks they want in this video**: one (the usual choice for a short clip), or two,
three or four mixed. More than four rarely reads as a style.

```
cinecap mix talk.mp4 --looks hero,cascade,headline -t talk.transcript.json
cinecap mix talk.mp4 --count 3 -t talk.transcript.json     # cinecap picks the three
```

A mix opens with `hero` (or `cascade` when hero is not in it); `--open <look>` chooses another
opener. The look changes every caption or two, which keeps attention; looks that need longer to play
out (cascade, karaoke) get it. `--pace calm` changes look every 4 to 11 seconds instead, for a
slower piece. It writes `talk.mix.mp4` and prints which look plays when and why (`--json`).
`--seed 2` gives another take. When the user picked their favourites from the `looks` image,
pass exactly those.

`cascade`, `editorial`, `hero` and `poster` are the block looks: they compose the strongest
captions as a title-like block and leave the others as small plain lines, so the blocks land.
`--density 0.8` composes more of them, `--density 0.3` fewer; `--seed 2` gives another
arrangement of the same blocks.

Without an answer from the user, keep the default unless the content clearly calls for another look.
Each caption already varies by content: numbers come out big, punchlines are underlined, asides stay quiet.

## 5. Render a short test, then the whole video

Render about 15 seconds first, so the user sees the look quickly:

```bash
cinecap talk.mp4 -t talk.transcript.json -p headline --from 0 --to 15 -o talk.test.mp4
```

Then render the whole video, and keep the timeline so it stays editable:

```bash
cinecap talk.mp4 -t talk.transcript.json -p headline \
  --timeline talk.timeline.json --srt talk.srt -o talk.captioned.mp4
```

Set the user's expectations about time. On a laptop (measured on an 8 GB M2 Air), a first run takes
about 2.5× the clip length: about 70 s for a 27 s 1080p clip at 60 fps. Cutting the speaker out for the "behind
the speaker" effect is the slow part. A re-render after you fix words takes a fraction of the clip length
(16 s for that same clip), because the transcript and the cutouts are cached frame by frame.

## 6. Check your own work before you hand it over

Make a contact sheet and look at it:

```bash
ffmpeg -v error -i talk.captioned.mp4 -vf "fps=1/2,scale=480:-2,tile=4x4" -frames:v 1 -y talk.sheet.png
```

Check that:
- every caption reads clearly;
- no caption covers a face, including the first frame after every camera cut;
- captions use the available space and are comfortably readable on a phone;
- vertical captions stay clear of the right-side controls and bottom interface;
- key words are the right ones;
- names are spelled right;
- nothing looks glitchy where a word goes behind the speaker.

If you can't view images, run `cinecap talk.mp4 -t talk.transcript.json --no-video --preview preview/`
and ask the user to open `preview/index.html`.

### Portrait placement review

The default portrait layout tries the conservative social safe area first. It can use a compact
style in tight spaces, then a lower chest band if no readable primary layout exists. A timeline
group with `placement: "body"` uses that fallback and retains an 18% bottom margin and the original
side margins. Review those frames against the expected platform overlay; an expanded description
can occupy more of the bottom area. Explicit `--safe-area social` enforces the stricter 35% bottom
margin, and a custom safe area is respected without relaxing it.

When reviewing a timeline, look at each group's `region`, `bbox`, and the actual `fontSizePx` of
its words. Target at least roughly 4.5% of the portrait frame width for the small words, when the
chosen style permits. If Cinecap reports a visual slice with no face-clear space, the subtitle still
contains its speech. Prefer reframing the source or choosing a more compact treatment to restore a
readable, face-clear caption. Never approve a face collision to make text bigger.

## 7. Fix specific captions

- **Wrong words:** fix the transcript (step 3) and run step 5 again. Don't edit word text in the
  timeline, because word positions are already computed there.
- **Position, size or colour:** edit `talk.timeline.json`. Each word has `x`, `y`, `fontSizePx` and
  `color`, and each group has `startMs` and `endMs`. Then re-render without recomputing anything:
  ```bash
  cinecap render talk.timeline.json -o talk.captioned.mp4
  ```
- **A different take of the per-caption variety:** add `--seed 2`, `--seed 3` and so on.
- **The speaker hides part of a word:** captions always pass behind the person, and cinecap already looks for free space. Move the caption with a position, or edit its box in the timeline.
- **The first render is slow:** masking the speaker costs about 8 s of computing per second of caption, once. Test on a short part with `--from` and `--to`.

## Useful options

| Option | What it does |
|---|---|
| `--overlay` | Transparent captions-only file (ProRes 4444 `.mov`) for Premiere, Resolve or Final Cut, instead of burning in |
| `--srt f.srt`, `--vtt f.vtt` | Subtitle sidecar files |
| `-l fr` | Spoken language, if detection is wrong (French gets French punctuation and guillemets) |
| `-m large-v3-turbo` | Bigger, more accurate speech model; a one-time download of about 1.6 GB, so ask the user first |
| `--safe-area social`, `--safe-area none` | Enforce the strict social margins or disable reserved app UI bands; the portrait default can use the lower chest fallback |
| `--avoid text,objects` | What captions keep clear of besides faces (always): text, objects, salient (default all), or `none` |
| `--fx invert,bar,glitch` (or `all`) | Key-word effects: picture negative in the letters, a bar wipe, a glitch. Use one or two, not all: mixed together they look messy |
| `--sfx [folder]` | Sound effects. **Use it plain, with no folder, palette or density, unless the user asks for something else:** the defaults are the designed arrangement, and with no folder cinecap plays the user's own sounds in `~/.config/cinecap/sfx` when that folder holds any (it says so on stderr unless `--quiet`), else the built-in kit. A folder you name replaces both. Run the command rather than importing cinecap's modules: only the command looks for that folder. Those sounds may be private: prefix `CINECAP_SFX_DIR=builtin` for a video meant to show cinecap's own sounds. |
| `--sound-take <n>` | Repeatable arrangement independent of captions. Audition with `cinecap sound timeline.json --sound-take 1 -o take.wav` and read the cue list from stdout. |
| `--sfx-db <dB>` | Trim effects from −24 to +6 dB. |
| `--sfx-palette <name>` | `tactile` (default): mostly key taps, typing and camera shutters, with a rise only at the opening. `cinematic`: the wider range. |
| `--sfx-density <1-3>` | How full the arrangement is, without turning the mix up. Default 2.6 (1 with `cinematic`). |
| `--ghost`, `--uppercase`, `--scale 1.2`, `--color "#FFD400"`, `--font1`, `--font2` | Style tweaks on top of a look |
| `--accent yellow` (or a hex) | Key-word / karaoke highlight colour instead of the one picked from the footage |

## Rules

- Never upload the user's video or transcript anywhere. cinecap is local on purpose.
- Captions are verbatim speech. Correct recognition errors only.
- Show the user a test or contact sheet before a long full render when the look hasn't been agreed yet.
