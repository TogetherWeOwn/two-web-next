#!/usr/bin/env bash
# Stops a run unless its commit is on main: the head of main or an ancestor of it.
# Needs GH_TOKEN with `contents: read`. Anything it cannot read stops the run too.
set -euo pipefail
status=$(gh api "repos/$GITHUB_REPOSITORY/compare/$GITHUB_SHA...refs/heads/main?per_page=1" | jq -er .status)
if [[ $status != ahead && $status != identical ]]; then
  echo "::error::$GITHUB_SHA is not on main. Tag a commit of main and start again."
  exit 1
fi
echo "$GITHUB_SHA is on main."
