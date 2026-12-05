#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

previous=$(git rev-parse --path-format=absolute --git-path hooks)
installed=$(git rev-parse --path-format=absolute --git-common-dir)/two-web-hooks
mkdir -p "$installed"

# Keep the host's attribution, LFS and other hooks when sharing this path.
if [[ "$previous" != "$installed" ]]; then
  for hook in "$previous"/*; do
    [[ -f "$hook" && -x "$hook" ]] || continue
    name=${hook##*/}
    [[ "$name" != pre-push ]] || name=previous-pre-push
    ln -sfn "$hook" "$installed/$name"
  done
fi

staged_hook=$(mktemp "$installed/.pre-push.XXXXXX")
trap 'rm -f -- "$staged_hook"' EXIT
install -m 755 .githooks/pre-push "$staged_hook"
mv -f "$staged_hook" "$installed/pre-push"
git config --local core.hooksPath "$installed"
printf 'Installed pre-push for linked worktrees in %s\n' "$installed"
