#!/usr/bin/env bash
set -euo pipefail

files=$1
expected=$2

listed=0
if [[ "$expected" =~ ^[1-9][0-9]{0,3}$ ]] && [ -s "$files" ] &&
  awk -F '\t' 'NF != 2 || $1 == "" || seen[$1]++ || ($1 $2) ~ /[[:cntrl:]]/ { exit 1 }' "$files"; then
  listed=$(wc -l < "$files")
fi
complete=false
if [ "$listed" != 0 ] && [ "$listed" -eq "$expected" ]; then complete=true; fi

e2e_helpers_loaded=false
e2e_helpers_failed=false
e2e_helpers=
is_e2e_imported_helper() {
  [ -d e2e ] || return 1
  local helper=$1
  case $helper in
    *[!A-Za-z0-9_./-]*) return 0 ;;
  esac
  if [ "$e2e_helpers_loaded" = false ]; then
    e2e_helpers_loaded=true
    local script_dir
    script_dir=$(dirname -- "${BASH_SOURCE[0]}")
    if ! e2e_helpers=$(node "$script_dir/e2e-test-helpers.mjs" 2>/dev/null); then
      e2e_helpers_failed=true
    fi
  fi
  [ "$e2e_helpers_failed" = false ] || return 0
  case $'\n'"$e2e_helpers"$'\n' in
    *$'\n'"$helper"$'\n'*) return 0 ;;
    *) return 1 ;;
  esac
}
skip_e2e=false
if [ -s "$files" ]; then
  if [ "$complete" = true ]; then
    skip_e2e=true
    while IFS=$'\t' read -r name previous || [ -n "$name" ]; do
      for path in "$name" ${previous:+"$previous"}; do
        case "$path" in
          docs/*|tier0/*) ;;
          test/*)
            if is_e2e_imported_helper "$path"; then
              skip_e2e=false
            fi
            ;;
          */*) skip_e2e=false ;;
          *.md) ;;
          *) skip_e2e=false ;;
        esac
      done
    done < "$files"
  fi
fi

app=false
worker=false
db=false
full=false
isolated=false
skip_ui_audits=false
if [ -s "$files" ]; then
  if [ "$complete" = true ]; then
    isolated=true
    skip_ui_audits=true
    while IFS=$'\t' read -r name previous || [ -n "$name" ]; do
      for path in "$name" ${previous:+"$previous"}; do
        case "$path" in
          ci/kit-cutover-evidence.test.mjs|ci/kit-cutover-deploy.test.mjs|\
          ci/db-permissions-repair.test.mjs|ci/db-permissions-restore-replay.test.mjs|\
          ci/production-db-identity.test.mjs|ci/staging-provenance.test.mjs) ;;
          *) skip_ui_audits=false ;;
        esac
        case "$path" in
          ci/join-state-evidence-source.mjs|ci/join-state-evidence-source.test.mjs|\
          ci/kit-css-evidence.mjs|ci/kit-css-evidence.test.mjs) continue ;;
          *) isolated=false ;;
        esac
        case "$path" in
          package-lock.json|web/package-lock.json|\
          package.json|web/package.json|\
          biome.json|tsconfig.json|ci/tsconfig.json|e2e/tsconfig.json|\
          vitest.config.ts|playwright.config.ts|playwright.staging.config.ts|\
          .github/*|ci/change-scope.sh|ci/e2e-test-helpers.mjs)
            full=true
            ;;
          wrangler*.jsonc|tail/*)
            worker=true
            ;;
          web/*)
            app=true
            worker=true
            ;;
          drizzle/*|migrations.lock|drizzle.config.ts|\
          ci/check-migration-*|ci/check-snapshot-chain*|ci/db-migrate*)
            db=true
            ;;
          src/*|ci/*) full=true; app=true ;;
          assets/*|public/*|content/*|bin/*|test/*|tier0/*|e2e/*|spike/*)
            app=true
            ;;
          docs/*) ;;
          *.md) ;;
          *) full=true ;;
        esac
      done
    done < "$files"
  else
    full=true
  fi
else
  full=true
fi

if [ "${PR_SUITE_SCOPE:-false}" = true ] && [ "$isolated" = true ]; then skip_e2e=true; fi

draft=false
if [ "${DRAFT:-}" = true ]; then
  draft=true
fi

if [ "${PR_UI_AUDIT_SCOPE:-false}" = true ]; then
  echo "skip_ui_audits=$skip_ui_audits"
fi

not_docs() {
  echo "change-scope: $1" >&2
  echo "docs_only=false"
  echo "skip_e2e=$skip_e2e"
  echo "app=$app"
  echo "worker=$worker"
  echo "db=$db"
  echo "full=$full"
  echo "draft=$draft"
  exit 0
}

[ "$complete" = true ] || not_docs "incomplete or ambiguous changed-file list"

patterns=()
while IFS=$'\t' read -r name previous || [ -n "$name" ]; do
  for path in "$name" ${previous:+"$previous"}; do
    case "$path" in
      docs/*) ;;
      */*) not_docs "$path is outside docs/" ;;
      *.md) ;;
      *) not_docs "${path:-<empty path>} is not documentation" ;;
    esac
    patterns+=(-e "$path")
  done
done < "$files"

rc=0
readers=$(git grep -lF "${patterns[@]}" -- . ':(exclude)*.md') || rc=$?
case $rc in
  0) not_docs "changed docs are read by: ${readers//$'\n'/, }" ;;
  1) echo "docs_only=true" ;;
  *) echo "change-scope: git grep failed ($rc)" >&2; exit "$rc" ;;
esac
echo "skip_e2e=$skip_e2e"
echo "app=$app"
echo "worker=$worker"
echo "db=$db"
echo "full=$full"
echo "draft=$draft"
