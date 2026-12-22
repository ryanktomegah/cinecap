"""Fit small local editorial priors from annotated, creator-grouped short video windows."""

import argparse
import csv
import hashlib
import json
from pathlib import Path

import numpy as np

import drama

HERE = Path(__file__).resolve().parent
TARGETS = ("dramatic", "layered", "accent")


def features(mean, peak, cuts, opening, graphic):
    # Same 10 fps luminance differences as observe(). No finished audio as input.
    return [1, float(opening), np.log1p(mean / 4), np.log1p(peak / 18), np.log1p(cuts), float(graphic)]


def sigmoid(z):
    return 1 / (1 + np.exp(-np.clip(z, -30, 30)))


def fit(x, y):
    weights = np.zeros(x.shape[1])
    penalty = np.diag([0.05] + [1.5] * (x.shape[1] - 1))
    for _ in range(20):
        p = sigmoid(x @ weights)
        h = (x.T * (p * (1 - p))) @ x + penalty
        step = np.linalg.solve(h, x.T @ (p - y) + penalty @ weights)
        weights -= step
        if np.linalg.norm(step) < 1e-7:
            break
    return weights


def evaluate(rows, target):
    subset = [r for r in rows if r[target] != ""]
    x = np.array(
        [
            features(
                float(r["mean"]),
                float(r["peak"]),
                int(r["cuts"]),
                float(r["start"]) == 0,
                r["text"] == "graphic",
            )
            for r in subset
        ]
    )
    if target != "accent":
        x[:, -1] = 0
    y = np.array([int(r[target]) for r in subset], dtype=float)
    groups = np.array([r["creator"] for r in subset])
    if len(set(groups)) < 3 or any(len(set(groups[y == c])) < 2 for c in (0, 1)):
        raise ValueError(f"Need examples of both {target} outcomes from multiple creators")
    pred, base, simple = np.zeros((3, len(y)))
    minimal = x[:, [0, 1, 5]]
    for g in sorted(set(groups)):
        test = groups == g
        pred[test] = sigmoid(x[test] @ fit(x[~test], y[~test]))
        base[test] = y[~test].mean()
        simple[test] = sigmoid(minimal[test] @ fit(minimal[~test], y[~test]))
    # Equal weight per annotated window. This is a development diagnostic.
    negatives = np.sort(pred[y == 0])
    ranks = [np.searchsorted(negatives, pred[y == 1], side) for side in ("left", "right")]
    auc = float(np.mean(ranks) / len(negatives))
    loss = float(((pred - y) ** 2).mean())
    baseline = float(((base - y) ** 2).mean())
    simple_loss = float(((simple - y) ** 2).mean())
    # Withhold the complete commissioned series as a separate distribution check.
    # Related creators outside the series could be scarce or absent.
    collection = np.array([r.get("collection") for r in subset])
    checks = {}
    for name in ("wmf", "other"):
        test = collection == name
        if test.any() and (~test).any():
            scores = sigmoid(x[test] @ fit(x[~test], y[~test]))
            checks[name] = dict(
                windows=int(test.sum()),
                positives=int(y[test].sum()),
                brier=float(((scores - y[test]) ** 2).mean()),
                baseline=float(((y[~test].mean() - y[test]) ** 2).mean()),
            )
    return dict(
        weights=fit(x, y).tolist(),
        windows=len(y),
        positives=int(y.sum()),
        creators=len(set(groups)),
        auc=auc,
        brier=loss,
        baseline=baseline,
        simple=simple_loss,
        collection_holdout=checks,
        enabled=loss < min(baseline, simple_loss) and auc >= 0.60,
    )


def timing(path):
    # Give each published project equal influence within a role.
    with path.open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    result = {}
    for field in ("approach_ms", "sweep_ms", "contact_ms"):
        groups = {}
        for r in rows:
            if r[field]:
                groups.setdefault(r["project"], []).append(int(r[field]))
        if not groups:
            raise ValueError(f"Missing measurements for {field}")
        result[field] = float(np.median([np.median(g) for g in groups.values()]))
    if not (
        -2000 <= result["approach_ms"] < result["sweep_ms"] < -25 and abs(result["contact_ms"]) <= 100
    ):
        raise ValueError("Invalid timing offsets")
    return result


def train(path=HERE / "short-form.csv", mix_path=HERE / "layer-timing.csv"):
    with path.open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    seen = set()
    clips = {}
    ids = {}
    for r in rows:
        start = float(r["start"])
        values = [float(r["mean"]), float(r["peak"]), start, int(r["cuts"])]
        if (
            not all(np.isfinite(values))
            or min(values) < 0
            or not r["creator"].strip()
            or not r["page"]
            or values[0] > values[1]
            or values[1] > 255
            or values[3] > 30
        ):
            raise ValueError("Invalid source, creator or measurements")
        if r["text"] not in ("none", "plain", "graphic") or any(
            r[k] not in ("", "0", "1") for k in TARGETS
        ):
            raise ValueError("Invalid annotation")
        if r["text"] == "none" and r["accent"] != "":
            raise ValueError("No text requires an unknown caption target")
        if (r["page"], start) in seen:
            raise ValueError("Duplicate annotation")
        seen.add((r["page"], start))
        identity = (r["creator"], r["platform"], r["sha256"], r["source"], r.get("collection"))
        if clips.setdefault(r["page"], identity) != identity:
            raise ValueError("Inconsistent clip grouping")
        for key in (r["sha256"], r["source"]):
            if not key or ids.setdefault(key, r["page"]) != r["page"]:
                raise ValueError("Duplicate or missing source")
    return dict(
        version=1,
        timing=timing(mix_path),
        timing_sha256=hashlib.sha256(mix_path.read_bytes()).hexdigest(),
        sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
        clips=len(clips),
        creators=len({v[0] for v in clips.values()}),
        platforms={
            p: sum(v[1] == p for v in clips.values()) for p in sorted({v[1] for v in clips.values()})
        },
        targets={key: evaluate(rows, key) for key in TARGETS},
    )


def measurements(x):
    return dict(mean=round(float(x.mean()), 5), peak=round(float(x.max()), 5), cuts=int((x > 18).sum()))


def windows(source):
    from observe import frame_changes, probe

    duration, has_audio = probe(source)
    if not has_audio or duration < 10:
        raise ValueError("Reference clips need audio and at least ten seconds for separate windows")
    change = frame_changes(source, duration)
    lo, hi = int(0.3 * len(change)), int(0.7 * len(change))
    middle = max(30, min(len(change) - 30, lo + int(change[lo:hi].argmax()) - 10))
    with source.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    return [dict(sha256=digest, start=i / 10, **measurements(change[i : i + 30])) for i in (0, middle)]


def predict(model, change, at, graphic=False):
    # Training used the first three seconds or one second before a transition
    # through two seconds after. Clamp to a complete window at the end.
    start = min(max(0, round(at * 10) - 10), max(0, len(change) - 30))
    x = change[start : start + 30]
    v = features(**measurements(x), opening=start == 0, graphic=graphic)
    return {
        key: round(float(sigmoid(np.dot(v, t["weights"]))), 5)
        for key, t in model["targets"].items()
        if t["enabled"]
    }


def direct(obs, model):
    """Change only the effects plan. Keep the score, speech and user direction intact."""
    change = obs["change"]
    arc = obs.get("story") or {}

    def estimate(at, graphic=False):
        return predict(model, change, at, graphic)

    first = estimate(0)
    feeling = arc.get("opening_feeling")
    # Motion alone is weak evidence. Require story support or a fast edit without speech.
    supported = feeling in drama.PRESSURE or (not arc and obs["speech"] < 0.2)
    # Keep the existing story rule if the experimental classifier fails validation.
    hook = feeling in ("suspense", "urgency")
    if "dramatic" in first:
        hook = supported and first["dramatic"] >= (0.06 if hook else 0.12)
    contextual = bool(arc and "dramatic" in first and not obs.get("directed_captions"))
    cuts = drama.panel_cuts(obs) if contextual else []
    if (
        feeling in drama.PRESSURE
        and any(at <= 0.5 for at in cuts)
        and any(w["startMs"] <= 600 and drama.reliable(w) for w in obs.get("words", []))
    ):
        first["panel_support"] = True
        hook = True
    hook = hook and obs["music"] < 0.12 and not any(v > 0.3 for v in obs.get("music_curve", [])[:10])
    report = dict(
        training=model,
        opening=first,
        suggest_hook=hook,
        captions=[],
        beats=[],
        panel_turns=drama.panel_turns(obs, cuts),
    )
    obs["short_form"] = report
    if not arc:
        for point in obs.get("spots", []):
            report["beats"].append(dict(at=point["at"], **estimate(point["at"])))
    for b in arc.get("beats", []):
        if b["gesture"] != "none" and b["music"] != "bare":
            forecast = dict(at=b["at"], **estimate(b["at"]))
            evidence = drama.delivery(obs, b) if contextual else None
            if evidence:
                forecast["delivery"] = evidence
            report["beats"].append(forecast)
    if obs.get("directed_captions"):
        report["manual_captions"] = True
        report["suggest_hook"] = False
        return
    kept = []
    for cue in obs.get("caption_cues", []):
        family = cue["file"].split(".")[0]
        at = cue["at"]
        graphic = cue.get("graphic", False)
        p = estimate(at, graphic).get("accent")
        if p is None:
            kept.append(cue)
            continue
        # Preserve the animation's clock. A texture need not announce every word.
        texture = family in ("text", "type", "typeline")
        drop = texture and p < 0.04
        trim = 0 if p >= 0.25 else -3 if p >= 0.08 else -6
        report["captions"].append(
            dict(at=at, file=cue["file"], accent=p, action="omit" if drop else "keep", trim_db=trim)
        )
        if not drop:
            kept.append(dict(cue, level=cue["level"] + trim))
    obs["caption_cues"] = kept


def visual_layers(layer, obs):
    """On a fast visual change without dialogue, lead a transient with a softer sweep."""
    plan = obs.get("short_form")
    if not plan or obs["music"] >= 0.12 or obs["speech"] >= 0.2 or layer["role"] != "visual change":
        return [layer]
    at = layer["at"]
    point = next((b for b in plan["beats"] if b["at"] == at), {})
    if point.get("layered", 0) < 0.18 or point.get("dramatic", 0) < 0.12 or at < 1.5:
        return [layer]
    start = at + plan["training"]["timing"]["sweep_ms"] / 1000
    return [
        dict(
            bus="effects",
            kit="builtin",
            file="whoosh.soft.flac",
            role="lead",
            at=round(start, 3),
            sync=0,
            level=layer["level"] - 6,
        ),
        dict(layer, level=layer["level"] - 1),
    ]


def shape(group, beat, obs):
    """Thin or spread an existing gesture, preserving contact and protecting dialogue."""
    plan = obs.get("short_form")
    if not plan:
        return group
    at = beat["at"]
    forecast = next((entry for entry in plan["beats"] if entry["at"] == at), {})
    if "layered" not in forecast:
        return group
    timing_ms = plan["training"]["timing"]
    pressure = beat["feeling"] in drama.PRESSURE
    dramatic = pressure and (
        forecast.get("dramatic", 0) >= 0.12 or forecast.get("delivery", {}).get("emphasized", False)
    )
    sparse = forecast["layered"] < 0.08 and not dramatic
    result = []
    for layer in group:
        role = layer["role"]
        if sparse and role == "resonance":
            continue
        if role == "lead":
            if dramatic:
                # Project offsets refer to the start, not the transient peak.
                layer.update(at=max(0, round(at + timing_ms["sweep_ms"] / 1000, 3)), sync=0)
            if sparse and len(group) > 1:
                layer["level"] -= 5
        elif role == "contact":
            layer.update(at=round(at + timing_ms["contact_ms"] / 1000, 3), sync=0)
            if dramatic:
                layer["level"] += 1.5
        elif role == "resonance" and dramatic and layer.get("reverse"):
            span = min(at, abs(timing_ms["approach_ms"]) / 1000)
            layer.update(ring=span, sync=span)
        result.append(layer)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=HERE / "short-form.csv")
    parser.add_argument("--timing", type=Path, default=HERE / "layer-timing.csv")
    parser.add_argument("--measure", type=Path, help="measure an edited reference for annotation")
    args = parser.parse_args()
    result = windows(args.measure.resolve()) if args.measure else train(args.data, args.timing)
    print(json.dumps(result, indent=2, allow_nan=False))
