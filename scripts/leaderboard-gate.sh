#!/usr/bin/env bash
# Attaches the gate in front of /leaderboards/members and proves that it answers
# for every form of that address. scripts/deploy.sh runs this before it touches
# the database or any traffic. `verify` only reads the public site.
# `bot <version id>` proves that no bot version can show a member hidden here.
set -euo pipefail

usage="usage: scripts/leaderboard-gate.sh attach | verify | bot <version id>"
cd "$(dirname "$0")/.."
site="https://togetherweown.com"
targets=(
  "/leaderboards/members"
  "/leaderboards/members/"
  "/leaderboards/members?scope=relative"
  "/leaderboards/members?board=sparks"
  "/leaderboards/members/__data.json"
  "/leaderboards/members/__data.json?scope=relative&x-sveltekit-invalidated=01"
  "/leaderboards/%6Dembers"
  "/%6Ceaderboards/members"
)

# The gate marks every answer. One it withheld must also be a private 503. "waiting"
# is an older app's answer before the bot's migration 0511, which no cache may keep.
gated() {
  local headers
  headers="$(curl --silent --show-error --max-time 10 --path-as-is \
    --output /dev/null --dump-header - "$site$1" | tr -d '\r' | tr '[:upper:]' '[:lower:]')" || return 1
  if grep -qx 'x-leaderboard-gate: passed' <<<"$headers"; then return 0; fi
  if grep -qx 'x-leaderboard-gate: waiting' <<<"$headers"; then
    grep -qx 'cache-control: private, no-store' <<<"$headers"
    return
  fi
  grep -qx 'x-leaderboard-gate: withheld' <<<"$headers" &&
    grep -qE '^http/[0-9.]+ 503' <<<"$headers" &&
    grep -qx 'cache-control: private, no-store' <<<"$headers"
}

verify() {
  local target
  for target in "${targets[@]}"; do
    for attempt in {1..12}; do
      if gated "$target"; then continue 2; fi
      if [ "$attempt" -lt 12 ]; then sleep 5; fi
    done
    echo "The leaderboard gate does not answer $target." >&2
    return 1
  done
  echo "The leaderboard gate answers every address."
}

# The app can answer this only from a bot view that needs the bot's migration 0511.
# That migration also took the table older bots build their boards from, so it holds
# whichever bot runs. An app without the route, which older ones are, answers 404.
bot() {
  local answer
  answer="$(curl --silent --show-error --fail --max-time 10 \
    --header "Cloudflare-Workers-Version-Overrides: two-web-next-production=\"$1\"" \
    "$site/leaderboards/discord-sync")" || return 1
  [[ "$answer" =~ ^\{\"list\":(null|\"[0-9TZ:.-]+\")\}$ ]]
}

case "${1:-}" in
  attach)
    npx wrangler deploy --config edge/wrangler.leaderboard-gate.jsonc
    verify
    ;;
  verify) verify ;;
  bot) bot "${2:?$usage}" ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
