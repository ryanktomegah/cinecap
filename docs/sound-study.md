# How Cinecap learns sound design

## What the scorer learned

The optional [score and learn-sound commands](../scripts/sound-study/README.md) implement two learning steps. The first learns which types of music accompany images in edited films. The second learns from a person's explicit choices among mixed versions of a clip. They have separate training and evaluation data.

### Matching film images to music

I sampled one excerpt per film from [OSSL-v2 by Kim, Novack, McAuley and Dong](https://huggingface.co/datasets/McAuley-Lab/OSSL-v2) at revision `3ed5a37d933084e5ec134e2138b8faa156cf021b` using seed 503. The training set has 512 films. Another 128 films from the official test split are reserved for evaluation. Raw media was temporary. The derived features describe the first ten seconds of each sample.

For each film, three center-cropped frames go through a frozen CLIP image encoder. The paired audio goes through a frozen CLAP audio encoder. A linear ridge regression with penalty 4 maps centered, normalized visual features to centered, normalized audio features. It sees no soundtrack or source audio at visual inference time. The ranking uses cosine similarity to predicted audio features.

| Retrieval measurement on the 128 test films | Result |
| --- | ---: |
| Original beats an alternative from another test film | 65.37% |
| Chance under random pairing | 50% |
| Median position of the original among 128 candidates | 34 |
| Original ranked first | 2 of 128 |
| One-sided permutation test with 1,999 shuffled pairings | p = 0.0005 |

This is evidence of an association between picture and music in this sample. The metric gives half credit for ties and compares every original against the 127 other tracks. The comparisons share candidates. The permutation test shuffles whole assignments. Production era, genre or recording quality could explain some of the signal. The measurement does not establish emotional correctness, good sound effects, or preference for any mix. It evaluates the fitted association alone, before adding text anchors, music protection, cue placement or personalization.

### How a new edit is selected

Cinecap measures motion, pauses, speech and existing music across the input. It uses a YAMNet estimate to suppress new beds when at least 12% of the sampled timeline has a music score above 0.30. Shorter detected spans reduce gain. Faint music can be missed. Roughly ten-second groups of frames drive affinity and soft descriptive text matches. Without a brief, the music shortlist combines standardized film affinity at 65% and text matching at 35%. An explicit brief contributes 60% when supplied. These are engineering choices.

Full coverage selects a continuous bed whenever one is eligible and includes the original in review. With `--music-coverage adaptive` the planner also allows the original or shortened music to win. Both modes consider different numbers of effects. Candidate entry and exit times come from measured changes and pauses. A personal pairwise logistic model can move these alternatives up or down using sound texture, visual context, density, cue strength, relative entry and exit times, speech and motion. A small number of votes has reduced influence. This baseline runs with `--story off`. It may pick the same music for different videos.

### Story scoring

With the optional story model installed, Cinecap reads timed speech across the whole clip, plus pace, relative level, estimated pitch movement, visual labels and motion. It asks a local [Qwen3 1.7B model](https://huggingface.co/unsloth/Qwen3-1.7B-GGUF) for an intended audience response, musical direction and a short list of words representing a complication, response or moment best left unscored. An explicit brief can ask for a different reading of the same material. The model has no file or tool access through the prompt. Its output is checked against a schema, and all cue times come from measured words or events.

The model proposes an interpretation. The program translates it into level curves and ranks arrangements, including one with no new sound. The program can build toward an obstacle, change direction at the response and recall an earlier texture in reverse. Each gesture can combine an approach, a contact and a decaying stereo tone. For that tone the renderer measures up to five prominent frequencies in a nearby sample of the chosen score. The contact can disappear entirely in a quiet arrangement. A final envelope silences effects inside protected intervals. The full-coverage mode keeps the music underneath. Adaptive mode silences both buses there. The source still goes through level adjustment and limiting.

On the interview about open source, the draft selected “proprietary” at 9.80 seconds and “open” at 18.82 seconds under different briefs. In the butterfly metaphor, the text model selected “strength” as an answer. A separate English check found a local negation. The first version muted the score from 20.19 through 24.00 seconds. With full coverage the same track continued under that line, measuring −34.5 dBFS RMS over those final 3.81 seconds in the isolated design stem. These are development examples. The planner still has a limited representation of narrative, including only one main obstacle and one response per clip. An argument with several turns may need manual edits. A repeated word maps to its first occurrence. The profile still learns from explicit votes only.

The optional scorer measures the share of each shortlisted recording's energy from 650 to 3300 Hz and reduces the score of concentrated tracks under speech. This is a proxy for competition with dialogue. Neither that measurement nor a correct word timestamp proves listener comprehension, editorial quality or felt emotion.

These interpretations are hypotheses. With no spoken evidence, coarse visual guesses alone cannot establish intent. Without a brief the director keeps the original music retrieval method for such footage. Contradictory landmarks and weak function words can also cause the planner to skip effects. The English negation check misses some constructions, and delivery estimates are relative to the clip as a whole. Inspect the generated JSON for the raw choices, cautions, applied beats and actual layers. The earlier film retrieval result does not evaluate this story model.

### Opening and caption effects

[YouTube’s conversation with Jenny Hoyos](https://blog.youtube/creator-and-artist-stories/youtube-shorts-deep-dive/) discusses the opening second of a Short. [Film Riot and Adobe](https://www.youtube.com/watch?v=lad6AfCPRnI) demonstrate layering. These are editorial references. The training data above comes from OSSL-v2. The opening decision is a heuristic, with no measured audience retention result.

For a controlled comparison on the butterfly interview, I used the same original source, caption timeline and rendered picture in both versions. Only the opening cue changed. The resulting standard and dramatic mixes measured −16.2 and −16.1 LUFS respectively. Using the caption render as the analysis input had changed the story model's landmarks, which is why the scorer accepts a separate picture.

### Six baseline trials before full coverage became the default

I rendered a product demo, animation, two-person conversation, spoken presentation, motion graphics and an interview with no written brief. The planner considered 9 to 75 arrangements per clip. The leading choices used five different music tracks. One entered at 5.6 seconds during a speech pause. Two ended the music before the last words. The six delivered files retained identical video packets. Encoded loudness ranged from −17.9 to −16.0 LUFS and true peaks from −4.8 to −3.2 dBTP. The prior motion-only pilot below tested a different question.

A separate test profile with four simulated original-only choices switched an unseen interview from a music bed to original-only. Rescoring a music-only motion graphic also produced no added layers. These are functional checks. No human preference count or quality improvement is claimed. The next evaluation should hold out creators and compare complete, level-matched edits against clean audio, the existing director and an experienced editor, with results by content type.

## Decision

Keep automatic scoring experimental until blind comparisons on unseen speech edits show a preference for it. The current caption director can suggest moments worth examining. An editor should be able to leave any of them bare.

Three pieces of evidence belong in separate collections.

| Collection | What it teaches | What it cannot establish alone |
| --- | --- | --- |
| Edited references paired with their source, stems and decision notes where available | How an editor changes perspective, carries a motif, builds anticipation or removes music | Which choice a particular audience prefers |
| Cleared recordings and musical material | What is available, how it sounds and how it can be transformed | What the current scene means |
| Blind comparisons of complete edits, including clean speech | Which alternative works for a specified intent, and where it fails | How the listener would react to a new genre without testing |

The [Soundify editor study](https://chuanenlin.github.io/papers/soundify-uist2023.pdf) describes organizing and synchronizing multiple layers. The [Swan Song sound team](https://www.asoundeffect.com/swan-song-film-sound/) describes decisions made around character perspective. The [CODA mixers](https://www.asoundeffect.com/coda-film-sound/) describe purposeful shifts into silence. Together these suggest a system that can decide what the audience should attend to before looking for assets.

## Variables and decisions

1. **Observe the edit.** Align speech, emphasis relative to this speaker, breaths, existing music, room tone, visible action, shot changes and sound events. Record timing uncertainty. A mixed track generally cannot tell us the exact original layers. Treat inferred events as estimates.
2. **Represent the intended experience over time.** Record who or what has the audience's attention, the intended tension, perceived closeness, energy, emotional direction and confidence. Keep the creator's intention, the speaker's delivery and listener responses separate. A calm voice can be describing danger. The [DEAM music study](https://cvml.unige.ch/databases/DEAM/) demonstrates time-varying valence and arousal labels. It does not supply an emotional dictionary for sound effects.
3. **Find meaning changes.** Consider a pause, interruption, reveal, contrast or return. Compare a span across the full argument to avoid treating each subtitle as a new scene. Propose actions such as hold, drop, foreshadow, answer or recall. Include unchanged speech in every comparison.
4. **Retrieve and compose.** Use [CLAP](https://github.com/LAION-AI/CLAP) for an initial shortlist. Filter by source permissions, usable duration, pitch, bandwidth, attack and tail. Fit layers around a shared moment, each with an audible job. A musical layer can span many phrases. Compare pitch and harmony before combining tonal material. Track repeated sounds by motif and purpose.
5. **Mix, then listen again.** Render stereo and mono, check local masking around consonants and names, contrast between phrases, true peaks after encoding, and the final decay. Keep dry speech and separate stems. A safe peak reading cannot establish intelligibility or taste.
6. **Learn preferences.** Show the same picture with randomized, level-matched alternatives. Record listener, brief, span, preference, ties, rejection and reasons. After enough comparisons, fit a pairwise model for the probability that edit A is preferred to B given the brief and surrounding sequence. A usable first model is logistic regression on differences in edit features. Include repetition, contrast, dialogue masking, timing relative to pauses and motif return. Evaluate on creators and clips excluded from fitting. Compare with the existing director, clean source and human edits.

### Example of what a decision means

In the Jensen interview the word “proprietary” introduces an obstacle to access. In one reading the piano recedes and a low impact leaves the objection exposed. In another reading a repeating mechanism jams. The mechanical version uses a string rise, a stutter, a switch and a low decay around the interruption. The rhythm resumes with more percussion at “open source.” The composition depends on the argument, so the word “proprietary” by itself should never trigger this recipe.

In the portrait example two short air movements and a shaker suggest wing motion. The sound returns near “strength of wing” and drops away before the final line. The user can audition the additions separately in the design stem. All three examples were hand-directed.

## Experimental evidence

**Question.** Can movement alone predict the dynamics of existing music? I sampled one 12–21 second excerpt per film from the official train and test splits of [OSSL-v2](https://huggingface.co/datasets/McAuley-Lab/OSSL-v2), by Haven Kim, Zachary Novack, Julian McAuley and Hao-Wen Dong ([paper](https://arxiv.org/abs/2608.11576)). The study used 128 paired clips, 2,019.8 seconds in total. The research recordings were excluded from the sound library.

The pilot downsampled video to 64 × 36 monochrome at 10 fps. It measured mean absolute frame changes, then used the mean, maximum and standard deviation of log movement per half-second. The paired music was decoded in mono at 8 kHz. Targets were relative level and positive changes in log spectral magnitude. Both were standardized within each clip. The first and last half-second were excluded, with incomplete blocks dropped. Ridge regression used 96 films and 2,818 half-second observations. Testing used 32 other films. Each film received equal weight.

| Target | Average normalized squared error reduction against the within-clip mean | 95% interval from 10,000 film resamples | Films improved |
| --- | ---: | ---: | ---: |
| Relative music level | 0.00924 | −0.00150 to 0.01995 | 19 of 32 |
| Spectral change | 0.00027 | −0.00667 to 0.00761 | 13 of 32 |

Both intervals include zero. I would reject a movement-only scoring rule. The study uses already-scored film excerpts, so it cannot estimate when an interview should have no music. It did not train a model of editorial taste. The baseline uses within-clip statistics and is an offline diagnostic.

### Evidence required to change the default

Start with licensed talking-head edits across creators and formats, including deliberately dry edits. Capture several independent readings of the same footage and ask editors why they subtracted sounds. Hold out creators, sources and near-duplicate reframes together. Keep silent or unchanged choices in the comparison. Advance only when the lower confidence bound for preference over the current director exceeds chance on held-out material, with no meaningful increase in missed words or complaints about intrusive repetition. Report ties and rejections separately. If a gain disappears when loudness is matched, reject that change.

The [research scripts](../scripts/sound-study/README.md) run separately from production. The 1,005 local files produced 999 distinct byte signatures and 1,263 indexed windows. File hashes do not detect different encodings of one performance. The library contains 45 music tracks, 387 instrument recordings and 567 other sounds. Some are compressed previews. The [Freesound taxonomy](https://freesound.org/help/broad-sound-taxonomy/) is useful for organizing physical sources separately from subjective interpretation.

Sources include [VCSL](https://github.com/sgossner/VCSL), [VSCO-2 CE](https://github.com/sgossner/VSCO-2-CE), [FreePD](https://github.com/0lhi/FreePD), [SoundKit](https://github.com/soundza/soundkit), [Kenney pack mirror](https://github.com/mge372585-png/kenney-audio-packs) and [the Freesound collection with recording credits](https://github.com/Abhijeet-Ravan/sfx-audio-library/blob/main/SOURCES.md). The local catalog stores source URLs. Source declarations and credits were retained for review. Each asset should be checked individually before redistribution.
