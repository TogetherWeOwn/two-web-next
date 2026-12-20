#!/usr/bin/env bash
# Attaches the gate in front of /leaderboards/members and proves that it answers
# for every form of that address. scripts/deploy.sh runs this before it touches
# the database or any traffic. `verify` only reads the public site.
# `closed <version id>` proves that Discord shows nobody who hid here, whichever bot
# runs: its boards are closed, or 0511 applied. `bot <version id>` accepts only 0511.
set -euo pipefail

usage="usage: scripts/leaderboard-gate.sh attach | verify | closed <version id> | bot <version id>"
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

# The gate marks every answer. One it withheld must also be a private 503.
gated() {
  local headers
  headers="$(curl --silent --show-error --max-time 10 --path-as-is \
    --output /dev/null --dump-header - "$site$1" | tr -d '\r' | tr '[:upper:]' '[:lower:]')" || return 1
  if grep -qx 'x-leaderboard-gate: passed' <<<"$headers"; then return 0; fi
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

# What the new version reads in the bot's database, and its status.
discord() {
  curl --silent --show-error --max-time 10 --write-out ' %{http_code}' \
    --header "Cloudflare-Workers-Version-Overrides: two-web-next-production=\"$1\"" \
    "$site/leaderboards/discord-sync"
}

# The app can answer this only from a bot view that needs the bot's migration 0511.
# That migration also took the table older bots build their boards from, so it holds
# whichever bot runs. An app without the route, which older ones are, answers 404.
bot() {
  [[ "$(discord "$1")" =~ ^\{\"list\":(null|\"[0-9TZ:.-]+\")\}\ 200$ ]]
}

# Before 0511 the bot's database closes the boards itself, with migration 0512. The
# app adds its request id to every 503.
closed() {
  local answer
  answer="$(discord "$1")" || return 1
  [[ "$answer" =~ ^\{\"list\":null,\"closed\":true(,\"request_id\":\"[0-9A-Z]+\")?\}\ 503$ ]] || bot "$1"
}

case "${1:-}" in
  attach)
    npx wrangler deploy --config edge/wrangler.leaderboard-gate.jsonc
    verify
    ;;
  verify) verify ;;
  closed) closed "${2:?$usage}" ;;
  bot) bot "${2:?$usage}" ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
