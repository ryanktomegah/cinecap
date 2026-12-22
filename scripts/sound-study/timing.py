"""Pilot only. Hold out entire films. Estimate uncertainty by resampling films."""
from pathlib import Path
import argparse
import json
import numpy as np


def features(path):
    with np.load(path) as d:
        motion = np.log1p(d['motion'])
        db = d['db'].clip(-75, 0)
        flux = d['flux']
    # Ignore the clip edges and work in non-overlapping half-seconds.
    def blocks(x):
        return x[5:len(x) - 5][:((len(x) - 10) // 5) * 5].reshape(-1, 5)
    def z(x):
        return (x - x.mean()) / max(1e-6, x.std())
    m = blocks(motion)
    x = np.stack([z(m.mean(1)), z(m.max(1)), z(m.std(1))], axis=1)
    y = np.stack([z(blocks(db).mean(1)), z(blocks(flux).mean(1))], axis=1)
    return x, y


def evaluate(root):
    train = sorted(root.glob('train-*.npz'))
    test = sorted(root.glob('test-*.npz'))
    movies = [p.stem.split('-')[1].split('_')[0] for p in train + test]
    assert len(movies) == len(set(movies)) and train and test
    x, y = map(np.concatenate, zip(*(features(p) for p in train)))
    w = np.linalg.solve(x.T @ x + 10 * np.eye(x.shape[1]), x.T @ y)
    scores = []
    for file in test:
        xt, yt = features(file)
        pred = xt @ w
        baseline = np.mean(yt ** 2, axis=0)
        scores.append(baseline - np.mean((yt - pred) ** 2, axis=0))
    scores = np.array(scores)
    rng = np.random.default_rng(103)
    boot = scores[rng.integers(0, len(scores), size=(10000, len(scores)))].mean(axis=1)
    return dict(train=len(train), held_out=len(test), half_seconds_train=len(x),
                features=['mean log frame difference', 'max', 'std'],
                targets=['relative music level', 'positive spectral flux'],
                coefficients=w.tolist(), mean_mse_reduction_vs_clip_mean=scores.mean(axis=0).tolist(),
                film_bootstrap_95=np.quantile(boot, [0.025, 0.975], axis=0).tolist(),
                films_improved=(scores > 0).sum(axis=0).tolist())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    print(json.dumps(evaluate(parser.parse_args().directory), indent=2))
