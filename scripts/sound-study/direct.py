"""Propose and rank arrangements from a live library. Expose the reasons in the edit plan."""

import json
import layers as design
import shortform
import numpy as np

from association import affinity
from listen import unit
from observe import anchors, ANCHORS
from preferences import adjustment, features


def z(x):
    return np.clip((x - x.mean()) / max(x.std(), 1e-6), -3, 3)


def contrast(x):
    w = np.exp(90 * (x - x.max(axis=1, keepdims=True)))
    return w / w.sum(axis=1, keepdims=True)


def beds(rows, vectors, model, obs, weights, prompts, brief):
    duration = obs["duration"]
    # Protect existing beds. Even rejected portions of the source stay audible.
    if obs["music"] >= 0.12:
        return []
    indices = [
        i
        for i, r in enumerate(rows)
        if r["category"] in ("music", "Scoring", "Romance")
        and r["duration"] >= duration
        and r["start"] <= max(0, r["duration"] - duration)
    ]
    if not indices:
        return []
    aud = vectors[indices]
    fit = affinity(model, obs["scenes"], aud)
    semantic = (weights @ prompts) @ aud.T
    score = 0.65 * z(fit.mean(0)) + 0.35 * z(semantic.mean(0))
    if brief is not None:
        score = 0.4 * score + 0.6 * z(aud @ brief)
    chosen = []
    used = set()
    for j in np.argsort(-score):
        i = indices[j]
        r = rows[i]
        if r["sha256"] in used:
            continue
        used.add(r["sha256"])
        # Vary the envelope through the edit, leaving space where visual context shifts away.
        curve = [
            [
                round((k + 0.5) * duration / len(fit), 3),
                float(np.clip(25 * (v - fit[:, j].mean()), -5, 2)),
            ]
            for k, v in enumerate(fit[:, j])
        ]
        if obs["music"] > 0:
            curve = [
                [k / 10, min(float(np.interp(k / 10, *zip(*curve))), -20 * float(m))]
                for k, m in enumerate(obs["music_curve"])
            ]
        bed = dict(
            bus="music",
            file=r["file"],
            at=0,
            sync=0,
            offset=r["start"],
            length=duration,
            fade_in=min(0.85, duration * 0.12),
            fade_out=min(1.5, duration * 0.18),
            level=-19 - 8 * obs["speech"],
            curve=curve,
            role="underscore",
            association=float(fit[:, j].mean()),
            url=r["url"],
        )
        chosen.append((bed, unit(aud[j] - aud.mean(0)), float(score[j])))
        if len(chosen) == 8:
            break
    return chosen


def gestures(rows, vectors, obs, weights, prompts):
    usable = [
        i
        for i, r in enumerate(rows)
        if r["category"]
        in (
            "click",
            "pop",
            "impact",
            "whoosh",
            "accent",
            "kenney_interface-sounds",
            "kenney_impact-sounds",
        )
        and 0.08 <= r["duration"] <= 1.6
    ]
    if not usable:
        return []
    used = set()
    result = []
    hook = obs.get("short_form", {}).get("suggest_hook") or obs.get("dramatic")
    for point in obs["spots"]:
        at = point["at"]
        # A generic cut tick should not displace a directed opening.
        if at < 1.2 and hook:
            continue
        k = min(len(weights) - 1, int(at / obs["duration"] * len(weights)))
        target = weights[k] @ prompts
        priority = vectors[usable] @ target
        # Avoid tying the loudest sound to every spoken phrase. Use brief transients in speech.
        priority -= np.array([rows[i]["duration"] for i in usable]) * 0.022 * obs["speech"]
        candidates = [usable[j] for j in np.argsort(-priority) if rows[usable[j]]["sha256"] not in used]
        if not candidates:
            break
        i = candidates[0]
        r = rows[i]
        used.add(r["sha256"])
        layer = dict(
            at=at,
            level=-25 - 6 * obs["speech"] + 3 * point["weight"],
            bus="effects",
            file=r["file"],
            role=point["reason"],
            url=r["url"],
            pan=0.16 * (-1) ** len(result),
            highpass=100,
        )
        result.append((layer, unit(vectors[i] - vectors[usable].mean(0)), point["weight"]))
    return result


def placements(music, obs):
    """Offer openings and exits at actual pauses and cuts, independent of the track."""
    duration = obs["duration"]
    for bed, sound, match in music:
        yield bed, sound, match
        for delayed in (True, False):
            point = next(
                (
                    p
                    for p in obs["spots"]
                    if 0.12 < (p["at"] / duration if delayed else 1 - p["at"] / duration) < 0.48
                ),
                None,
            )
            if not point:
                continue
            start, end = (point["at"], duration) if delayed else (0, point["at"])
            if end - start < 3:
                continue
            trimmed = dict(
                bed,
                at=start,
                length=end - start,
                role="enter at " + point["reason"] if delayed else "leave at " + point["reason"],
                curve=[[t - start, db] for t, db in bed["curve"]],
            )
            yield trimmed, sound, match


def rank(root, obs, brief="", coverage="full"):
    full = coverage == "full"
    with np.load(root / "search.npz") as db:
        rows, audio = json.loads(str(db["rows"])), db["data"]
    scene = obs["scenes"]
    arc = obs.get("story")
    direction = (brief + " " + arc["palette"]).strip() if arc else brief
    if (
        arc
        and not brief
        and (
            not any("text" in b for b in arc["beats"])
            or (arc["answer_or_discovery_word"] == arc["central_obstacle_or_surprise_word"] != "none")
        )
    ):
        # Coarse picture labels and contradictory readings cannot justify a new musical brief.
        direction = ""
    vt, mt, et, request = anchors(root, direction)
    weights = contrast(scene @ vt.T)
    with np.load(root / "association.npz") as model:
        music = beds(rows, audio, model, obs, weights, mt, request)
        context = unit(scene.mean(0) - model["visual_mean"])
        n = len(model["train_ids"])
    if arc:
        effects = design.events(root, rows, audio, obs, request)
        if not full and all(b["music"] == "bare" for b in arc["beats"]):
            music = []
        music = [
            (bed, sound, match - design.voice_fit(root, bed, obs["speech"]))
            for bed, sound, match in music
        ]
        for bed, _, _ in music:
            bed["curve"] = design.envelope(bed, arc["beats"], full=full)
    else:
        effects = gestures(rows, audio, obs, weights, et)
    speech, motion = obs["speech"], obs["motion"]
    texture = np.zeros(audio.shape[1])
    plans, vectors = [], []
    if full:
        for bed, _, _ in music:
            bed["fade_out"] = 0.12
    arrangements = music if full or arc else placements(music, obs)
    extras = design.accents(obs, [])
    for bed, sound, match in [(None, texture, 0), *arrangements]:
        choices = (
            [design.compose(e, bed, rows, audio, obs) for e in effects]
            if arc
            else [
                (shortform.visual_layers(layer, obs), texture, weight)
                for layer, texture, weight in effects
            ]
        )
        counts = sorted({0, min(1, len(effects)), len(effects)})
        # The very first option is always the dry control, even on pre-scored sources.
        variants = [(count, True) for count in counts]
        if not bed and extras:
            variants.insert(0, (0, False))
        for count, include_accents in variants:
            events = choices[:count]
            has, fx = int(bed is not None), int(bool(count))
            layers = ([bed] if bed else []) + [layer for item in events for layer in item[0]]
            additions = design.accents(obs, layers[has:]) if include_accents and extras else []
            layers.extend(additions)
            density = min(1, count * 5 / obs["duration"])
            sync = sum(x[2] for x in events) / max(count, 1)
            entry = bed["at"] / obs["duration"] if bed else 0
            gap = max(0, 1 - entry - bed["length"] / obs["duration"]) if bed else 0
            vector = features(
                context,
                sound + (0.6 * unit(sum(x[1] for x in events)) if fx else 0),
                has,
                int(bool(fx or additions)),
                min(1, density + len(additions) / obs["duration"]),
                sync,
                match / 3,
                speech,
                motion,
                entry,
                gap,
            )
            # Cold start is explicit. No automatic wins are fed back as listener votes.
            prior = (
                has * (0.22 - 0.55 * speech + 0.24 * match)
                + fx * (sync - 0.36 - 0.32 * speech)
                + density * (0.6 * motion - 0.45 * speech)
                - 0.55 * fx * int(obs["music"] > 0.12)
            )
            if arc:
                # Judge the gesture as a whole. Supporting layers do not count as more cues.
                prior += (
                    0.22 * has + fx * (0.26 - 0.1 * speech) + 0.08 * density + 0.15 * max(0, count - 1)
                )
            if entry or gap:
                prior += (0.32 * speech - 0.14) * (1 - entry - gap)
            if not has and not obs["has_audio"]:
                prior -= 0.6
            plans.append(dict(layers=layers, prior=float(prior), match=match))
            vectors.append(vector)
    vectors = np.stack(vectors)
    learned, votes = adjustment(root, vectors)
    for plan, delta in zip(plans, learned):
        plan.update(preference=float(delta), score=plan["prior"] + float(delta))

    # Always compare against the original. Offer distinct recordings and arrangements.
    def track(i):
        return next((layer["file"] for layer in plans[i]["layers"] if layer["bus"] == "music"), None)

    # Full coverage is a playback constraint. Still include the untreated source for review.
    order = sorted(
        range(len(plans)),
        key=lambda i: (full and not track(i), bool(extras) and i == 0, -plans[i]["score"]),
    )
    chosen = list(dict.fromkeys([order[0], 0]))
    # Include a controlled contrast. Change the effects or the entry on the same music.
    first = next((i for i in order if track(i)), None)
    if first is not None:
        if first not in chosen:
            chosen.append(first)
        base = plans[first]["layers"]
        contrasts = [i for i in order if track(i) == track(first) and i != first]
        if contrasts:
            contrast_index = next(
                (
                    i
                    for i in contrasts
                    if plans[i]["layers"][0] == base[0]
                    and (len(plans[i]["layers"]) == 1) != (len(base) == 1)
                ),
                contrasts[0],
            )
            chosen.append(contrast_index)
    for i in order:
        if len(chosen) >= 4:
            break
        if i in chosen or (track(i) and track(i) in [track(j) for j in chosen]):
            continue
        chosen.append(i)
    for i in order:
        if len(chosen) < 4 and i not in chosen:
            chosen.append(i)
    report = dict(
        duration=obs["duration"],
        source_db=obs["gain"],
        has_audio=obs["has_audio"],
        speech=obs["speech"],
        existing_music_fraction=obs["music"],
        motion=motion,
        brief=brief,
        training_films=n,
        preference_clips=votes,
        observations=obs["spots"],
        visual_matches=[ANCHORS[k][0] for k in weights.argmax(1)],
        candidates=len(plans),
        music_coverage=coverage,
    )
    if "short_form" in obs:
        report["short_form"] = obs["short_form"]
    if arc:
        report["story"] = arc
        report["quiet_effects" if full else "original_only"] = [
            [b["start"], b["end"]] for b in arc["beats"] if b["music"] == "bare"
        ]
    return [dict(report, **plans[i]) for i in chosen], vectors[chosen]
