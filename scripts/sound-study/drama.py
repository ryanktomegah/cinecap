"""Word delivery and local picture evidence for opt-in short-form scoring."""

import re

import numpy as np

PRESSURE = {"awe", "suspense", "urgency"}


def token(text):
    return re.sub(r"\W", "", text.casefold())


def reliable(word):
    confidence = word.get("confidence")
    return confidence is None or confidence >= 0.65


def delivery(obs, beat):
    """Check a story landmark against its immediate voiced context and real word gaps."""
    if beat.get("anchor") != "spoken word" or beat["feeling"] not in PRESSURE:
        return None
    words = obs.get("words", [])
    focus = token(beat["focus"])
    i = next(
        (
            i
            for i, w in enumerate(words)
            if w["startMs"] == round(1000 * beat["at"]) and token(w["text"]) == focus
        ),
        None,
    )
    if i is None or not reliable(words[i]):
        return None
    w = words[i]
    start, end = w["startMs"], w["endMs"]
    if end - start < 100 or len(focus) < 3:
        return None
    before = start - words[i - 1]["endMs"] if i else 0
    after = words[i + 1]["startMs"] - end if i + 1 < len(words) else 0
    gap = max(0, before, after)
    pitch = obs.get("pitch_curve", np.array([]))
    a, b = round(start / 20), round(end / 20)
    voice = pitch[a:b]
    left, right = pitch[max(0, a - 75) : a], pitch[b : b + 75]
    left, voice, right = (v[np.isfinite(v) & (v > 0)] for v in (left, voice, right))
    # A pitch step between speakers can look like emphasis. Require voiced
    # context on both sides and a return towards the preceding register.
    if min(len(left), len(right), len(voice)) < 5:
        return None
    if abs(12 * np.log2(np.median(left) / np.median(right))) > 5:
        return None
    context = np.r_[left, right]
    shift = None
    if len(context) >= 12:
        semitones = 12 * np.log2(np.median(voice) / np.median(context))
        # Reject likely octave errors and unstable estimates.
        if abs(semitones) < 9 and np.percentile(voice, 75) < 1.6 * np.percentile(voice, 25):
            shift = round(float(semitones), 2)
    # A gap alone can be an edit, an ASR error or a speaker change.
    strong = shift is not None and abs(shift) >= 2.5 and (gap >= 240 or abs(shift) >= 5)
    return dict(focus=beat["focus"], pitch_semitones=shift, pause_ms=gap, emphasized=strong)


def panel_cuts(obs):
    """Isolated regional changes, excluding full-frame cuts and sustained motion."""
    regional = obs.get("regional")
    if regional is None:
        return []
    candidates = np.flatnonzero((regional >= 65) & (regional >= 3.5 * obs["change"][: len(regional)]))
    cuts = []
    for i in candidates:
        local = regional[max(0, i - 10) : i + 11]
        if regional[i] < 3 * np.median(local) or regional[i] < local.max():
            continue
        at = int(i) / 10
        if not cuts or at - cuts[-1] >= 0.5:
            cuts.append(at)
    return cuts


def panel_turns(obs, cuts):
    """A panel switch can underline a spoken comparison without requiring an impact."""
    beats = (obs.get("story") or {}).get("beats", [])
    words = obs.get("words", [])
    if not beats or not words:
        return []
    tokens = [token(w["text"]) for w in words]
    turns = []
    for at in cuts:
        beat = next((b for b in beats if b.get("start", 0) <= at < b.get("end", 0)), None)
        if not beat or beat["music"] == "bare" or beat["feeling"] in ("sadness", "warmth"):
            continue
        for i, w in enumerate(words):
            if abs(w["startMs"] / 1000 - at) > 0.45 or not reliable(w):
                continue
            if tokens[i] in {"but", "however", "instead", "whereas", "mais", "pourtant"}:
                reason = "reversal"
            elif (
                i
                and reliable(words[i - 1])
                and (tokens[i - 1], tokens[i])
                in {
                    ("more", "than"),
                    ("less", "than"),
                    ("rather", "than"),
                    ("plus", "que"),
                    ("moins", "que"),
                }
                and w["startMs"] - words[i - 1]["endMs"] <= 500
            ):
                reason = "comparison"
            else:
                continue
            turns.append(dict(at=at, reason=reason, word_at=w["startMs"] / 1000))
            break
    return turns
