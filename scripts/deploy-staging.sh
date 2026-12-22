#!/usr/bin/env bash
# Builds the Kit app of the checked-out commit and puts it on staging web. Traffic
# moves in the last step before the clean-up, or not at all. The custom domain,
# routes and crons stay as they are. docs/jobs-handoff.md, "Rolling back with
# stored alerts", explains the check.
set -euo pipefail

vars=("$@")
while [ "$#" -gt 0 ]; do
  if [ "$1" != --var ] || [[ ! "${2:-}" =~ ^[A-Z][A-Z0-9_]*: ]]; then
    echo "usage: scripts/deploy-staging.sh [--var NAME:value]..." >&2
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
config="web/wrangler.staging.jsonc"

node ci/clean-checkout.mjs "$commit"
npm run build --prefix web
npx --no-install wrangler versions upload --config "$config" --tag "$tag" "${vars[@]}"
# Nothing may have changed while it was built.
node ci/clean-checkout.mjs "$commit"
new="$(npx --no-install wrangler versions list --config "$config" --json |
  node ci/gradual-promote/gradual-promote.mjs --resolve-tag "$tag")"
node ci/alert-writers.mjs check staging web "$new"
node ci/traffic-gate.mjs staging -- \
  npx --no-install wrangler versions deploy --config "$config" "$new@100" --yes
echo "Staging web serves $new, commit $commit. What follows is the clean-up of price alerts."
node ci/alert-writers.mjs settle staging web "$new"
