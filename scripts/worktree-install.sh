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
# Linux only (GNU coreutils); elsewhere it runs plain `npm ci`.
#
# Usage: scripts/worktree-install.sh [--root-only] [--refresh]
#   --refresh  rebuild this lockfile's store entry, e.g. after a shared file
#              was changed by root or a forced write.
# Env:   TWO_NM_STORE   store directory (default ~/.cache/two-web-next/nm-store);
#                       it must be on the same filesystem as the worktree.
#        TWO_NM_KEEP_DAYS  drop store entries unused this long (default 14).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

store=${TWO_NM_STORE:-${XDG_CACHE_HOME:-$HOME/.cache}/two-web-next/nm-store}
keep_days=${TWO_NM_KEEP_DAYS:-14}
ci_flags=(--include=dev --no-audit --no-fund)
root_only=false refresh=false
for arg in "$@"; do
  case $arg in
    --root-only) root_only=true ;;
    --refresh) refresh=true ;;
    *) printf 'usage: %s [--root-only] [--refresh]\n' "$0" >&2; exit 2 ;;
  esac
done

log() { printf 'worktree-install: %s\n' "$*" >&2; }

if [[ $(uname -s) != Linux ]]; then
  log "not Linux; running plain npm ci"
  npm ci "${ci_flags[@]}"
  $root_only || npm --prefix web ci "${ci_flags[@]}"
  exit 0
fi
mkdir -p "$store"

# Everything that can change the tree `npm ci` installs: the lockfile, the
# dependency fields of package.json (so a stale lockfile misses the store and
# npm ci reports it), npm config that shapes the tree, Node ABI and platform.
store_key() {
  local dir=$1 env
  env=$(node -p 'process.versions.modules+"-"+process.platform+"-"+process.arch')
  {
    printf 'v2 %s npm-%s %s\n' "$env" "$(npm --version | cut -d. -f1)" "${ci_flags[*]}"
    node -e '
      const p = require(require("node:path").resolve(process.argv[1], "package.json"));
      const keys = ["name", "dependencies", "devDependencies", "optionalDependencies",
        "peerDependencies", "bundleDependencies", "overrides", "workspaces"];
      console.log(JSON.stringify(keys.map((k) => p[k] ?? null)));' "$dir"
    (cd "$dir" && npm config get install-strategy install-links omit include os cpu libc \
      legacy-peer-deps strict-peer-deps ignore-scripts registry)
    cat "$dir/package-lock.json"
  } | sha256sum | cut -c1-32
}

same_filesystem() {
  [[ $(stat -c %d "$1") == $(stat -c %d "$2") ]]
}

# npm may rewrite its hidden lockfile; give each worktree a private copy.
private_hidden_lockfile() {
  local file=$1/node_modules/.package-lock.json
  [[ -f "$file" ]] || return 0
  cp --remove-destination "$file" "$file.private"
  mv -f "$file.private" "$file"
  chmod u+w "$file"
}

save_to_store() {
  local dir=$1 entry=$2 tmp
  if ! same_filesystem "$dir" "$store"; then
    log "store $store is not on this filesystem; keeping a private copy"
    return 0
  fi
  tmp=$(mktemp -d "$store/.nm-tmp.XXXXXX")
  if ! cp -al "$dir/node_modules" "$tmp/node_modules"; then
    rm -rf -- "$tmp"
    log "could not snapshot node_modules; keeping a private copy"
    return 0
  fi
  # Caches are written per worktree; never share them.
  rm -rf -- "$tmp/node_modules/.cache" "$tmp/node_modules/.vite"
  find "$tmp/node_modules" -type f -perm /222 -exec chmod a-w {} +
  touch "$tmp/last-used"
  mv -T "$tmp" "$entry" 2>/dev/null || rm -rf -- "$tmp" # a concurrent install won
  private_hidden_lockfile "$dir"
}

# Rename before deleting so a concurrent link sees the entry whole or not at all.
drop_entry() {
  local entry=$1 doomed
  doomed=$(mktemp -u "$store/.nm-tmp.XXXXXX")
  mv -T "$entry" "$doomed" 2>/dev/null && rm -rf -- "$doomed"
  return 0
}

install_dir() {
  local dir=$1 key entry
  key=$(store_key "$dir")
  entry="$store/$key"
  if $refresh && [[ -d "$entry" ]]; then
    log "$dir: dropping store entry $key for rebuild"
    drop_entry "$entry"
  fi
  if [[ -d "$entry/node_modules" ]] && same_filesystem "$dir" "$store"; then
    touch "$entry/last-used" 2>/dev/null || true
    rm -rf -- "$dir/node_modules"
    if cp -al "$entry/node_modules" "$dir/node_modules" && [[ -f "$entry/last-used" ]]; then
      private_hidden_lockfile "$dir"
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
  local entry name
  for entry in "$store"/*/; do
    entry=${entry%/} name=${entry##*/}
    [[ $name =~ ^[0-9a-f]{32}$ && -f "$entry/last-used" ]] || continue
    if [[ -n $(find "$entry/last-used" -mtime +"$keep_days") ]]; then
      log "pruning store entry $name (unused for ${keep_days}+ days)"
      drop_entry "$entry"
    fi
  done
  find "$store" -maxdepth 1 -name '.nm-tmp.*' -mmin +120 -exec rm -rf -- {} +
}

install_dir .
$root_only || install_dir web
prune_store
