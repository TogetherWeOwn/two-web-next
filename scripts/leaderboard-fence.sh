#!/usr/bin/env bash
# Withholds /leaderboards/members at the edge, so a Web version that ignores
# Discord, analytics and staff hides can serve the rest of the site without
# showing a hidden member. scripts/deploy.sh runs this around a promotion. Run
# `on` by hand before rolling back to a version without src/leaderboards/hidden.ts.
set -euo pipefail

usage="usage: scripts/leaderboard-fence.sh on | off | applies-hides [live-version-id]"
cd "$(dirname "$0")/.."
site="https://togetherweown.com"
config="edge/wrangler.leaderboard-fence.jsonc"

state() {
  local headers
  headers="$(curl --silent --show-error --max-time 10 --head "$site/leaderboards/members")" || return 1
  if grep -qi '^x-leaderboard-fence:' <<<"$headers"; then
    echo on
  elif grep -q '^HTTP/[0-9.]* 5' <<<"$headers"; then
    return 1
  else
    echo off
  fi
}

wait_for() {
  for _ in {1..12}; do
    if [ "$(state)" = "$1" ]; then return 0; fi
    sleep 5
  done
  echo "The leaderboard fence is not $1." >&2
  return 1
}

# Whether the live version applies every hide. Unreadable counts as no.
applies_hides() {
  local commit
  commit="$(curl --fail --silent --show-error --max-time 10 "$site/up" | node -e '
    const { revision } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (process.argv[1] && revision?.version_id !== process.argv[1]) process.exit(1);
    if (!/^[0-9a-f]{40}$/.test(revision?.commit)) process.exit(1);
    console.log(revision.commit);
  ' "$1")" || return 1
  git cat-file -e "$commit^{commit}" 2>/dev/null ||
    git fetch --quiet --depth=1 origin "$commit" || return 1
  git cat-file -e "$commit:src/leaderboards/hidden.ts" 2>/dev/null
}

case "${1:-}" in
  on)
    npx wrangler deploy --config "$config"
    wait_for on
    ;;
  off)
    now="$(state)"
    if [ "$now" = on ]; then
      if ! applies_hides ""; then
        echo "The live version does not apply every hide, so the fence stays on." >&2
        exit 1
      fi
      npx wrangler delete --config "$config" --force
      wait_for off
    fi
    ;;
  applies-hides) applies_hides "${2:-}" ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
