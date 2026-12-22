"""Make a local audition page next to the indexed media. No server or client credentials."""
import json
from pathlib import Path
import numpy as np
from tokenizers import Tokenizer
from listen import unit, session

prompts = {
    'Intimacy': 'A quiet, intimate, delicate piano melody, warm and tender',
    'Unease': 'An uneasy, ominous low bass drone building suspense',
    'Curiosity': 'A playful, curious sequence of light plucked notes',
    'Momentum': 'A steady beat that builds energy, fast rhythmic percussion',
    'Release': 'A gentle uplifting musical swell resolving into peaceful relief',
    'Weight': 'A deep cinematic boom, a heavy low impact with a long decay',
    'Air': 'A soft airy whoosh of wind rising, then fading away',
    'Mechanism': 'Mechanical keyboard keys, clicks, small ticking mechanisms',
    'Fragility': 'A delicate, transparent, glassy bell sound ringing in space',
    'Disruption': 'A stuttering digital glitch, broken up radio static',
}


def render():
    encoder = session('text')
    tokenizer = Tokenizer.from_file('models/tokenizer.json')
    with np.load('search.npz') as db:
        windows = json.loads(str(db['rows']))
        vec = db['data']
    files = {}
    for i, w in enumerate(windows):
        files.setdefault(w['file'], []).append(i)
    rows = []
    vectors = []
    for text in prompts.values():
        ids = np.asarray([tokenizer.encode(text).ids], dtype=np.int64)
        vectors.append(unit(encoder.run(None, {'input_ids': ids})[0][0]))
    scores = vec @ np.stack(vectors).T
    for path, group in files.items():
        w = windows[group[0]]
        best = np.array(group)[scores[group].argmax(0)]
        rows.append(dict(file=path, source=w['url'], duration=round(w['duration'], 3),
            category=w['category'], score=np.round(scores[group].max(0).astype(float), 4).tolist(),
            start=[round(windows[i]['start'], 3) for i in best]))
    payload = json.dumps([list(prompts), rows]).replace('<', r'\u003c')
    template = Path(__file__).with_name('library.html').read_text()
    Path('Browse.html').write_text(template.replace('/*CATALOG*/', payload))


if __name__ == '__main__':
    render()
