"""Fetch pinned model weights and tokenizers. Check hashes before use."""

import argparse
import hashlib
from pathlib import Path
import subprocess as sp
import tempfile

CLIP = "Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523"
CLAP = "Xenova/clap-htsat-unfused/resolve/c28f2883575e590e04d3146ff0713c2448d691ba"
YAMNET = "zeropointnine/yamnet-onnx/resolve/ac2ca3bd45d12ec1f19f1144205ea529b4e9dedf"
FILES = {
    "vision_model_quantized.onnx": (
        CLIP + "/onnx/vision_model_quantized.onnx",
        "583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299",
    ),
    "clip_text_model_quantized.onnx": (
        CLIP + "/onnx/text_model_quantized.onnx",
        "73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a",
    ),
    "clip_tokenizer.json": (
        CLIP + "/tokenizer.json",
        "f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd",
    ),
    "audio_model_quantized.onnx": (
        CLAP + "/onnx/audio_model_quantized.onnx",
        "3fcff2c8824e7bcb83a983f2a49edab3b60cbcf4872ac70efee517355173bd1f",
    ),
    "text_model_quantized.onnx": (
        CLAP + "/onnx/text_model_quantized.onnx",
        "1a3df8b197e249816e08415fd040434c44762b2eea7eb7bf8a48a0f0bf3c14e5",
    ),
    "tokenizer.json": (
        CLAP + "/tokenizer.json",
        "dc239041d98de27ffc3975473a1a23e3db4c937b23c138c38bbc66588bd247e5",
    ),
    "yamnet.onnx": (
        YAMNET + "/yamnet.onnx",
        "1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19",
    ),
}


def verify(path, expected):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"Unexpected content in {path}")


STORY = {
    "Qwen3-1.7B-Q4_K_M.gguf": (
        "unsloth/Qwen3-1.7B-GGUF/resolve/d7f544eead698dbd1f15126ef60b45a1e1933222/Qwen3-1.7B-Q4_K_M.gguf",
        "b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897",
    )
}


def install(root, story=False):
    dest = root / "models"
    dest.mkdir(exist_ok=True, parents=True)
    for name, (remote, sha) in (FILES | (STORY if story else {})).items():
        path = dest / name
        if not path.exists():
            with tempfile.TemporaryDirectory(dir=dest) as temp:
                tmp = Path(temp) / name
                sp.run(
                    [
                        "curl",
                        "-fsSL",
                        "--max-time",
                        "300",
                        "--retry",
                        "2",
                        "https://huggingface.co/" + remote,
                        "-o",
                        str(tmp),
                    ],
                    check=True,
                )
                verify(tmp, sha)
                tmp.replace(path)
        verify(path, sha)
        print("Verified", name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", type=Path, default=Path.home() / "Music/Cinecap-Library")
    parser.add_argument("--story", action="store_true", help="include the 1.1 GB local narrative model")
    args = parser.parse_args()
    install(args.library, args.story)
