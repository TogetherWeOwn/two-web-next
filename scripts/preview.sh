#!/usr/bin/env bash
# PR previews for .github/workflows/preview.yml and preview-cleanup.yml:
#   scripts/preview.sh deploy <pr-number>   deploy the checked-out PR as ts-two-web-next-pr<N>
#   scripts/preview.sh destroy <pr-number>  delete that Worker (already gone is fine)
# A preview is the staging Kit app on workers.dev, sharing the staging database.
# It never migrates: a PR that adds a migration previews against the staging schema.
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for the staging account.
set -euo pipefail

action="${1:?usage: scripts/preview.sh deploy|destroy <pr-number>}"
pr="${2:?usage: scripts/preview.sh deploy|destroy <pr-number>}"
if [[ ! "$pr" =~ ^[1-9][0-9]{0,8}$ ]]; then
  echo "PR number must be a positive integer, got: $pr" >&2
  exit 2
fi
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
export WRANGLER_SEND_METRICS=false
name="ts-two-web-next-pr$pr"

case "$action" in
  deploy)
    subdomain="$(curl --fail --silent --show-error --retry 3 \
      --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" |
      node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).result.subdomain)')"
    url="https://$name.$subdomain.workers.dev"
    npm run generate:first-party
    npm run build --prefix web
    node ci/preview-config.mjs web/wrangler.staging.jsonc web/wrangler.preview.jsonc "$name" "$url"
    npx wrangler deploy --config web/wrangler.preview.jsonc
    rm -f web/wrangler.preview.jsonc
    curl --fail --silent --show-error --retry 10 --retry-delay 6 --retry-all-errors --output /dev/null "$url/"
    echo "url=$url" >>"${GITHUB_OUTPUT:-/dev/null}"
    ;;
  destroy)
    if ! out="$(npx wrangler delete --name "$name" --force 2>&1)"; then
      echo "$out" >&2
      grep -qiE 'does not exist|10007' <<<"$out" || exit 1
    fi
    ;;
  *)
    echo "Unknown action: $action" >&2
    exit 2
    ;;
esac
