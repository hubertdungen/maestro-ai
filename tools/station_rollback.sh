#!/bin/sh
# Restore the validated pre-Station runtime; the existing watcher reloads at idle.
set -eu
cd "$(dirname "$0")/.."
git diff --quiet
git diff --cached --quiet
git rev-parse --verify refs/tags/rollback/station-safe-20261227 >/dev/null
git switch --detach rollback/station-safe-20261227
printf '%s\n' 'Private pre-Station runtime restored. No restart requested; reload waits for active jobs.'
