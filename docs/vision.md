# Vision stage

Owner: vision team. Code in `src/vision/`, public API in `src/vision/index.ts`.

```ts
probeVideo(path): Promise<VideoInfo>
analyzeScene(path, opts?: AnalyzeOptions): Promise<SceneAnalysis>
chooseRegions(groups, scene, preset, opts?: AutoOptions): Region[]   // index-aligned with groups
computeMattes(path, spans, opts?: MatteOptions): Promise<MatteRef>  // person mattes, cached file
openMattes(ref, opts?: OpenMattesOptions): MatteSource             // sync, interpolated in time, thin props removed
```

`AnalyzeOptions`: `faceEveryMs` (100), `onProgress`, `paletteFrames` (12), `paletteK` (6),
`faceScoreThreshold` (0.6), `sceneThreshold` (0.3), `detectText` (true), `textEveryMs` (500),
`cacheDir`, `noCache`.
`AutoOptions` (placement hysteresis): `moveThreshold` (0.12), `scaleThreshold` (1.35),
`sustainMs` (750), `minSegmentMs` (1000), `otherPresence` (0.1); `safeArea` (unset) applies to
fixed presets too. The pipeline passes `{ safeArea: style.safeArea }` (SOCIAL_SAFE_AREA for 9:16 by
default).

## Pipeline

```
probeVideo ──► one ffmpeg decode: fps=1000/faceEveryMs, scale ≤ 640 px long side, rgb24 pipe
                 ├─ every frame  → YuNet faces
                 ├─ every 2nd    → PP-OCRv3 text detector (burned-in text, 500 ms)
                 └─ 12 frames    → OKLab pixel sample (k-means palette + chroma histogram)
           ──► in parallel: second ffmpeg at 160 px wide: select='gt(scene,0.3)',showinfo → cuts
```

Frames are streamed: one frame (≤ 640×640×3 bytes) is in memory at a time and the async iterator
applies backpressure to ffmpeg. A 118 s 720×1280 clip analyses in 12.7 s with a 194 MB peak RSS
on an M2 Air.

### probeVideo
`ffprobe -show_streams -show_format` JSON. Display size swaps width/height for ±90° rotation from
display-matrix side data (preferred) or the legacy `rotate` tag. ffmpeg auto-rotates when decoding, so
the sampled frames match. fps comes from `avg_frame_rate`, falling back to `r_frame_rate`, then 30.
Cover-art streams are skipped. Duration comes from the container, falling back to the video stream.

### Face detection: YuNet
* Model: `assets/models/face_detection_yunet_2023mar.onnx` (232 589 bytes, sha256
  `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`), downloaded from
  github.com/opencv/opencv_zoo `models/face_detection_yunet/`, licence MIT (Shiqi Yu),
  copied next to it as `face_detection_yunet_2023mar.LICENSE`. Run with onnxruntime-node (CPU, 2 threads).
* The export has a fixed `1×3×640×640` input. Frames are letterboxed: bilinear-scaled so the long
  side is 640, padded bottom/right with 0. Mapping back is a plain division, with no offset.
  Input is **BGR, 0–255, no mean/std**, as in OpenCV's `FaceDetectorYN`.
* Decoding is priors-free, re-implemented from OpenCV `face_detect.cpp`. For stride s ∈ {8,16,32}
  and cell (r,c): score = √(clamp(cls)·clamp(obj)), centre = ((c+b₀)s, (r+b₁)s), size =
  (e^{b₂}s, e^{b₃}s), landmarks = ((c+kₓ)s, (r+k_y)s). The heads already output probabilities
  (measured: cls ∈ [0.40, 0.94], obj ∈ [0, 1]), so no sigmoid is applied.
* Score threshold **0.6**. YuNet's demo uses 0.9 for precision. 0.6 keeps profile, low-light and
  motion-blurred speakers. On the test clips every box I inspected was a real face, including a
  0.63-score background diner checked at full resolution. I did not audit every sample by hand. NMS IoU **0.3**
  (OpenCV default), top-K 50.
* Faces shorter than **3 %** of frame height are dropped: distant background people should not
  steer placement.
* Verified with a planted-score unit test for the decode and a fixture test (face centre and size
  on `talk-portrait-25s`). The debug JPEGs show the boxes on the speakers' faces.

### Burned-in text: PP-OCRv3 DB detector
Talking-head clips often already carry text: a creator's own captions, a title card, a lower
third. New captions must never be drawn over it.
* Model: `assets/models/text_detection_ppocrv3_2023may.onnx` (2.4 MB, sha256
  `03f550c6b406fda8bf54bd8327815f6c7e2edd98cea02348c93d879254366587`), PaddleOCR PP-OCRv3
  detector as exported by opencv_zoo (`models/text_detection_ppocr/`), licence **Apache-2.0**
  (© PaddlePaddle authors), copied next to it as `.LICENSE`. The zoo's `_en_` and `_cn_` files are
  byte-identical (same sha256); the detector is language-agnostic. Env override
  `CINECAP_TEXTDET_MODEL`.
* Runs on the same ≤ 640 px frames as YuNet, every **500 ms** (every second face sample), on
  onnxruntime-node CPU with 2 threads: **≈ 19–22 ms** per 384×640 frame. Adds ≈ 1 s to a cold
  25 s analysis.
* Pre-processing as PaddleOCR / OpenCV `TextDetectionModel_DB`: **BGR**, (v − ImageNet mean) / std,
  padded bottom/right to multiples of 32. Output is a [H, W] text-probability map.
* DB post-processing re-implemented: binarize at **0.3**, 4-connected components, keep components
  whose mean probability is ≥ **0.5**, unclip by d = area × 2.0 / perimeter, axis-aligned boxes.
  Lines shorter than **1.2 %** of frame height are noise. Lines merge into blocks when they are
  within 0.6 line heights vertically and 1 line height horizontally.
* **Tracking into `TextRegion`s.** Blocks are linked over time when they overlap the previous
  box of a track (gaps ≤ 1 s bridged). A track needs **≥ 2 samples** and its centre or top-left
  corner must stay within **0.06** of the frame: overlay text stays put, while scene text (a sign)
  slides with a handheld camera. The region is the union box over the track's lifetime, with
  `fromMs`/`toMs` extended by half a sample interval. `score` is the mean block score.
* `analyzeScene` fills `SceneAnalysis.textRegions` (cache version 5). Debug tools:
  `src/vision/devtools/text-debug.ts` (probability-map overlay, lines and blocks) and the cyan
  boxes in `debug-run.ts`.

### Objects and saliency (`--avoid text,objects,salient`)
Captions keep clear of products and props, not only faces and text.
* **Objects (hard avoid).** NanoDet-Plus-m 416 (`assets/models/object_detection_nanodet_2022nov.onnx`,
  3.8 MB, sha256 `4b82da99…720186`, opencv_zoo, **Apache-2.0**, `.LICENSE` beside it; env
  `CINECAP_NANODET_MODEL`). Pre/post-processing written from opencv_zoo's `nanodet.py`: letterbox
  to 416, BGR (v − mean) / std, 3 strides (8, 16, 32) of class probabilities + 4 × 8-bin box
  distributions (softmax expectation × stride around the cell centre), class-agnostic NMS 0.6.
  Every **1 s** on the face-pass frames, beside the stream (≈ 7–19 ms per frame).
  Kept: props (phone, bottle, cup, laptop, tv/screen, book, clock, vase, …). Dropped: people (the
  face and matte rules own them), room furniture (couch, bed, table, sink, …), vehicles, animals,
  chairs over 1 % of the frame, books when 3+ are in one frame (a shelf). Per shot, same-class
  boxes overlapping across keyframes are one object, kept when seen in ≥ 34 % of the shot's
  keyframes *and* peaking ≥ 0.4 (keyframe threshold 0.3); its region is the union over the shot,
  so a caption never jumps. Placement cuts it out of whichever region the rules pick (PAD 0.02),
  but an object never sends the caption to another candidate: with no usable piece left, the block
  is anchored at the far end from it. (Fully hard, the panel's stage screen pushed 8 captions from
  the dark backdrop onto the light stage floor: worse contrast, a placement jump.) An object over
  15 % of the frame (a wall screen) is treated like a glyph (avoided only when that keeps 75 % of
  the region). `SceneAnalysis.objects`; `Timeline.obstacles` records the
  objects and text regions placement used (diagnostics only).
* **Saliency (soft cost).** U²-Net-p (`assets/models/saliency_u2netp.onnx`, 4.6 MB, sha256
  `309c8469…4ddd8`, **Apache-2.0**; env `CINECAP_U2NET_MODEL`), 320×320 RGB, ImageNet mean/std,
  first output min-max normalised. ≈ 200 ms a run, so it runs on keyframes only: 300 ms after the
  picture changes a lot (a new shot) and every 6 s within a long shot, in the background. People
  (NanoDet person ≥ 0.45) and faces are cut out of the map (the speaker is always the most salient
  thing); the rest is rescaled to its own maximum, or zeroed if that is under 0.1 (nothing else
  stands out). Pooled to a 32-cell grid per shot (`SceneAnalysis.saliency`). Blobs ≥ 0.5 become
  glyph-like soft obstacles: avoided only when the region keeps 75 % of its area, else covered,
  so a busy frame never loses a caption.
* `--avoid` (CLI) / `CaptionJob.avoid` / `AutoOptions.avoid`: `faces,text,objects,salient` (default
  all), `none` = faces only. Faces are always avoided. A detector that is off is not run.
* Evidence, before (35058dc) vs after: clip4 (phone on a stand): the phone is found for the whole
  27 s shot (as "tv", peak 0.53); 0 of 19 captions moved, auto placement already kept them left of
  the speaker. Panel: stage screen found, 0 of 20 moved. Podcast: 44 of 56 regions changed, all
  small trims: the two wide shots' regions now start below the vase on the mantel (y 0.05 → 0.24),
  the close-ups trim around the corner "E" logo. Cost: analyzeScene 8.2 → 9.9 s cold on clip4 (+1.7 s, budget 3 s).
* Limits: COCO has no microphone class, so the podcast's branded mic is not an object (its "E"
  flag is still a glyph via text detection; the corner "E" logo is found as "clock"). Saliency on
  talking-head footage is weak once people are cut out: on the three clips it found almost no
  blobs, so in practice it rarely moves a caption.

### Scene cuts
ffmpeg's `scene` score on a 160 px-wide decode, threshold **0.3**. Whip-pans and flashes trigger
bursts, so a **100 ms minimum shot length** keeps only the first cut of a burst and drops cuts within
100 ms of the start or end. Captions are re-laid at those cuts without restarting word animations.

### Palette and caption colours
* **Palette.** 12 frames spread evenly (skipping the first and last 3 %, which are often fades),
  about 4 000 grid pixels each, converted to **OKLab**. Lloyd k-means with **k = 6**, 25 iterations,
  and k-means++ seeding from a fixed-seed mulberry32 PRNG, so it is deterministic. Swatches are
  sorted by weight.
* **Base colour.** OKLCh L **0.965** (contract: ≥ 0.93), tinted toward the picture's overall cast
  (|mean a,b|) with chroma ≤ **0.012**. It reads as white, but warm footage gets a warm white.
* **Accent colour.**
  1. **Source hue.** The peak of a chroma-weighted hue histogram (24 × 15° bins, smoothed ±1 bin)
     over *chromatic pixels* (C ≥ 0.05, 0.3 ≤ L ≤ 0.97). This is pixel-level on purpose: k-means
     averages small colourful areas (a lit sign, plants, a shirt) into brown swatches.
     On the two-people clip, k-means saw only brown swatches with C < 0.035, while 11.7 % of the
     pixels were chromatic.
  2. **Candidates.** The source hue (analogous) and its complement. Each is scored as
     *achievable chroma at L 0.86 ÷ 0.14* × *(1 − w + w · hue distance from the cast ÷ 180)*.
     w ramps 0 → 1 as the cast goes 0.035 → 0.085. Neutral footage therefore takes the harmonious
     analogous colour (a warm room gives gold). A strongly tinted backdrop takes the complement
     (purple gives gold, as in the reference; a teal grade gives amber). Warm rooms measure a cast
     of about 0.033, which is why the neutral point is 0.035. A first version that started the
     ramp at 0.02 gave the beige test footage a sky-blue accent, which looked pasted on.
  3. **Hue nudges at high L.** Orange and skin hues 20–75° are remapped linearly to amber-gold
     70–86°, because peach reads weak. Chartreuse 100–130° becomes yellow 100°.
  4. **Lightness and chroma.** L **0.86**, chroma up to **0.14**, clipped to 95 % of the sRGB gamut
     edge. L drops to 0.82–0.84 (or rises to 0.90) only when chroma at 0.86 is under 0.10, which
     happens for blues and purples. The renderer is expected to add a soft dark shadow.
  5. **null** when under **3 %** of pixels are chromatic (grey, monochrome or desaturated footage),
     or when neither candidate reaches chroma **0.06** in gamut. A made-up accent on grey footage
     looks pasted on. Key words still stand out by size and weight.
* Honest note: talking-head footage is usually skin- and warm-light-dominated, so the accent
  converges on a warm gold (#fdc76c-ish on all three test clips). That is the classic documentary
  caption colour and harmonises with skin. Unit tests cover the complement branch (purple, teal)
  and the grey → null branch.

### Cache
`~/.cache/cinecap/scenes/<key>.json`, or `$CINECAP_CACHE_DIR`, or `opts.cacheDir`. The key is the
sha256 of `CACHE_VERSION`, the file size, the first and last 4 MB, and every option that changes the
result. `video.path` is rewritten on a hit. Writes are atomic (tmp + rename) and best-effort.
`noCache` skips both read and write; tests always use a temp dir. Bump `CACHE_VERSION` whenever
an algorithm or threshold changes.

## Placement (`chooseRegions`)

**Safe area** (`AutoOptions.safeArea`, from `StyleOptions.safeArea`). When it is set, every
region, fixed preset or auto, lies inside the frame minus its bands: top, right, bottom and left
fractions, each at least 5 % (title safe, so `--safe-area none` still keeps text off the frame
edge) and at most 45 %. The bands are never covered, like faces and burned-in text: every
candidate is built inside the rectangle, and trimming only shrinks it. The pipeline defaults 9:16
video to SOCIAL_SAFE_AREA (top 0.15, right 0.178, bottom 0.35, left 0.111), i.e. x 0.111–0.822,
y 0.15–0.65 (x 120–888, y 288–1248 on 1080×1920: the platforms' union measured for the launch demo). Without a safe area the placement keeps its own margins (below) and nothing changes.
In portrait, when the band under the chin no longer fits above the safe bottom (< 0.14 tall), the
block moves above the head; if neither fits, it takes the bigger tight gap (shrinks).

Measured on the 9:16 podcast crop (`src-916.mp4`, all eight segments of the demo, 20 captions):
* Committed placement: the close-up region was 0.658–0.84. 9 of the 20 captions had ink in the
  bands, up to 33 % of a block's height below 0.78 ("white-collar and SIX years") and past the
  right rail (x 0.88).
* With the safe area: the close-up region is 0.567–0.78 and no caption's ink leaves
  x 0.05–0.86 / y 0.10–0.78 (lowest ink 0.780, rightmost 0.860).
* `talk-portrait-25s` keeps its above-head region (0.279–0.462, under the creator's own caption);
  all 7 captions of the first 12 s stay inside.
* No word goes behind the speaker in the 9:16 podcast crop either way. The block sits on the chest
  (the person covers 100 % of it, so the guard puts words in front). A crown tuck needs an
  above-head region, but the speaker's face box starts at y 0.117–0.161, so the room between the
  10 % top band and the box (less the 0.03 gap) is ≤ 0.03, far under the 0.14 minimum. Beside
  the head there is < 0.4 of the width.

**Glyphs are not text lines.** A detected text box narrower than 1.6 (width / height in pixels)
*and* smaller than 2 % of the frame is a glyph: a logo, a mic flag, a single letter. A glyph is
avoided only when the region keeps ≥ 75 % of its area doing so. Otherwise it is covered, and the
block is anchored at the region's far end from it (vAlign `top` ↔ `bottom`), so short blocks clear
it and only tall ones reach it. Measured
aspects: burned-in caption lines and blocks 2.3–3.1 on the fixtures; the podcast's mic-flag "E"
1.17 (0.8 % of the frame); the two-people false positive (a moving shop sign) 0.62. The mic flag
sat on the speaker's chest at y 0.58–0.64. As a keep-out it pushed every 9:16 caption under it
(0.658), i.e. into the app's bottom band. With the safe area and the flag still a keep-out, the
best region would be a 0.41-wide column left of it (x 0.05–0.46), where big key words shrink. A
tall block of many lines can be narrow too, but it is big, so it stays text. Without a safe area
the rule changes nothing on the 16:9 podcast scenes, `talk-landscape-25s`, `talk-portrait-25s` or
`voice-fr`. On `two-people-portrait` (0–2.75 s) the region widens from 0.43 to the full band over
the moving shop-sign false positive at y 0.83.

**Fixed presets** use safe areas (these are the defaults when no `safeArea` is given):
* **Portrait:** x 0.06–0.88, y 0.08–0.84. This keeps clear of the TikTok/Reels bottom caption and
  buttons (~16 %), the right action rail (~12 %) and the top tabs.
* **Landscape:** 5 % margins.

Bands are 0.24 tall (portrait) or 0.28 (landscape). Side columns are 0.62 or 0.45 wide, and
align/vAlign follow the preset name.

**`auto`** works in three steps.
1. **Shots** run between cuts. Within a shot, per-sample faces are linked into **tracks**
   (IoU > 0.1, or centre distance < 0.6 face heights, gap ≤ 1.5 s). Tracks are ranked by
   Σ area × score, i.e. largest and most persistent. The speaker at each sample is the face of the
   highest-ranked track present.
2. **Hysteresis.** The speaker box is median-smoothed over ±375 ms. A shot is split only when the
   smoothed centre moves more than **0.12**, or the face height changes by more than **×1.35**,
   *and* the change lasts **≥ 750 ms**, with segments of **≥ 1 s**. Single-frame glitches and
   small jitter never move the block.
3. **Per segment.** The speaker box is the **median** of the main track's boxes. The keep-out box
   is their **10–90 % extent**, i.e. where the face actually travels. Other tracks present in
   ≥ 10 % of the segment's samples are obstacles as well. A 25 % gate left 7 of the 76 face
   samples in the handheld two-people clip with a bystander inside the region: tracking fragments
   on whip-pans, so each fragment looks rare.
   * **Portrait:** below the chin, centred on the chest (top = extent bottom + 0.03, ≤ 0.84,
     height ≤ 0.36, w 0.82 = the full safe band, align `center`, vAlign `top` so the text hugs the
     chin). It is sized for the editorial looks: base text up to 0.086 × width, and a 3× key line
     takes about 0.15 of a 9:16 frame. If that is
     < 0.14 tall, go above the head (vAlign `bottom`, ≥ 0.08). Then try lower-middle
     (0.56–0.80), then whichever tight gap is bigger. The caption pipeline tests actual font
     sizes: if a nominal region produces unreadable type, it first compacts the hierarchy. In
     the default portrait layout it may then use a broader chest region below the detected chin,
     preserving the side margins and reserving at least 18% of the bottom. The visual slice is
     marked `placement: "body"`; an explicitly supplied safe area stays strict.
   * **Landscape:** beside the face on the side with more free width (≥ 0.25 wide), calibrated
     against the reference reel (see `reference-calibration.md`).
     * The gap from the face box is clamp(0.4 × face width, 0.04, 0.08). Lines are flush toward
       the face, so text grows away from it: align `left` right of the face, `right` left of it.
     * The region is vertically centred on mouth level (face top + 0.72 h), up to 0.70 tall
       (≥ 0.40), with vAlign `middle`.
     * In the reel, one-liners sit on the mouth line and 3–4 line headline blocks start just above
       the eyes. A mouth-centred region reproduces both, because a tall block grows symmetrically
       up past eye level. The fallbacks are
     the lower third (0.66–0.95), then a top band.
   * **No face:** portrait lower-middle 0.56–0.80, landscape lower third.
   * **Burned-in text** is a keep-out exactly like another face: every `textRegion` (except
     glyphs, above) that overlaps the segment in time is an obstacle for every candidate and for
     the fallbacks.
     If every face-relative candidate collides, the preset bands (bottom, centre, top of the
     safe area) are tried with only faces of others and text as obstacles.
   * Every candidate is trimmed away from all obstacles (2 % padding; the largest remaining piece
     above, below, left or right is kept) and must stay ≥ 0.40 × 0.14 (portrait) or
     0.25 × 0.16 (landscape). If nothing clears every face, placement may overlap the speaker
     but never another face.
   * Consecutive segments whose regions differ by < 0.03 are snapped to the same value.

Each group takes the region of the segment containing its `startMs`. All groups of a segment get
identical regions, so nothing jitters from group to group.

## Person mattes (`computeMattes` / `openMattes`)

For "text behind the speaker" the renderer needs, per frame, how much of each pixel is the person.

### Model choice (licence first)
| candidate | code / weights licence | ONNX for onnxruntime-node | CPU speed (M2 Air, 4 threads) | verdict |
|---|---|---|---|---|
| **MODNet** photographic portrait matting | **Apache-2.0** for code *and* models (relicensed from CC BY-NC-SA on 2022-01-28, upstream commits `954596ab` / `5f673d5a`) | official ONNX export; the Hugging Face `Xenova/modnet` `onnx/model.onnx` at revision `fa2fa54` is byte-identical | 61 ms @ 256×448, **143 ms @ 384×672**, 270–311 ms @ 512×896 | **chosen**: solid torso, clean shoulder/arm edges, real soft alpha on hair |
| MediaPipe selfie segmentation (landscape) | Apache-2.0 (model card) | community ONNX, 0.46 MB | 2–3 ms @ 256 | rejected on quality: holes in the torso, a plate of food leaking into the matte, binary-looking edges |
| PP-HumanSeg v1 (opencv_zoo) | Apache-2.0 | opencv_zoo ONNX | 6–9 ms @ 192 | rejected on quality: blurry, holes; v2 only has a thin-provenance community conversion |
| RobustVideoMatting | **GPL-3.0** (code, weights and the ONNX release assets) | yes | — | rejected: licence |
| BRIA RMBG-1.4 / 2.0 | custom non-commercial / CC BY-NC 4.0 | yes | — | rejected: licence |
| U²-Net human segmentation | Apache-2.0 | yes, 176 MB | — | rejected: size |
| SINet | — | no released weights | — | rejected |

Do **not** use PINTO's model-zoo MODNet copy: it predates the relicence and carries CC BY-NC-SA.

* File: `assets/models/modnet_photographic_portrait_matting.onnx`, **25 888 640 bytes** (within
  the ~30 MB commit budget), sha256
  `07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9`, licence text next to it.
  Env override `CINECAP_MODNET_MODEL`.
* I/O: `input` [N,3,H,W], H/W multiples of 32, RGB (v − 127.5) / 127.5 → `output` [N,1,H,W]
  alpha 0..1.

### Pipeline
```
spans ─► needed samples on the video's frame grid (every stride-th source frame, from t = 0;
         stride = round(video fps / 15): 60 → every 4th, 30/29.97 → 2nd, 25 → 2nd = 12.5 fps,
         24 → 2nd = 12 fps), each span padded by r samples (r = round(0.14 s × sample fps))
      ─► drop samples already in the per-video store ─► join what is missing into runs
   per run ─► one ffmpeg decode (-ss before -i; every source frame on constant-rate video, else
              every stride-th; scale to matte size, rgb24 pipe), r extra samples each side so
              the filter has neighbours
   per sample ─► bilinear resize into MODNet's tensor (short side 288, ×32: 512×288 for 16:9)
              ─► MODNet on a worker thread (the next frame is decoded and prepared meanwhile)
              ─► colour-gated temporal median over ±r samples, at model resolution
              ─► cleanMatte at model resolution: drop specks < 0.4 % of the frame, fill enclosed
                 holes ≤ 0.8 % of the person
              ─► keepSpeaker: only the pieces touching the speaker's face box (+ 2 px rim)
              ─► bilinear alpha up to the matte size (long side ≤ 960)
              ─► refineEdges: colour guided filter near the edge, lowers alpha only
              ─► edge curve smoothstep(0.2, 0.8) + 3×3 box (≈ 1 px feather) ─► Uint8 coverage
              ─► deflate ─► appended to the store
   per frame between two samples (constant-rate video) ─► between(): blend where the samples
              agree; where they flip, the frame's own colours decide ─► appended to the store
   cuts ─► consecutive samples whose guide (blurred picture) differs by > 0.1 mean |Δ| straddle a
           cut; each frame between them takes the shot it looks like, and the first that looks
           like the new shot is the cut (VFR: found by decoding them at 32×18)
```
* **Per-frame store (the cache).** One file per video and settings:
  `~/.cache/cinecap/mattes/<key>.mattes` (or `$CINECAP_MATTE_CACHE_DIR`, `opts.cacheDir`). The key
  hashes the video content key (size + first/last 4 MB), the model (file name and size), the
  sample fps, matte and model sizes, filter options, a hash of the speaker face boxes and
  `MATTE_VERSION` — **not the spans**. Each frame is stored once, keyed by its source frame index
  (samples and the frames between them); a later request computes only the samples it lacks
  (and the frames between) and appends them. So a re-render after a transcript fix that regroups captions (spans
  shift, merge or split) reuses every frame already computed. A `mkdir` lock serialises two
  processes on one store (stale after 30 min). New frames go after the old footer, then a new
  footer is written and the file truncated; a failed or interrupted run truncates back, so the
  store stays valid. `noCache` deletes the store first.
* **Spans.** `at(t)` answers for the requested spans of the `MatteRef` each padded by `pad`
  (r samples, stored in the footer), so a renderer that looks a frame before a word still gets a
  matte, and returns `null` outside them (end exclusive), even when the store holds other frames;
  the renderer then falls back to no depth. `MatteRef.spans` stays the requested (merged) spans.
* **Seeking and sampling.** `sampleSpan` puts `-ss` before `-i` (fast, and frame-accurate in
  current ffmpeg), half a source frame early so the first frame kept is the nearest one, and stamps
  frame k as `fromMs + k / fps`. When the sample rate divides the video's rate it keeps every
  stride-th decoded frame (`select` + `-fps_mode passthrough`, ffmpeg ≥ 5.1). The `fps` filter,
  used before, keeps the *last* source frame of each output slot: at 60 → 15 every sample was one
  source frame late, which put the cut one sample early. The stride path needs a constant-rate
  stream (`r_frame_rate` = `avg_frame_rate`, checked once per file with ffprobe): on VFR phone
  video counting frames drifted up to 0.6 s from the stamps over 10 s (`two-people-portrait`), so
  VFR goes through the time-based `fps` filter. Unit tests build lossless counter
  clips whose brightness encodes the frame number: 30 fps at 15 and 30, and 60 fps at 15, for
  starts on the grid, off it and on a round-up time; and a VFR clip with a 0.5 s timestamp gap.
* **Temporal median, colour-gated.** MODNet looks at one frame at a time, so its edge jitters
  from frame to frame even when nothing moves. Under big white letters that is a visible crawl.
  For each pixel, a neighbour sample joins the median only where the *picture* did not change:
  every 3×3-blurred R, G, B value within **τ = 0.04**. A still edge gets a full temporal median; a
  moving hand keeps its own alpha, so there is no ghost trail. The median of a monotonic run is
  its centre value, so steady motion is followed exactly. The first version gated on luma
  (τ 0.06): a brown hand sweeping over the beige wall keeps nearly the same luma, the gate
  stayed open, and the median pulled the wall's alpha onto the hand, so the letters showed
  through it for two frames. Colour fixed most of it. The rest was the leading edge of a
  *motion-blurred* hand, whose colour changes only a little: a neighbour that would flip the
  pixel (|Δα| > 0.5) must now match within τ / 2. Static-edge crawl changes colour far less, so
  it is still voted down. No guided filter: it pulls texture into the matte, which crawls too.
  The median and clean-up now run at model resolution (512×288) and the result is upscaled,
  which costs 4–6× less than at 960×540 and moved the word-box agreement slightly *up*.
* **Bottom edge.** For hole filling, a background gap touching only the bottom of the frame is
  still "enclosed": a torso always runs off the bottom, and gaps between it and an arm there are
  usually model holes.
* **File.** `"CCMATTE1"`, deflate-raw frames, footer JSON `{version, width, height, fps, spans: [],
  pad, cuts, frames: [[tMs, offset, length]…]}`, u32 LE JSON length, `"CCMATEND"`. `openMattes`
  reads the footer, then serves `at(t)` synchronously with `readSync` + `inflateRawSync` and a
  4-frame LRU (samples are cached after thin-prop removal, below): ≈ 1.9 ms per call at 960×540,
  and a fresh array each call (callers may mutate it). Version-5 and older files are replaced.
* **Speaker only (`keepSpeaker`).** MODNet keeps everything person-like or attached: in the
  podcast's wide two-shot the interviewer *and her armchair and microphone* were one piece of
  matte, and the only word the depth guard kept in front in the whole clip ("modest", 61.4–62.1 s)
  was guarding furniture; a second microphone cut "properly." at 25.56 s. Each sample now keeps
  only the 4-connected pieces (alpha ≥ 0.5) that overlap the speaker's face box, plus a 2 px rim
  for the soft edge. The face box is the one placement uses: `computeSegments(scene)`'s speaker
  extent for the shot (`analyzeScene` is cached, so this costs nothing when the pipeline has run
  it; `opts.scene` passes one in, `false` turns this off). No face in the shot, or no piece
  touching it: the matte is kept whole. Not removed: anything *touching* the speaker (his own
  armchair where his body meets it, a mic in his hand, which is defect A's shock mount), and his
  own hand when MODNet separates it from the arm (rare: a 1–2 px gap is bridged by the rim only).
* **Edge refinement (`refineEdges`).** At 960 px MODNet's ramp sits outward: the picture's own edges
  fall at alpha ≈ 0.58–0.73 (gradient-weighted median on panel, podcast and both fixtures), so
  around sleeves and fingertips a few pixels of shelf count as person (defect F). A colour guided
  filter (He et al. 2010; coefficients fitted at 1/3 resolution and upsampled, He & Sun 2015's
  fast variant) snaps the ramp to the colour edge near the boundary. It only lowers alpha, and is
  weighted by the window's colour contrast, so hair and skin against a similar background keep
  MODNet's edge; curly hair (panel) and grey hair (podcast) are visibly unchanged. A first attempt,
  a two-colour line model (local mean person vs background colour), cut notches into fingers
  against the wooden shelves and was dropped. ≈ 14 ms per sample.
* **Frames between samples (`between`).** With 15 fps samples, a render frame between two
  samples used to be served by `at()`'s "cover" rule: the union of both samples' person where
  they disagree. On a moving hand that is a halo of up to a sample's motion (the red-book fringe
  over the fingers at 87.64 s, the demo's freeze frame, is exactly that). On constant-rate video
  every source frame is now decoded (decode is cheap: 600 frames of 1080p60 in 0.67 s against
  0.48 s for 150) and the frames between two samples get their own matte, without MODNet: where
  the samples agree, their blend; where they flip, each pixel is compared with the same pixel in
  the two samples' pictures, and takes the coverage of the sample it looks like (smoothed over
  5×5, then a slightly person-leaning edge curve, 0.1–0.7). A pixel whose picture gives no
  evidence (both samples look alike there) is covered, as before. Across a cut, each frame takes
  the matte of the shot it looks like. ≈ 4 ms per frame + deflate (level 1, 0.3 ms). Stored like
  samples, so `at()` on any render frame is one inflate + thin removal.
* **Quality round numbers (MATTE_VERSION 10, cold CLI runs back to back, same machine; load 4–10).**
  Share of a word's box the person covers at worst, for the words the defects named: podcast
  "properly." 25.08 s 6.2 % → 0 %, "modest" 61.42 s 14.2 % → 0 %, "salary" 1.8 % → 0 %,
  "support." 3.1 % → 0 %; every other behind-word within ±0.2 %, panel unchanged (one speaker per
  shot there). **Cost: this round is slower, not free.** Matte compute for 5–6 s of span, one
  process, stages back to back (load-insensitive): panel 8.3 s → 9.4 s (+13 %), podcast 8.4 →
  9.2 s (+10 %); speaker-only ≈ 0, refine +0.3–0.6 s, in-betweens +0.3–0.7 s. (Paired cold CLI
  runs were too load-dependent to quote: load 4–10.) `at()` mean over every render frame:
  podcast 1.10 → 1.35 ms, panel 1.11 → 1.82 ms, because every frame is now its own inflate +
  thin removal instead of a lerp of two cached samples. The store grows ×2.5 (25 → 64 MB for
  both clips). Off switches: `refine: false`, `tween: false`. In-between frames carry ≈ 4 % more
  soft-edge pixels than samples (podcast 86–87 s); not yet checked by eye for a 12.5 Hz pulse.
* **Between samples (`at(t)` at a render frame that is not a stored frame: VFR video, or a
  pair whose neighbour sample lies outside the request).** Per pixel: where the two
  samples roughly agree it lerps (edge drift); where they disagree by more than 96 / 255 (a hand
  moved through the pixel) it takes the larger, i.e. the person. A plain lerp there draws the
  letters at half opacity *over* the moving hand, the artefact the old docs warned about for
  15 fps. The price: letters are also cut away where the hand was or will be, for less than one
  sample (numbers under Speed). Showing letters through a person reads as a bug; a word that
  the moving hand seems to clip a frame early reads as motion, so the error is put on that side. Across a cut it never blends: frames before the cut's source frame take the last
  sample of the old shot, frames from it on the first of the new one.
* `MatteOptions`: `fps` (15; whole stride of the video's rate), `modelShortSide` (288), `maxSide`
  (960), `mergeGapMs` (1000), `temporalRadius` (round(0.14 s × fps)), `temporalTau` (0.04),
  `cacheDir`, `noCache`, `modelPath`, `onProgress`, `scene` (faces for speaker only; default
  `analyzeScene`), `refine` (true), `tween` (true); `temporal`, `clean` and `infer` (an injected
  model) are for proofs and tests only.

### Speed (task: the matte was 83 % of a run)

Benchmark: `panel` (1080p60, 27 s, third-party, not in git), the pipeline's depth spans (17–18
captions, 28.2–29.1 s merged into one 25.7 s span). M2 Air 8 GB, other teams' encodes running
alongside (load 4–12), so single runs vary ±20 %; heavy runs went through `scripts/heavy.sh`.

| lever | measured | kept? |
|---|---|---|
| CoreML execution provider | MODNet splits into 19 partitions, 176 / 236 nodes on CoreML (dynamic Slice / InstanceNorm / Resize from IBNorm fall back to CPU); 249–458 ms per frame against 426 CPU on the same loaded machine; `freeDimensionOverrides` did not merge partitions | no: no reliable gain, and a static model per aspect ratio would be needed |
| batch inference (4) | 150 ms per frame against 133 at batch 1 | no |
| intra-op threads 8 | 155 ms against 133 at 4 | no (4) |
| inference resolution | short side 384 → 133 ms, 320 → 105, 288 → 83, 256 → 65 per frame | 288 (256 moves the edge more, below) |
| sample rate | 30 fps → 15 fps: half the frames (393 instead of ≈ 780 on panel) | yes, with "cover" between samples |
| worker thread | `session.run` blocks the JS thread for the whole inference; on a worker, decode + resize + filter overlap it: 42.2 → 39.8 s cold | yes |
| median + clean-up at model resolution | 76 → 49 ms per frame of post-processing; word-box agreement unchanged or better | yes |
| per-frame store | re-render after a regrouping `--fix`: depth step 1.6 s (`Anthropa=Anthropic`, and a 4-word fix adding a caption); unchanged re-render ≈ 1 s | yes |
| tuck-only spans (pipeline) | depth spans are whole groups (28.2 s on panel); the words actually marked `behind` last 5.88 s. Padding each by 0.2 s would need ≈ 4× fewer samples | for the integrator: `src/pipeline.ts` builds the spans |

End to end with the CLI (cold, same machine and day; podcast "before" = the previous commit's
`computeMattes` on the same spans, under the lock; a same-day panel "before" took 333 s but ran
at load ≈ 12, so it is not used):

| clip | matte step before | after | re-render after a fix |
|---|---|---|---|
| panel (60 fps → 15 fps samples) | 187 s (the coordinator's run, load ≈ 5) | 38–39 s (load ≈ 5–9): **4.8×** | 1.6 s |
| podcast `src-169`, first 40 s (25 fps → 12.5 fps samples) | 227 s | 46 s | — |

**Quality (panel, against the old 30 fps / 384 file, per shot, ±150 ms around cuts excluded).**
Agreement is measured inside the boxes of the words the layout put behind the person (matte
thresholded at 128) and as whole-silhouette 1 − IoU:

| variant | close-up 0–8.6 s: word boxes max / 1 − IoU | close-up 16.9–27 s: word boxes p99 / max / 1 − IoU |
|---|---|---|
| 30 fps / 288 | 0.10 % / 2.50 % | — / 0.37 % / 3.36 % |
| 30 fps / 256 | 0.20 % / 3.75 % | — / 0.66 % / 4.34 % |
| 15 fps / 384 | — | 4.00 % / 5.21 % / 1.33 % |
| **15 fps / 288, shipped** | 0.16 % / 2.71 % | 3.17 % / 3.53 % / 3.86 % |
| 15 fps / 256 | — | 4.34 % / 5.50 % / 5.14 % |

* The worst word box ("months", 17.8–17.9 s, curly hair): at 384 the 15 fps contour sits on the
  30 fps one within 1–2 px; at 288 up to ≈ 4 px outward on the right of the head. An edge
  shift, not popping: pixels flipping from one frame pair to the next inside word boxes are
  0.09 % at 15 fps against 0.16 % for the 30 fps reference (the median over ±2 samples now spans
  ±0.13 s, as before).
* The wide shot (8.6–16.9 s, people small) has no tucked words; MODNet is noise there at any
  setting.
* **Fast hands** (the worst case: in-between render frames only, against mattes computed at the
  video's own rate; pixels off by more than 96 / 255, of 518 400):

  | clip | between samples | letters over the person: mean / p95 / max | letters cut away: mean / p95 / max |
  |---|---|---|---|
  | `talk-portrait-25s` 20–24 s, hand + shirt sweep | lerp | 5 370 / 31 300 / 35 600 | 4 840 / 15 600 / 29 900 |
  | | **cover** | 1 420 / 7 500 / 23 700 | 6 670 / 18 100 / 35 200 |
  | podcast 21.7–24.3 s, wide two-shot, 12.5 fps | lerp | 4 590 / 15 900 / 23 000 | 1 240 / 4 300 / 5 800 |
  | | **cover** | 2 240 / 7 700 / 9 600 | 3 810 / 12 500 / 17 000 |

  Composites with a word across the hand: at the lerp's worst frames it shows a ghost "e" over
  the shirt, cover does not (like the reference). At cover's worst frame (21.9 s) the arm hides
  the "e" one frame early, where the reference already shows it again. On the podcast the
  composites are indistinguishable from 25 fps. Inserting the in-between frame where a sample
  pair changes a lot would remove both errors; on these clips 30–65 % of pairs would qualify,
  i.e. +30–65 % cost. Not done.
* Rendered frames at tucked words (panel: "terms", "months", "squeeze", "tend."; podcast:
  "professions", "books", "humans", "employment") are visually identical before and after.
* Cuts: the store found panel's two cuts at 8 617 and 16 933 ms, the scene analysis' own frames;
  the podcast's at 21 520, 33 600, 59 520 and 69 680 ms.
* The stability table below was measured at 30 fps samples (v4) and has not been re-run at the
  new defaults.

### Stability evidence (v4: 30 fps samples, short side 384; M2 Air 8 GB)
`src/vision/devtools/matte-proof.ts` computes raw MODNet (no temporal filter, no clean-up) and
the shipped matte over a span, at the same stamps as the video frames, then measures:
* **edge jitter**: frame-to-frame movement of the α = 0.5 crossing on 5 rows and 5 columns of a
  crop, in matte pixels (540×960). This includes real motion.
* **crawl**: mean |Δα| (0–255) on edge pixels whose picture did *not* change (|ΔY| < 1.5 %).
* **lag vs raw**: mean |shipped − raw| on edge pixels whose picture *did* change (|ΔY| ≥ 5 %).
  A filter that freezes the matte would win on crawl and lose here, so both are reported.

| crop (30 fps; two-people 27.3) | edge jitter mean / p95, raw → shipped | crawl raw → shipped | lag vs raw |
|---|---|---|---|
| portrait, head edge against the wall, 9–13 s | 1.26 / 2.32 → 1.21 / 2.36 px | 16.8 → 13.4 | 2.5 |
| portrait, hand + earphone cable over the wall, 9–13 s | 3.28 / 7.93 → 2.84 / 7.20 px | 40.5 → 35.6 | 11.0 |
| portrait, hand sweeping in over the vent, 20–24 s | 6.89 / 24.2 → 6.75 / 24.2 px | 61.0 → 46.9 | 12.4 |
| two-people, neck/shoulder against brick (handheld), 15.5–19 s | 6.03 / 24.9 → 5.50 / 20.8 px | 53.6 → 48.1 | 8.3 |

Honest reading:
* At 540×960 and 30 fps, MODNet's head edge is already steady: 1.2 px mean frame to frame,
  head motion included. The filter cuts static crawl by 10–23 %, not to zero. Under the big
  white letters the strips show no visible crawl on the head; the residual is on the hand and
  cable.
* The filter's main job is to be harmless. The luma-gated first version scored better on crawl
  but put letters over a moving hand (`luma-gate-ghost.strip.jpg`). The shipped colour gate plus
  flip guard tracks raw MODNet on moving pixels (lag 2.5–12 on a 0–255 scale).
* Handheld (two-people) gains least, as expected.
* Strips at a 15 fps cadence with the word "death." composited *behind* the person, and full-frame
  composites, are in the vision proof folder:
  `portrait-head`, `portrait-hand` (third row: the 15 fps option lerped at the in-between frame,
  showing translucent letters over the moving hand), `portrait-hand-enters`,
  `two-people-shoulder`, `portrait-still.jpg`, `two-people-still.jpg`. Footage stays out of git.
* No holes in the torso on either clip (`cleanMatte` fills enclosed gaps ≤ 0.8 % of the person).
  MODNet does include objects held at the table (the pizza on `two-people-portrait`) and misses
  white shirt on white cabinet (see Known limitations).

**Speed (v4, 30 fps / 384, superseded; see Speed above).** MODNet at 384×672 was 143 ms per
frame, the whole pipeline ≈ 8 s per second of span. Peak RSS is ≈ 500 MB. Files are ≈ 200 kB per
second of span at 960×540 / 15 fps. `at()` takes ≈ 1.9 ms with the default thin-prop removal.

### Thin props: removed at read time (`openMattes(ref, { thin, minIsland, stub })`)
MODNet keeps whatever touches the person. On a 16:9 podcast interview (1280×720, third-party,
not in the repo) that is the microphone boom arm (10–14 px thick at 720p, diagonal across the
left of the frame), its clamp and part of the stand: a word tucked behind the speaker came out
sliced by a thin bar, which reads as a glitch. `openMattes` now cleans every sample before
serving it, so layout and render both see the same matte, cached files stay valid and nothing in
the compute cache changes (`MATTE_VERSION` is still 4).
* **Opening.** Mask = coverage ≥ 64 (a thick but faint region, such as MODNet's grey arm at
  81 s, counts), built at half resolution (a half-pixel is set if any of its 2 × 2 pixels is) and
  packed 32 per `Uint32`. It is eroded then dilated with a square of radius round(r / 2)
  half-pixels, r = round(`thin` × short side). The frame edges are neutral: a body running off
  the frame is not eaten from that edge. Horizontal passes shift whole rows of words (window
  doubling, O(log r)); vertical passes are van Herk / Gil-Werman on word rows (3 operations per
  word whatever r). Everything narrower than ≈ 2r + 2 px goes (a diagonal bar up to ≈ 1.4 × that).
* **Floating pieces** (`minIsland`, default 0.03 of the frame). Once the boom is gone, its clamp
  is left floating. Pieces are labelled on a grid of 4 × 4 half-pixel cells (8-connected), before
  and after the opening. A piece goes only if all of these hold: it belonged to the speaker's
  piece before the opening (it hung on it by something thin), it is more than 8 % of the short
  side away from the speaker, it does not reach the frame edge, and it is smaller than
  `minIsland` × frame and than a quarter of the speaker. A second person or a bystander was never
  attached; a hand cut off at a thin wrist is near; a sleeve MODNet half-missed runs off the frame:
  all of those stay. The attached, near, edge and `minIsland` conditions each have a unit test
  that fails when that condition is taken out.
  The decision is per sample, so a piece near a threshold could pop between samples. Over all
  2 593 samples of the podcast, only one pair of neighbouring samples flips more than 0.1 % of the
  frame for a pixel present in both (5.40 s, ≈ 570 px near the chair, bottom right). The three
  other big changes are scene cuts. On the 13 fixture mattes the rule never fires.
* **Boom stubs** (`stub`, default 2; 0 = off). A boom widens over its last 30–60 px before the
  shock mount. That stretch is thicker than the opening's square, so it stayed as a square-ended
  spur on the mic. A word laid over the junction got a bite: the boom went behind the word on one
  side of it and in front on the other (16:9 demo, 6 words, cover 1.3–10.9 % of their ink). A
  second opening `stub` × wider (r2 = 2 × round(r / 2) half-pixels: under ≈ 42 px at 960×540)
  would take the spur. Run everywhere, though, it would also take fingers, a nose or a chin in
  profile, and a palm in a wide shot. So it removes only what it can reach geodesically from the
  end of a boom: pixels the r2 opening removes, 8-connected through such pixels, at most 12 % of
  the short side from a seed. Seeds are those pixels within 3 half-pixels of a "boom": a piece of
  what the first opening removed, eroded by one half-pixel (1–2 px fringes along hair or a soft
  edge never count), labelled per pixel. It must be ≥ 25 % of the short side long and come within
  5 % of it from a frame edge: a boom enters from outside the frame, and MODNet often fades it over
  its last ≈ 15 px. Two rules came from failures on the podcast:
  * a grid-level labelling chained a stand pole to the fingers of a raised hand (24.8 s, wide
    shot), so the palm went;
  * without the edge rule, a forearm the first opening had removed (motion blur, 25.37 s) seeded
    its hand for one sample.

  Results, word boxes on the 16:9 demo (thin → thin + stub): looming 4.9 → 1.3 %, FOUR 3.5 → 0.1,
  SIX 5.0 → 1.2, BLUE-COLLAR 3.0 → 0, calls 7.6 → 2.7, answer 2.5 → 0. What is left is the mount
  fork and the mic body: thicker than 42 px and fused to the mic, so they stay in front, like the
  mic head. On the podcast's 2 593 samples, the stub step removes a mean 0.53 % of the person
  (worst 1.03 %, always the spur). The only neighbouring-sample changes > 0.1 % of the frame are 3
  scene cuts and one sample at 55.82 s: there the stored matte has a sliver of boom at the
  top-left frame edge, which the first opening keeps (edges are neutral) and the stub step
  removes, so the stored matte's own one-sample blip goes. On the 13 fixture mattes it never fires.
  Each rule (edge, length, depth, default on) has a unit test that fails without it. Cost,
  interleaved A/B on the same 16:9 samples: `at()` mean 1.6 ms, p95 1.75 ms with the stub step;
  1.15–1.3 ms without it.
  On the 9:16 demo crop it never fires. The speaker is ≈ 1.8× larger at matte resolution, so the
  boom is ≈ 25–30 px across, and the first opening already keeps all of it. There, the whole boom
  stays in front of words: consistent, not a bite. `thin` is a share of the matte's short side,
  not of the subject.
* **Exact edges.** Every pixel under the result, grown by one half-pixel (2 px), keeps its stored
  value: thick shapes, their soft rim and the 3 × 3 feather come back exactly, and everything
  else becomes 0. Unit tests check the packed code against a pixel-by-pixel reference (aligned and
  unaligned widths, r = 2…22, an unaligned view, reused buffers).
* **Consumers.** `pipeline.ts` (layout) and `render/encode.ts` / `render/preview.ts` (through
  `openTimelineMattes`) all call `openMattes(ref)` with the defaults, so layout and render see the
  same cleaned matte.
* **Default `thin` 0.018**: r = 10 at 960×540, so bars under ≈ 22 px across go and arms (≈ 45 px at
  this size) stay. Tuned on the podcast at 41.8, 48.5, 57, 81 and 108.9 s:

  | thin | r at 540 | what was left of the boom and stand |
  |---|---|---|
  | 0.012 | 6 | only the middle of the boom went; upper boom, clamp and the stub near the mic stayed |
  | 0.018 | 10 | the whole boom; the clamp and a piece of the pole stayed as a floating piece → island rule |
  | 0.024 | 13 | the whole boom; a smaller clamp still floating; more fine detail cut from the silhouette for no gain |

  With the island rule, 0.018 removes the boom, clamp and pole at all five times: 9 458–11 738 px
  out of 164 000–182 000 person pixels (5.6–6.6 %), all of it prop. Head, shoulders, both arms and
  the hands are kept.
* **What stays.** The big mic body sits over the chest and merges into the torso in MODNet's
  matte, so it is part of the speaker's piece and stays (text behind a mic head is acceptable). The
  last ≈ 15 px of the boom, where it meets the shock mount next to the shoulder, is thick enough to
  stay as a small notch on the silhouette.
* **Stability.** 12 frames, every 2nd video frame from 48.0 s: on the head and shoulder edge the
  mean frame-to-frame |Δα| is 2.96 (stored) vs 2.98 (thin removed); the strips look the same. On
  the boom area it goes from 0.26 to 0, because nothing is left there to flicker.
* **Other clips.** On the 13 cached portrait and two-people mattes (540×960) the default removes
  0.10–0.41 % of person pixels on average and 0.7–2.8 % in the worst frame. The worst frames are
  thin streaks inside the white shirt that MODNet half-misses against the white cabinet (bottom
  left); the head and shoulder outline is untouched.
* **Speed** (960×540, sequential `at()` at the video rate over 10 s, M2 Air): 1.93 ms average,
  3.9 ms worst, against 0.99 / 2.1 ms with `thin: 0`. `openThin` alone is ≈ 0.7 ms. The first
  full-resolution version (bytes, van Herk in both directions) cost 7.9 ms.
* Proof tool: `src/vision/devtools/matte-thin-proof.ts <outDir> <timeline.json|ref.json> <clip>
  <t1,t2,…> [thin|default] [word] [x,y]`, with `STRIP="t0,x,y,w,h"` for a stability strip. It
  writes per-time 3 × 2 sheets (removed coverage in red, matte before and after, word behind the
  person before and after) and `thin-timing.json`. Outputs stay in the scratchpad (third-party
  footage).

## Results on the test clips (cold, M2 Air 8 GB)

| clip | analyse | faces | cuts | placement | base / accent |
|---|---|---|---|---|---|
| talk-portrait-25s (720×1280) | 4.4 s | 101/101 samples, score ≈ 0.94 | none | above head, whole clip, y 0.28–0.46: under the burned-in caption, over the head (chin at 0.77 leaves only 0.04 below) | #faf2ec / #fdc76c |
| talk-landscape-25s (1280×720) | 4.0 s | 100/100 | none | right of face in the empty blur, mouth level | #faf2eb / #fdc76a |
| two-people-portrait (1088×1936, handheld) | 3.9 s | 76/80 samples, both people + background | 10 844 | 7 segments (4 distinct placements in the first 10 s); below chin or above head as the camera swings, regions narrowed to 0.49–0.65 wide to clear bystanders | #f9f1ef / #fdc76b |

Analyse times include text detection (round 3); before it they were 1.8–3.6 s.

**Burned-in text (`textRegions`):**
* `talk-portrait-25s`: the creator's own 4-line caption, **x 0.08–0.90, y 0.11–0.26, 250–25 250 ms,
  score 0.99** (the text changes every few seconds; the region is the union). The `auto` region
  moved from 0.36–0.46 tucked under it to a full above-head band at **0.28–0.46**, clear of it.
  Two short vent-slat false positives at y≈0.78–0.83, right edge (1 750–4 250 and 9 250–15 750 ms).
* `talk-landscape-25s`: the inner picture's own caption at y 0–0.15 (the clip is a pasted
  rectangle over a blurred copy) plus two small detections at the bottom centre. Placement is
  unchanged (right of the face).
* `two-people-portrait`: one small region at y 0.83 for the first 750 ms. The lit shop sign moves
  with the handheld camera and is not reported, by design.
* Debug images: `text-portrait.jpg` / `text-two.jpg` (probability map, lines, blocks) and the cyan
  boxes in `<clip>.debug.jpg`.

**Face-overlap audit** over every face sample, not just the debug thumbnails:
* Non-speaker face inside the region: **0 / 101**, **0 / 100**, **0 / 76**.
* Speaker box touching the region: **0**, **0**, **3 / 76**. All three are mid-whip-pan, where the
  10–90 % keep-out does not cover the extreme positions.

A cache hit takes ≤ 20 ms. `chooseRegions` takes ≈ 1–2 ms per clip.
Reproduce with `pnpm exec tsx src/vision/devtools/debug-run.ts <outDir> <clips…>`, which writes
the scene JSON, region plan JSON, debug JPEG and timings.

## Known limitations
* Text detection is axis-aligned and sampled every 500 ms. Text that appears for less than ~1 s
  (one sample) is ignored on purpose (it is usually a false positive). A heating vent's slats on
  `talk-portrait-25s` are detected intermittently as text at y≈0.78–0.83; this only removes a
  little space in a corner that captions do not use.
* Scene text that moves (a sign in a handheld shot) is dropped by the drift filter, so captions
  may cover it. That is intended: only overlay text is protected.
* A single-glyph overlay (a big "1" or a small square logo, under 2 % of the frame) is treated
  like a mic flag: captions avoid it only when that costs them less than a quarter of their
  region.
* **Mattes: white on white.** On `talk-portrait-25s` the speaker's white shirt against the white
  kitchen cabinets (bottom left) is partly missed by MODNet: the matte stops at x ≈ 0.31 while the
  shirt reaches the frame edge. Text placed behind the person there would draw over the shirt.
  The `auto` regions on this clip sit above the head, so it does not matter for it.
* **Mattes: thin removal is shape-only.** Anything attached to the speaker and narrower than
  ≈ 2 % of the short side goes: fingers, loose hair, a thin wrist seen edge-on. Text then draws
  over them, which reads as normal. A thick prop attached to the body (the mic head over the
  chest) stays part of the person. A thin prop that ends in a thick part near the speaker (closer
  than 8 % of the short side) keeps that part. The boom-stub step goes up to ≈ 42 px across at
  960×540, never past that: a mount thicker than that stays. A hand gripping a long pole or cable
  that enters from the frame edge could lose its fingers up to 12 % of the short side from the
  pole; no test footage has one. The step also needs the boom to reach within 5 % of the edge,
  so a free-standing stand whose base is in the frame keeps its stub.
* **Mattes: handheld footage.** A colour-gated median only smooths pixels whose picture did not
  change. When the whole camera moves, almost no pixel qualifies, so the filter does little
  there; it would need motion compensation (optical flow), which is not implemented.
* **Mattes: cost.** ≈ 0.1 s per new sample on an M2 Air (MODNet at 512×288 ≈ 83 ms on a worker
  thread, overlapped with decode and post-processing), i.e. ≈ 1.5 s per second of span at
  15 fps, and nothing for samples already in the store. The pipeline requests whole caption
  groups; requesting only the words that go behind would cut a cold run about 4× (see Speed).
* VFR phone video: `fps` comes from `avg_frame_rate` (27.3 for `two-people-portrait`, whose
  `r_frame_rate` says 16.67), so samples sit on an average grid, not on every real frame, and
  sampling goes through ffmpeg's time-based `fps` filter, which can pick a frame one source frame
  late (the stride path, exact, is for constant-rate streams only).
* Speaker = the largest and most persistent face, with no lip-activity detection. In a
  two-person dialogue the bigger face wins.
* Handheld footage with whip-pans re-places every 2–3 s. This is bounded by the 1 s and 750 ms
  hysteresis.
* `tMs` assumes the stream starts at pts 0, so the fps filter's first frame is t = 0. Streams with
  a large start offset are shifted by that offset.
* The accent ignores where captions will sit, so it is one global colour, not per-region contrast.
  Layout and render should keep the shadow.

## Licences
| item | licence | source |
|---|---|---|
| YuNet `face_detection_yunet_2023mar.onnx` | MIT (© 2020 Shiqi Yu) | opencv/opencv_zoo |
| PP-OCRv3 detector `text_detection_ppocrv3_2023may.onnx` | Apache-2.0 (© PaddlePaddle authors) | opencv/opencv_zoo `models/text_detection_ppocr` (PaddleOCR export) |
| MODNet `modnet_photographic_portrait_matting.onnx` | Apache-2.0 for code and weights since 2022-01-28 (MODNet authors, Ke et al.) | github.com/ZHKKKe/MODNet; bytes from huggingface.co/Xenova/modnet @ `fa2fa54` (identical to the official export) |
| NanoDet-Plus-m 416 `object_detection_nanodet_2022nov.onnx` | Apache-2.0 | opencv/opencv_zoo `models/object_detection_nanodet` |
| U²-Net-p `saliency_u2netp.onnx` | Apache-2.0 (© Xuebin Qin) | xuebinqin/U-2-Net |
| onnxruntime-node | MIT | npm |
| @napi-rs/canvas (debug JPEGs only) | MIT | npm |
| OKLab matrices | public domain / MIT (Björn Ottosson) | bottosson.github.io/posts/oklab |
| ffmpeg/ffprobe | external binaries on PATH (not bundled) | ffmpeg.org |

Rejected on licence (round 3): RobustVideoMatting (GPL-3.0), BRIA RMBG-1.4 (non-commercial
licence) and RMBG-2.0 (CC BY-NC 4.0), PINTO's MODNet conversion (CC BY-NC-SA, pre-relicence).
