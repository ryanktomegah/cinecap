# Learning to score short videos

The optional scorer runs locally on 1–120 second videos with an MP4-compatible picture. The existing caption and sound commands have no new dependencies. The scorer copies the video stream, so it also works after captions are burned in. Run it on a version without Cinecap effects to avoid doubling them.

## Score and personalize

```bash
pnpm build
node bin/cinecap.mjs score input.mp4 -o cut.mp4 --review listen.html
node bin/cinecap.mjs learn-sound ~/Downloads/cinecap-choices.json
node bin/cinecap.mjs score next.mp4 -o next-cut.mp4 --brief "quiet restrained acoustic music"
```

An optional English brief weights music retrieval. Without one, Cinecap chooses autonomously. Each result includes a JSON plan with timings, source URLs and decision scores, plus a FLAC of just the added sound before final limiting. Use new output paths. A protected clip can have just one eligible arrangement. In that case, run without `--review`.

The review embeds the picture and up to four mixes in a single offline page. Switch with number keys. Play the versions before choosing one. The original-only option has the same gain and limiter treatment as other options, and may be silent. Save the ballot before closing. Treat the review page as private media. The exported JSON contains identifiers and choices.

Each personal profile keeps one decision per source file hash. Importing the same ballot again replaces that decision. Ties and rejections withdraw that clip from fitting. The model compares a selected mix with every other option in the review. With at least three decisive clips it reports wins when each clip is left out in turn, against the highest starting score in the same slate. This is a small personal diagnostic. Duplicate edits, speakers and creators may recur. Use separate unseen creators to judge product quality.

The matching `auditions/` records must remain in the library. The profile lives in `preference.json`. Move that file aside to reset personalization. Automatic renders never count as votes. Old Jensen-only exports lack the required matching records and cannot be used. The CLI accepts another directory with `--library` and an alternate interpreter via `CINECAP_PYTHON`.

## Continuous music and caption effects

`--music-coverage full` is the default. A matching bed runs from the beginning to the end with a 120 ms exit fade. Quiet passages lower the bed and silence effects, including tails from earlier cues. The scorer warns if it detects an existing score or cannot find a long enough track. It cannot remove silence inside a recording. Use `--music-coverage adaptive` to allow an untreated source to win, voice-only passages in story mode or shortened arrangements with `--story off`.

```bash
node bin/cinecap.mjs score clean.mp4 --picture captioned.mp4 --captions captioned.timeline.json -o mix.mp4
node bin/cinecap.mjs score clean.mp4 --picture captioned.mp4 --captions captioned.timeline.json --dramatic -o impact.mp4
```

Use matching edits with identical start times. Cinecap analyzes the clean input and takes only the video stream from `--picture`. This keeps on-screen lettering from changing the visual analysis. Without this option the input supplies both picture and audio. The scorer checks durations but cannot detect a shifted edit. The timeline supplies timing, pitch variations and gain for the bundled kit. It does not draw captions. For custom sound folders use `render --sfx` separately.

A suspenseful or urgent opening can trigger a low pulse or a short impact automatically. `--dramatic` requests this on other clips too. A protected opening or an existing story hit takes priority. Caption accents yield to story effects within 600 ms and to protected dialogue. The JSON plan labels each bundled layer with `kit: "builtin"`. The original audio remains a control in blind comparisons.

## Short-form pilot

```bash
node bin/cinecap.mjs score clean.mp4 --short-form --picture captioned.mp4 --captions captioned.timeline.json -o pilot.mp4
```

The optional model adjusts the opening, the spacing and density of layers, and the level and frequency of caption effects. With story scoring enabled, timed words and pitch can support emphasis on still shots. A local change near a spoken comparison can receive a quiet sweep. The clean input supplies picture measurements. Visible effects or large lettering in the timeline signal graphic emphasis. Use the same inputs without `--short-form` as a control. See [training data, evaluation and limitations](../../docs/short-form-training.md).

## Optional local story model

Story scoring requires the `llama-completion` executable from llama.cpp, plus the pinned 1.1 GB Qwen3 model. On macOS with Homebrew, install llama.cpp with `brew install llama.cpp`. From the repository root, after the standard setup below, run the following.

```bash
"$HOME/Music/Cinecap-Library/.venv/bin/python" scripts/sound-study/setup_models.py --story
node bin/cinecap.mjs transcribe clip.mp4 -o words.json
node bin/cinecap.mjs score clip.mp4 --story on -t words.json -o auto.mp4
node bin/cinecap.mjs score clip.mp4 --story on --brief "Make the change feel unsettling and unresolved" -o tension.mp4
node bin/cinecap.mjs score clip.mp4 --story off -o baseline.mp4
```

The default `--story auto` uses the model if installed. On an inference error it warns and falls back to the audiovisual scorer. Use `--story on` to require successful interpretation, or `--story off` to skip it. When speech is detected, Cinecap reuses the transcription pipeline and its cached small Whisper model. The first explicit transcribe command installs that model if necessary. Pass a corrected, fully timed Cinecap JSON file with `-t` to skip recognition. Word times must match this edit. An explicit transcript requires story analysis.

The JSON plan contains transcript excerpts, model suggestions and the actual layer list. Protect this file like the source video. The library's `story-cache/` stores model answers under a hash of the prompt, grammar and model identity. Changing the brief or transcript changes the key. The regular Whisper cache is separate. No listening choice is inferred from a render. See [how story scoring works](../../docs/sound-study.md#story-scoring).

## First setup on a new machine

Use Python 3.11, FFmpeg with libx264 and libmp3lame, ffprobe and curl. The setup downloads models and several GB of temporary media for training. Scoring and voting work offline afterward.

```bash
LIB="$HOME/Music/Cinecap-Library"
python3.11 -m venv "$LIB/.venv"
PY="$LIB/.venv/bin/python"
"$PY" -m pip install -r scripts/sound-study/requirements.txt
"$PY" scripts/sound-study/setup_models.py
"$PY" scripts/sound-study/paired.py
"$PY" scripts/sound-study/association.py
"$PY" -m unittest discover -s scripts/sound-study
```

The setup checks pinned [CLIP](https://huggingface.co/Xenova/clip-vit-base-patch32), [CLAP](https://huggingface.co/Xenova/clap-htsat-unfused) and [YAMNet](https://huggingface.co/zeropointnine/yamnet-onnx) exports. Training samples one excerpt per film from the official [OSSL-v2](https://huggingface.co/datasets/McAuley-Lab/OSSL-v2) splits. Extraction retains derived features under `pairs/` and discards raw media. Rerun extraction after network failures. Verify the 512/128 counts in `evaluation.json`. Use a new pairs directory if changing the sample or encoders.

Build the asset index separately from recordings cleared for your project. Example line for `$LIB/catalog.jsonl` below. Store the media under the library, use a valid source URL for each, and run `"$PY" scripts/sound-study/listen.py --build`.

```json
{"file":"media/example.wav","category":"music","description":"gentle strings","url":"https://example.org/example"}
```

Music uses `music`, `Romance` and `Scoring` categories. For effects use `click`, `pop`, `impact`, `whoosh`, `accent`, `kenney_interface-sounds` or `kenney_impact-sounds`. Only beds long enough for the clip and effects 80 ms to 1.6 s are considered. The broader index remains searchable. Media, downloaded weights, fitted models and personal votes are outside the repository.

## Research utilities

- `listen.py` builds an offline index from real audio or retrieves a shortlist from a text prompt. It uses the quantized audio and text encoders in [Xenova's ONNX export](https://huggingface.co/Xenova/clap-htsat-unfused) of [LAION CLAP](https://huggingface.co/laion/clap-htsat-unfused). Similarity ranks candidates. It does not predict a person's emotional reaction.
- `library.py` makes a local audition page using ten example queries. Its search field filters names and categories. Use the command below for a new semantic query.
- `mix.py` renders an editor's JSON decisions against a clean source track and an existing captioned picture. It writes an MP4 and a separate FLAC of the added sound.
- `timing.py` fits a motion-only baseline on measurements extracted from [OSSL-v2](https://huggingface.co/datasets/McAuley-Lab/OSSL-v2). See [the study](../../docs/sound-study.md).

## Local commands

Run from the repository root. The study environment uses Python 3.11, the packages in `requirements.txt`, and FFmpeg. Media, virtual environment, model files and feedback live outside Git. Set the library path explicitly if you keep it elsewhere.

```sh
LIB="$HOME/Music/Cinecap-Library"
PY="$LIB/.venv/bin/python"
"$PY" scripts/sound-study/listen.py --query 'a small mechanical latch closing' --max-seconds 3 --limit 6
"$PY" scripts/sound-study/timing.py "$LIB/timing"
```

To build a fresh index, place the two ONNX files `audio_model_quantized.onnx` and `text_model_quantized.onnx` and `tokenizer.json` under `models/` in the library. Each line of `catalog.jsonl` needs `file` (relative to the library), `category`, `description` and `url`. Missing files are skipped. Run `listen.py --build`, then run `library.py` with the library as working directory. The cache in `vectors/` is specific to this model and preprocessing. Use a fresh cache if changing either. Only the first ten minutes of a long recording are eligible, with at most five ten-second windows. Short clips repeat to fill the input.

```sh
"$PY" scripts/sound-study/mix.py score.json clean.mp4 captioned.mp4 audition.mp4 --library "$LIB"
```

Use a picture and a source with matching edit points, start times and duration. The plan contains `duration`, `source_db` and a `layers` array. Each layer includes `file`, `bus` (music or effects), `at` (seconds), `level` (target dBFS of the loudest 50 ms before envelopes) and an optional explanatory `role`. The default sync point is the loudest window. Set `sync` to zero to align the start. Optional `offset`, `length`, `fade_in`, `fade_out`, `pan`, `reverse`, `highpass`, `lowpass`, `rate` and `curve` shape the sound. A curve contains local [seconds, dB] pairs. Rate alters both duration and pitch.

The music ducking signal is the entire source, including any existing music. Use a clean dialogue track when available. The mixer holds short clips in memory. Audition before publishing and review each asset's provenance and terms.
