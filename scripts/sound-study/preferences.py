"""Personal pairwise logistic ranking. Only explicit choices from local auditions are used."""

import hashlib
import json
import re

import numpy as np

from listen import unit

VERSION = 1


def features(scene, audio, music, effects, density, sync, fit, speech, motion, entry, exit_gap):
    # A vote can transfer globally, to similar sound textures or to similar visual contexts.
    action = np.array([music, effects, density, sync, fit, music * effects, entry, exit_gap], float)
    context = np.array([speech, motion, 1 - speech])
    return np.concatenate(
        [
            action,
            0.65 * np.outer(action, context).ravel(),
            0.8 * np.outer([music, effects, density], unit(scene)).ravel(),
            1.5 * audio,
            speech * audio,
        ]
    ).astype("f")


def fit(differences):
    # Each row is the winner minus one alternative. L2 keeps sparse votes bounded.
    x = np.asarray(differences, dtype=float)
    if not len(x):
        raise ValueError("No preferences")
    w = np.zeros(x.shape[1])
    step = 1 / (2 + 0.25 * (x * x).sum())
    for _ in range(160):
        w += step * (x.T @ (1 / (1 + np.exp(np.clip(x @ w, -40, 40)))) - 2 * w)
    return w


def register(root, clip, vectors, priors):
    payload = json.dumps(
        dict(
            version=VERSION,
            clip=clip,
            priors=list(priors),
            features=np.asarray(vectors).round(6).tolist(),
        ),
        allow_nan=False,
    )
    key = hashlib.sha256(payload.encode()).hexdigest()
    folder = root / "auditions"
    folder.mkdir(exist_ok=True)
    (folder / (key + ".json")).write_text(payload)
    return key


def read_vote(root, vote):
    key, choice = vote["audition"], vote["choice"]
    if not isinstance(key, str) or not re.fullmatch("[a-f0-9]{64}", key):
        raise ValueError("Invalid audition identifier")
    payload = (root / "auditions" / (key + ".json")).read_text()
    if hashlib.sha256(payload.encode()).hexdigest() != key:
        raise ValueError("The audition has changed")
    stored = json.loads(payload)
    vectors = np.array(stored["features"])
    if stored["version"] != VERSION or (
        choice not in ("tie", "reject") and (type(choice) is not int or not 0 <= choice < len(vectors))
    ):
        raise ValueError("Invalid choice or incompatible audition")
    return stored["clip"], vectors, np.asarray(stored["priors"])


def personalize(diffs):
    # One ballot should have limited influence outside the clip that produced it.
    return fit(np.vstack(diffs)) * (len(diffs) / (len(diffs) + 3))


def learn(root, paths):
    # One active ballot per source clip in a personal profile. Re-import replaces a vote.
    file = root / "preference.json"
    votes = json.loads(file.read_text())["votes"] if file.exists() else {}
    for path in paths:
        data = json.loads(path.read_text())
        if data.get("version") != VERSION or not data.get("votes"):
            raise ValueError("Expected a Cinecap sound review export")
        for vote in data["votes"]:
            clip, _, _ = read_vote(root, vote)
            votes[clip] = dict(audition=vote["audition"], choice=vote["choice"])

    examples = []
    for vote in votes.values():
        _, v, priors = read_vote(root, vote)
        choice = vote["choice"]
        if type(choice) is int:
            examples.append((v, choice, priors))
    diffs = [v[c] - np.delete(v, c, axis=0) for v, c, _ in examples]
    weights = personalize(diffs).tolist() if diffs else []
    stats = dict(clips=len(votes), decisive=len(examples), abstentions=len(votes) - len(examples))
    if len(examples) >= 3:
        # Leave a complete source clip out, never a single comparison from the same slate.
        hits = 0
        for i, (v, c, priors) in enumerate(examples):
            w = personalize(diffs[:i] + diffs[i + 1 :])
            score = priors + v @ w
            hits += int(np.sum(score == score.max()) == 1 and score.argmax() == c)
        stats.update(held_out_wins=hits, initial_wins=sum(int(c == d.argmax()) for _, c, d in examples))
    tmp = file.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(
            dict(version=VERSION, votes=votes, weights=weights, stats=stats), allow_nan=False, indent=2
        )
    )
    tmp.replace(file)
    return stats


def adjustment(root, vectors):
    file = root / "preference.json"
    if not file.exists():
        return np.zeros(len(vectors)), 0
    model = json.loads(file.read_text())
    if model["version"] != VERSION:
        raise ValueError("Retrain preferences for this version")
    if not model["weights"]:
        return np.zeros(len(vectors)), 0
    score = np.asarray(vectors) @ np.array(model["weights"])
    return score, model["stats"]["decisive"]
