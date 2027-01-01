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
  local base="${1:-HEAD^1}" raw line
  if ! git rev-parse --verify "${base}^{commit}" >/dev/null 2>&1; then
    echo "test-later: base commit $base unavailable; skipping." >&2
    return 0
  fi
  if [ -z "$(git diff --name-only --diff-filter=d "$base" HEAD -- src test bin tail web/src lib drizzle assets public ci)" ]; then
    echo "test-later: no source or test changed against $base." >&2
    return 0
  fi
  raw="$(npx --no-install vitest list --filesOnly --changed "$base" --passWithNoTests)"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [ -f "$line" ] || continue
    if is_intentional_real_clock "$line"; then
      echo "test-later: skipping $line (intentional real-clock expiry reminder)." >&2
      continue
    fi
    printf '%s\n' "$line"
  done <<<"$raw"
}

run_affected() {
  local list_file="${1:?usage: ci/test-later.sh run <file-list>}"
  local tests=() line
  while IFS= read -r line; do
    [ -n "$line" ] && tests+=("$line")
  done <"$list_file"
  if [ "${#tests[@]}" -eq 0 ]; then
    echo "test-later: no affected tests to run."
    return 0
  fi
  npm run generate:first-party
  npx --no-install vitest run --reporter=dot "${tests[@]}"
}

report_result() {
  local log_file="${1:?usage: ci/test-later.sh report <log-file> <exit-code>}"
  local code="${2:?usage: ci/test-later.sh report <log-file> <exit-code>}"
  if [ -f "$log_file" ]; then
    cat "$log_file"
  fi
  if [ "$code" -ne 0 ]; then
    echo '::error::These tests fail 400 days from now. If the Test job passes, they depend on the real date. Pin JS clocks with vi.useFakeTimers({ toFake: ["Date"], now }) and onTestFinished(() => void vi.useRealTimers()). Build Postgres rows compared against now() or clock_timestamp() relative to Date.now().' >&2
  fi
  return "$code"
}

case "${1:-}" in
  list)
    list_affected "${2:-HEAD^1}"
    ;;
  run)
    run_affected "${2:-}"
    ;;
  report)
    report_result "${2:-}" "${3:-1}"
    ;;
  *)
    echo "Usage: ci/test-later.sh list [base] | run <file-list> | report <log-file> <exit-code>" >&2
    exit 2
    ;;
esac
