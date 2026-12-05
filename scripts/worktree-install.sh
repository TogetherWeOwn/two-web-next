#!/usr/bin/env bash
# Install root and web/ dependencies in a local worktree without copying them.
#
# npm and package-lock.json stay the source of truth: the first install of a
# lockfile runs `npm ci` and saves node_modules into a shared store keyed by the
# lockfile. Later worktrees with the same lockfile hardlink that tree (`cp -al`),
# which adds only directory entries (tens of MB) instead of ~1 GB per worktree.
# Shared files are read-only, so an in-place write fails loudly instead of
# changing every worktree. Delete node_modules and run `npm ci` for a private copy.
# Like `npm ci` under this repo's .npmrc (ignore-scripts=true), it runs no
# lifecycle scripts; run `npm run generate:first-party` afterwards.
#
# Usage: scripts/worktree-install.sh [--root-only]
# Env:   TWO_NM_STORE   store directory (default ~/.cache/two-web-next/nm-store);
#                       it must be on the same filesystem as the worktree.
#        TWO_NM_KEEP_DAYS  drop store entries unused this long (default 14).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

store=${TWO_NM_STORE:-${XDG_CACHE_HOME:-$HOME/.cache}/two-web-next/nm-store}
keep_days=${TWO_NM_KEEP_DAYS:-14}
ci_flags=(--include=dev --no-audit --no-fund)
mkdir -p "$store"

log() { printf 'worktree-install: %s\n' "$*" >&2; }

store_key() {
  local lock=$1 env
  env=$(node -p 'process.versions.modules+"-"+process.platform+"-"+process.arch')
  {
    printf 'v1 %s npm-%s %s\n' "$env" "$(npm --version | cut -d. -f1)" "${ci_flags[*]}"
    cat "$lock"
    cat "$(dirname "$lock")/.npmrc" 2>/dev/null || true
  } | sha256sum | cut -c1-32
}

save_to_store() {
  local dir=$1 entry=$2 tmp
  tmp=$(mktemp -d "$store/.tmp.XXXXXX")
  if ! cp -al "$dir/node_modules" "$tmp/node_modules"; then
    rm -rf -- "$tmp"
    log "store $store is not on this filesystem; keeping a private copy"
    return 0
  fi
  # Caches are written per worktree; never share them.
  rm -rf -- "$tmp/node_modules/.cache" "$tmp/node_modules/.vite"
  find "$tmp/node_modules" -type f -perm /222 -exec chmod a-w {} +
  touch "$tmp/last-used"
  mv -T "$tmp" "$entry" 2>/dev/null || rm -rf -- "$tmp" # a concurrent install won
}

install_dir() {
  local dir=$1 key entry
  key=$(store_key "$dir/package-lock.json")
  entry="$store/$key"
  if [[ -d "$entry/node_modules" ]]; then
    rm -rf -- "$dir/node_modules"
    if cp -al "$entry/node_modules" "$dir/node_modules"; then
      # npm rewrites its hidden lockfile in place; give each worktree its own.
      cp --remove-destination "$entry/node_modules/.package-lock.json" "$dir/node_modules/.package-lock.json"
      chmod u+w "$dir/node_modules/.package-lock.json"
      touch "$entry/last-used"
      log "$dir: linked node_modules from store $key"
      return 0
    fi
    rm -rf -- "$dir/node_modules"
    log "$dir: link failed; falling back to npm ci"
    npm --prefix "$dir" ci "${ci_flags[@]}"
    return 0
  fi
  log "$dir: no store entry for $key; running npm ci"
  npm --prefix "$dir" ci "${ci_flags[@]}"
  save_to_store "$dir" "$entry"
}

prune_store() {
  local entry
  for entry in "$store"/*/; do
    entry=${entry%/}
    [[ -f "$entry/last-used" ]] || continue
    if [[ -n $(find "$entry/last-used" -mtime +"$keep_days") ]]; then
      log "pruning store entry ${entry##*/} (unused for ${keep_days}+ days)"
      rm -rf -- "$entry"
    fi
  done
  find "$store" -maxdepth 1 -name '.tmp.*' -mmin +120 -exec rm -rf -- {} +
}

install_dir .
[[ "${1:-}" == --root-only ]] || install_dir web
prune_store
