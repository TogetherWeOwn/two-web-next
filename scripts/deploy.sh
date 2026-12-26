#!/usr/bin/env bash
set -euo pipefail

usage="usage: scripts/deploy.sh <commit>"
commit="${1:?$usage}"
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Commit must be a full 40-character lowercase SHA, got: $commit" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
node ci/clean-checkout.mjs "$commit"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
export WRANGLER_SEND_METRICS=false

# Runs a check up to 6 times, 10 seconds apart (a new version takes a moment to serve).
retry() {
  local i
  for i in 1 2 3 4 5 6; do
    if "$@"; then return 0; fi
    if [ "$i" -lt 6 ]; then
      echo "attempt $i failed, retrying in 10s..." >&2
      sleep 10
    fi
  done
  return 1
}

worker="two-web-next-production"
release="" # what ci/web-release.mjs keeps about this release

# shellcheck disable=SC2317 # Runs from the EXIT trap set in deploy_production.
rollback() {
  local status=$?
  trap - EXIT
  # A canceled job is killed with all its processes seconds later, unless this script
  # ended first. Then the way back below would live on beside the next step's.
  trap '' INT TERM
  if [ "$status" -ne 0 ]; then
    echo "Promotion failed; rolling back $worker." >&2
    # Needs no database. What it cannot do, the "Recover production" job goes on with.
    timeout 300 node ci/web-release.mjs back production "$release" ||
      echo "The rollback did not finish. Outside the workflow, run: node ci/web-release.mjs recover production $commit --wait" >&2
  fi
  exit "$status"
}

deploy_production() {
  local domain="togetherweown.com"
  local tag="${commit}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
  local promote="ci/gradual-promote"
  local kit_config="web/wrangler.production.deploy.jsonc"
  local prev new jobs pct finished_at
  local -a spec

  : "${PRODUCTION_DATABASE_URL:?PRODUCTION_DATABASE_URL is required}"
  : "${PRODUCTION_MIGRATION_IDENTITY_SHA256:?PRODUCTION_MIGRATION_IDENTITY_SHA256 is required}"

  # Where the deploy workflow finds it if this script is killed. A move by hand since
  # the release was requested stops it, also one that Cloudflare never confirms.
  release="${RUNNER_TEMP:-$(mktemp -d)}/web-release.json"
  node ci/web-release.mjs start production "$release"

  npm run generate:first-party
  npm run build:assets:check
  npm run build --prefix web
  node ci/check-production-secrets.mjs
  node ci/check-jobs-secrets.mjs --env=production
  npm run check:worker-moderators-production
  npx wrangler deployments list --name two-web-next-alerts-production --json >/dev/null

  # Uploading a version never changes routes, custom domains or cron triggers (a
  # full deploy retries domain provisioning on the apex and fails).
  node ci/production-kit-config.mjs web/wrangler.production.jsonc "$kit_config"
  npx wrangler versions upload --config "$kit_config" --tag "$tag"
  rm -f "$kit_config"
  # A full deploy of Jobs would give the new version all traffic in the same request,
  # past the gate, because Jobs has a Durable Object class. If Cloudflare refuses this
  # upload, which it does when a class changes, nothing has moved yet.
  npx wrangler versions upload --config wrangler.jobs.jsonc --env production --tag "$tag"
  # The build and the uploads took a while.
  node ci/clean-checkout.mjs "$commit"

  # An earlier release may have died with part of the traffic.
  node ci/web-release.mjs recover production "$commit"
  prev="$(npx wrangler deployments list --env production --name "$worker" --json |
    node "$promote/gradual-promote.mjs" --capture-rollback-target)"
  new="$(npx wrangler versions list --env production --name "$worker" --json |
    node "$promote/gradual-promote.mjs" --resolve-tag "$tag")"
  jobs="$(npx wrangler versions list --config wrangler.jobs.jsonc --env production --json |
    node "$promote/gradual-promote.mjs" --resolve-tag "$tag")"
  # Before the schema or any traffic changes: neither the new version nor the one
  # a failed promotion returns to may leave an ended price alert stored.
  node ci/alert-writers.mjs check production web "$new" --fallback "$prev"

  export MIGRATION_TARGET=production GITHUB_SHA="$commit"
  node ci/db-migrate.mjs plan
  node ci/db-migrate.mjs apply
  node ci/db-migrate.mjs verify

  echo "promoting $new over $prev"
  trap rollback EXIT
  trap 'exit 130' INT TERM

  export WORKER_NAME="$worker" VERSION_TAG="$tag" PREV_VERSION="$prev" NEW_VERSION="$new"
  export ERROR_RATE_THRESHOLD=0.05 ERROR_RATE_MIN_REQUESTS=20
  export ERROR_RATE_WINDOW_MINUTES=10 ERROR_RATE_SOAK_SECONDS=30
  export ERROR_RATE_ATTEMPTS=2 ERROR_RATE_RETRY_SECONDS=30
  for pct in 5 50 100; do
    PROMOTION_PERCENTAGE="$pct" node "$promote/pre-promotion-check.mjs"
    # By version id, not --version-tag: wrangler 4.161 resolves a tag through the
    # deployable-versions list and then crashes on the 100% step.
    specs=("$new@$pct")
    if [ "$pct" != 100 ]; then specs=("$prev@$((100 - pct))" "$new@$pct"); fi
    node ci/web-release.mjs step production "$release" "$prev" -- \
      npx wrangler versions deploy --env production --name "$worker" "${specs[@]}" --yes

    retry node bin/smoke.mjs "https://$domain" --allow-indexable --version-override "$worker=\"$new\""
    if [ "$pct" = 100 ]; then
      retry node bin/smoke.mjs "https://$domain" --allow-indexable
    fi
    echo "$pct percent smoke ok"
    finished_at="$(node -e "process.stdout.write(new Date(Date.now() + 1000).toISOString())")"
    ERROR_RATE_WINDOW_START="$finished_at" node "$promote/error-rate-gate.mjs"
  done
  retry node ci/web-release.mjs finish production "$release"
  trap - EXIT INT TERM
  echo "$worker serves $new at 100%"

  npx wrangler deploy --config tail/wrangler.jsonc --env production --tag "$commit"
  node ci/web-release.mjs jobs production "$release" -- \
    npx wrangler versions deploy --config wrangler.jobs.jsonc --env production "$jobs@100" --yes
  # Crons and queue consumers belong to the Worker, not to a version.
  npx wrangler triggers deploy --config wrangler.jobs.jsonc --env production
  node ci/alert-writers.mjs settle production
}

deploy_production
