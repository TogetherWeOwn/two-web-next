#!/usr/bin/env bash
# Deploys TWO web for the release workflow: scripts/deploy.sh staging|production <commit>.
#
# TODO(owner): this fails closed until the deploy steps are confirmed. The pipeline this
# replaces (in git history before the repo blueprint) did, per environment:
#   1. apply Drizzle migrations to the environment's database (npm run db:migrate),
#      checking runtime rights first (npm run migration:rights);
#   2. deploy the tail Worker, then the jobs Worker (wrangler.jobs.jsonc) and its queues;
#   3. build web/ and deploy the SvelteKit Worker: web/wrangler.staging.jsonc as
#      `two-web-next` on next.togetherweown.com, and for production the
#      `two-web-next-production` Worker (never web/wrangler.production.jsonc directly),
#      passing the KIT_ROUTE_* variables;
#   4. production only: a gradual version promotion, checking /up between steps.
# The release workflow smoke-tests /up after this script.
set -euo pipefail

env_name="${1:?usage: scripts/deploy.sh staging|production <commit>}"
commit="${2:?usage: scripts/deploy.sh staging|production <commit>}"
case "$env_name" in
  staging | production) ;;
  *)
    echo "Unknown environment: $env_name" >&2
    exit 2
    ;;
esac

echo "TODO(owner): deploy steps for $env_name at $commit are not set up yet; refusing to deploy." >&2
exit 1
