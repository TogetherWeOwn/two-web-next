#!/usr/bin/env bash
# Deploys TWO web for the release workflow: scripts/deploy.sh staging|production <commit>.
#
# Staging (nightly releases): next.togetherweown.com.
#   1. refuse while STAGING_MIGRATION_HOLD is not exactly "false";
#   2. build the minified public assets (drift fails closed) and the Kit Worker (web/);
#   3. moderator role-config preflight;
#   4. apply the staging Drizzle migrations (ci/db-migrate.mjs plan, apply, verify);
#   5. check the jobs Worker's BOT_* secret names, make sure both queues exist;
#   6. deploy the alert Tail Worker, then the Kit Worker (web/wrangler.staging.jsonc,
#      `two-web-next`), detach its queue consumers, then deploy the jobs Worker
#      (wrangler.jobs.jsonc, `two-web-jobs`), which owns the queues and crons;
#   7. check /up and /version report this commit, then smoke the public routes.
#
# Production (stable releases): togetherweown.com, Worker `two-web-next-production`.
#   1. refuse when production lacks migrations this commit needs (this script never
#      migrates production; .github/workflows/db-migrate.yml applies them by hand);
#   2. build the production bundle without deploying, check the Worker's secret
#      names, the production moderator config and the alert Tail Worker;
#   3. upload the version without touching routes, domains or cron triggers;
#   4. promote it 5% -> 50% -> 100% with a smoke check and a live error-rate check
#      at every step, rolling back to the version that was live before on any failure.
#
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for the target environment.
# Staging also needs PLANETSCALE_STAGING_DATABASE_URL and STAGING_MIGRATION_HOLD=false;
# production needs GITHUB_TOKEN (reads the migration journals). The release workflow
# runs a final /up check after this script.
set -euo pipefail

usage="usage: scripts/deploy.sh staging|production <commit>"
env_name="${1:?$usage}"
commit="${2:?$usage}"
case "$env_name" in
  staging | production) ;;
  *)
    echo "Unknown environment: $env_name" >&2
    exit 2
    ;;
esac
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

deploy_staging() {
  local origin="https://next.togetherweown.com"
  local queues=(two-sync-event two-internal-action)
  local q out

  if [ "${STAGING_MIGRATION_HOLD:-}" != false ]; then
    echo 'Staging migrations are held (STAGING_MIGRATION_HOLD is not exactly "false"); refusing to deploy.' >&2
    exit 1
  fi

  npm run generate:first-party
  npm run build:assets:check
  npm run build --prefix web
  npm run check:worker-moderators

  # The Worker's /up gate and event queries need this commit's schema, so migrate
  # before the first Cloudflare change: a failed plan, apply or verify stops here.
  export MIGRATION_TARGET=staging GITHUB_SHA="$commit"
  node ci/db-migrate.mjs plan
  node ci/db-migrate.mjs apply
  node ci/db-migrate.mjs verify

  # Logs the live version (the rollback pointer); never fails the deploy.
  node bin/revision-check.mjs "$origin" || true
  # Staging retains old dead letters until an operator discards them, so the smoke
  # check below gates only on new ones. No readable count means no baseline, which
  # keeps the strict "no dead letters" gate.
  local failed_baseline
  failed_baseline="$(curl -fsS --max-time 20 "$origin/up" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{const n=JSON.parse(s)?.queue?.failed;process.stdout.write(Number.isInteger(n)&&n>=0?String(n):"")})' 2>/dev/null || true)"
  node ci/check-jobs-secrets.mjs
  for q in "${queues[@]}"; do
    # "Already exists" is fine; a real permission error surfaces at deploy.
    npx wrangler queues create "$q" || true
  done

  # The app's tail_consumers binding needs the Tail Worker to exist first.
  npx wrangler deploy --config tail/wrangler.jsonc --tag "$commit"
  npx wrangler deploy --config web/wrangler.staging.jsonc --tag "$commit"
  # Wrangler never removes a consumer dropped from the config, so detach the web
  # Worker before the jobs Worker attaches; two consumers must never exist.
  for q in "${queues[@]}"; do
    out="$(npx wrangler queues consumer list "$q")"
    if printf '%s' "$out" | grep -q "two-web-next"; then
      npx wrangler queues consumer remove "$q" two-web-next
    else
      echo "no two-web-next consumer on $q"
    fi
  done
  npx wrangler deploy --config wrangler.jobs.jsonc --tag "$commit"

  node bin/revision-check.mjs "$origin" "$commit"
  node bin/version-check.mjs "$origin" "$commit"
  retry node bin/smoke.mjs "$origin" --fail-on-ready-wait-critical ${failed_baseline:+--failed-baseline "$failed_baseline"}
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
  local new pct finished_at
  local -a spec

  : "${GITHUB_TOKEN:?GITHUB_TOKEN is required to read the migration journals}"
  export DEPLOY_SHA="$commit" CUTOVER_MODE=ordinary
  if ! node ci/production-deploy-gate.mjs --check-migrations; then
    echo "Production lacks migrations this commit needs. Apply them with the db-migrate workflow (.github/workflows/db-migrate.yml, docs/db-migrations.md), then re-run this release." >&2
    exit 1
  fi

  npm run generate:first-party
  rm -rf dist-production
  npx wrangler deploy --dry-run --env production --outdir dist-production --metafile dist-production/bundle-meta.json
  node ci/check-production-secrets.mjs
  npm run check:worker-moderators-production
  # The app's tail_consumers binding needs the production alert Tail Worker.
  npx wrangler deployments list --name two-web-next-alerts-production --json >/dev/null

  # Uploading a version never changes routes, custom domains or cron triggers (a
  # full deploy retries domain provisioning on the apex and fails).
  npx wrangler versions upload --env production --tag "$tag" --no-bundle dist-production/worker.js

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
  export ERROR_RATE_WINDOW_MINUTES=10 ERROR_RATE_SOAK_SECONDS=60
  for pct in 5 50 100; do
    mapfile -t spec < <(node "$promote/gradual-promote.mjs" --deploy-spec "$tag" "$pct" "$prev")
    PROMOTION_PERCENTAGE="$pct" node "$promote/pre-promotion-check.mjs"
    npx wrangler versions deploy --env production --name "$worker" "${spec[0]}" --version-tag "${spec[1]}" --yes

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
}

"deploy_$env_name"
