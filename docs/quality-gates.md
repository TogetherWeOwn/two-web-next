# Quality gates

Deterministic gates over reviewer judgment. New gates start WARN (report, do
not fail) unless marked HARD. All of them run on the existing runners only.

- **fetch-await (HARD):** `sg-rules/fetch-await.yml` (`language: ts`,
  `src/**/*.ts`) plus its twin `sg-rules/fetch-await-tsx.yml`
  (`language: tsx`, `src/**/*.tsx`) require every `fetch(...)` in `src/**`
  to be awaited, returned, or `.then/.catch`-chained. Fails `check` via
  `npm run scan:fetch-await`; its error-severity fetch rules fail while
  warning-severity rules remain report-only. The `await`/`return` search stops at the nearest
  function boundary, so a floating call inside a callback is still flagged;
  a concise arrow body (`(u) => fetch(u)`) is the callback's implicit return
  and stays exempt. Islands (`assets/islands/*.js`) are out of scope: they
  use assigned `.then` chains behind generation guards. Rule fixtures live
  in `sg-tests/fetch-await*.yml` and run under `npm run scan:rules-test`.
- **HTTP scan suppression guard (HARD):** `npm run scan:fetch-await` also
  rejects `ast-grep-ignore` comments in JavaScript and TypeScript under
  `src/http/`, including hidden directories. The guard runs before ast-grep
  and does not depend on any HTTP import rules.
- **Rendered HTML assertions (HARD on added lines):** `npm run scan:fetch-await`
  checks inline markup queries in JavaScript and TypeScript smoke, probe, and
  parity tooling. Use the [shared DOM queries](../ci/rendered-page.mjs) or a
  Playwright locator. The Git baseline preserves existing assertions. Raw-body
  leak checks, MIME types, XML-specific tags, and fixture inputs stay valid.
- **Byte-limit comparisons (HARD):** The same scan rejects direct
  `byteLength` comparisons in authored JavaScript and TypeScript under
  `src/`, `web/src/` and `assets/`. Use [the shared length helpers](../src/http/length-limit.ts)
  for measured bytes and UTF-8 text. Stream readers can still accumulate
  `chunk.byteLength` and pass the total to the helper. Use the explicit
  code-unit or code-point helper for text caps measured in those units.
  The rule checks comparison expressions, including equality. It does not
  trace local variables or scan Svelte files, hidden paths, generated
  output or tooling.
  The existing return-path cap in `authReturnHref` has a syntax-specific
  exception so the attendee URL builders stay dependency-free. Move the cap
  to the server callers' shared module before removing that exception.
- **Changed-lines coverage (WARN, 80%):** `ci/patch-coverage.mjs` intersects
  the PR diff with `coverage-final.json`; added TS lines nobody executes warn.
  Missing or malformed `coverage-final.json` fails the step instead of skipping,
  so broken evidence cannot silence the gate (docs-only and draft PRs skip
  via the unchanged scope guard). Aggregate floors in `vitest.config.ts` stay.
  Flip to `--strict` for HARD. See [CLI, JSON schema and recovery](#patch-coverage-cli).
- **Semgrep TS + secrets (HARD):** `ci/semgrep-rules.yml` flags dangerous
  sinks (`eval`, string `setTimeout`, `innerHTML`, `document.write`) and
  secret-shaped literals. CI installs the pinned CLI into a Python virtual
  environment and runs `ci/semgrep-warn-selftest.mjs` against a planted finding
  before scanning the tree. Setup, selftest, partial-parse errors, scanner
  failures, and findings fail the `check` job and therefore the required `ci-ok`;
  the scan uses
  `--strict --error`. The regression test in `test/workflow-hardening.test.ts`
  pins the fail-closed workflow wiring. The selftest matches the rule id by
  suffix because Semgrep prefixes it with the config path. Full-history leak
  scanning stays with gitleaks.
- **Mutation nightly (non-blocking):** `ci/mutation-sessions-join.mjs` weakens
  one auth check at a time and runs the hermetic kill suite; survivors are
  coverage gaps in the report artifact, never a red build.
- **Focused mutation (HARD, not run now):** the `mutation-roles-wall-time.yml`
  workflow ([removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520)) failed on new applicable survivors. See the [focused mutation gate](#focused-mutation-gate).
- **Test inventory (HARD):** `ci/test-inventory.mjs` fails the job when a
  `*.test.ts` / `*.test.mjs` file is reachable from no CI job. The same
  step gates Playwright specs: every `e2e/**/*.spec.ts` and
  `e2e/**/*.visual.ts` must match a CI-referenced config's
  testDir/testMatch and not be excluded by testIgnore (honoring workflow
  file filters) or be imported transitively by such a spec. Import edges
  are side-effect imports, re-exports and require calls: a named import of
  a spec fails closed (Playwright's Babel elides unused bindings), as do
  argument forwarding (bare positionals as well as `--`) and
  `--prefix`/`--workspace` redirects on Playwright scripts. YAML run
  scalars are decoded before shell scanning, with explicit block indentation
  so leading command whitespace cannot hide later commands. Folded, plain
  and quoted multiline values cannot hide forwarded arguments. A workflow
  step or invoked package script that runs Playwright must run at the repo
  root: any other `working-directory:` or a preceding `cd`, `pushd` or `popd`
  fails closed (including compound shell commands, Bash `time [-p] [--]`
  prefixes, quoted/empty assignment values, repeated `command`/`builtin`
  wrappers and nested npm runs). The cwd scan consumes whole shell words;
  whitespace or separators inside quotes cannot hide a following cwd change.
  `--json` prints the Playwright
  summary (`playwright-spec-reachability`, `OK`/`PLAYWRIGHT_SPEC_ORPHAN`,
  `next_action`). The step runs `npm run test:inventory -- --strict` with
  no `continue-on-error`; the `--selftest` stays hermetic (fixture trees
  plus wiring checks that never depend on the tree having zero orphans).
- **Tier-0 check (required):** `npm run test:tier0` runs the fast-check
  validator properties, the role x route authz matrix and the
  default-planner EXPLAIN seq-scan check from `tier0/` (own vitest config:
  every `test/**` file runs inside the blocking coverage step, so Tier-0
  stays isolated in its own runner). The `check`-job step runs against the
  job Postgres service and prints the changed query files beside the verdict.
- **Floor guard (HARD):** `ci/floor-guard.mjs` enforces the CONSTRAINTS.md
  floor on the PR diff: new suppressions, test skips (unconditional calls and
  conditional `.skipIf`/`.runIf`, options-object `skip:`, and ternary
  suite/test selection forms), deleted test files
  (including `*-selftest` scripts), net-removed assertions, source-code stubs,
  new exception rows, lowered table thresholds, removed enforced-threshold
  rows, and added `.constraintsignore` lines fail `check`. Renamed threshold
  rows pair by their Checked-by cell, so a rename-plus-lowering still fails.
  Removed threshold rows read the origin path, so moving CONSTRAINTS.md to
  another name and lowering a row still fails; moving CONSTRAINTS.md to a
  name that no longer matches fails as a threshold removal even with no row
  edit, and deleting CONSTRAINTS.md fails as a threshold removal. Test renames are judged against the runner
  globs (vitest includes test/** plus ci/audit-lifecycle.test.mjs, Playwright
  specs under e2e/); e2e safety and ci selftest scripts run via enumerated
  paths (only ci/a11y-*.test.mjs runs via glob), so any rename of those needs
  a waiver. Merge-queue squash messages hard-wrap PR bodies at ~72 columns,
  so `unfoldFloorWaiverLines` joins nonblank continuation lines after each
  `Floor-waiver:` line before matching; path-based waiver parsing removes
  wrap-inserted spaces within the path
  (`ci/floor-guard.mjs:404-423, 425-451`).
  Waivers are reasoned commit trailers (`test-deleted`, `assertion-removed`,
  `threshold-removed`, `new-exemption`) and every active one is printed to the
  log and the job summary for reviewer visibility. The ignore list is pinned
  to the merge base: branch-added entries take effect only behind a
  `new-exemption` waiver. It scopes skip detection to test code and stub
  detection to source/test code; generated minified islands are exempted by
  `.constraintsignore`. An assertion paired with one added in the same test
  file reads as a replacement. A conditional skip paired with a skip removed
  from the same test file reads as a replacement; an unconditional skip added
  in its place still fails. JavaScript/TypeScript skips are counted as syntax
  constructs in complete merge-base and working-tree sources using the existing
  Babel parser, without executing them or evaluating conditions. Wrapped
  expressions and multiple gates on one line keep the same count; a skip in
  any builder-chain segment (`it.skip.each`, including tagged-template
  builders) counts once per registration; comments,
  strings, fixture data and callback-local objects supply no replacement credit.
  `skip:` keys count only in test-call options (including literal spreads), not
  arbitrary nested objects. Other languages keep the legacy call spellings.
  The `guardDiff` fixture API accepts complete source fragments; callers with
  partial hunks must pass `sources: new Map([[path, { before, after }]])`.
  Unparseable fragments throw. Unreadable or unparseable test sources make the
  CLI fail closed with exit 2, as for failed or oversized diffs, rather than
  looking clean.
  Mirror every `Floor-waiver:` trailer from branch commits in canonical form
  in the PR body: `check_queue_visible_waivers` (`ci/pr-lint-output.py:26-71`) scans
  branch commit messages (`git log --format=%B HEAD --not <base>`,
  `ci/pr-lint-output.py:48-61`) and fails the PR (`sys.exit(1)`,
  `ci/pr-lint-output.py:65-70`) when `missing_body_waivers`
  (`ci/floor_waiver_body.py:60-62`) finds any canonical trailer from the
  commits absent from the body, where `waiver_trailers`
  (`ci/floor_waiver_body.py:51-57`) unfolds wrapped lines and canonicalizes
  whitespace (`ci/floor_waiver_body.py:6-10,17-48`). The mirror exists for
  merge-queue validation (`ci/pr-lint-output.py:67`): the queue squash lacks
  branch-only trailers, so without the body copy it would fail floor-guard
  (`ci/pr-lint-output.py:31-35`).
- **Shared ast-grep rules (WARN):** `sg-rules/ts-*.yml` are vendored
  byte-identical from the shared meta-only quality assets
  (`quality/meta-only/rules/ts/`) instead of rewritten: `ts-admin-join-attempt-write`
  (no SQL writes to join-attempt history from admin stores),
  `ts-path-stat-then-stream` (open once, stream the same descriptor),
  `ts-probe-unbounded-buffer` (bounded probe bodies), and
  `ts-vacuous-literal-expect` (no literal-true assertions). They run at
  warning severity inside the existing `ast-grep scan` step, so they report
  without failing; their fixtures live in `sg-tests/` with recorded
  baselines (`npm run scan:rules-test`, also run in that CI step).
  `ts-probe-unbounded-buffer` targets a `wrangler/src/**` tree this repo does
  not have, so it is wired for parity but never fires here. Wiring the rules
  caught one live `expect(true).toBe(true)` placeholder in
  ~~test/seo-headers.test.ts~~, replaced with a mapping-table pin that asserts
  every documented section exists in the file.
- **Raw byte-length comparisons (HARD):** `npm run scan:fetch-await` checks
  authored application code, Node `.mjs` and `.js`, and Svelte script bodies
  under `web/src/`. The Kit compiler supplies script ranges. The Node and
  attendee-path checks count exact comparisons per file against the Git base.
  The scan includes ignored tracked files and neutralizes inline suppressions.
  Use the shared predicates in `src/http/length-limit.ts`. For local scans,
  install Kit dependencies with `npm ci --prefix web --include=dev`.

## Pull-request CI selection

Ready in-repository PRs require successful same-head lint, secret scan and size
jobs before CI and browser suites start. After a metadata-only gate fix with the same base,
rerun failed CI and E2E jobs. Forks run full suites and keep the separate required
gates because Actions omits their run-to-PR association.
Standalone join-state evidence and Kit CSS evidence changes skip the Vitest
shards and browser suites. Static checks and dedicated fixtures still run.
Shared or uncertain changes, main pushes and scheduled runs keep full coverage.

## Patch coverage CLI

`ci/patch-coverage.mjs` is the single patch-coverage authority. It reads the
existing v8/Istanbul JSON report once, then compares the merge base of
`origin/main` and `HEAD` with `HEAD`. Only added `.ts`/`.tsx` lines under
`src/` and `tail/` are scored; it does not generate coverage, fetch Git refs,
write files, retry, use the network, or act on a deployment/database.

```sh
node ci/patch-coverage.mjs --help
node ci/patch-coverage.mjs --json --base origin/main
node ci/patch-coverage.mjs --strict --json --base origin/main
# Hermetic, no report/database/dependencies/network needed:
npm run patch:coverage:selftest
# Independent boundary corpus alone:
node --test ci/patch-coverage-acceptance.test.mjs
```

`--json`, `--strict` and `--base <ref>` can be combined once each. `--help`
and `--selftest` are standalone modes, read no inputs, and cannot be combined
with scoring flags. Unknown/duplicate flags, missing/empty base values and
leading-dash base options exit **2**, before reading inputs or running Git.
Base values accept a local ref/hash using letters, digits, `_./@{}~^+-`
(starting with a letter, digit or underscore); no shell interpolation occurs.
Git failures/timeouts become `git_failed` with no raw Git diagnostics. Each
of the two read-only Git commands has a 10s timeout and a 64MiB output cap.
No `--dry-run` is needed or accepted: all modes are already read-only.

### Scoring and evidence admission

- Hunk counts distinguish metadata from source: `+++counter` is an added
  `++counter` statement inside a hunk, and `---counter` consumes only the old
  side. File/hunk changes, context, Git-quoted paths, the single TAB
  terminator Git appends to space-containing `+++` headers, and no-newline
  markers preserve new-side line numbers.
- In a present file, only statement **start** lines enter the denominator.
  Any positive statement hit on that line covers it. Other added lines
  (including type-only lines, blanks and braces) are `skipped`, not missed.
- A file absent from an otherwise valid report remains fully uncovered:
  **all** its added TS/TSX lines count as missed. An empty report object is
  valid evidence of no instrumented files, not a missing report.
- A valid empty/non-TS diff or a present type-only file with empty maps has
  `total=0`, `hit=0`, `pct=100`. Malformed evidence never gets that receipt,
  even on an empty diff.
- The report and every file entry must be objects, not null, arrays or scalars.
  Each file requires `path`, `statementMap` and `s`. Map/hit IDs must match
  exactly; locations require safe positive integer lines and either a safe
  nonnegative integer column or an explicit null (the v8 reporter emits null
  for unknown positions, and only start lines enter the score). The end must
  be at or after the start, with same-line column order enforced only when
  both columns are known. Hits must be safe nonnegative integers. Empty maps
  are valid only when both are empty.
- Keys and `path` must normalize to the same nonempty repo-relative path,
  with no control characters or traversal outside the repo. Duplicate
  normalized file entries are ambiguous and rejected. All entries, including
  unchanged files, are validated **before** any score is emitted. Function
  and branch maps are not used by this statement-start metric.

### JSON v1 and recovery

`--json` writes exactly one JSON object to stdout, with no annotations or
stderr diagnostics. Keys are emitted in a fixed order; there are no timestamps,
absolute paths or raw report data. `added`, `missed` and `skipped` hold complete
repo-relative `file:line` IDs, sorted by file (code-unit order), then numeric
line, independent of report order. The schema version changes if these
semantics change. Extra fields may be added compatibly.

```json
{"schema_version":1,"floor":80,"verdict":"WARN","error_code":null,"next_action":"add_tests","total":4,"hit":3,"pct":75,"added":["src/a.ts:1","src/a.ts:2","src/a.ts:3","src/a.ts:4"],"missed":["src/a.ts:4"],"skipped":[]}
```

| Verdict / error_code | Exit | next_action |
| --- | --- | --- |
| `PASS` / null, at least 80% | 0 | `none` |
| `WARN` / null, below 80% by default | 0 | `add_tests` |
| `FAIL` / null, below 80% with `--strict` | 1 | `add_tests` |
| `ERROR` / `missing_report` | 1 | `generate_coverage`: run `npm run test:coverage` in the disposable test environment |
| `ERROR` / `invalid_coverage` | 1 | `fix_coverage_report`: regenerate a complete valid report; never hand-fill missing maps |
| `ERROR` / `git_failed` | 1 | `check_base`: check the local ref/repository, then rerun |
| `ERROR` / `invalid_arguments` | 2 | `fix_arguments`: follow `--help` |

Errors set `total`, `hit` and `pct` to **null** and all line arrays to `[]`.
They name only a fixed error code and safe next action, never a report value,
path, parser exception or stack. Human mode retains its summary, at most
30 uncovered lines (each ID bounded to 180 UTF-8 bytes plus a truncation
marker), an omitted-line count and `::warning::` below the floor, even in
strict mode. Errors retain bounded `::error::` diagnostics. Complete IDs
remain available in JSON; human output sanitizes control characters.

`npm run patch:coverage:selftest` runs the original seven checks, the
independently authored acceptance corpus, and supplementary edge fixtures
through the existing required CI step. Fixtures exercise real local Git and
the shipped CLI: exact counts/line IDs, default/strict exits, malformed
reports with canaries, repeatability, and no writes/network/timers/retries.
They do not need a full coverage run. Generating a real report still requires
the disposable test database described in [the README](../README.md#coverage-ratchet).

## Focused mutation gate

The fixed seven-mutant subset is `R4`–`R7` (`src/roles.ts`: blank-allowlist
admit, fetch-failure admit, lookup-failure admit, any-role admits) and `W1`–`W3`
(`src/admin/validation-wall-time.ts`: fold flip, gap admitted, unknown zone
admitted). It runs only `test/moderator-malformed-success.test.ts` and
`test/event-time-validation.test.ts` (46 tests), with no database URLs inherited
by Vitest. The slow session/join/admin mutants remain in the existing nightly
job; that inventory, its safeguards and all coverage floors are unchanged.

In Actions, `npm run mutation:roles-wall-time -- "$TARGET_SHA"` selects source or
paired test changes between the PR merge commit and its first parent.
Merge groups use their base and main pushes use the previous main SHA. The runner
refuses dirty targets, requires a green unmutated baseline, checks unique
anchors, and reuses the nightly targeted restore with SHA-256 verification
before proceeding to another mutant. Each Vitest child has a 20-second cap;
the job has a ten-minute cap. No whole-tree checkout or dirty-target bypass
is offered. A restore mismatch stops further mutation and preserves unexpected
bytes for inspection. Abrupt runner loss or an uncatchable process kill cannot
promise cleanup; partial reports are saved before mutation and after each result.

For a head survivor, the runner compares the same mutation on the target
in a temporary Git worktree with the same installed dependencies. A survivor
at both revisions passes. New survivors and infrastructure failures exit 1.
`artifacts/mutation-roles-wall-time/report.{json,md}` records baseline
failure, missing inputs, stale/ambiguous anchors, timeouts, signals, spawn/load
errors and restore mismatches. Exit 1 from Vitest is not enough to count a kill:
the selected suite must produce complete, non-skipped assertion results with an
actual failed test. Reports include per-mutant before/after hashes. The
always-run workflow summary writes an infrastructure fallback if no runner
report exists, and the always-run upload preserves available reports and logs.

The Actions selftest exercises the gate with Git and Vitest fixtures. Reviewers
require a green `focused-mutation` job, which runs independently of `ci-ok` and
deployment. The proposed required status context is `focused-mutation` from
GitHub Actions. The owner adds it after it passes on merged main and on two later
PRs, and records the branch protection change in the progress log.
