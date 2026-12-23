# Lockups: a phrase set as one block

A caption can be lines of running text, or it can be composed: a few words set as one
typographic block, the way an editor sets a title. `src/layout/lockup.ts` composes blocks: pure
geometry, words in, placed words out. A look turns it on with `style.lockup`; the first one is
the `cascade` preset (`cinecap caption in.mp4 -p cascade`).

## What was measured

Sixteen professionally edited short-form videos were studied frame by frame: every caption
transcribed, sizes measured against the picture, each word's entrance timed in frames. No
footage, frame or transcript from them is in this repository, and typefaces are described by
class, not identified. What the composed captions have in common:

| | Running captions (cinecap's line layout) | Composed blocks in the studied edits |
| --- | --- | --- |
| Biggest word : smallest word | up to about 2 : 1 | usually 2–4 : 1, up to about 7 : 1 |
| What sets a word's size | a tier (minor, normal, key) | its width: short heavy words are set huge |
| Faces | one, or a second for key words | heavy face for meaning, a second small face for glue words |
| Leading | lines clear each other | a line's x-height sits just under the baseline above; ascenders and descenders cross into the neighbouring line |
| Alignment | flush or centred | lines step sideways; small words go into the holes big ones leave |
| Colour | one accent | usually one accent word per block, often taken from the picture |

Across a whole edit:

- **One system, many compositions.** An edit keeps two faces and one colour idea. What changes
  from caption to caption is the composition.
- **Dynamic range.** Composed blocks alternate with plain captions. In one edit 10 of 55 captions
  were composed; the plain ones swap with no animation at all and act as rests.
- **Motion follows the word's role.** Heavy words fade or rise in over about 8–10 frames and ease
  out; glue words cut on in one frame. Plain captions cut on and off. Earlier words stay while
  later ones arrive, and a block usually leaves with the shot.
- **Placement** follows the empty side of the picture and resets at each new shot.

## The cascade

The first lockup, `composeCascade`, is the cascading stack:

1. **Pieces.** Each heavy word takes a line; a run of up to three glue words shares a small line.
2. **Sizes from width.** The payoff word (the last key word) is sized to fill most of the block;
   other heavy words take a smaller share, and a word that would come out the same size as its
   neighbour is stepped down. Glue words are about a third of the median heavy size.
3. **Optical leading.** A new line starts with its x-height 1.4 % of the block width under the
   baseline above. Each word's outline is rasterised once into a skyline (ink above and below the
   baseline, column by column). The line is dropped only as far as needed for its ink to clear
   what is already placed.
4. **Stagger.** A few sideways steps are tried (5, 10 and 17 % of the block width, either way);
   the tightest wins. The direction changes about six lines in ten.
5. **Fit.** The block is scaled into its box. If glue words would end up under the readable
   minimum they are enlarged and the block is set again.

The same phrase with a different seed gives a different, equally valid arrangement.

## The editorial stack

`EDITORIAL` swaps the roles of the two faces. Linking words (everything that is not a key word)
are a bold geometric sans at one steady size, the look's base size, in every block; a long run of
them wraps onto another line instead of shrinking. Key words are a high-contrast serif italic,
two to a line at most; the last key line is the payoff and fills the block, and the first takes
the accent (red by default). The block arrives whole (`lockupMotion: 'block'`): one fade over
560 ms and one decelerating rise of 0.8 em of its smallest word, with later words cutting on
inside it, as measured.

## The hero word

`HERO` uses one face and one colour. Only the key word is set in the meaning size, filling the
block; every other word is a tiny line (about 0.36 of it, never under the readable floor, so the
ratio narrows beside a long hero word). The wider stagger steps the tiny lines against the hero's
ends: above-left, below-right. Motion is the existing `float`: each word fades, sharpens and
rises as it is spoken.

## The poster

`POSTER` is contrast of weight: linking words in a thin grotesque, the key word in a heavy
condensed face at a little over twice their size, rows nearly touching. The key word takes the
accent picked from the footage. Motion is the existing `slide`.

## Ink

Block looks carry no outline, so the picture behind them decides their ink
(`blockInk`, after layout). The backdrop is sampled per word at 4 fps while the word is on screen.
Over a dark or busy-dark picture nothing changes. On a consistently light surface white words
go dark (#211D21) and a coloured word keeps its hue, scaled down to a luminance of 0.2. When a
caption crosses an edge between a bright surface and a dark one, each word takes the ink that
reads where it sits and the shadow is strengthened. `--color`, `--stroke` or `--shadow` set by
the user turn this off.

## In the pipeline

`style.lockup: 'cascade'` makes `layoutGroup` call the composer instead of the line breaker.
Everything after that is shared with the other looks: the depth tuck, the face guard, the safe
area and the renderer.

- **Glue words** are the `minor` tier that emphasis already assigns (function words).
- **Stops** (`. , ; :`) at the end of a word are dropped; `?` and `!` stay.
- **Colour:** the payoff word takes the accent picked from the footage (`--accent` overrides).
- **Behind the speaker:** with `depth: 'auto'` the heavy words at least 0.6 × the block's biggest
  may be drawn behind the person, guarded frame by frame like any other look.
- **Motion** (`animation: 'fade'`): glue words cut on; heavy words fade in place over 300 ms
  along 1 − (1 − t)². Earlier words stay while later ones arrive.
- **Seed:** a hash of `style.seed` and the phrase, so a phrase always composes the same way and
  `--seed` gives another take.
- **Phrases:** the preset groups 3 to 6 words, and a caption ending on a function word costs more
  than in the line looks. Key-word effects (`--fx`) are off in a lockup.

## Rhythm: blocks and rests

`src/visual/rhythm.ts` decides which captions are composed and which stay plain. Each caption is
scored from what it says, using the speech director's reading: a number (3.2), a question (3.1) or
a strong sentence ending (2 to 3) outranks ordinary speech (1 to 2); an aside never asks for a
block; the opening and closing captions get a lift. The best `style.lockupDensity` share become
blocks (`--density`, default 0.55; 1 composes everything, 0 nothing). Runs are then broken: never
more than three blocks or three rests in a row where the captions allow it. A caption needs a
non-glue word and 450 ms on screen to be a block.

A rest uses the preset's `rest` style: one small line in the look's sans, every word the same
size, no accent. It swaps in and out whole (`style.plain`): the studied edits give their quiet
captions no animation at all.

## Mixing looks

`src/mix.ts` weaves several looks (block looks or line looks) through one video.

1. **Passages** (`planPassages`). The speech is split at sentence ends and at pauses of 450 ms
   or more, then gathered into passages of 4 to 11 s. The length aimed for changes from one
   passage to the next (5.5, 8.5, 4.5, 9.5, 6.5 s), so the looks do not change on a beat.
2. **Reading.** Each passage gets an energy from its pace (words per second of speech), short
   sentences, numbers, questions and exclamations.
3. **Direction** (`directMix`). Every preset has an `energy` (0 quiet to 1 loud) and may say what
   it `suits` (number, fast, question, calm, statement). Passage energies and look energies are
   both ranked, so the match is relative: the liveliest passages of this speaker get the loudest
   of the chosen looks. A look that suits what the passage holds is preferred; the opening leans
   loud; the steadiest look is home and gets a small preference; a look used more than the others
   waits; no look plays twice in a row; a look left out is given the passage it fits best.
4. **Render.** Each passage is captioned in its look and the passages are joined. Looks change in
   the pause between sentences, so no caption is split.

The reel (`cinecap looks --reel`) uses the same joining with equal shares, in order, with title
cards: a presentation of the looks. The mix is the edit.

## Status

Built: the composer, the `cascade` look, its motion and depth. Checked on a landscape clip (words
passing behind the speaker), a portrait clip and a two-speaker interview with cuts. Built: the
rhythm of blocks and rests. Not built yet: colour per block from the picture
behind it, legibility on bright backgrounds, and the other lockups (hero word with tucked lines,
alternating two-face stack).
