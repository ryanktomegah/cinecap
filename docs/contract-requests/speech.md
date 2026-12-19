# Contract requests from the Speech team

Round 1 requests were accepted in contract v2 (afb4fac): `GroupingOptions.leadInMs`,
`GroupingOptions.maxKeyWords`, `Transcript.meta`, and the optional third argument of
`EmphasisProvider.assign`. Speech now uses them.

Open notes for the integrator (nothing blocking):

1. **French typography** (unchanged). Words carry their punctuation attached (`soir?`). Numbers
   with French thousands separators contain U+00A0 (`10 000`). Layout must not break inside a word.

2. **Group exit vs the last word (render).** `animate.ts` fades a page over
   `[group.endMs − EXIT_MS, group.endMs)`. Speech guarantees `group.endMs ≥ lastWord.endMs`, and when
   timing allows it pads to `lastWord.endMs + 180` by trimming the next page's lead-in. In
   back-to-back speech the next page's first word can start ~70 ms after the last word ends. On the
   podcast review clip, a sentence-final word ends at 99.25 and the next word starts at 99.32.
   Delaying the next word would make its caption late, so the page ends at 99.32 and the fade covers
   the word's last 110 ms.
   - **Request:** start the exit no earlier than the last word's end, and compress it down to
     `MIN_EXIT_MS` when needed, mirroring the existing `LAST_WORD_HOLD_MS` rule:
     `exitStart = max(endMs − EXIT_MS, min(lastWord.endMs, endMs − MIN_EXIT_MS))`.
   - **Effect:** a page then stays fully visible until its last word has been said, whenever ≥ 60 ms
     remain.
