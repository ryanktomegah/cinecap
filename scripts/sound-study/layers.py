"""Build overlapping gestures around an editorial change, with room for the dialogue."""

import subprocess as sp
import numpy as np
import shortform
from tokenizers import Tokenizer

from listen import session, unit
from observe import encode_text

# Contrast, material and decay are soft retrieval targets. No asset names or fixed placements.
MATERIAL = {
    "warmth": ("soft felt brushed fabric", "gentle warm wooden tap"),
    "curiosity": ("a light flick of moving paper", "a delicate hollow tick"),
    "playfulness": ("short springy movement", "small playful bouncing plop"),
    "awe": ("an expansive shimmering airy swell", "a soft deep resonating drum"),
    "urgency": ("a quick accelerating rush", "tight percussive low drum hit"),
    "suspense": ("a tense low sound rising in pitch", "a deep muffled distant bass thump"),
    "sadness": ("a gentle fading low wind", "a muted low drum"),
    "relief": ("a soft airy exhale", "soft tender wooden tap"),
    "hope": ("a luminous soft swell of air", "a quiet rounded impact"),
    "neutral": ("quiet brush", "muted click"),
}


def envelope(bed, beats, *, full=False):
    """Smoothly connect relative level changes, including changes *within* a phrase."""
    shape = {"hold": (-1, -1), "thin": (-3, -9), "bare": (-35, -35), "build": (-7, 1), "open": (1, -2)}
    if full:
        shape.update(bare=(-2, -2), thin=(-3, -4))
    points = []
    for b in beats:
        a, end = b["start"], b["end"]
        pad = min(0.34, (end - a) / 4)
        before, after = shape[b["music"]]
        peak = float(np.clip(b.get("at", a + pad), a + pad, end - pad))
        if b["music"] == "build" and peak > a + pad:
            points.extend([(a + pad, before), (peak, after), (end - pad, -3)])
        elif b["music"] == "open" and peak > a + pad:
            points.extend([(a + pad, -4), (peak, before), (end - pad, after)])
        else:
            points.extend([(a + pad, before), (end - pad, after)])
    base = bed["curve"]
    times = sorted(set(t for t, _ in points + base))
    return [[t, float(np.interp(t, *zip(*points)) + np.interp(t, *zip(*base)))] for t in times]


def targets(root, arc, request):
    model = session("text", root)
    tokenizer = Tokenizer.from_file(str(root / "models/tokenizer.json"))
    # Compare the requested timbre against two poles in the text encoder's space.
    # A tense beat within a gentle score need not turn into a trailer hit.
    soft = encode_text(
        model, tokenizer, "gentle warm quiet intimate acoustic soft peaceful instrumental melody"
    )
    hard = encode_text(
        model, tokenizer, "intense dramatic loud dynamic suspense cinematic electronic music"
    )
    arc["intensity"] = (
        float(np.clip(0.45 + 1.4 * (request @ (hard - soft)), 0, 1)) if request is not None else 0.35
    )
    return {
        feeling: [encode_text(model, tokenizer, prompt) for prompt in MATERIAL[feeling]]
        for feeling in {b["feeling"] for b in arc["beats"] if b["gesture"] != "none"}
    }


def events(root, rows, vectors, obs, request=None):
    arc = obs["story"]
    if obs["music"] >= 0.12:
        return []
    if not any(b["gesture"] != "none" for b in arc["beats"]):
        return []
    lexicon = targets(root, arc, request)
    force = arc["intensity"]
    used = set()
    result = []
    motif = None
    for b in arc["beats"]:
        move, feeling = b["gesture"], b["feeling"]
        if move == "none" or b["music"] == "bare" or feeling == "neutral":
            continue
        at = b["at"]
        if at < 0.15 or at > obs["duration"] - 0.22 or (result and at - result[-1][0]["at"] < 2.3):
            continue
        if obs["music_curve"][min(len(obs["music_curve"]) - 1, int(at * 10))] > 0.3:
            continue
        weight = (
            0.46
            + 0.19 * (b["role"] in ("turn", "obstacle", "resolution", "reveal"))
            + 0.13 * (b["anchor"] != "midpoint")
        )
        dark = feeling in ("urgency", "suspense", "sadness")
        wide = force > 0.68 and feeling in ("urgency", "suspense", "awe")
        shapes = []
        # An anticipation leads up to a word. A landing can add mass after it.
        for part in (0, 1):
            if part == 0:
                pool = ("whoosh", "riser") if wide else ("whoosh",)
            elif move == "anticipate" or feeling == "sadness" or force < 0.3:
                continue
            elif dark or feeling == "awe":
                pool = ("Membranophones", "impact")
            elif feeling == "playfulness":
                pool = ("pop", "kenney_interface-sounds")
            else:
                pool = ("kenney_impact-sounds", "click")
            valid = [
                i
                for i, r in enumerate(rows)
                if r["category"] in pool
                and r["start"] == 0
                and 0.09 <= r["duration"] <= (2.9 if not part else 1.35)
                and r["sha256"] not in used
            ]
            if move == "recall" and motif is not None and part == 0:
                index = motif
            elif valid:
                scores = vectors[valid] @ lexicon[feeling][part]
                if not wide and not part:
                    scores -= np.array([0.11 * max(0, rows[j]["duration"] - 1.1) for j in valid])
                if not part and not wide:
                    # Avoid a noisy build during conversational delivery.
                    scores += np.array(
                        [
                            0.045
                            * bool(
                                set(rows[j]["file"].lower().split("/")[-1].split("-"))
                                & {"cloth", "air", "breath", "light"}
                            )
                            for j in valid
                        ]
                    )
                if not part and force < 0.3:
                    scores += np.array([0.12 * ("cloth" in rows[j]["file"]) for j in valid])
                if dark and part:
                    scores += np.array([0.025 * (rows[j]["category"] == "impact") for j in valid])
                index = valid[int(np.argmax(scores))]
            else:
                continue
            if motif is None and not part:
                motif = index
            used.add(rows[index]["sha256"])
            shapes.append((part, index))
        if shapes:
            result.append((b, shapes, weight))
    return sorted(result, key=lambda e: -e[2])


def compose(event, bed, rows, vectors, obs):
    b, shapes, weight = event
    at = b["at"]
    dark = b["feeling"] in ("suspense", "urgency", "sadness")
    recall = b["gesture"] == "recall"
    group = []
    force = obs.get("story", {}).get("intensity", 0.5)
    gain = -23 - 5 * (1 - force) - 5 * obs["speech"] - 10 * np.log10(len(shapes) + int(bool(bed)))
    for part, index in shapes:
        row = rows[index]
        layer = dict(
            bus="effects",
            role="contact" if part else "lead",
            focus=b["focus"],
            file=row["file"],
            url=row["url"],
            at=round(at + (0.075 if part else -0.105), 3),
            level=float(gain + (1 if part else -1)),
            pan=0.09 if part else (-0.26 if not recall else 0.26),
            highpass=44 if part else 170,
            lowpass=int(1200 + force * (2700 if dark else 4100)),
            rate=0.86 if recall else (0.89 if dark else 1.03),
            fade_out=0.13,
        )
        if not part and (recall or b["gesture"] == "anticipate"):
            layer["reverse"] = True
        if recall and not part:
            layer["level"] -= 4
            layer["lowpass"] = 1500
            layer["fade_in"] = 0.12
        group.append(layer)
    if bed:
        # The tail takes its partials from the music at this instant, so it follows the
        # chosen recording even when another candidate uses a different key.
        span = min(1.9 if not dark else 1.1, obs["duration"] - at)
        lead = b["gesture"] == "anticipate"
        if lead:
            span = min(1.25, at)
        if span > 0.25:
            group.append(
                dict(
                    bus="effects",
                    role="resonance",
                    focus=b["focus"],
                    file=bed["file"],
                    url=bed["url"],
                    at=at,
                    sync=span if lead else 0,
                    offset=bed["offset"] + max(0, at - 0.32),
                    length=0.64,
                    ring=span,
                    reverse=lead,
                    level=float(gain + 1.5),
                    pan=0.12,
                    highpass=82,
                    lowpass=680 if dark else 1800,
                    fade_in=0.055,
                    fade_out=0.11,
                )
            )
    return shortform.shape(group, b, obs), unit(np.mean([vectors[i] for _, i in shapes], axis=0)), weight


def resonance(pcm, seconds, sr):
    """Revoice up to five local spectral peaks with different decays and stereo positions."""
    y = pcm.mean(1)
    n = len(y)
    t = np.arange(round(seconds * sr)) / sr
    result = np.zeros((len(t), 2), dtype="f")
    if n < 512:
        return result
    mag = abs(np.fft.rfft(y * np.hanning(n)))
    hz = np.fft.rfftfreq(n, 1 / sr)
    peaks = np.flatnonzero(
        (mag > np.roll(mag, 1)) & (mag > np.roll(mag, -1)) & (hz >= 95) & (hz <= 1450)
    )
    picked = []
    for k in peaks[np.argsort(-mag[peaks])]:
        if mag[k] < max(1e-4, mag.max() * 0.08):
            break
        if any(abs(hz[k] - f) < 32 for f in picked):
            continue
        picked.append(hz[k])
        tone = np.sin(2 * np.pi * hz[k] * t) * np.exp(-t * (2 + 0.6 * len(picked)) / seconds)
        result += (mag[k] / mag.max()) * tone[:, None] * np.array([1, 0.76][:: (-1) ** len(picked)])
        if len(picked) == 5:
            break
    return result


def leave_space(auxiliary, intervals, sr):
    """Fade outside protected intervals and zero every added sample inside them."""
    for start, end in intervals:
        a, b = round(start * sr), round(end * sr)
        left, right = max(0, a - round(0.28 * sr)), min(len(auxiliary), b + round(0.22 * sr))
        auxiliary[left:a] *= np.linspace(1, 0, a - left)[:, None]
        auxiliary[a:b] = 0
        auxiliary[b:right] *= np.linspace(0, 1, right - b)[:, None]


def middle_fraction(samples):
    # 100 ms windows at 8 kHz. Return the share of energy from 650 to 3300 Hz.
    n = len(samples) // 800
    if not n:
        return 0.0
    windows = samples[: 800 * n].reshape(n, 800) * np.hanning(800)
    power = abs(np.fft.rfft(windows)) ** 2
    return float(power[:, 65:331].sum() / max(1e-9, power.sum()))


def voice_fit(root, bed, speech):
    if speech < 0.25:
        return 0
    path = (root / bed["file"]).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError("Sound must be in the library")
    samples = sp.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-ss",
            str(bed["offset"]),
            "-i",
            str(path),
            "-t",
            str(bed["length"]),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "8000",
            "-f",
            "f32le",
            "-",
        ]
    )
    fraction = middle_fraction(np.frombuffer(samples, "<f4"))
    bed["midrange_energy"] = fraction
    # A conservative ranking penalty, not a prediction of intelligibility.
    return 1.95 * speech * max(0, fraction - 0.35)


def accents(obs, narrative):
    """Place built-in effects around the existing story cues. Preserve their space."""
    arc = obs.get("story") or {}
    quiet = [(b["start"], b["end"]) for b in arc.get("beats", []) if b["music"] == "bare"]
    occupied = [event["at"] for event in narrative]

    def available(t, gap):
        return (
            0 <= t < obs["duration"]
            and not any(a <= t < b for a, b in quiet)
            and all(abs(t - other) >= gap for other in occupied)
        )

    opening = arc.get("opening_feeling")
    short = obs.get("short_form", {})
    auto = short.get("suggest_hook", opening in ("urgency", "suspense") and obs["music"] < 0.12)
    dramatic = obs.get("dramatic") or auto
    result = []
    if dramatic and available(0, 1.2) and not any(a < 1 for a, _ in quiet):
        quick = opening == "urgency" or obs["motion"] > 0.24 or obs["duration"] < 2
        if short and not obs.get("dramatic") and "layered" in short["opening"]:
            quick = obs["duration"] < 2 or short["opening"]["layered"] < 0.15
        result.append(
            dict(
                bus="effects",
                kit="builtin",
                role="dramatic hook",
                file="open.stomp.flac" if quick else "open.pulse.flac",
                at=0,
                sync=0,
                level=-19 - 4 * obs["speech"],
            )
        )
    has_hook = bool(result)
    if has_hook:
        occupied.append(0)
    # Let an existing gesture carry the turn. Otherwise align a single soft sweep
    # to the change in the picture, leaving the following caption unaccented.
    for turn in short.get("panel_turns", []):
        at = turn["at"]
        local = obs.get("music_curve", [])[max(0, round(at * 10) - 4) : round(at * 10) + 5]
        if obs["music"] >= 0.12 or any(v > 0.3 for v in local):
            continue
        if not 0.4 <= at <= obs["duration"] - 0.4 or not available(at, 2.3):
            continue
        if any(a < at + 0.4 and b > at - 0.4 for a, b in quiet):
            continue
        result.append(
            dict(
                bus="effects",
                kit="builtin",
                role="panel turn",
                file="whoosh.soft.flac",
                at=at,
                level=-27 - 4 * obs["speech"],
            )
        )
        occupied.append(at)
    for cue in obs.get("caption_cues", []):
        if has_hook and (cue["file"].startswith("open.") or cue["at"] < 1.2):
            continue
        if available(cue["at"], 0.6):
            result.append(dict(**cue, bus="effects", kit="builtin", role="caption"))
    return result
