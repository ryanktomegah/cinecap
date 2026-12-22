"""Measure context and propose cue points. Timing is a heuristic, not a film-derived label."""

import json
import subprocess as sp

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from listen import session, unit
from paired import frames, visual

# Soft cross-modal anchors, not fixed opening/closing sequences.
ANCHORS = [
    (
        "a quiet personal interview or heartfelt conversation",
        "delicate warm intimate piano melody",
        "soft rustle of paper",
    ),
    (
        "a dramatic dark suspenseful scene at night",
        "ominous tense low strings drone",
        "low muffled bass impact",
    ),
    (
        "a fast action scene or competitive sport",
        "driving fast percussion, energetic rhythmic music",
        "a heavy punch impact",
    ),
    (
        "a screen recording of an app or digital technology",
        "minimal electronic synth pulse",
        "a small clean digital click",
    ),
    ("a playful colorful cartoon or comedy", "playful cheerful plucked strings", "a playful soft pop"),
    (
        "an outdoor landscape, nature, wildlife or travel",
        "airy expansive peaceful instrumental music",
        "a gentle airy swish",
    ),
    (
        "a studio product advertisement or a machine",
        "confident rhythmic electronic music",
        "a crisp mechanical switch closing",
    ),
    ("a live performance or a celebration", "bright upbeat joyful music", "a bright shimmering chime"),
]


def encode_text(model, tokenizer, text):
    tokens = tokenizer.encode(text).ids
    ids = np.array([tokens[:76] + tokens[-1:] if len(tokens) > 77 else tokens], np.int64)
    return unit(model.run(None, {"input_ids": ids})[0][0])


def anchors(root, brief):
    cache = root / "anchors.npz"
    labels = json.dumps(ANCHORS)
    if cache.exists():
        with np.load(cache) as saved:
            if str(saved["labels"]) == labels and not brief:
                return saved["visual"], saved["music"], saved["fx"], None
    v, a = session("clip_text", root), session("text", root)
    vt, at = (
        Tokenizer.from_file(str(root / "models" / file))
        for file in ("clip_tokenizer.json", "tokenizer.json")
    )
    visual_text = np.stack([encode_text(v, vt, s) for s, _, _ in ANCHORS])
    music, fx = [np.stack([encode_text(a, at, row[i]) for row in ANCHORS]) for i in [1, 2]]
    np.savez(cache, labels=labels, visual=visual_text, music=music, fx=fx)
    return visual_text, music, fx, encode_text(a, at, brief) if brief else None


def probe(source):
    streams = json.loads(
        sp.check_output(
            ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(source)]
        )
    )
    video = next(s for s in streams["streams"] if s["codec_type"] == "video")
    duration = float(video.get("duration") or streams["format"]["duration"])
    if not 1 <= duration <= 120:
        raise ValueError("This short-form scorer supports 1 to 120 seconds")
    return duration, any(s["codec_type"] == "audio" for s in streams["streams"])


def sound(root, source, duration, has_audio):
    n = int(np.ceil(duration * 10))
    if not has_audio:
        return np.zeros(n), np.zeros(n), np.zeros(n), np.array([])
    pcm = np.frombuffer(
        sp.check_output(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                str(source),
                "-t",
                str(duration),
                "-map",
                "0:a:0",
                "-ar",
                "16000",
                "-ac",
                "1",
                "-f",
                "f32le",
                "-",
            ]
        ),
        "<f4",
    )[: n * 1600]
    pcm = np.pad(pcm, (0, n * 1600 - len(pcm)))
    rms = np.sqrt(np.mean(pcm.reshape(n, 1600) ** 2, 1))
    model = ort.InferenceSession(str(root / "models/yamnet.onnx"), providers=["CPUExecutionProvider"])
    labels = model.run(["output_0"], {"waveform": pcm})[0]

    def curve(index):
        return np.interp(
            np.arange(n) * 0.1 + 0.05, (np.arange(len(labels)) + 1) * 0.48, labels[:, index]
        )

    return rms, curve(0), curve(132), pcm


def spots(change, rms, speech, music, duration):
    n = len(rms)
    level = np.clip(rms / max(0.0001, np.percentile(rms, 85)), 0, 1)
    energy = np.convolve(level, [0.25, 0.5, 0.25], "same")
    release = np.maximum(0, np.roll(energy, 3) - energy)
    release[:3] = 0
    motion = np.clip(change / max(12, np.percentile(change, 97)), 0, 1)
    contrast = np.maximum(0, motion - np.convolve(motion, np.ones(9) / 9, "same"))
    strength = (0.8 * contrast + 0.65 * release * speech) * (1 - 0.65 * speech * energy) * (1 - music)
    choices = []
    for i in np.argsort(-strength):
        at = i / 10
        if strength[i] < 0.19 or i < 3 or i >= n - 4 or music[i] > 0.3:
            continue
        if all(abs(at - c["at"]) > 2.4 for c in choices):
            choices.append(
                dict(
                    at=float(at),
                    weight=float(strength[i]),
                    reason="speech release" if release[i] * speech[i] > contrast[i] else "visual change",
                )
            )
        if len(choices) >= max(1, round(duration / 5)):
            break
    return choices


def frame_deltas(source, duration):
    """10 Hz luminance changes shared by the scorer and reference measurements."""
    pixels = (
        np.frombuffer(
            sp.check_output(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-i",
                    str(source),
                    "-an",
                    "-t",
                    str(duration),
                    "-vf",
                    "fps=10,scale=64:36",
                    "-pix_fmt",
                    "gray",
                    "-f",
                    "rawvideo",
                    "-",
                ]
            ),
            np.uint8,
        )
        .reshape(-1, 64 * 36)
        .astype("f")
    )
    return np.abs(np.diff(pixels, axis=0, prepend=pixels[:1]))


def frame_changes(source, duration):
    return frame_deltas(source, duration).mean(1)


def regional_changes(delta):
    """Largest 16x12 region on a half-overlapping grid in each 64x36 frame."""
    cells = delta.reshape(-1, 6, 6, 8, 8).mean((2, 4))
    patches = np.lib.stride_tricks.sliding_window_view(cells, (2, 2), axis=(1, 2))
    return patches.mean((-1, -2)).max((1, 2))


def observe(root, source, *, short_form=False):
    duration, has_audio = probe(source)
    rms, speech, music, pcm = sound(root, source, duration, has_audio)
    delta = frame_deltas(source, duration)[: len(rms)]
    change = delta.mean(1)
    regional = regional_changes(delta) if short_form else None
    del delta
    change = np.pad(change, (0, len(rms) - len(change)))
    count = int(np.ceil(duration / 10))
    model = session("vision", root)
    pictures = frames(source, 0, duration, 3 * count)
    scenes = np.stack([unit(visual(model, b).mean(0)) for b in np.array_split(pictures, count)])
    active = float(np.percentile(rms, 95))
    return dict(
        duration=duration,
        has_audio=has_audio,
        scenes=scenes,
        speech=float(speech.mean()),
        music=float((music > 0.30).mean()),
        music_curve=music,
        motion=float(min(1, np.mean(change) / 14)),
        active=active,
        pcm=pcm,
        rms=rms,
        change=change,
        regional=regional,
        gain=float(np.clip(-17 - 20 * np.log10(max(active, 1e-6)), -15, 16)) if active > 0.0001 else 0.0,
        spots=spots(change, rms, speech, music, duration),
    )
