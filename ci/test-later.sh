#!/usr/bin/env bash
# Runs only the Vitest files a change reaches with the machine and Postgres
# clocks set 400 days ahead (#3861). Tests tied to real dates fail in their own
# PR instead of breaking every PR months later.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

INTENTIONAL_REAL_CLOCK_TESTS=(
  "test/security-txt.test.ts"
)

is_intentional_real_clock() {
  local candidate="$1" kept
  for kept in "${INTENTIONAL_REAL_CLOCK_TESTS[@]}"; do
    if [ "$candidate" = "$kept" ]; then
      return 0
    fi
  done
  return 1
}

list_affected() {
  local base="${1:-HEAD^1}" shard="" total="" raw line changed
  if [ "$#" -gt 1 ]; then
    if [ "$#" -ne 3 ]; then
      echo "test-later: invalid shard arguments (expected: list [base] [shard total])." >&2
      return 2
    fi
    shard="$2"
    total="$3"
    if ! [[ "$shard" =~ ^[1-9][0-9]{0,6}$ ]] || ! [[ "$total" =~ ^[1-9][0-9]{0,6}$ ]] || [ "$shard" -gt "$total" ]; then
      echo "test-later: invalid shard '$shard' of '$total' (expected 1..total)." >&2
      return 2
    fi
  fi
  git rev-parse --verify "${base}^{commit}" >/dev/null
  changed="$(git diff --name-only "$base" HEAD)"
  if [ -z "$changed" ]; then
    echo "test-later: no files changed against $base." >&2
    return 0
  fi
  raw="$(npx --no-install vitest list --filesOnly --changed "$base" --passWithNoTests)"
  if grep -qx 'ci/test-later.sh' <<<"$changed"; then
    raw="${raw}"$'\n'"test/test-later-contract.test.ts"
  fi
  {
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      [ -f "$line" ] || continue
      if is_intentional_real_clock "$line"; then
        echo "test-later: skipping $line (intentional real-clock expiry reminder)." >&2
        continue
      fi
      printf '%s\n' "$line"
    done <<<"$raw"
  } | sort -u | if [ -n "$shard" ]; then
    awk -v shard="$shard" -v total="$total" '(NR - 1) % total == (shard - 1)'
  else
    cat
  fi
}

run_affected() {
  local list_file="${1:?usage: ci/test-later.sh run <file-list>}"
  local timeout_seconds="${TEST_LATER_TIMEOUT_SECONDS:-480}"
  if ! [[ "$timeout_seconds" =~ ^[1-9][0-9]{0,5}$ ]]; then
    echo "test-later: invalid TEST_LATER_TIMEOUT_SECONDS '$timeout_seconds'." >&2
    return 2
  fi
  local tests=() line
  while IFS= read -r line; do
    [ -n "$line" ] && tests+=("$line")
  done <"$list_file"
  if [ "${#tests[@]}" -eq 0 ]; then
    echo "test-later: no affected tests to run."
    return 0
  fi
  npm run generate:first-party
  timeout --signal=TERM --kill-after=30s "$timeout_seconds" \
    npx --no-install vitest run --reporter=default "${tests[@]}"
}

report_result() {
  local log_file="${1:?usage: ci/test-later.sh report <log-file> <exit-code>}"
  local code="${2:?usage: ci/test-later.sh report <log-file> <exit-code>}"
  if [ -f "$log_file" ]; then
    cat "$log_file"
  fi
  if [ "$code" -eq 124 ]; then
    echo '::error::A 400-days-ahead test shard timed out inside the container before clock restoration. Check the last completed test above for a hang or timer tied to the shifted clock.' >&2
  elif [ "$code" -ne 0 ]; then
    echo '::error::These tests fail 400 days from now. If the Test job passes, they depend on the real date. Pin JS clocks with vi.useFakeTimers({ toFake: ["Date"], now }) and onTestFinished(() => void vi.useRealTimers()). Build Postgres rows compared against now() or clock_timestamp() relative to Date.now().' >&2
  fi
  return "$code"
}

case "${1:-}" in
  list)
    shift
    list_affected "$@"
    ;;
  run)
    run_affected "${2:-}"
    ;;
  report)
    report_result "${2:-}" "${3:-1}"
    ;;
  *)
    echo "Usage: ci/test-later.sh list [base] [shard total] | run <file-list> | report <log-file> <exit-code>" >&2
    exit 2
    ;;
esac
