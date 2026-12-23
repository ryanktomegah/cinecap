# Lockups: a phrase set as one block

A caption can be lines of running text, or it can be composed: a few words set as one
typographic block, the way an editor sets a title. `src/layout/lockup.ts` composes blocks. It is
pure geometry (words in, placed words out) and is not wired into `cinecap caption` yet; see
"Status" below.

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

## Status

Built and tested: the composer (`src/layout/lockup.test.ts`). Proven by hand on one clip through
the real renderer. Not built yet: choosing when a caption is composed and when it rests, phrase
breaks that suit blocks, colour from the picture, role-based entrances, legibility on bright
backgrounds, and the other lockups (hero word with tucked lines, alternating two-face stack).
