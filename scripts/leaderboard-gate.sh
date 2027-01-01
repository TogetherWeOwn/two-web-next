#!/usr/bin/env bash
# Attaches the gate in front of /leaderboards/members and proves that it answers
# for every form of that address. scripts/deploy.sh runs this before it touches
# the database or any traffic. `verify` only reads the public site.
# `bot <version id>` proves that no bot version can show a member hidden here.
set -euo pipefail

usage="usage: scripts/leaderboard-gate.sh attach | verify | bot <version id>"

require_tools() {
  local tool
  for tool in "$@"; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "scripts/leaderboard-gate.sh: required tool not found: $tool" >&2
      exit 127
    fi
  done
}

require_tools dirname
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

# The gate marks every answer. Every response must be uncached and strictly
# private, no-store (no shared or time-based caching directive); withheld answers
# must also be 503. Reject missing or conflicting gate headers. Parse in pure
# Bash so restricted release PATHs do not need sed, wc, or grep.
gated() {
  local raw headers line status_code="" has_cc=0 has_private=0 has_no_store=0
  local gate_count=0 gate_value="" cc val
  local re_status='^http/[0-9.]+[[:space:]]+([0-9]{3})([[:space:]]|$)'
  local re_cf_cached='^cf-cache-status:[[:space:]]*(hit|stale|revalidated|updating)([[:space:],;]|$)'
  local re_cc_forbidden='(^|[[:space:],])(public|s-maxage|max-age|immutable|stale-while-revalidate|stale-if-error)([[:space:],=]|$)'
  local re_cc_private='(^|[[:space:],])private([[:space:],]|$)'
  local re_cc_no_store='(^|[[:space:],])no-store([[:space:],]|$)'

  raw="$(curl --silent --show-error --max-time 10 --path-as-is \
    --output /dev/null --dump-header - "$site$1")" || return $?
  headers="$(printf '%s\n' "$raw" | tr -d '\r' | tr '[:upper:]' '[:lower:]')" || return $?

  while IFS= read -r line; do
    if [[ "$line" =~ $re_status ]]; then
      status_code="${BASH_REMATCH[1]}"
    elif [[ "$line" == age:* ]]; then
      return 1
    elif [[ "$line" =~ $re_cf_cached ]]; then
      return 1
    elif [[ "$line" == cache-control:* ]]; then
      has_cc=1
      cc="${line#cache-control:}"
      if [[ "$cc" =~ $re_cc_forbidden ]]; then
        return 1
      fi
      if [[ "$cc" =~ $re_cc_private ]]; then
        has_private=1
      fi
      if [[ "$cc" =~ $re_cc_no_store ]]; then
        has_no_store=1
      fi
    elif [[ "$line" == x-leaderboard-gate:* ]]; then
      gate_count=$((gate_count + 1))
      val="${line#x-leaderboard-gate:}"
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      gate_value="$val"
    fi
  done <<<"$headers"

  [ -n "$status_code" ] || return 1
  [ "$has_cc" -eq 1 ] && [ "$has_private" -eq 1 ] && [ "$has_no_store" -eq 1 ] || return 1
  [ "$gate_count" -eq 1 ] || return 1

  case "$gate_value" in
    passed|waiting) return 0 ;;
    withheld) [ "$status_code" = "503" ] ;;
    *) return 1 ;;
  esac
}

verify() {
  local target attempt status
  for target in "${targets[@]}"; do
    for attempt in {1..12}; do
      status=0
      gated "$target" || status=$?
      if [ "$status" -eq 0 ]; then continue 2; fi
      if [ "$status" -eq 127 ]; then return 127; fi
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
# Require the candidate's version ID on the same response so a fallback to the
# previous live version while the override propagates cannot clear the gate.
bot() {
  local raw expected status_code="" version_count=0 version_value="" in_headers=1 line lower val
  local body="" has_body=0
  local re_status='^http/[0-9.]+[[:space:]]+([0-9]{3})([[:space:]]|$)'
  expected="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [ -n "$expected" ] || return 1
  raw="$(curl --silent --show-error --fail --max-time 10 --include \
    --header "Cloudflare-Workers-Version-Overrides: two-web-next-production=\"$1\"" \
    "$site/leaderboards/discord-sync" | tr -d '\r')" || return $?
  while IFS= read -r line; do
    if [ "$in_headers" -eq 1 ]; then
      if [ -z "$line" ]; then
        if [[ "$status_code" == 1?? ]]; then
          status_code=""
          continue
        fi
        in_headers=0
        continue
      fi
      lower="$(printf '%s' "$line" | tr '[:upper:]' '[:lower:]')"
      if [[ "$lower" =~ $re_status ]]; then
        status_code="${BASH_REMATCH[1]}"
        version_count=0
        version_value=""
      elif [[ "$lower" == x-worker-version-id:* ]]; then
        version_count=$((version_count + 1))
        val="${lower#x-worker-version-id:}"
        val="${val#"${val%%[![:space:]]*}"}"
        val="${val%"${val##*[![:space:]]}"}"
        version_value="$val"
      fi
    else
      if [ "$has_body" -eq 1 ]; then
        body="${body}"$'\n'"${line}"
      else
        body="$line"
        has_body=1
      fi
    fi
  done <<<"$raw"
  [ "$in_headers" -eq 0 ] || return 1
  [ "$version_count" -eq 1 ] && [ "$version_value" = "$expected" ] || return 1
  [[ "$body" =~ ^\{\"list\":(null|\"[0-9TZ:.-]+\")\}$ ]]
}

case "${1:-}" in
  attach)
    require_tools npx curl tr sleep
    npx wrangler deploy --config edge/wrangler.leaderboard-gate.jsonc
    verify
    ;;
  verify)
    require_tools curl tr sleep
    verify
    ;;
  bot)
    version="${2:?$usage}"
    require_tools curl tr
    bot "$version"
    ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac
