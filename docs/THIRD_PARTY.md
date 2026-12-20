# Third-party components

cinecap is licensed under Apache-2.0. Everything it ships or runs is under a permissive, OSI-approved
licence, or under the SIL Open Font License for fonts. Nothing proprietary is required. There is no
Remotion, no GSAP and no cloud API, except the optional `--llm` key-word picker, which you configure
yourself.

## Runtime dependencies (npm)

| Package | Use | Licence |
|---|---|---|
| @napi-rs/canvas | text measurement and frame drawing (Skia) | MIT |
| onnxruntime-node | runs the face detector | MIT |
| commander | CLI parsing | MIT |
| esbuild | bundles the browser preview | MIT |

## External tools (installed by the user)

| Tool | Use | Licence |
|---|---|---|
| ffmpeg / ffprobe | decoding, audio extraction, encoding | LGPL-2.1+ (or GPL, depending on the build); called as a separate program, not linked |
| whisper.cpp (`whisper-cli`) | speech-to-text with word timing | MIT |
| Whisper ggml models (downloaded on first use) | speech model weights | MIT (OpenAI Whisper) |

## Bundled assets

| Asset | Path | Licence |
|---|---|---|
| YuNet face detector 2023mar (OpenCV Zoo) | `assets/models/face_detection_yunet_2023mar.onnx` | MIT (licence file alongside) |
| PP-OCRv3 text detector 2023may (OpenCV Zoo export of PaddleOCR) | `assets/models/text_detection_ppocrv3_2023may.onnx` | Apache-2.0 (licence file alongside) |
| MODNet photographic portrait matting (official ONNX export) | `assets/models/modnet_photographic_portrait_matting.onnx` | Apache-2.0 for code and weights since 2022-01-28 (licence file alongside); older third-party conversions are CC BY-NC-SA and are not used. Checksums in `docs/vision.md` |
| NanoDet-Plus-m 416 object detector (OpenCV Zoo) | `assets/models/object_detection_nanodet_2022nov.onnx` | Apache-2.0 (licence file alongside) |
| U²-Net-p saliency | `assets/models/saliency_u2netp.onnx` | Apache-2.0 (licence file alongside) |
| Inter | `assets/fonts/Inter` | SIL OFL 1.1 |
| Instrument Serif | `assets/fonts/InstrumentSerif` | SIL OFL 1.1 |
| Montserrat | `assets/fonts/Montserrat` | SIL OFL 1.1 |
| Poppins | `assets/fonts/Poppins` | SIL OFL 1.1 |
| Anton | `assets/fonts/Anton` | SIL OFL 1.1 |
| Bebas Neue | `assets/fonts/BebasNeue` | SIL OFL 1.1 |
| Besley | `assets/fonts/Besley` | SIL OFL 1.1 |
| Playfair Display | `assets/fonts/PlayfairDisplay` | SIL OFL 1.1 |
| DM Serif Display | `assets/fonts/DMSerifDisplay` | SIL OFL 1.1 |

Each font folder contains its `OFL.txt`.

## Development only

TypeScript (Apache-2.0), tsx (MIT) and Vitest (MIT).

## Clean-room statement

The caption looks were reproduced by observing the public output of commercial tools: documentation
pages, a demo still and a demo reel. Observations are in `docs/reference-calibration.md`. No code,
templates, fonts, images or other files from those products were used, and none are in this
repository.
