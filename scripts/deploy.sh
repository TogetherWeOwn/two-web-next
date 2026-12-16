#!/usr/bin/env bash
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
new=""

# shellcheck disable=SC2317 # Runs from the EXIT trap set in deploy_production.
rollback() {
  local status=$? live=0
  trap - EXIT INT TERM
  if [ "$status" -ne 0 ] && [ -n "$prev" ]; then
    # Short, because a cancelled run has only seconds left. If it cannot tell, restore.
    timeout 3 node ci/gradual-promote/sign-in-dates.mjs ours "$prev" "$new" || live=$?
    if [ "$live" = 3 ]; then
      echo "Promotion failed. Leaving the version that someone else put live." >&2
      exit "$status"
    fi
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
  local pct was=0 finished_at
  local -a spec

  : "${PRODUCTION_DATABASE_URL:?PRODUCTION_DATABASE_URL is required}"
  : "${PRODUCTION_MIGRATION_IDENTITY_SHA256:?PRODUCTION_MIGRATION_IDENTITY_SHA256 is required}"

  # Refuses before migrations or traffic if this commit starts or stops recording
  # sign-in dates and that is not safe from the version that serves now.
  node "$promote/sign-in-dates.mjs" allow
  # Refuses to start the address expiry over an older Jobs version until every
  # earlier 00:00 UTC pass is accounted for. Nothing can pause it once it serves.
  node ci/jobs-handover.mjs start

  npm run generate:first-party
  npm run build:assets:check
  npm run build --prefix web
  node ci/check-production-secrets.mjs
  node ci/check-jobs-secrets.mjs --env=production
  npm run check:worker-moderators-production
  npx wrangler deployments list --name two-web-next-alerts-production --json >/dev/null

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
  node "$promote/sign-in-dates.mjs" allow "$prev"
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
    retry node "$promote/sign-in-dates.mjs" ours "$prev" "$new" "$was"
    npx wrangler versions deploy --env production --name "$worker" "${specs[@]}" --yes

    retry node bin/smoke.mjs "https://$domain" --allow-indexable --version-override "$worker=\"$new\""
    if [ "$pct" = 100 ]; then
      retry node bin/smoke.mjs "https://$domain" --allow-indexable
    fi
    was="$pct"
    echo "$pct percent smoke ok"
    finished_at="$(node -e "process.stdout.write(new Date(Date.now() + 1000).toISOString())")"
    ERROR_RATE_WINDOW_START="$finished_at" node "$promote/error-rate-gate.mjs"
  done
  trap - EXIT INT TERM
  echo "$worker serves $new at 100%"

  npx wrangler deploy --config tail/wrangler.jsonc --env production --tag "$commit"
  # The web stages took time, so check again. The limit keeps Jobs clear of midnight.
  node ci/jobs-handover.mjs jobs
  timeout 300 npx wrangler deploy --config wrangler.jobs.jsonc --env production \
    --message seven-day-expiry --tag "$commit"
  # Read back that live Jobs binds account game cleanup off (dashboard vars are kept).
  retry node ci/check-retention-off.mjs "$commit"
}

deploy_production
