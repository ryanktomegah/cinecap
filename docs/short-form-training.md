# Short-form sound pilot

`cinecap score --short-form` fits three small logistic models from [reviewed windows](../scripts/sound-study/short-form.csv). They estimate whether an edit like this had a dramatic accent, a layered sound gesture or an accent coinciding with animated text. The existing 512-film model still selects music. The switch only affects added sounds. It is off by default.

## How story scoring changes the cues

With story scoring available, the scorer checks two extra signals before mixing. These are experimental editing rules. The three fitted probabilities stay unchanged.

- **Spoken emphasis.** When the story identifies a timed word expressing urgency, suspense or awe, compare its median voiced pitch with the surrounding 1.5 seconds on each side. A shift of at least 2.5 semitones plus a nearby word gap of at least 240 ms, or a shift of at least 5 semitones, can retain the lead, contact and available musical tail even on a still shot. Missing or unstable pitch, suspected octave errors and large changes between the surrounding voices disable this override. The rule can reshape an existing gesture but cannot invent a new impact.
- **Local changes.** At 10 frames per second, compare overlapping 16 × 12 regions of the 64 × 36 picture with the full frame and nearby frames. A conspicuous local change in the first half second can support an opening cue if speech begins promptly and the story supports it. Later, a change within 450 ms of a recognized English or French comparison or reversal can receive one soft sweep. Existing music, protected passages and nearby gestures take priority. The sweep replaces an automatic caption accent within 600 ms. Explicit caption direction disables these additions.

Look under `short_form.beats[].delivery`, `short_form.opening.panel_support` and `short_form.panel_turns` for the supporting evidence. Check `layers` for what actually played. To compare, keep the same source, transcript and story settings, then audition both the complete mix and the exported design track.

Word gaps come from transcript timing. Pitch estimates can follow instruments or a second speaker. A regional change can be a title card or camera movement, and the phrase list only covers a few constructions. The validation scores below measure the fitted models alone. Use fresh videos and blind listening to evaluate the combined behavior.

## Evidence and limitations

The pilot covers **73 distinct vertical edits**, with two three-second samples per edit. I listened to the first three seconds and to a window starting one second before the largest frame change in the central 30–70% of each edit. I compared those excerpts with frames sampled every half second. This samples a likely transition and an opening. No ending-specific behavior was trained. Full music coverage and dialogue protection still apply.

| Archive source link | Edits |
| --- | ---: |
| YouTube Shorts | 7 |
| TikTok | 8 |
| Instagram Reel permalink | 4 |
| Instagram post permalink, vertical video | 54 |

I used [Wikimedia Commons](https://commons.wikimedia.org/) copies with attribution and source metadata. The CSV records the Commons page ID, platform URL, reported license, grouping key and SHA-256 of the exact file measured. For attribution and provenance, append the page ID to [the Commons page redirect](https://commons.wikimedia.org/wiki/Special:Redirect/page/196307503) in place of the example ID. Some measurements use lower-resolution Commons transcodes. The repo contains derived measurements and annotations only.

Fifty-five clips came from [Wikimedia Foundation social commissions](https://commons.wikimedia.org/wiki/Category:Wikimedia_Foundation_social_media_team_videos_used_in_the_app_Home_feed), including [an animated aviation explainer](https://commons.wikimedia.org/wiki/File:British_Airways_Flight_5390_by_Zac_Naoum_and_PunkeyDoodles8_for_the_Wikimedia_Foundation.webm). Only URLs explicitly using `/reel/` count as confirmed Reels. The rest include agency, entertainment, news and institutional edits. I could not verify individual editors' credentials for every source. All eight TikToks belong to one institutional production group. The sample cannot estimate differences between platforms.

### What the labels mean

- `dramatic` marks a conspicuous hit, rising tension or emphatic swell. This includes musical accents that might be part of the score.
- `layered` marks multiple perceived components moving together, such as a rise leading into a hit. Listening to a finished mix cannot recover the true track count.
- `text` describes the visible treatment as none, plain or graphic. `accent` marks an audible accent coinciding with changing text. Unclear events and windows without text have an empty target. A concurrent cut or graphic could explain an apparent caption sound.

These are single-reviewer AI annotations, without independent editor ratings. The labels measure observed choices. They cannot establish viewer preference, emotional impact or retention. Audio was used for labeling only. Inference uses image changes and the planned caption styling so it cannot learn to detect the very effect it is supposed to add. Training images include graphics while a clean scoring input may lack them.

A separate [timing table](../scripts/sound-study/layer-timing.csv) records eight selected events from five [open project mixes by MBGrao](https://github.com/MBGrao/ultimate-video-maker/tree/4a3c40a4a7164434324e30bd8db1c1a7a67e150e/ai-video-skills/projects). The measurements come from each named project's `work/mix.py`, or `work/audio.py` for localhostlabs-reel. Those are AI-assisted examples from one repository, distinct from the platform sample. They provide actual layer starts relative to edit landmarks. Taking the median within each project and then across projects gives a 1.2 s buildup, a sweep starting 330 ms before the event and a contact starting about 8 ms after it. These offsets guide selected gestures. The engine still designs the timbre, gain and pitch.

## Evaluation

The fitter holds out each of 32 creator groups in turn, keeping both windows of each clip together. Collaborators and closely related accounts share a key. Each window has equal weight. The two baselines use the training-fold positive rate and a model using opening position plus graphic emphasis for captions. The full model adds mean and peak frame change and the count of changes over 18 gray levels. Lower Brier scores mean smaller squared prediction errors. AUC measures ranking from 0 to 1 with chance at 0.5.

| Task | Positive / labeled windows | Constant Brier | Simple Brier | Pilot Brier | AUC |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dramatic emphasis | 12 / 146 | .0781 | .0784 | .0747 | .661 |
| Layered gesture | 16 / 146 | .1016 | .0995 | .0869 | .776 |
| Text accent | 10 / 117 | .0815 | .0584 | .0466 | .938 |

A target may steer this experimental mode only when it beats both baselines and reaches 0.60 AUC. These are development checks. The action thresholds, dialogue rules and gain trims are engineering choices.

**Transfer remains uncertain.** Holding out all 55 commissioned edits together raised dramatic error to .1392 against a .0656 constant baseline. On the reverse split, layered error was .1000 against .0988. All ten positive text accents came from the commissioned collection. Before making this the default, collect more independent commercial, sports and entertainment edits with cue sheets, hold out entire publishers and run blind listening comparisons with editors on unseen edits.

## Reproduce and extend

Use the [local scoring environment](../scripts/sound-study/README.md). The training summary only needs Python and NumPy.

```sh
PY="$HOME/Music/Cinecap-Library/.venv/bin/python"
"$PY" scripts/sound-study/shortform.py
"$PY" scripts/sound-study/shortform.py --measure reference.webm
"$PY" -m unittest discover -s scripts/sound-study
```

The measurement command uses FFmpeg on a local 10–120 second edit. Verify provenance and rights, listen at both returned start times and inspect the picture before labeling. Record `page`, `creator`, `source`, `platform`, `license` and `collection` consistently. Use the same creator key across accounts and reframes. Exclude cross-posted duplicates. The trainer rejects inconsistent identities and duplicate files or source URLs. It cannot identify every re-encode. Use `--data` and `--timing` with alternate CSVs to evaluate a new corpus before changing the bundled tables.

The scorer refits from the bundled numeric tables locally for each opt-in score and records their hashes, coefficients, validation scores and cue decisions under `short_form` in the output JSON. This requires no platform access at render time. The final `layers` list is authoritative because dialogue protection and spacing may remove proposed cues. Explicit word sound direction bypasses learned caption thinning. Personal listening ballots remain separate.
