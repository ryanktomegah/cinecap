"""Learn a visual-to-audio association from matched excerpts. No listener votes involved."""

import argparse
import json
from pathlib import Path

import numpy as np

from listen import unit
from paired import REV


def load_pairs(directory, split):
    names, x, y = [], [], []
    for p in sorted(directory.glob(split + "-*.npz")):
        with np.load(p) as d:
            names.append(p.stem.split("-")[1].split("_")[0])
            x.append(unit(d["x"].mean(0)))
            y.append(d["y"])
    if len(names) < 2 or len(names) != len(set(names)):
        raise ValueError("Need at least two unique films and one sample per film per split")
    return names, np.array(x, float), np.array(y, float)


def fit(x, y):
    # Center both modalities so a generic soundtrack cannot win by being close to everything.
    xm, ym = x.mean(0), y.mean(0)
    vx, vy = unit(x - xm), unit(y - ym)
    w = np.linalg.solve(vx.T @ vx + 4 * np.eye(x.shape[1]), vx.T @ vy)
    return dict(visual_mean=xm, audio_mean=ym, weights=w)


def affinity(model, x, y):
    predicted = unit(unit(x - model["visual_mean"]) @ model["weights"])
    return predicted @ unit(y - model["audio_mean"]).T


def win_rates(matrix):
    margin = np.diag(matrix)[:, None] - matrix
    return ((margin > 0).sum(1) + 0.5 * ((margin == 0).sum(1) - 1)) / (len(matrix) - 1)


def evaluate(scores):
    # A random permutation breaks the pairings, retaining row and column effects.
    rng = np.random.default_rng(507)
    n = len(scores)
    indices = np.arange(n)
    wins = win_rates(scores)
    null = np.array([win_rates(scores[:, rng.permutation(n)]).mean() for _ in range(1999)])
    return dict(
        pairwise_accuracy=wins.mean(),
        chance=0.5,
        permutation_p=(1 + int((null >= wins.mean()).sum())) / 2000,
        median_rank=float(np.median(1 + (scores > np.diag(scores)[:, None]).sum(1))),
        first=int((scores.argmax(1) == indices).sum()),
    )


def train(library):
    train_ids, x, y = load_pairs(library / "pairs", "train")
    test_ids, tx, ty = load_pairs(library / "pairs", "test")
    if set(train_ids) & set(test_ids):
        raise ValueError("Film leakage between train and test")
    model = fit(x, y)
    report = dict(
        dataset="OSSL-v2", revision=REV, train=len(x), test=len(tx), **evaluate(affinity(model, tx, ty))
    )
    np.savez(library / "association.npz", **model, train_ids=train_ids)
    (library / "evaluation.json").write_text(json.dumps(report, indent=2) + "\n")
    return report


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--library", type=Path, default=Path.home() / "Music/Cinecap-Library")
    print(json.dumps(train(p.parse_args().library), indent=2))
