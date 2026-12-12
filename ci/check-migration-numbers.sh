#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
node ci/check-migration-history.mjs "$@"
node --test ci/check-migration-history-selftest.mjs
