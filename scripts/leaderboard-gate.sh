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

# Require every cache-control header to carry private and no-store, with no
# shared/time-based caching directive.
private_no_store() {
  local headers="$1" lines line has_private has_no_store
  lines="$(grep '^cache-control:' <<<"$headers" || true)"
  [ -n "$lines" ] || return 1
  has_private=0
  has_no_store=0
  while IFS= read -r line; do
    line="${line#cache-control:}"
    if grep -qE '(^|[[:space:],])(public|s-maxage|max-age|immutable)([[:space:],=]|$)' <<<"$line"; then
      return 1
    fi
    if grep -qE '(^|[[:space:],])private([[:space:],]|$)' <<<"$line"; then
      has_private=1
    fi
    if grep -qE '(^|[[:space:],])no-store([[:space:],]|$)' <<<"$line"; then
      has_no_store=1
    fi
  done <<<"$lines"
  [ "$has_private" -eq 1 ] && [ "$has_no_store" -eq 1 ]
}

# Reject any response served from or revalidated via a cache.
uncached() {
  local headers="$1"
  ! grep -q '^age:' <<<"$headers" &&
    ! grep -qE '^cf-cache-status:[[:space:]]*(hit|stale|revalidated|updating)([[:space:]]|$)' <<<"$headers"
}

# The gate marks every answer. Every response must be uncached and strictly
# private, no-store; withheld answers must also be 503. Reject missing or
# conflicting gate headers.
gated() {
  local headers gate_lines gate_value
  headers="$(curl --silent --show-error --max-time 10 --path-as-is \
    --output /dev/null --dump-header - "$site$1" | tr -d '\r' | tr '[:upper:]' '[:lower:]')" || return 1
  uncached "$headers" || return 1
  private_no_store "$headers" || return 1
  gate_lines="$(grep '^x-leaderboard-gate:' <<<"$headers" || true)"
  [ "$(printf '%s\n' "$gate_lines" | sed '/^$/d' | wc -l)" -eq 1 ] || return 1
  gate_value="$(sed -E 's/^x-leaderboard-gate:[[:space:]]*//; s/[[:space:]]+$//' <<<"$gate_lines")"
  case "$gate_value" in
    passed|waiting) return 0 ;;
    withheld) grep -qE '^http/[0-9.]+ 503([[:space:]]|$)' <<<"$headers" ;;
    *) return 1 ;;
  esac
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
