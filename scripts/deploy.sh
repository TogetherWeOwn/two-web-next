#!/usr/bin/env bash
set -euo pipefail

usage="usage: scripts/deploy.sh <commit>"
commit="${1:?$usage}"
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Commit must be a full 40-character lowercase SHA, got: $commit" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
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
prev="" # Also needed by the EXIT trap after deploy_production returns.
release="" # what ci/web-release.mjs keeps about this release

# operation=rotate-web-secrets in the deploy workflow. Checked before the build, and
# kept out of the environment that the build and every later command get.
secret_updates=""
if [ "${ROTATE_WEB_SECRETS:-false}" = true ]; then
  secret_updates="$(node ci/web-secret-updates.mjs)"
  # Wrangler can write request bodies to its debug log file.
  export WRANGLER_LOG_SANITIZE=true WRANGLER_WRITE_LOGS=false
elif [ -n "${WEB_SECRET_NAMES:-}${WEB_SECRET_UPDATE_ID:-}" ]; then
  echo "secret_names and update_id need operation=rotate-web-secrets; refusing to deploy without the change." >&2
  exit 2
fi
unset WEB_SECRET_UPDATES
node ci/clean-checkout.mjs "$commit"
deployments="$(npx wrangler deployments list --env production --name "$worker" --json)"
# Deploys can already be waiting when a rotation fails.
if ! node ci/web-secret-updates.mjs --history "$worker" <<<"$deployments"; then
  echo "See \"Secret rotation pointer\" in docs/runbook.md." >&2
  exit 1
fi

leak_warning() {
  [ -n "$secret_updates" ] || return 0
  echo "The message of the version with the new secret values starts with \"rotate-web-secrets $WEB_SECRET_UPDATE_ID\". Its tag is $1." >&2
  echo "If an old value leaked, do NOT run wrangler rollback: older versions still have it." >&2
  echo "Follow \"Recover a failed rotation after a leak\" in docs/runbook.md." >&2
}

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
    if ! timeout 300 node ci/web-release.mjs back production "$release"; then
      echo "The rollback failed. Traffic can be split between $prev and $NEW_VERSION." >&2
      echo "Outside the workflow, run: node ci/web-release.mjs recover production $commit --wait" >&2
    fi
    if [ -n "$secret_updates" ]; then
      echo "$prev has the old secret values. Other deploys stop until a rotation succeeds." >&2
      leak_warning "$VERSION_TAG"
    fi
  fi
  exit "$status"
}

# A subshell, so that removing the file does not replace the rollback trap.
# Secrets that the file leaves out stay as they are.
upload_version() (
  if [ -z "$secret_updates" ]; then
    npx wrangler versions upload --config "$1" --tag "$2"
    exit
  fi
  secrets_file="$(mktemp)"
  trap 'rm -f "$secrets_file"' EXIT
  printf '%s' "$secret_updates" >"$secrets_file"
  npx wrangler versions upload --config "$1" --tag "$2" --secrets-file "$secrets_file" \
    --message "rotate-web-secrets $WEB_SECRET_UPDATE_ID $WEB_SECRET_NAMES"
)

deploy_production() {
  local domain="togetherweown.com"
  local tag="${commit}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
  local promote="ci/gradual-promote"
  local kit_config="web/wrangler.production.deploy.jsonc"
  local new jobs pct finished_at
  local -a specs

  : "${PRODUCTION_DATABASE_URL:?PRODUCTION_DATABASE_URL is required}"
  : "${PRODUCTION_MIGRATION_IDENTITY_SHA256:?PRODUCTION_MIGRATION_IDENTITY_SHA256 is required}"

  # Where the deploy workflow finds it if this script is killed. A move by hand since
  # the release was requested stops it, also one that Cloudflare never confirms.
  release="${RUNNER_TEMP:-$(mktemp -d)}/web-release.json"
  node ci/web-release.mjs start production "$release"

  npm run generate:first-party
  npm run build:assets:check
  npm run build --prefix web
  if [ -n "$secret_updates" ]; then
    node ci/check-production-secrets.mjs --adding "$WEB_SECRET_NAMES"
  else
    node ci/check-production-secrets.mjs
  fi
  node ci/check-jobs-secrets.mjs --env=production
  npm run check:worker-moderators-production
  npx wrangler deployments list --name two-web-next-alerts-production --json >/dev/null

  # Cloudflare accepts a Jobs version that adds a class. Switching to it creates
  # the class and blocks rollback to the previous version (HTTP 400, code 100402).
  node ci/check-jobs-classes.mjs

  # First, so no migration and no version, old or new, serves the member
  # leaderboard without it. It changes nothing for members until the bot's migration
  # 0511, whose commit closes the older boards of both services. It stays for every
  # later rollback.
  scripts/leaderboard-gate.sh attach

  # Uploading a version never changes routes, custom domains or cron triggers (a
  # full deploy retries domain provisioning on the apex and fails).
  node ci/production-kit-config.mjs web/wrangler.production.jsonc "$kit_config"
  upload_version "$kit_config" "$tag"
  rm -f "$kit_config"
  # A full Jobs deploy would move traffic in the upload, past the traffic gate.
  npx wrangler versions upload --config wrangler.jobs.jsonc --env production --tag "$tag"
  # The build and the uploads took a while.
  node ci/clean-checkout.mjs "$commit"

  # An earlier release may have died with part of the traffic.
  node ci/web-release.mjs recover production "$commit"
  local recovered
  recovered="$(npx wrangler deployments list --env production --name "$worker" --json)"
  # Recovery can move behind a rotation. Recheck the names against the actual fallback.
  # This run's own ID is now in the upload history and was checked before upload.
  if [[ "$recovered" != "$deployments" ]]; then
    WEB_SECRET_UPDATE_ID="" node ci/web-secret-updates.mjs --history "$worker" <<<"$recovered"
  fi
  if ! prev="$(node "$promote/gradual-promote.mjs" --capture-rollback-target <<<"$recovered")"; then
    echo "Uploaded a version, but moved no traffic to it." >&2
    leak_warning "$tag"
    exit 1
  fi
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

  # At 0% only a request that names the new version reaches it. No member does
  # until the live bot's database proves that every bot withholds its own boards.
  node ci/web-release.mjs step production "$release" "$prev" -- \
    npx wrangler versions deploy --env production --name "$worker" "$prev@100" "$new@0" --yes
  if ! retry scripts/leaderboard-gate.sh bot "$new"; then
    echo "The bot is not confirmed to withhold its leaderboards, so no visitor gets this version." >&2
    echo "Follow \"Leaderboard gate\" in docs/runbook.md, then run this deploy again." >&2
    exit 1
  fi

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
  if [ -n "$secret_updates" ]; then echo "changed web Worker secrets: $WEB_SECRET_NAMES ($WEB_SECRET_UPDATE_ID)"; fi

  npx wrangler deploy --config tail/wrangler.jsonc --env production --tag "$commit"
  node ci/web-release.mjs jobs production "$release" -- \
    npx wrangler versions deploy --config wrangler.jobs.jsonc --env production "$jobs@100" --yes
  # Crons and queue consumers belong to the Worker, not to a version.
  npx wrangler triggers deploy --config wrangler.jobs.jsonc --env production
  node ci/alert-writers.mjs settle production
}

deploy_production
