"""Reuse the local story model for picture direction without rendering or selecting music."""

import json
import os
from pathlib import Path
import sys

from observe import observe
from story import evidence, interpret, plan


def main():
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    root, source = map(Path, sys.argv[1:])
    words = json.load(sys.stdin)
    obs = observe(root, source)
    items, groups = evidence(root, obs, words)
    arc = plan(items, groups, obs, interpret(root, items, ""))
    print(json.dumps(dict(duration=obs["duration"], story=arc), allow_nan=False))


if __name__ == "__main__":
    main()
