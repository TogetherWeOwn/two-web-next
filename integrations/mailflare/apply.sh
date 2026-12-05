#!/usr/bin/env bash
set -euo pipefail

bundle=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "${1:?usage: apply.sh /path/to/clean/mailflare-checkout}"
pin=dd5df0d148b90f8a46995ca5d8ef98a3a49c04b1
if [[ $(git rev-parse HEAD) != "$pin" || -n $(git status --porcelain) ]]; then
  echo "Expected a clean Mailflare checkout at $pin" >&2
  exit 1
fi

git apply --unidiff-zero --check "$bundle/pinned.patch"
git apply --unidiff-zero "$bundle/pinned.patch"
cp -- "$bundle/login-rum.ts" src/lib/login-rum.ts
