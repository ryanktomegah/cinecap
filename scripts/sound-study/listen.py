"""Build or query a local CLAP index. Uses local ONNX data files only, no network."""

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path

import numpy as np
import onnxruntime as ort


def session(name, library=Path(".")):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    return ort.InferenceSession(
        str(library / f"models/{name}_model_quantized.onnx"), options, providers=["CPUExecutionProvider"]
    )


def unit(x):
    return x / np.maximum(1e-9, np.linalg.norm(x, axis=-1, keepdims=True))


class Audio:
    def __init__(self, library):
        from transformers.audio_utils import mel_filter_bank, window_function

        self.model = session("audio", library)
        self.filters = mel_filter_bank(513, 64, 50, 14000, 48000, norm="slaney", mel_scale="slaney")
        self.hann = window_function(1024, "hann")

    def __call__(self, pcm):
        from transformers.audio_utils import spectrogram

        y = pcm[:480000]
        if not len(y):
            raise ValueError("Empty audio")
        y = np.tile(y, 480000 // len(y))
        mel = spectrogram(
            np.pad(y, (0, 480000 - len(y))),
            self.hann,
            1024,
            480,
            power=2,
            mel_filters=self.filters,
            log_mel="dB",
        ).T[None, None]
        return unit(self.model.run(None, {"input_features": mel.astype("f")})[0][0])


def build():
    encoder = Audio(Path("."))
    out = Path("vectors")
    out.mkdir(exist_ok=True)
    rows = []
    vectors = []
    seen = set()
    for line in Path("catalog.jsonl").read_text().splitlines():
        row = json.loads(line)
        path = Path(row["file"])
        if not path.is_file():
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest in seen:
            continue
        seen.add(digest)
        cache = out / (digest + ".npz")
        if not cache.exists():
            pcm = subprocess.check_output(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-i",
                    str(path),
                    "-t",
                    "600",
                    "-vn",
                    "-ar",
                    "48000",
                    "-ac",
                    "1",
                    "-f",
                    "f32le",
                    "-",
                ]
            )
            samples = np.frombuffer(pcm, dtype="<f4")
            if not samples.size or np.max(np.abs(samples)) < 1e-6:
                print("Skipping empty file", path)
                continue
            # Index distinct parts of long tracks instead of using one random crop.
            offsets = np.unique(
                np.linspace(
                    0,
                    max(0, len(samples) - 480000),
                    min(5, int(np.ceil(len(samples) / 480000))),
                    dtype=int,
                )
            )
            embeddings = [encoder(samples[offset:]) for offset in offsets]
            np.savez(
                cache,
                features=np.stack(embeddings),
                offsets=offsets / 48000,
                seconds=len(samples) / 48000,
            )
        with np.load(cache) as d:
            for vec, offset in zip(d["features"], d["offsets"]):
                rows.append(dict(row, start=float(offset), duration=float(d["seconds"]), sha256=digest))
                vectors.append(vec)
        if len(seen) % 50 == 0:
            print(len(seen), "files indexed", flush=True)
    if not vectors:
        raise SystemExit("No local audio matched the catalog.")
    np.savez("search.npz", data=np.stack(vectors), rows=json.dumps(rows))
    print(len(set(r["sha256"] for r in rows)), "distinct recordings,", len(rows), "windows")


def search(query, limit, maximum):
    from tokenizers import Tokenizer

    encoder = session("text")
    tokenizer = Tokenizer.from_file("models/tokenizer.json")
    ids = np.array([tokenizer.encode(query).ids[:77]], dtype=np.int64)
    embedding = unit(encoder.run(None, {"input_ids": ids})[0][0])
    with np.load("search.npz") as db:
        scores = db["data"] @ embedding
        rows = json.loads(str(db["rows"]))
    used = set()
    for index in np.argsort(-scores):
        row = rows[index]
        if row["sha256"] in used or row["duration"] > maximum:
            continue
        used.add(row["sha256"])
        yield {
            "file": str(Path(row["file"]).resolve()),
            "from_s": round(row["start"], 3),
            "duration_s": round(row["duration"], 3),
            "cosine": round(float(scores[index]), 4),
            "source": row["url"],
        }
        if len(used) >= limit:
            break


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--library", type=Path, default=Path.home() / "Music" / "Cinecap-Library")
    p.add_argument("--limit", type=int, default=8)
    p.add_argument("--max-seconds", type=float, default=float("inf"))
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--build", action="store_true")
    group.add_argument("--query")
    opts = p.parse_args()
    os.chdir(opts.library)
    if opts.build:
        build()
    else:
        print(json.dumps(list(search(opts.query, opts.limit, opts.max_seconds)), indent=2))
