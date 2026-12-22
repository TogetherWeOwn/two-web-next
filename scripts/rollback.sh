#!/usr/bin/env bash
# Puts one recorded Worker version at 100%, back or forward. Refuses, before
# anything changes, a version that would mishandle stored price alerts
# (docs/jobs-handoff.md, "Rolling back with stored alerts"). Safe to run again,
# and beside another release or rollback.
set -euo pipefail

usage="usage: scripts/rollback.sh <production|staging> <web|jobs> <version-id>"
environment="${1:?$usage}" worker="${2:?$usage}" version="${3:?$usage}"
case "$environment/$worker" in
  production/web) name="two-web-next-production" ;;
  production/jobs) name="two-web-jobs-production" ;;
  staging/web) name="two-web-next" ;;
  staging/jobs) name="two-web-jobs" ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac

cd "$(dirname "$0")/.."
export WRANGLER_SEND_METRICS=false
node ci/alert-writers.mjs check "$environment" "$worker" "$version"
node ci/traffic-gate.mjs "$environment" -- \
  npx --no-install wrangler rollback "$version" --name "$name" --yes
node ci/alert-writers.mjs settle "$environment" "$worker" "$version"
