# Speech stage

`src/speech` turns a video (or an existing transcript) into caption pages with a visual tier
per word. Public API (`src/speech/index.ts`):

| Export | What it does |
| --- | --- |
| `transcribe(videoPath, opts?)` | ffmpeg → 16 kHz mono WAV → whisper.cpp (`whisper-cli`) → word timings refined on the audio. Cached. |
| `loadTranscript(path)` | `.srt`, `.vtt`, cinecap Transcript JSON, WhisperX JSON, ElevenLabs Scribe JSON. |
| `groupWords(words, opts)` | Words → `CaptionGroup[]` (all tiers `normal`). Pure. `opts` = `GroupingOptions` + `cutsMs`, `language`, `minLifeMs`, `bridgeMs`. |
| `heuristicEmphasis` | Offline EN + FR rules deciding `minor` / `normal` / `key`. Deterministic. |
| `llmEmphasis(cfg)` | Same job via Anthropic or any OpenAI-compatible endpoint; heuristic fallback per group. |
| `direct(groups, language, opts?)` | The director: one `Treatment` per caption, chosen from its content (run after emphasis). `directWithTrace` also returns the reasons. |
| `applyFixes(words, fixes)` / `parseFix("wrong=right")` | Phrase-level corrections that keep word timing (the agent edit loop below). Pure. |
| `fillTimes(words)` | Times for an edited word list where some words have none; timed words do not move. Pure. |
| `formatTranscriptJson(t)` / `transcriptText(words)` | What `cinecap transcribe` writes (one word per line) and prints. |

## Transcription

### Pipeline

1. **Audio**: `ffmpeg -vn -map 0:a:0 -ac 1 -ar 16000 -c:a pcm_s16le` into a temp dir (deleted afterwards).
   The same command lists each frame's timestamp (`-f framecrc`), and from that listing
   `core/audio.ts` decides, once, where the track needs silence to be in step with the picture,
   so a word's time is the time of the picture it is said under. A burn starts at the picture's
   first frame, and that is where times count from.
   - Silence goes in before a track that starts after the picture (a screen recording, a late
     microphone), and where the track's timestamps skip ahead by a tenth of a second or more and
     stay ahead for as long as the skip itself and a second more. What follows a hole lands on
     its own timestamp, so a hole also takes in whatever the timestamps had drifted ahead by.
   - Nothing else is done. No sample is dropped or stretched. Timestamps that drift against the
     samples, wobble, step back, or carry one stray value that the next ones take back add
     nothing on their own. Neither does a skip with under a tenth of a second of track after it.
   - A silence that would run more than a second past the end of the picture is not put in,
     and nothing after it is looked at: one flipped bit in a file can ask for an hour of it. The
     picture's length is read with ffprobe: its own where the file says it (MP4, MOV, MPEG-TS,
     a Matroska tag) and the file's where it does not (NUT, a Matroska file written without
     tags), where this check is only as good as that. Without ffprobe it is not made. More than
     three hours of silence, more than 2,000 holes, or skips that take more than seven hours of
     track to watch, and the track is read as it came.
   - Where the sound starts against the picture is read with both tracks in use, as a burn reads
     them. MPEG-TS, MPEG-PS and Ogg count time from the earliest track in use, so their sound
     read alone would always seem to start at zero. The picture's start is the first frame a
     decoder shows: a clip cut out of a longer one without re-encoding keeps the packets back
     to the keyframe before the cut, and those are never shown.
   - A picture that starts after its sound (a clip cut without re-encoding, a recording cut
     mid-stream) leaves the sound where it is: time starts with the sound, and a burn holds the
     picture's first frame until its time comes (`core/picture.ts`). A burn from a start time
     (`--from`) in MPEG-TS, MPEG-PS or Ogg can land on a later keyframe; that frame is held.
   - Not covered: frames stamped shorter than the samples they hold (edit points inside a
     track). Honouring those would mean cutting samples, and the rule never does: read sample
     after sample, the words run late by what they add up to (0.31 s by the end of the one real
     video of 252 that has them).
   - The sound mix and the voice's loudness over time take the same silences (`soundClock`), so
     words, captions, sounds and voice cannot disagree. A voice that is in step as it comes is
     mixed exactly as before. One that needs silence, or one of whose timestamps was not
     believed by a tenth of a second or more, is read whole from its first sample and cut to the
     clip by the count of its samples; a hole inside the clip costs about 1 MB of memory per
     second of it while the mix runs.
   - A transcript made this way says `"clock": "picture"`, and the timeline carries it. One
     without it (a subtitle file, a transcript from elsewhere, a file from an earlier version)
     makes no such claim: its voice is mixed as it comes, as before.
   - A piece of audio with nothing recorded in it (digital silence: a stretch the track leaves
     out, a muted take) is not given to whisper.
2. **Model**: `ggml-<name>.bin` from `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/`
   into `~/.cache/cinecap/models` (override with `cacheDir` or `$CINECAP_CACHE_DIR`). Streamed to a
   `.part` file with progress on stderr, size-checked against `content-length`, then renamed into
   place, so an interrupted download never leaves a half model. A path to a `.bin` is used as is.
   Default model: `large-v3-turbo-q5_0` (multilingual, 574 MB): about the size of `small`, faster
   than it on Apple Silicon and far better at hearing words. `-m small` is the lighter choice for
   slow CPU-only machines.
3. **whisper.cpp**, text only (`-nt`), in pieces cut at pauses. Asked for text and timestamps at
   once, whisper hears worse: on one 27 s clip `small` misheard a plain two-word phrase and three
   names, and Turbo dropped every capital and stop, while both wrote it perfectly with text
   only. So the text is decoded alone and DTW times each token. Text-only decoding advances in
   blind 30 s steps, so the audio is cut first (`planChunks`: the longest pause between 14 s and
   28 s into each piece) and each piece is primed with the last 28 words of the one before, which
   keeps sentences and style continuous across the cut. A piece that still comes back with no
   punctuation is decoded once more behind a short punctuated primer in its language. One
   process at a time (an in-process queue serialises concurrent calls).
4. **Every word.** whisper tidies as it writes: it skips a hesitant opening ("you know, I mean,
   the,"), a false start, a repeated phrase. The speaker is talking and no word is written.
   `speechHoles` finds those stretches on the audio itself: 220 ms or more within 14 dB of the
   level this speaker's transcribed words reach (room tone and breaths sit far below), with no
   word within 140 ms. Each one is heard again on its own with 1.6 s of audio either side, in one
   whisper process, behind a primer of hesitant speech in the speaker's language (whisper copies
   its primer's manner). Only the words timed inside the stretch are kept, never one already
   written there, never a hesitation sound ("um", "uh", "euh"). On a 2 min 41 s interview this
   recovered 21 words, including the first seven of the clip; on two cleanly spoken clips, none.
   `Transcript.meta.recoveredWords` reports the count.
5. **Words** from the full JSON tokens (`whisperJson.ts`), then **energy refinement** (`refine.ts`),
   then **normalisation** (`normalize.ts`: sorted, ≥ 60 ms per word when room allows, `end ≤ next start`).
5. **Cache**: `~/.cache/cinecap/transcripts/<key>.json`, key = sha256(size + first 4 MB + last 4 MB of the
   file + model + language + vocab prompt + `PIPELINE_VERSION`). --fix never touches the
   cache: fixes are applied to the cached result on every run, so changing them is instant. Bump `PIPELINE_VERSION` whenever flags or
   post-processing change. A cached transcript says what its times count from
   (`"clock": "picture"`). One from before transcripts said so counts from the first audio
   sample: on its first use the audio's timestamps are read (a few seconds for an hour of
   audio), and the entry is kept and marked unless being in step with the picture would move its
   times by more than 50 ms, in which case the video is heard again. If that check cannot run
   (no ffmpeg), the entry is used as it was and checked the next time. A transcript whose times
   silence moved by more than 50 ms is kept beside that entry, as `<key>.picture.json`, not in
   its place: an earlier version reads `<key>.json` and mixes the voice as it comes. A cache
   folder that cannot be written does not fail a run.

### whisper-cli flags and why

| Flag | Why |
| --- | --- |
| `-l auto` (or the forced language) | whisper-cli defaults to `en`; without this French audio is decoded as English. Detected language is read from `result.language`. |
| `-ojf -of <base>` | Full JSON: every token with its text, probability, legacy `offsets` and DTW time `t_dtw`. We build words ourselves instead of using `-ml 1 -sow`, which only re-segments and adds no timing information. |
| `--dtw <preset> -nfa` | DTW token timestamps from the model's alignment heads. whisper.cpp needs flash attention **off** for DTW (`-fa` is on by default), so `-nfa` is passed with it. The preset is derived from the model name (`large-v3-turbo` / `ggml-large-v3-turbo-q5_0.bin` → `large.v3.turbo`); unknown custom models fall back to legacy timestamps. `t_dtw` is in 10 ms units. |
| `-t 4` (max) | 8 GB M2 Air budget; never more than 4 threads, never two whisper processes. |
| `-pp -np` | Progress lines (`progress = N%`, parsed for `onProgress`) without the transcript dump. |
| `--prompt "<vocab>."` (with `--vocab`) | The vocabulary list as whisper's initial prompt. A stop is added when the list has no final punctuation, because whisper copies the prompt's style: a bare one-word prompt gave a transcript with no punctuation at all. whisper keeps ~224 prompt tokens, so this is for names, not prose. |
| not used: `--carry-initial-prompt` | It would repeat the prompt in every 30 s window, so names said late in a long video would also get the hint. On a 2-minute clip with a four-term list, it turned five sentence-ending stops into commas (whisper copies the list's comma style); without it, two. Sentence ends drive grouping and the sentence-end refinement, while a missed late name is one `--fix`. So the prompt conditions the first window directly, and later windows only through the text decoded before them. |
| not used: `--vad` | Needs a separate Silero VAD ggml model download; our own energy pass already finds pauses. |
| not used: `-sns` | Suppresses quotes, colons and brackets along with music symbols; we drop annotations in post instead. |

### Building display words

- A token with a leading space starts a word; others continue it (`" L"+"ove"+"lace"` → `Lovelace`,
  `" l"+"'"+"inge"` → `l'inge`).
- Stand-alone punctuation attaches to the previous word (French `" ?"` → `soir?`); opening marks
  (`« “ ( ¿` and a spaced `"`) prefix the next word.
- Special tokens (`[_BEG_]`, `[_TT_n]`, `<|…|>`) are dropped; punctuation token times are ignored.
- Bracketed non-speech (`[Musique]`, `(applause)`, `♪`) is dropped.
- French thousands (`" 10"` + `" 000"`) are joined with a no-break space: `10 000`.
- Word confidence = mean token probability.

French spacing before `? ! : ;` is not kept (`soir?`); a renderer that wants French typography can
add a narrow no-break space.

### Energy refinement (why and how)

Measured on the test clips (see below), whisper's two timing sources are both off by hundreds of ms:
legacy token offsets drift early and their ends overrun pauses; DTW gives good *relative* onsets but
is consistently late (80–140 ms) and has no word ends. The audio itself knows where the pauses are:

1. 10 ms **peak** envelope (peak separates quiet close-mic speech from room tone better than RMS).
2. Adaptive threshold: halfway between the room-tone floor (p10 of non-digital-silence frames) and
   loud speech (p95), at least 6 dB above the floor. Silences = runs below it of ≥ 120 ms.
3. A silence that ends near a word's DTW onset (≤ 400 ms before, ≤ 40 ms after) and starts after the
   previous word's onset **snaps the onset to the end of the silence**. An onset that whisper placed
   inside a ≥ 200 ms silence moves to its end (if the word still has room before the next one).
4. The median DTW lateness measured on those snapped onsets (clamped 0–150 ms, needs ≥ 3 samples) is
   subtracted from all other onsets.
5. A word ends at the first ≥ 250 ms silence before the next word (shorter dips are usually stop
   consonants; if only short dips exist, the one right before the next word), else at the next onset;
   at most 1.4 s.

#### Podcast review fixes (pipeline v5: transcripts cached under v4 are re-made once)

A demo-team review of a hesitant, third-party podcast interview found two timing defects. Its words
aren't quoted here; the times are in seconds of that clip.

1. **A word 0.5 s late after "<word>, [pause]".** The word is spoken 35.08–35.50, but DTW put it at
   35.74, the onset of the *next* word. DTW handed the real onset (35.10) to the comma token before
   the pause, so every word landed one word late. The pause ended 660 ms before the DTW onset, outside
   the 400 ms window, so step 3 never saw it.
   - **Fix:** the parser keeps each attached punctuation's DTW time (`RawWord.punctMs`). After a
     punctuated word, the window reaches back to 150 ms before that time.
   - **Bounds:** the anchor must fall after the previous word's onset. The silence must still start
     after the previous word's onset, so the new start is never before the previous word's end.
   - **Bias:** such a snap is a one-word shift, not DTW lateness, so it is left out of the step-4
     median.
   - **Rejected alternative:** simply widening the window to 800 ms. It also moved another word
     0.55 s early, onto an untranscribed "uhh" (0.46 s of flat −17 dB) between two words.
2. **A caption left during its own last word.** A sentence-final word is spoken 99.00–99.26, but it
   was timed 98.62–99.12. The global bias had pulled the next word ("And") from 99.26 to 99.12, and
   the final word ended where it began.
   - **Fix:** at a sentence end (`.`, `?`, `!`), when the boundary with the next word falls inside
     speech and no real silence separates them, the boundary moves forward to the first short dip
     (40–119 ms below the threshold) within 250 ms. The last word then ends at the dip, and the next
     word starts after it.
   - **Why only there:** forward only and only at punctuation, because a sentence end almost always
     has a dip, and moving forward never cuts the sentence's last word. The next word must keep
     ≥ 120 ms before the word after it.
   - **Paging:** the grouping now keeps a page up until 180 ms after its last word ends (render's
     exit length), trimming the next page's lead-in for it. It never delays the next page past that
     page's first word.

   Before → after on that clip (every word that moved > 30 ms; EN 25 s and FR: none):

   | Word | Before | After |
   | --- | --- | --- |
   | word after "<word>, [pause]" | 35.60–35.78 | 35.07–35.78 |
   | sentence-final word / next word | 55.38–55.74 / 55.74 | 55.38–55.95 / 56.05 (the boundary was inside the word's last syllable) |
   | sentence-final word / "And" | 98.62–99.12 / 99.12 | 98.62–99.25 / 99.32 |

   The page ending on that word now ends at 99.32, not 99.12. That is still only 70 ms after the
   word ends, because "And" starts at 99.32. Render's 180 ms exit therefore overlaps the word's last
   110 ms. See `docs/contract-requests/speech.md`.
3. **Not changed: a mid-phrase word about 0.12 s late** (DTW 88.70, minus bias 88.56; heard from
   about 88.42). There is no pause before it, only a shallow 15–20 dB valley at the junction. We
   checked whether energy rises could correct mid-phrase onsets. The nearest strong rise (≥ 12–20 dB
   within 80 ms) to each unsnapped DTW onset lands anywhere from −250 to +200 ms with no cluster
   (median −10 ms). That is about 1.4 rises per word: syllables, not word starts. Snapping to them
   would move as many words wrong as right, so mid-phrase onsets keep DTW + bias.

## Fixing a transcript (agent edit loop)

Most people run cinecap through an AI agent (Claude Code, Codex), and the agent knows the context:
the company names, the jargon, what the speaker meant. whisper `small` does not, and the word
timing is the hard part to redo. The CLI therefore splits the job. cinecap keeps the timing, and
the agent fixes the words:

```bash
cinecap transcribe talk.mp4 --vocab "Acme, SaaS, Lomé" -o talk.transcript.json   # prints the text
cinecap transcribe talk.mp4 --vocab "Acme, SaaS, Lomé" --fix "Akme=Acme" -o talk.transcript.json  # instant: cached
cinecap talk.mp4 -t talk.transcript.json --from 10 --to 15 -o test.mp4
cinecap talk.mp4 -t talk.transcript.json                                           # or --fix here too
```

- **`--vocab`** (transcribe and caption) goes to whisper as its initial prompt (above). It is a
  hint, not a guarantee. On a 28 s conference clip, a list of three terms fixed a jargon plural but
  left a misheard company name in 4 of 5 phrasings. Matched words moved ≤ 160 ms against the run
  without it (re-recognition, not drift). Use it first, then fix what is left.
- **`--fix "wrong=right"`** (transcribe and caption, repeatable, applied in order to every match):
  - **Matching.** A match is a run of whole words whose letters and digits, joined, equal the left
    side. Case and punctuation do not matter, so `akme corp` matches `Akme Corp,` and `AkmeCorp`
    and `Ak-me Corp.` (`\p{L}\p{N}`, so accents and any script work). Part of a word never matches.
  - **Timing.** The right side keeps the run's start and end, and the word count may change. Words
    the fix leaves unchanged (same letters, same order: longest common subsequence) keep their own
    timing. So context words can be written in freely to pin one place
    (`the bakers loved=the cooks loved`). Each changed stretch between them takes the time of the
    old words it replaces, split by letter count. A pure insertion (`bread jam=bread and jam`) is
    placed like an untimed word, below. `wrong=` deletes.
  - **Punctuation and capitals.** Punctuation the fix does not mention stays: `Akme,` with
    `Akme=Acme` gives `Acme,`. Dropping a comma or a full stop would change grouping and the
    sentence-end refinement. A sentence-start capital also stays when the fix is written in lower
    case.
  - **No match is an error** (exit 1, nothing written). In an agent loop a silent no-op is the
    worst outcome. The message tells the agent to copy words exactly as `transcribe` printed them;
    the printed text is the stored word texts joined by spaces, so that always matches.
  - **Already applied.** `transcribe` records its fixes in `meta.fixes`. Repeating one of them on
    `caption -t` is skipped with a log line, not an error.
  - **Re-running.** A re-run of `transcribe --fix` must repeat the same `--vocab`, `-m` and `-l`.
    Otherwise it is a cache miss with different words. It also rewrites `-o`, so hand edits in that
    file are lost: pick either fixes or hand edits for a given file.
- **Editing the JSON** (`-t file.json`). `transcribe -o` writes one word per line
  (`"format": "cinecap-transcript"`). Change a word's `text` and it keeps its time. Delete a line
  and its words disappear. Put `"end to end"` in one entry, or give neighbours the same copied
  time, and that time is split by letters. Add `{"text": "…"}` with no times and `fillTimes`
  places it:
  - **In a pause** between its timed neighbours when there is room: ≥ 120 ms per new word, at most
    400 ms each, right after the previous word.
  - **Otherwise it shares the previous word's time.** That word keeps its start. Whisper usually
    folds a dropped word into a neighbour, and ends snap to the next start.
  - **At the very start or end**, before the first or after the last timed word.

  A file with no times at all is refused. An agent-edited file with untouched words loads back
  with 0 ms change on those words, checked on the clip above.
- **`--from/--to` with `-t`**: transcript times are source times, the render is trimmed. The SRT,
  VTT and timeline sidecars stay in source time and hold every caption overlapping the window.

## Grouping (`groupWords`)

Dynamic programming over break positions: each candidate page gets a cost and the cheapest overall
split wins (deterministic, O(n·maxWords)).

- **Hard limits**: `maxWords`, `maxChars`, `maxGroupMs`; a silence ≥ `breakOnPauseMs` always splits.
  A single over-long word may stand alone.
- **Costs**: size away from 3 words (orphan = 4), sentence end swallowed inside a page (6), comma
  inside a page (2 once it has `minWords`), noticeable gaps inside a page, a cut mid-phrase not at a
  pause (1; 0.2 when the next word is a linker such as *and / which / et / qui*), a page ending on a
  dangling word (4 for articles/prepositions/possessives/subject pronouns/`n'…`, 1.5 for auxiliaries),
  cutting a capitalised name in two (2). Since round 2 (long-group looks): the size sweet spot is
  `round(0.75 × maxWords)` (3 for the 2–4-word look, 5 for 7), noun phrases are kept whole (cut
  before *of / de* +1, after a bare cardinal before its noun +1.5, inside a quantity such as
  "one household in twenty" +1.5, between a quantity modifier and its number such as
  "only | 1.6%" +2), a cut where the next word starts < 250 ms after the last one starts costs up to
  0.5, and every "mid-phrase" penalty (dangling words included) fades in proportion to the speaker's
  own pause at that point: the speaker's pause outranks grammar.
- **Timing**: `startMs` = first word start minus a lead-in of up to `leadInMs` (contract v2 field,
  default 80), never before the previous word ends. It is trimmed further when needed so the previous
  page's last word stays ≥ 250 ms on screen and the page lasts until `EXIT_PAD_MS` (180, render's
  exit) after that word ends, but never past the next page's first word. `endMs` = next page's start when the gap is under
  `breakOnPauseMs`; after a real pause, last word end + `holdMs` (so a stale caption never sits through
  a long silence); last page: last word end + `holdMs`. Pages never overlap.
- `opts` may be partial; missing fields come from `DEFAULT_GROUPING`.

### Hesitant speech: lone fillers, flashes, scene cuts

A podcast interview full of hesitations exposed captions that look broken on screen: a lone "And" or
"how" between two pauses, and filler flashes such as "you know," shown for 0.22 s. The fix stays in
the DP: three extra rules, and `GroupWordsOptions` gains four speech-only fields (`cutsMs`,
`language`, `minLifeMs`, `bridgeMs`). The pipeline should pass `language: transcript.language` and
`cutsMs: scene.cuts`.

- **Filler-ish words** are the function words of the transcript's `language` (`MINOR_EN`/`MINOR_FR`)
  plus the words of filler phrases (*you know, I mean, and so, let's say, en fait, tu vois, du coup…*;
  `FILLERS_EN`/`FILLERS_FR` in `lexicon.ts`, shared with the director). Without `language`, both
  languages count.
- **Lone filler pages cost 12.** This covers a single filler-ish word, and a page made only of
  filler-ish words that contains a filler phrase ("you know,", "and, you know,"). A two-word page of
  function words only ("it's just,") costs 4. Three function words form a phrase skeleton ("and I am")
  and are left alone.
- **Bridging a pause.** A silence from `breakOnPauseMs` up to `bridgeMs` (1500) no longer forces a
  split when the words on one side of it, inside the page, are all filler-ish. Carrying a filler forward
  onto what follows costs 3–5. Tacking it on behind costs 5–7. Swallowing a sentence end before a
  filler-only tail costs 9 instead of 6. The bridged silence doesn't count toward `maxGroupMs`. Before a
  bridgeable pause, a dangling filler-ish last word ("it's", "the") keeps half its dangling penalty
  instead of being fully forgiven. A pause longer than `bridgeMs` still always splits.
  - Net effect: a filler joins the following words when the gap is ≤ 1.5 s, else the previous ones.
  - When the whole next page doesn't fit (`maxWords`/`maxChars`), the DP re-splits and the filler
    borrows only the next word(s): with "you know, [1 s] our neighbourhood and its people," (7 words,
    43 characters) the pages become "you know, our neighbourhood" | "and its people,".
- **Minimum on-screen life** (`minLifeMs`, 700). The DP estimates each page's life: lead-in to the
  next page's start, or last word + hold after a pause. A shorter page costs `8 × shortfall²`, or
  `8 × shortfall` for a single word, since a lone word flashing by is worse. A 0.2 s flash is a real
  defect; a 0.65 s page barely matters. On fast speech with
  the 2–4-word look this is a preference, not a guarantee: French at 4 words max still has pages of
  0.4–0.7 s.
- **Scene cuts** (`cutsMs`) are hard splits: no page holds words from both sides of a cut. Each word
  belongs to the shot that contains its midpoint. The caption pipeline instead keeps speech phrases intact and splits visual placement at cuts. When the explicit `cutsMs` grouping option is used, a cut also counts as a full pause for the end-of-page
  costs. In the timing pass, a page leaves the screen at the cut, and the next page doesn't start
  before it.
- Relative pronouns (*which, who, where, dont, où*) are now soft-dangling (1.5): "laundry, which |
  is by your hands" became "laundry, which is | by your hands".
- **Verb tails.** A page shouldn't end on a preposition + verb form ("of booking", "for building",
  "de faire") while the phrase goes on, or between a verb form and its object ("washing | the
  sheets", "faire | le travail"). Each costs 1.5, faded by the pause.
  - Verb forms are English *-ing* words, minus nouns such as *thing, morning, evening*, and French
    infinitives in *-er*.
  - A preposition + noun stays acceptable. The reference reel itself breaks at "the result of humans
    | telling AI".
  - A cut right before a gerund complement ("price | of booking the rooms") no longer pays the
    noun-phrase penalty for *of / de*.
  - On the podcast clip, a page that ended "… cost of <gerund>" (with the object on the next page,
    and that gerund as a key) is now "… <noun> <noun>" | "of <gerund> <gerund> the <noun> work". Both
    nouns of the compound are the keys.

Podcast clip (114.8 s, third-party, not in the repo), headline look (7 words / 40 chars / 2 keys):

| | Pages | Lone-word pages | Pages < 0.7 s | Director: plain / punch / stat / aside |
| --- | --- | --- | --- | --- |
| Before | 65 | 6 (5 function words such as "And", 1 content word) | 6 (filler-only pages such as "you know,", 0.22–0.64 s) | 35 / 12 / 3 / 15 |
| After | 54 | 0 | 0 | 32 / 13 / 3 / 6 |

The same clip in the 2–4-word look goes from 7 lone words and 15 short pages to 2 and 6. EN 25 s and
FR are unchanged in the long looks. In the 2–4-word look, EN 25 s keeps 4 short pages, but the
0.34 s "which is" flash is gone. FR goes from 17 short pages to 15, all ≥ 0.38 s. Its 2–4-word paging is unchanged
and has no lone words. Every shipped preset uses the 7-word looks.

## Emphasis

### Heuristic (`heuristicEmphasis`)

Per word: `minor` when it is a function word (curated EN + FR lists in `lexicon.ts`: articles,
prepositions, pronouns, auxiliaries, conjunctions, contractions like `it's` / `don't`, French elided
forms `l' d' qu' n'`). French elisions are scored on their stem (`l'éléphant` → `éléphant`,
`jusqu'à` → `à` → minor).

Key candidates are scored: numbers / amounts / percentages / number words +5; emphatic words
(*never, only, really, anything, jamais, vraiment, seulement…*) +3; mid-sentence proper nouns and acronyms
+2.5; rarer words +1.5 vs common words −1.5 (short hand-written common-word lists per language); length
+0.3 per letter beyond 4; the last content word of the page +1.5 (phrase-final "nuclear" stress);
before `. ! ?` +1, before `,` +0.5; whisper confidence < 0.35 −1 (don't shout a probably-misheard
word). Keys per page are capped by `maxKeyWords` (contract v2; `assign(groups, language,
{ maxKeyWords })`, default 2): the first key goes to the top content scorer; a second needs a page of
≥ 4 words and a runner-up scoring ≥ 2.5 and ≥ 60 % of the top; a third needs ≥ 7 words.
`maxKeyWords: 1` → at most one content key per page; `0` → none. Function-only pages use ordinary type without an emphasized key. Ties go to the earlier word.
Unknown languages use the union of both lexicons.

### Round 2: tuning toward the reference reel

The reel (see `docs/reference-calibration.md`) puts one key per page on the meaning-carrying,
usually phrase-final word. Changes, each a general rule rather than a per-phrase patch:

- Emphatic bonus 4 → 3, so an adverb like *never* no longer beats the phrase-final object
  ("You never control **anything.**"). *anything* joins *everything / nothing* as emphatic and leaves the
  common list.
- Light/perception verbs (*look(s), seem(s), feel(s), sound(s), become, telling*) and very frequent
  nouns (*result, problem, question, number, part…*; FR *semble, devient, résultat, problème…*) are
  "common": they rarely carry the meaning ("So it looks like **WORK** to them", "Our **dystopia** is
  the result of").
- Phrasal-verb particles / stranded prepositions (*up, out, against, over…*, English only) are
  content words when they end the page right after a content word ("turn **against**", "give up").
  They get no rarity bonus, so they win only on phrase-final stress: "the people who **live** in",
  "we were **sitting** on" keep the key on the verb.
- Bug fix found on the way: normalisation turned the no-break space of "4 500" into a plain space,
  so the number could split from its noun. Pipeline version bumped to 4 to drop cached transcripts.

Pinned with `maxKeyWords 1` in `emphasis.test.ts`:

| Reel page | Reel key | Ours |
| --- | --- | --- |
| You never control anything. | anything. | anything. |
| So it looks like work to them, | WORK | work |
| but to you it feels like play. | PLAY. | play. |
| When did you know you were good? | good? | good? |
| There's no option. | option. | option. |
| Success or death. | death. | death. |
| Our dystopia is the result of | dystopia | dystopia |
| humans telling AI to turn against (maxKeyWords 2) | humans, against | **AI**, against |

The one miss is deliberate: "AI" is an acronym (+2.5, like any proper noun) and "humans" is an
ordinary plural noun with nothing lexical to single it out. The reel's choice there comes from
grammar (the sentence's new subject), which a word-list heuristic cannot see. Making "AI" common
would only fit this example. `llmEmphasis` is the route for that kind of editorial choice.

Grouping on the same reel sentences reproduces the reel's pages exactly. These runs use
`maxWords 7 / maxChars 40` and *synthetic* pacing: 180 ms + 25 ms per character, 40 ms gaps. The
reel's own audio timing was not measured. Pages produced: ("You never control anything." / "So it looks like work to them," / "but to you
it feels like play.", "When did you know you were good?"…). For the headline sentence it gives
"Our dystopia is the result of / humans telling AI to turn against" only when a ~300 ms pause after
"of" is assumed. That pause is my assumption, not a measurement. With perfectly even pacing it prefers "…the result of humans / telling AI to turn
against" rather than ending a page on "of".

### LLM (`llmEmphasis`)

The key budget (`assign(…, { maxKeyWords })` or `cfg.maxKeyWords`) goes into the prompt and is
enforced on the reply: extra keys are demoted (the heuristic's strongest survive), and a page left
without a key gets the heuristic's key. One request per ≤ 60 groups, `temperature: 0`, strict JSON
`{"groups":[{"id","tiers":["minor"|"normal"|"key",…]}]}`. Anthropic Messages API (`x-api-key`,
`anthropic-version: 2023-06-01`) or OpenAI-compatible `/chat/completions` (works with Ollama /
LM Studio via `baseUrl`; the key header is omitted when the key is empty). A group whose tier list
has the wrong length or an unknown value, or any request that fails, times out (15 s) or returns
invalid JSON, falls back to the heuristic for exactly those groups (`onFallback` reports why).
Keys go only into request headers; they are redacted from any error text and never logged. Tests use
a mocked `fetch` only.

## Director (`direct`)

Mixing looks at random reads as noise, and the reference keeps one look per clip. So the look's
fonts and colours stay fixed for the whole video. Each caption gets a **Treatment** decided by what
it says; the preset turns that into a small style change inside its own family.

| Treatment | Rule |
| --- | --- |
| `question` | The last word ends with `?` (French spacing and closing quotes/guillemets allowed). Takes priority over everything. |
| `stat` | A key word is a number, amount or percentage: digits (`1.6%`, `4 500`), or a spelled-out number from the same `NUMBER_WORDS` lexicon that gives emphasis its number bonus (`trois`, `three million`, `thousands`). Clock times (`8h`, `17h30`, `9 heures`, `5 pm`) don't count. |
| `punch` | The phrase-final content word is a key word scoring ≥ 3, and the caption ends a sentence (`.` `!` `…`) or is followed by a pause ≥ `punchPauseMs` (350). Score = key score + 1.5 if it completes a sentence begun in the previous caption (build-up) + up to 1 for the pause length + 1 for `!` − 1.5 if it only ends on a pause, not a full stop. |
| `aside` | Fillers of the transcript's language make up at least half the caption (EN *you know, I mean, kind of…*; FR *en fait, tu vois, du coup, bref…*) and no key scores ≥ 3, so "this kind of PROBLEM" stays a sentence. Or it has no content word. Or it is ≤ 4 words with no key scoring ≥ 2 (connectives such as "and I am", "Et cette fois,"). |
| `plain` | Everything else. |

Budgets and rhythm:
- **Punch budget**: candidates are taken strongest first. A candidate is skipped if another punch in
  the video starts within `punchGapMs` (5000) or sits right next to it.
- **No repeats**: two adjacent captions never share a non-plain treatment. Within a run of same-kind
  captions, the director keeps the heaviest set with no two neighbours (path DP); the rest become
  `plain`.
- **Scene cuts** (`cutsMs`) affect the buildup score. The punch budget and no-repeat rule span the video.
- **Seed**: an FNV-1a + murmur-finaliser hash of (seed, caption text) adds a small jitter: up to 1.5
  on punch scores, 0.5 when choosing among adjacent same-kind captions. Same video + seed gives the
  same result. Another seed re-rolls *which* of several near-equal strong lines gets the punch, or
  which of two adjacent asides stays. It never changes what a caption *is*: a question stays a
  question, a number stays a stat unless the no-repeat rule demotes it.

Distribution on the real transcripts (cached, heuristic emphasis, seed 0; grouping includes the
hesitant-speech rules in the Grouping section):

| Clip / look | Captions | plain | punch | stat | question | aside |
| --- | --- | --- | --- | --- | --- | --- |
| EN 25 s, 2–4 words | 22 | 16 (73 %) | 3 (14 %) | 2 (9 %) | 0 | 1 (5 %) |
| EN 25 s, 7 words / 1 key | 15 | 10 (67 %) | 3 (20 %) | 2 (13 %) | 0 | 0 |
| FR 79 s, 2–4 words | 75 | 47 (63 %) | 10 (13 %) | 5 (7 %) | 3 (4 %) | 10 (13 %) |
| FR 79 s, 7 words / 1 key | 50 | 31 (62 %) | 9 (18 %) | 5 (10 %) | 3 (6 %) | 2 (4 %) |

Examples: punch "already EXISTS." / "c'est NON." / "elle arrive VRAIMENT."; stat "only 1.6%" /
"c'est 4 500 francs par mois." / "le calcul TROIS fois."; question "On sort ce soir?"; aside
"and I am", "Et cette fois,". The podcast clip in the headline look: 32 plain / 13 punch / 3 stat /
6 aside out of 54 (was 15 asides out of 65 before the hesitant-speech grouping).
Seeds 1–3 change 4–8 of the 125 FR treatments (both looks together), and the counts per treatment stay the same.
Known limits: a misheard number becomes a stat ("elle reste à 6" for "assise"). A mid-sentence pause
can earn a weaker punch ("of West African HOUSEHOLDS"). The rules see words and timing, not prosody.

## Real-run results (2026-12-18, model `small`, M2 Air, whisper-cpp 1.9 Homebrew)

Page counts use the default 2–4-word grouping with the round-2 code.

| Clip | Language | Words | Pages | whisper wall time |
| --- | --- | --- | --- | --- |
| talk-portrait-25s (EN, quiet phone recording) | en (p 0.995) | 75 | 23 | 3.3 s |
| voice-fr (FR studio voice-over, 79 s) | fr (p 0.998) | 224 | 75 | 8.8 s |
| talk-portrait-full (EN, 118 s) | en | 325 | 112 | 8.8 s (16 s on a cold model load) |

**Timing check.** Reference: ffmpeg `silencedetect=noise=-35dB:d=0.25` (sample-level, fixed
threshold, independent from our 10 ms adaptive detector). For every pause ≥ 250 ms we compare the
onset of the word after it with the pause end, and the end of the word before it with the pause
start. Absolute error, median / p90:

| | onset after pause | end before pause |
| --- | --- | --- |
| FR — whisper legacy offsets | 62 / 140 ms | 125 / 244 ms |
| FR — raw DTW | 151 / 224 ms (always late, mean +190) | n/a |
| **FR — cinecap** | **7 / 11 ms** | **7 / 10 ms** |
| EN 25 s — whisper legacy offsets | 148 / 248 ms | 309 / 555 ms |
| EN 25 s — raw DTW | 132 / 341 ms (mean +141) | n/a |
| **EN 25 s — cinecap** | **19 / 140 ms** | **145 / 456 ms** |
| **EN 118 s — cinecap** | **41 / 225 ms** | **148 / 353 ms** |

Honest reading: on the clean voice-over the boundaries at pauses are essentially exact. On the
quiet phone recording a −35 dB reference is itself wrong in places: the speaker's trailing words
("laundry", "her") peak below −35 dBFS, so silencedetect calls them silence. Re-checked against
silencedetect at −40 dB, EN 25 s gives onset 7 ms and end 10 ms median error; the remaining p90/worst
(≈ 340–600 ms) come from pauses split in two by a breath, where the evaluation pairs the second half
with the same words. Boundaries *inside* continuous speech can't be checked this way; they come from
DTW minus the measured lateness and are an estimate (roughly ±100 ms). Known weak spots: an occasional
DTW onset well inside the next word, and very quiet word endings.

### Heuristic tiers vs the reference look

Exact output for the four reference samples (pinned in `emphasis.test.ts`):

| Reference | cinecap heuristic |
| --- | --- |
| a(minor) LARGE(key) language(normal) MODEL(key) | a(minor) large(normal) LANGUAGE(key) MODEL(key) |
| MAYBE(key) not(minor) UNTIL(key) late(minor-ish) | maybe(normal) not(minor) until(minor) LATE(key) |
| But(minor) just,(minor) YOU(key) KNOW,(key) | But(minor) just,(minor) you(minor) KNOW,(key) |
| this(minor) ARC(key) to(minor) LIFE(key) | this(minor) ARC(key) to(minor) LIFE(key) |

Same spirit (function words small, one or two heavy words per page) but not a copy: the heuristic
treats "until" as a preposition and "you" as a pronoun, and favours the longer, phrase-final nouns.
The scoring was not tuned to these four strings. Use `llmEmphasis` for editorial choices like
"LARGE language".

Readable outputs of the runs (words with times, pages with tiers) were produced in a local scratch
folder; they are not committed because the footage is private.

## Round 2 real runs (long-group looks)

Settings: `minWords 2, maxWords 7, maxChars 40, maxKeyWords 1`, other options at their defaults
(`maxGroupMs 2600`).

| Clip | Words → pages | Mean words/page | Last word on screen ≥ 250 ms | Keys/page |
| --- | --- | --- | --- | --- |
| talk-portrait-25s (EN) | 75 → 15 | 5.0 (3–7) | 12 / 14 (others limited by speech rate; min 140 ms) | exactly 1 |
| voice-fr (FR) | 224 → 50 | 4.5 (2–7) | 47 / 49 (min 180 ms) | exactly 1 |

Samples: "the traditional way of doing LAUNDRY," · "we found out that only 1.6%" · "the workforce
already EXISTS." · "Dans le coin de sa CHAMBRE," · "Ça veut dire "Je n'en PEUX plus."" · "c'est 4 500 francs
par mois." (key 4 500). Weak spot: "and more than 90% use / the traditional way…" (the verb
"use" rides with its subject because the full clause is 41 characters). Raising `maxGroupMs` to
3600 changed nothing on either clip, so the 2600 ms default is not what limits these pages. With `maxKeyWords 2` (headline look), 9 of the 15 EN pages take two keys.

Run diagnostics (model, DTW preset, silence threshold, measured DTW lateness, cache hit) now travel
in `Transcript.meta` (contract v2), as well as through the `onReport` option.

## Licences

- whisper.cpp — MIT (invoked as an external CLI, not bundled).
- ggml Whisper models — MIT (OpenAI Whisper weights, converted by the whisper.cpp project); downloaded
  at run time, not redistributed.
- ffmpeg — invoked as an external CLI (LGPL/GPL depending on the build; not bundled).
- Word lists in `lexicon.ts` were written for cinecap (Apache-2.0); nothing copied from licensed lists.
- No new npm dependencies (Node `child_process`, `fetch`, `fs`, `crypto` only).

## Testing

`pnpm test` runs the speech unit tests (pure parts + mocked fetch, synthetic fixtures in
`test/speech/`). A real whisper run on the private EN fixture is opt-in:
`CINECAP_SPEECH_E2E=1 pnpm vitest run src/speech/transcribe.test.ts`.
