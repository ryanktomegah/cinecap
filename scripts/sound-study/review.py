"""Make an offline randomized audition, with one video clock and switchable audio tracks."""

import base64
import json
from pathlib import Path
import subprocess as sp


def encode(path, args):
    data = sp.check_output(["ffmpeg", "-v", "error", "-i", str(path), *args, "-"])
    return base64.b64encode(data).decode()


def card(title, source, mixes, key):
    video = encode(
        source,
        [
            "-an",
            "-vf",
            "scale='min(720,iw)':'min(540,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=24",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "24",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "mp4",
            "-movflags",
            "frag_keyframe+empty_moov",
        ],
    )
    tracks = [
        encode(m, ["-vn", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "160k", "-f", "mp3"])
        for m in mixes
    ]
    return dict(title=title, key=key, video=video, tracks=tracks)


def write(path, cards):
    html = Path(__file__).with_name("review.html").read_text()
    payload = json.dumps(cards, separators=(",", ":")).replace("<", r"\u003c")
    path.write_text(html.replace("/*DATA*/", payload))
