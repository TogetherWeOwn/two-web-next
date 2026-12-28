#!/usr/bin/env bash
# Builds the Kit app of the checked-out commit and puts it on staging web, or with
# `jobs` the same commit on staging Jobs. Traffic moves only after all checks. The
# custom domain, routes and crons of web stay as they are. Jobs also gets its crons
# and queue consumers. docs/jobs-handoff.md, "Rolling back with stored alerts",
# explains the check.
set -euo pipefail

worker=web config=web/wrangler.staging.jsonc
if [ "${1:-}" = jobs ]; then
  worker=jobs config=wrangler.jobs.jsonc
  shift
fi
vars=("$@")
while [ "$#" -gt 0 ]; do
  if [ "$1" != --var ] || [[ ! "${2:-}" =~ ^[A-Z][A-Z0-9_]*: ]]; then
    echo "usage: scripts/deploy-staging.sh [jobs] [--var NAME:value]..." >&2
    exit 2
  fi
  shift 2
done

cd "$(dirname "$0")/.."
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
: "${PLANETSCALE_STAGING_DATABASE_URL:?PLANETSCALE_STAGING_DATABASE_URL is required}"
export WRANGLER_SEND_METRICS=false
commit="$(git rev-parse HEAD)"
tag="$commit-$(date +%s)-1"

node ci/clean-checkout.mjs "$commit"
if [ "$worker" = web ]; then npm run build --prefix web; fi
npx --no-install wrangler versions upload --config "$config" --env="" --tag "$tag" "${vars[@]}"
# Nothing may have changed while it was built.
node ci/clean-checkout.mjs "$commit"
new="$(npx --no-install wrangler versions list --config "$config" --env="" --json |
  node ci/gradual-promote/gradual-promote.mjs --resolve-tag "$tag")"
node ci/alert-writers.mjs check staging "$worker" "$new"
node ci/traffic-gate.mjs staging -- \
  npx --no-install wrangler versions deploy --config "$config" --env="" "$new@100" --yes
if [ "$worker" = jobs ]; then npx --no-install wrangler triggers deploy --config "$config" --env=""; fi
echo "Staging $worker serves $new, commit $commit. What follows is the clean-up of price alerts."
node ci/alert-writers.mjs settle staging "$worker" "$new"
