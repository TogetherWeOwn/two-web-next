#!/usr/bin/env bash
# Change-scope gate for `check` (gated by the required `ci-ok`; TOG-11811)
# and the browser/staging smoke jobs (e2e.yml, e2e-staging.yml, deploy.yml
# smoke steps). Prints
# `docs_only=true` only when every path a PR touches is prose that nothing
# executes or reads; anything else, or any doubt, prints `docs_only=false` and
# the full suite runs. Also prints `skip_e2e=true` when no changed path can
# alter what a browser or the staging Worker observes — docs prose plus the
# `test/` unit tree the journeys never execute (Playwright `testDir` is
# `./e2e`, the deploy smoke drives `bin/`), except `test/` helpers the `e2e/`
# tree imports, directly or through other test helpers: changing one runs
# the smoke. The imported set is derived from the checked-out tree, never a
# hardcoded list. Relative path literals are conservative dependencies; an
# import-like comment may run extra smoke. Every other path prints
# `skip_e2e=false`. The
# `skip_e2e` verdict is pure path matching on purpose: a
# doc that a gate reads (docs/config.md) is an input to `check` but proves
# nothing about browser journeys, so it still skips them. `check` ignores
# `skip_e2e`; only the e2e workflows consume it.
#
# Area verdicts (`app`, `worker`, `db`, `full`) let heavy jobs run only when
# their inputs changed. `full` forces every area on: dependency manifests and
# lockfiles, `.github/**`, shared build and tooling config, and this script
# itself. Unknown paths fail closed to `full`. `isolated` identifies the
# standalone CI tools with dedicated fixtures and no application consumers.
# PR_UI_AUDIT_SCOPE=true adds a narrow skip_ui_audits verdict for CI. The
# named release-tool selftests are outside the audit commands, fixture
# dependency trees, and generated inputs. All other paths keep the audits.
# `draft` mirrors the PR draft
# flag from the caller (never inferred here): drafts skip heavy jobs while the
# aggregator still reports.
#
# Usage: ci/change-scope.sh <pr-files.tsv> <expected-file-count>
#   pr-files.tsv: one `filename<TAB>previous_filename` line per changed file,
#   as listed by the pull-request files API. Run from the checked-out PR tree.
#   DRAFT=true in the environment marks the verdict as a draft PR.
#
# No pipelines on purpose: under pipefail an early-exiting reader (grep -q)
# SIGPIPEs its writer and flips the verdict.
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

# Pure path verdict for the browser/staging smoke, computed over EVERY changed
# path (either side of a rename) with no early exit: true unless a path can
# alter what a browser or the Worker observes. It must not share the docs_only
# early exit below — a `test/` path trips that exit while still skipping e2e.
# A truncated list proves nothing for either verdict, so it fails both closed.
#
# Cache the derived dependency closure once per invocation, not per changed
# path. The Node helper uses only built-ins (scope runs before npm ci) and
# handles source extensions, directory indexes and transitive helper cycles.
# Missing e2e/ means no journeys; search/read/resolution errors run the smoke.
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
      # A rename counts both names: moving a journey into test/ does not stop
      # observing it, and moving code out of test/ starts observing it.
      for path in "$name" ${previous:+"$previous"}; do
        case "$path" in
          docs/*|tier0/*) ;;
          test/*)
            if is_e2e_imported_helper "$path"; then
              skip_e2e=false
            fi
            ;;
          # Markdown elsewhere (content/, src/, fixtures outside test/) may
          # be shipped or read, so only root-level prose skips.
          */*) skip_e2e=false ;;
          *.md) ;;
          *) skip_e2e=false ;;
        esac
      done
    done < "$files"
  fi
fi

# Area verdicts for heavy-job gating. Computed over EVERY changed path (either
# side of a rename) with no early exit, independent of the docs_only verdict
# below: a doc a gate reads (docs/config.md) selects no heavy area while still
# running `check`, and a truncated list fails everything closed.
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
      # A rename counts both names: moving code into docs/ is not a docs change.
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
          # Full-run triggers: dependency manifests and lockfiles, shared
          # build and tooling config, CI itself, and this filter.
          package-lock.json|web/package-lock.json|\
          package.json|web/package.json|\
          biome.json|tsconfig.json|ci/tsconfig.json|e2e/tsconfig.json|\
          vitest.config.ts|playwright.config.ts|playwright.staging.config.ts|\
          .github/*|ci/change-scope.sh|ci/e2e-test-helpers.mjs)
            full=true
            ;;
          # Worker deploy surface: dispatch configs, the Tail worker and the
          # Kit spike. Kit UI sources also select the served-app browser and
          # performance gates; preserve worker checks for all Kit inputs.
          wrangler*.jsonc|tail/*)
            worker=true
            ;;
          web/*)
            app=true
            worker=true
            ;;
          # Database: migrations, the journal lock, the drizzle config and the
          # migration tooling under ci/ (history, numbering and snapshot checks,
          # the Neon migrate script and its selftest). Observed by `check` (migrate,
          # history checks, numbering) and `a11y` (the fixtures run the real
          # migrations), not by the perf jobs. Listed before the `ci/*` app
          # arm below, which would otherwise claim these paths.
          drizzle/*|migrations.lock|drizzle.config.ts|\
          ci/check-migration-*|ci/check-snapshot-chain*|ci/db-migrate*)
            db=true
            ;;
          # App: everything the served worker, its assets, the test suites
          # and the browser journeys observe.
          src/*|ci/*) full=true; app=true ;;
          assets/*|public/*|content/*|bin/*|test/*|tier0/*|e2e/*|spike/*)
            app=true
            ;;
          # Prose: area-neutral here; the docs_only verdict below decides.
          docs/*) ;;
          *.md) ;;
          # Unknown paths fail closed: run everything.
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
  # A rename counts both names: moving code into docs/ is not a docs change.
  for path in "$name" ${previous:+"$previous"}; do
    case "$path" in
      docs/*) ;;
      # Markdown elsewhere (content/, src/, test fixtures) may be shipped or read.
      */*) not_docs "$path is outside docs/" ;;
      *.md) ;;
      *) not_docs "${path:-<empty path>} is not documentation" ;;
    esac
    patterns+=(-e "$path")
  done
done < "$files"

# A doc that a gate, test or build reads (docs/url-freeze.md, docs/config.md,
# docs/runbook.md, ...) is an input to `check`, not prose.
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
