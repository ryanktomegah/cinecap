"""Extract paired observations. The vision input never contains the associated soundtrack."""

import argparse
import concurrent.futures as futures
from pathlib import Path
import random
import subprocess as sp
import tempfile

import numpy as np
from listen import Audio, session, unit

REV = "3ed5a37d933084e5ec134e2138b8faa156cf021b"
BASE = f"https://huggingface.co/datasets/McAuley-Lab/OSSL-v2/resolve/{REV}"


def frames(path, start, duration, count=3):
    fps = count / duration
    raw = sp.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-threads",
            "1",
            "-filter_threads",
            "1",
            "-ss",
            str(start),
            "-i",
            str(path),
            "-an",
            "-vf",
            f"fps={fps},scale=224:224:force_original_aspect_ratio=increase:flags=bicubic,crop=224:224",
            "-frames:v",
            str(count),
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ],
        timeout=60,
    )
    rgb = np.frombuffer(raw, np.uint8).reshape(-1, 224, 224, 3)
    if not len(rgb):
        raise ValueError("No video frames")
    return (
        ((rgb / 255 - [0.48145466, 0.4578275, 0.40821073]) / [0.26862954, 0.26130258, 0.27577711])
        .transpose(0, 3, 1, 2)
        .astype("f")
    )


def visual(model, batch):
    return unit(model.run(None, {"pixel_values": batch})[0])


def fetch(url, dest):
    sp.run(
        [
            "curl",
            "-fsL",
            "--retry",
            "1",
            "--max-time",
            "45",
            "--max-filesize",
            "18000000",
            url,
            "-o",
            str(dest),
        ],
        check=True,
        timeout=100,
    )


def sample(folder, split, size):
    ids = folder / (split + ".txt")
    if not ids.exists():
        fetch(f"{BASE}/splits/{split}.txt", ids)
    candidates = ids.read_text().split()
    random.Random(503).shuffle(candidates)
    chosen = {}
    for clip in candidates:
        movie, _, a, b = map(int, clip.split("_"))
        if 1050 <= b - a <= 1550 and movie not in chosen:
            chosen[movie] = clip
    return list(chosen.values())[:size]


def decode(pair):
    split, clip = pair
    try:
        with tempfile.TemporaryDirectory() as tmp:
            movie = clip.split("_")[0]
            for kind, ext in [("video", "mp4"), ("audio", "wav")]:
                fetch(f"{BASE}/{split}/{kind}/{movie}/{clip}.{ext}", Path(tmp) / ext)
            pixels = frames(Path(tmp) / "mp4", 0, 10)
            raw = sp.check_output(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-i",
                    tmp + "/wav",
                    "-t",
                    "10",
                    "-ar",
                    "48000",
                    "-ac",
                    "1",
                    "-f",
                    "f32le",
                    "-",
                ],
                timeout=15,
            )
            pcm = np.frombuffer(raw, "<f4")
            if len(pcm) < 470400 or np.max(np.abs(pcm)) < 1e-5:
                raise ValueError("Invalid audio")
            return pixels, pcm
    except (sp.SubprocessError, ValueError) as e:
        print("Skipped", clip, str(e)[:100], flush=True)


def collect(library, train, test):
    folder = library / "pairs"
    folder.mkdir(exist_ok=True)
    visual_model, audio_model = session("vision", library), Audio(library)
    jobs = [
        (s, c)
        for s, n in [("train", train), ("test", test)]
        for c in sample(folder, s, n)
        if not (folder / f"{s}-{c}.npz").exists()
    ]
    with futures.ThreadPoolExecutor(6) as pool:
        for start in range(0, len(jobs), 24):
            batch = jobs[start : start + 24]
            for (split, clip), data in zip(batch, pool.map(decode, batch)):
                if data is not None:
                    pixels, pcm = data
                    x = visual(visual_model, pixels)
                    y = audio_model(pcm)
                    np.savez(folder / f"{split}-{clip}.npz", x=x, y=y)
            print(len(list(folder.glob("*.npz"))), "pairs", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--library", type=Path, default=Path.home() / "Music/Cinecap-Library")
    p.add_argument("--train", type=int, default=512)
    p.add_argument("--test", type=int, default=128)
    args = p.parse_args()
    collect(args.library, args.train, args.test)
