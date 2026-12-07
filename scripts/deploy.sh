#!/usr/bin/env bash
# Deploys production for .github/workflows/deploy-production.yml: scripts/deploy.sh <commit>.
# Every merge to main runs this; nothing else gates it. togetherweown.com, Worker
# `two-web-next-production` (the Kit app in web/).
#   1. build the minified public assets (drift fails closed) and the Kit Worker;
#      check the web and jobs Worker secret names, the moderator config and the
#      alert Tail Worker;
#   2. apply the Drizzle migrations (ci/db-migrate.mjs plan, apply, verify). They
#      must be expand-only: the Check workflow refuses a drop, rename or bare NOT NULL;
#   3. upload the Kit version without touching routes, domains or cron triggers.
#      Route-family and catalog vars stay as live (ci/production-kit-config.mjs);
#   4. promote it 5% -> 50% -> 100% with a smoke check and a live error-rate check
#      at every step, rolling back to the version that was live before on any failure;
#   5. deploy the alert Tail Worker and the Jobs Worker (queues and crons).
# Roll forward by merging a fix or a revert: each merge deploys. A failed promotion
# already restored the previous version.
#
# Needs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, PRODUCTION_DATABASE_URL and
# PRODUCTION_MIGRATION_IDENTITY_SHA256 for production.
set -euo pipefail

usage="usage: scripts/deploy.sh <commit>"
commit="${1:?$usage}"
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Commit must be a full 40-character lowercase SHA, got: $commit" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
if [ "$(git rev-parse HEAD)" != "$commit" ]; then
  echo "Checked-out commit $(git rev-parse HEAD) is not $commit; refusing to deploy." >&2
  exit 1
fi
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
prev=""

# shellcheck disable=SC2317 # Runs from the EXIT trap set in deploy_production.
rollback() {
  local status=$?
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ] && [ -n "$prev" ]; then
    echo "Promotion failed; rolling back $worker to $prev." >&2
    timeout 120 npx wrangler rollback "$prev" --name "$worker" --yes || true
  fi
  exit "$status"
}

deploy_production() {
  local domain="togetherweown.com"
  local tag="${commit}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
  local promote="ci/gradual-promote"
  local kit_config="web/wrangler.production.deploy.jsonc"
  local new pct finished_at
  local -a spec

  : "${PRODUCTION_DATABASE_URL:?PRODUCTION_DATABASE_URL is required}"
  : "${PRODUCTION_MIGRATION_IDENTITY_SHA256:?PRODUCTION_MIGRATION_IDENTITY_SHA256 is required}"

  npm run generate:first-party
  npm run build:assets:check
  npm run build --prefix web
  node ci/check-production-secrets.mjs
  node ci/check-jobs-secrets.mjs --env=production
  npm run check:worker-moderators-production
  # The app's tail_consumers binding needs the production alert Tail Worker.
  npx wrangler deployments list --name two-web-next-alerts-production --json >/dev/null

  # Migrations only expand (the Check workflow refuses a drop, rename or bare NOT
  # NULL), so the version still serving traffic keeps working while they apply.
  export MIGRATION_TARGET=production GITHUB_SHA="$commit"
  node ci/db-migrate.mjs plan
  node ci/db-migrate.mjs apply
  node ci/db-migrate.mjs verify

  # Uploading a version never changes routes, custom domains or cron triggers (a
  # full deploy retries domain provisioning on the apex and fails).
  node ci/production-kit-config.mjs web/wrangler.production.jsonc "$kit_config"
  npx wrangler versions upload --config "$kit_config" --tag "$tag"
  rm -f "$kit_config"

  prev="$(npx wrangler deployments list --env production --name "$worker" --json |
    node "$promote/gradual-promote.mjs" --capture-rollback-target)"
  new="$(npx wrangler versions list --env production --name "$worker" --json |
    node "$promote/gradual-promote.mjs" --resolve-tag "$tag")"
  echo "promoting $new over $prev"

  # From the first traffic change on, any failure or cancellation restores the
  # version that was live before, within a bounded time, and fails the release.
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
    npx wrangler versions deploy --env production --name "$worker" "${specs[@]}" --yes

    # Pin the smoke check to the new version, so a 5% canary is tested directly.
    retry node bin/smoke.mjs "https://$domain" --allow-indexable --version-override "$worker=\"$new\""
    if [ "$pct" = 100 ]; then
      retry node bin/smoke.mjs "https://$domain" --allow-indexable
    fi
    echo "$pct percent smoke ok"
    # Judge the live error rate only on traffic after the smoke probes.
    finished_at="$(node -e "process.stdout.write(new Date(Date.now() + 1000).toISOString())")"
    ERROR_RATE_WINDOW_START="$finished_at" node "$promote/error-rate-gate.mjs"
  done
  trap - EXIT INT TERM
  echo "$worker serves $new at 100%"

  # Neither Worker has routes, so a full deploy is domain-safe. They follow the web
  # Worker: a failure here leaves the web version live and fails the run.
  npx wrangler deploy --config tail/wrangler.jsonc --env production --tag "$commit"
  npx wrangler deploy --config wrangler.jobs.jsonc --env production --tag "$commit"
}

deploy_production
