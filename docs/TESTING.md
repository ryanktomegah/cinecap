# Testing

```bash
pnpm typecheck
pnpm test                       # unit tests for every stage (no network, no video needed)
CINECAP_SPEECH_E2E=1 pnpm test  # adds a real whisper.cpp run (needs whisper-cli + a model)
```

## Local fixtures

Tests that use real footage look for clips in `test/fixtures/`. That folder is git-ignored, so
private footage never gets committed, and those tests skip when their clip is missing. Any
talking-head clips will do:

| File | What |
|---|---|
| `talk-portrait-25s.mp4` | one person facing the camera, 9:16, ~25 s, English |
| `talk-landscape-25s.mp4` | a speaker left of centre with empty space on the right, 16:9 |
| `two-people-portrait.mp4` | two or more faces, handheld |
| `voice-fr.mp4` | French speech |

## Visual checks

- `pnpm exec tsx scripts/layout-sheet.ts <dir> --looks`: contact sheets of every look in 9:16 and 16:9.
- `pnpm exec tsx test/render/looks.ts`: frame strips of each animation.
- `pnpm exec tsx src/vision/devtools/debug-run.ts`: face boxes, regions and palette drawn on frames.
- `cinecap <clip> --no-video --preview out/`: a browser player with a live style switcher.
