"""Score a local short video, or personalize ranking from blind reviews."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile
import sys
import subprocess as sp
import story
import shortform

from direct import rank
from mix import render
from observe import observe, probe
from preferences import learn, register
import review


def score(
    root,
    source,
    output,
    audition=False,
    brief="",
    mode="auto",
    transcript=None,
    coverage="full",
    captions=None,
    dramatic=False,
    picture=None,
    short_form=False,
):
    if not source.is_file() or output.suffix.lower() != ".mp4":
        raise ValueError("Expected an input video and .mp4 output")
    if any(
        p.exists() for p in [output, output.with_suffix(".design.flac"), output.with_suffix(".json")]
    ):
        raise ValueError("Choose a new output path to keep the original files intact")
    output.parent.mkdir(parents=True, exist_ok=True)
    obs = observe(root, source, short_form=short_form)
    if picture and abs(probe(picture)[0] - obs["duration"]) > 0.05:
        raise ValueError("Picture and source must use the same edit and duration")
    picture = picture or source
    obs["dramatic"] = dramatic
    if captions:
        if abs(captions["durationMs"] / 1000 - obs["duration"]) > 0.15:
            raise ValueError("Caption timeline duration does not match the video")
        obs["caption_cues"] = captions["cues"]
        obs["directed_captions"] = captions.get("directed", False)
    if mode == "off" and transcript:
        raise ValueError("A transcript requires story scoring")
    if mode != "off":
        try:
            obs["story"] = story.analyze(root, source, obs, brief, transcript, mode == "on")
        except (OSError, ValueError, sp.SubprocessError, KeyError, IndexError) as exc:
            if mode == "on" or transcript:
                raise
            print(
                f"Story analysis unavailable ({type(exc).__name__}). Using audiovisual scoring.",
                file=sys.stderr,
            )
    if short_form:
        shortform.direct(obs, shortform.train())
    plans, vectors = rank(root, obs, brief, coverage)
    if coverage == "full" and not any(lay["bus"] == "music" for lay in plans[0]["layers"]):
        reason = "existing music detected" if obs["music"] >= 0.12 else "no long enough recording"
        print(f"No music added ({reason}).", file=sys.stderr)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        files = []
        for i, plan in enumerate(plans if audition else plans[:1]):
            target = Path(tmp) / f"mix-{i}.mp4"
            plan["balance"] = True
            render(plan, source, picture, root, target)
            files.append(target)
        card = None
        if audition:
            if len(files) < 2:
                raise ValueError("Only the original is eligible. Run without --review.")
            with source.open("rb") as stream:
                clip = hashlib.file_digest(stream, "sha256").hexdigest()
            key = register(root, clip, vectors, [plan["prior"] for plan in plans])
            card = review.card(source.stem, picture, files, key)
        best = plans[0]
        best["alternatives"] = [dict(score=p["score"], layers=p["layers"]) for p in plans[1:]]
        output.with_suffix(".json").write_text(json.dumps(best, indent=2, allow_nan=False) + "\n")
        for suffix in [".mp4", ".design.flac"]:
            files[0].with_suffix(suffix).replace(output.with_suffix(suffix))
        return card


def main():
    # FFmpeg subprocesses run after text encoding. Keep tokenizer work single-threaded.
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", type=Path, default=Path.home() / "Music/Cinecap-Library")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("learn").add_argument("votes", type=Path, nargs="+")
    p = actions.add_parser("score")
    p.add_argument("source", type=Path)
    p.add_argument("-o", "--output", type=Path, required=True)
    p.add_argument("--review", type=Path)
    p.add_argument("--brief", default="")
    p.add_argument("--story", choices=["auto", "on", "off"], default="auto")
    p.add_argument("--transcript", type=Path)
    p.add_argument("--music-coverage", choices=["full", "adaptive"], default="full")
    p.add_argument("--caption-cues", type=json.loads)
    p.add_argument("--picture", type=Path)
    p.add_argument("--short-form", action="store_true")
    p.add_argument("--dramatic", action="store_true")
    args = parser.parse_args()
    if args.action == "learn":
        print(json.dumps(learn(args.library, args.votes), indent=2))
        return
    if args.review and (args.review.exists() or args.review.suffix.lower() != ".html"):
        parser.error("Use a new .html path for the review")
    card = score(
        args.library,
        args.source.resolve(),
        args.output,
        bool(args.review),
        args.brief,
        args.story,
        args.transcript,
        args.music_coverage,
        args.caption_cues,
        args.dramatic,
        args.picture,
        args.short_form,
    )
    if args.review:
        args.review.parent.mkdir(exist_ok=True, parents=True)
        review.write(args.review, [card])
    print(args.output)


if __name__ == "__main__":
    main()
