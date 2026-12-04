#!/usr/bin/env bash
set -euo pipefail

events_headers() {
  curl -qfsS --max-time 10 --max-filesize 2097152 -D - -o /dev/null "$@" https://togetherweown.com/events | tr -d '\r'
}

if [[ "${1:-}" != disabled ]]; then
  for _ in {1..8}; do
    headers="$(events_headers)"
    if grep -qi '^x-two-events-cache: HIT$' <<<"$headers"; then break; fi
    sleep .25
  done
  grep -qi '^x-two-events-cache: HIT$' <<<"$headers"
  grep -qi '^cache-control: private, no-store$' <<<"$headers"
  if grep -qi '^set-cookie:' <<<"$headers"; then exit 1; fi
  headers="$(events_headers -H 'Cookie: events_cache_probe=1')"
else
  headers="$(events_headers)"
fi
grep -qE '^HTTP/[^ ]+ 200' <<<"$headers"
if grep -qi '^x-two-events-cache:' <<<"$headers"; then exit 1; fi
