#!/usr/bin/env bash
set -euo pipefail

bundle=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "${1:?usage: apply.sh /path/to/clean/mailflare-checkout}"
pin=dd5df0d148b90f8a46995ca5d8ef98a3a49c04b1
if [[ $(git rev-parse HEAD) != "$pin" || -n $(git status --porcelain) ]]; then
  echo "Expected a clean Mailflare checkout at $pin" >&2
  exit 1
fi

{
  cat "$bundle/pinned.patch"
  printf '%s\n' 'diff --git a/src/lib/login-rum.ts b/src/lib/login-rum.ts' 'new file mode 100644' '--- /dev/null' '+++ b/src/lib/login-rum.ts' "@@ -0,0 +1,$(wc -l < "$bundle/login-rum.ts") @@"
  sed 's/^/+/' "$bundle/login-rum.ts"
} | git apply --unidiff-zero
