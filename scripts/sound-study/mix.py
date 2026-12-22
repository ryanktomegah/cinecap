"""Offline, editable spotting experiment. JSON times are in seconds, gains in dB."""

from pathlib import Path
import argparse
import json
import re
import subprocess as sp
import numpy as np
from layers import resonance, leave_space

SR = 48000
BUILTIN = Path(__file__).resolve().parents[2] / "assets" / "sfx"


def read(path, seconds, start=0, filters="anull"):
    pcm = sp.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-ss",
            str(start),
            "-i",
            str(path),
            "-vn",
            "-map",
            "0:a:0",
            "-t",
            str(seconds),
            "-af",
            filters,
            "-ar",
            str(SR),
            "-ac",
            "2",
            "-f",
            "f32le",
            "-",
        ]
    )
    return np.frombuffer(pcm, "<f4").reshape(-1, 2).copy()


def render(plan, source, picture, library, output):
    duration = plan["duration"]
    n = round(duration * SR)
    voice = read(source, duration)[:n] if plan.get("has_audio", True) else np.zeros((n, 2), dtype="f")
    voice = np.pad(voice, ((0, n - len(voice)), (0, 0)))
    voice *= 10 ** (plan["source_db"] / 20)
    buses = {k: np.zeros_like(voice) for k in ("music", "effects")}
    for event in plan["layers"]:
        base = BUILTIN if event.get("kit") == "builtin" else library
        path = (base / event["file"]).resolve()
        if not path.is_relative_to(base.resolve()):
            raise ValueError("Sound must be in the library")
        rate = event.get("rate", 1)
        filters = [
            "aresample=48000",
            f"asetrate={round(SR * rate)}",
            "aresample=48000",
            "highpass=f=" + str(event.get("highpass", 36)),
        ]
        if "lowpass" in event:
            filters.append("lowpass=f=" + str(event["lowpass"]))
        if event["bus"] == "music":
            filters.append("equalizer=f=2300:width_type=o:w=2:g=-3")
        y = read(path, event.get("length", duration), event.get("offset", 0), ",".join(filters))
        if event.get("ring"):
            y = resonance(y, event["ring"], SR)
        if event.get("reverse"):
            y = y[::-1]
        if not len(y):
            raise ValueError(path)
        # Target the loudest 50 ms of each component. Align a specified sync point
        # or the loudest window. The same sound can be a lead-in, body or tail.
        rms = np.sqrt(
            np.mean(np.pad(y, ((0, -len(y) % 2400), (0, 0))).reshape(-1, 2400, 2) ** 2, axis=(1, 2))
        )
        sync = event.get("sync", (np.argmax(rms) + 0.5) * 0.05)
        start = round((event["at"] - sync) * SR)
        y *= min(32, 10 ** (event["level"] / 20) / max(1e-6, rms.max()))
        pan = event.get("pan", 0)
        y *= np.sqrt([1 - pan, 1 + pan])
        t = np.arange(len(y)) / SR
        env = np.minimum(
            1,
            np.minimum(
                t / event.get("fade_in", 0.003), (len(y) / SR - t) / event.get("fade_out", 0.065)
            ),
        )
        if "curve" in event:
            times, db = np.array(event["curve"]).T
            env *= 10 ** (np.interp(t, times, db) / 20)
        i, j = max(0, start), min(n, start + len(y))
        if j <= i:
            raise ValueError("Layer outside the video: " + str(event))
        buses[event["bus"]][i:j] += y[i - start : j - start] * env[i - start : j - start, None]
    # Duck the music gently when speech is present. Keep effects on their authored curves.
    blocks = np.pad(voice, ((0, -n % 960), (0, 0))).reshape(-1, 960, 2)
    levels = np.sqrt(np.mean(blocks**2, axis=(1, 2)))
    attenuation = []
    prev = 0
    for level in levels:
        target = 4 * min(1, level / 0.065)
        prev += (target - prev) * (0.35 if target > prev else 0.055)
        attenuation.append(prev)
    duck = np.interp(np.arange(n), np.arange(len(levels)) * 960, attenuation)
    music = buses["music"] * (10 ** (-duck / 20))[:, None]
    effects = buses["effects"]
    if plan.get("story"):
        effects *= (10 ** (-0.65 * duck / 20))[:, None]
    leave_space(effects, plan.get("quiet_effects", []), SR)
    auxiliary = music + effects
    leave_space(auxiliary, plan.get("original_only", []), SR)
    auxiliary[-4800:] *= np.linspace(1, 0, min(n, 4800))[:, None]
    mix = (voice + auxiliary).astype("<f4")
    if plan.get("balance"):
        # One static gain for the entire mix. Retain the relative dynamics within the edit.
        result = sp.run(
            [
                "ffmpeg",
                "-hide_banner",
                "-nostats",
                "-f",
                "f32le",
                "-ar",
                str(SR),
                "-ac",
                "2",
                "-i",
                "-",
                "-af",
                "ebur128",
                "-f",
                "null",
                "-",
            ],
            input=mix.tobytes(),
            stderr=sp.PIPE,
            check=True,
        )
        measured = float(re.findall(rb"I:\s+(-?[0-9.]+) LUFS", result.stderr)[-1])
        gain = float(np.clip(-16 - measured, -14, 10)) if measured > -60 else 0
        plan["master_db"] = gain
        mix *= 10 ** (gain / 20)
        auxiliary *= 10 ** (gain / 20)
    sp.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(picture),
            "-f",
            "f32le",
            "-ar",
            str(SR),
            "-ac",
            "2",
            "-i",
            "-",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-af",
            "aresample=192000,alimiter=limit=0.68:level=false:latency=true,aresample=48000",
            "-c:a",
            "aac",
            "-b:a",
            "224k",
            "-movflags",
            "+faststart",
            str(output),
        ],
        input=mix.tobytes(),
        check=True,
    )
    sp.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "f32le",
            "-ar",
            str(SR),
            "-ac",
            "2",
            "-i",
            "-",
            "-c:a",
            "flac",
            "-sample_fmt",
            "s16",
            str(output.with_suffix(".design.flac")),
        ],
        input=auxiliary.astype("<f4").tobytes(),
        check=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for k in ("plan", "source", "picture", "output"):
        parser.add_argument(k, type=Path)
    parser.add_argument("--library", type=Path, default=Path.home() / "Music" / "Cinecap-Library")
    args = parser.parse_args()
    render(json.loads(args.plan.read_text()), args.source, args.picture, args.library, args.output)
