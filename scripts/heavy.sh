#!/usr/bin/env bash
# Run a heavy command (model inference over video, renders) one at a time across parallel
# workers on a small machine: waits for a mkdir lock, runs, releases. Usage: scripts/heavy.sh <cmd…>
LOCK="${TMPDIR:-/tmp}/cinecap-heavy.lock"
until mkdir "$LOCK" 2>/dev/null; do sleep 2; done
trap 'rmdir "$LOCK"' EXIT INT TERM
"$@"
