#!/usr/bin/env bash
set -euo pipefail
TIMEOUT_S=600
NODE_BIN="${NODE_BIN:-node}"
WRANGLER_BIN="${WRANGLER_BIN:-./node_modules/.bin/wrangler}"
"$WRANGLER_BIN" --version
set -m
"$NODE_BIN" spike/hyperdrive-semantics/worker-checks.mjs &
runner=$!
cleanup_group() {
  kill -TERM -- "-$runner" 2>/dev/null || kill -TERM "$runner" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 -- "-$runner" 2>/dev/null || break
    sleep 0.5
  done
  kill -KILL -- "-$runner" 2>/dev/null || kill -KILL "$runner" 2>/dev/null || true
  wait "$runner" 2>/dev/null || true
}
on_interrupt() {
  trap '' INT TERM HUP
  cleanup_group
  exit 143
}
trap on_interrupt INT TERM HUP
deadline=$((SECONDS + TIMEOUT_S))
while kill -0 "$runner" 2>/dev/null; do
  if ((SECONDS >= deadline)); then
    echo "worker-checks.sh: runner exceeded ${TIMEOUT_S}s; terminating process group" >&2
    cleanup_group
    exit 124
  fi
  sleep 2
done
set +e
wait "$runner"
runner_exit=$?
set -e
cleanup_group
exit "$runner_exit"
