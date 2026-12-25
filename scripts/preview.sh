#!/usr/bin/env bash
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
    # Without the staging bot's key the live hub refuses every post, and pages say
    # that voice numbers are unavailable.
    secrets="$(mktemp)"
    trap 'rm -f "$secrets"' EXIT
    node -e 'const value = process.env.LIVE_FEED_SECRET;
      process.stdout.write(JSON.stringify(value ? { BOT_SHARED_SECRET: value } : {}))' >"$secrets"
    npx wrangler deploy --config web/wrangler.preview.jsonc --secrets-file "$secrets"
    rm -f web/wrangler.preview.jsonc
    curl --fail --silent --show-error --retry 10 --retry-delay 6 --retry-all-errors --output /dev/null "$url/"
    echo "url=$url" >>"${GITHUB_OUTPUT:-/dev/null}"
    ;;
  destroy)
    # `wrangler delete` also lists KV namespaces, which the staging token may not do, so it
    # fails after the Worker is gone. This sends the same delete request and nothing else.
    reply="$(mktemp)"
    trap 'rm -f "$reply"' EXIT
    status="$(curl --silent --show-error --max-time 60 --retry 3 --retry-all-errors \
      --request DELETE --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      --output "$reply" --write-out '%{http_code}' \
      "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/services/$name?force=true")"
    # Codes 10007 and 10090 mean that the Worker does not exist.
    if [[ "$status" != 204 ]] && ! node -e '
      const { success, errors } = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const gone = errors?.some(({ code }) => code === 10007 || code === 10090);
      process.exit(success === true || gone ? 0 : 1)' <"$reply"; then
      echo "Could not delete $name (HTTP $status):" >&2
      cat "$reply" >&2
      exit 1
    fi
    ;;
  *)
    echo "Unknown action: $action" >&2
    exit 2
    ;;
esac
