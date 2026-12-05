#!/usr/bin/env bash
set -euo pipefail

# These are public widget keys, compiled by Vinext into both client and SSR code.
site_key=0x4AAAAAAFnL0rGM3YFiAzVw
source_dir=${1:?fresh checkout directory required}
archive=${2:?output archive required}
pin=dd5df0d148b90f8a46995ca5d8ef98a3a49c04b1

git init "$source_dir"
git -C "$source_dir" fetch --depth=1 https://github.com/hieunc229/mailflare.git "$pin"
git -C "$source_dir" checkout --detach "$pin"
if [[ -f integrations/mailflare/apply.sh ]]; then
  bash integrations/mailflare/apply.sh "$source_dir"
fi
git -C "$source_dir" diff --check
cd "$source_dir"
npm ci --include=dev --ignore-scripts --no-audit --no-fund
NEXT_PUBLIC_TURNSTILE_SITE_KEY="$site_key" npm run build
# Read all matched files so pipefail cannot mask a successful lookup via SIGPIPE.
grep -rlF --include='*.js' "$site_key" dist/client/_next/static
grep -rlF --include='*.js' "$site_key" dist/server/ssr
find dist/client dist/server drizzle/migrations ! -type f ! -type d -print -exec false {} +
tar --exclude=.wrangler -czf "$archive" dist/client dist/server drizzle/migrations
