#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

tmp_dir=""
cleanup() {
  if [[ -n "$tmp_dir" ]]; then
    rm -rf -- "$tmp_dir"
  fi
}
trap cleanup EXIT

run_without_git() {
  local work_dir list_file rel dest
  tmp_dir="$(mktemp -d)" || exit 126
  work_dir="$tmp_dir/work"
  list_file="$tmp_dir/files.nul"

  mkdir -p "$work_dir/.github" || exit 126
  cp -RP .github/scripts .github/workflows "$work_dir/.github/" || exit 126
  # preview-lifecycle.test.cjs runs this script.
  if [[ -f scripts/preview.sh && ! -L scripts/preview.sh ]]; then
    mkdir -p "$work_dir/scripts" || exit 126
    cp -P scripts/preview.sh "$work_dir/scripts/preview.sh" || exit 126
  fi
  if [[ -f .gitignore && ! -L .gitignore ]]; then
    cp -P .gitignore "$work_dir/.gitignore" || exit 126
  fi

  find . \
    \( -name .git -o -name node_modules -o -name build -o -name dist \
       -o -name dist-tail -o -name dist-tail-production -o -name .wrangler \
       -o -name .svelte-kit -o -name coverage -o -name target -o -name .cache \
       -o -name .t3 -o -name artifacts -o -name 'playwright-report*' \
       -o -name 'test-results*' \) -prune \
    -o -type f \( -name '*package.json' -o -name '*Cargo.toml' -o -name '*Cargo.lock' \) -print0 \
    > "$list_file" || exit 126

  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    dest="$work_dir/$rel"
    mkdir -p -- "$(dirname -- "$dest")" || exit 126
    cp -P -- "$rel" "$dest" || exit 126
  done < "$list_file"

  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$work_dir" init --quiet --initial-branch=main || exit 126
  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -C "$work_dir" add -- . || exit 126

  (cd "$work_dir" && node --test .github/scripts/*.test.cjs)
}

case "${#}:${1:-}" in
  1:workflow-tests)
    if [[ -e .git || -L .git ]]; then
      if ! env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_INDEX_FILE git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        echo "agent-check.sh: invalid git checkout" >&2
        exit 126
      fi
      node --test .github/scripts/*.test.cjs
    else
      run_without_git
    fi
    ;;
  *)
    echo "usage: agent-check.sh workflow-tests" >&2
    exit 64
    ;;
esac
