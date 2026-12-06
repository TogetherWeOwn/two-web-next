# Contributing

## Pull request contract

- Work on a branch and open a PR. Never push to `main`. Name branches
  `type/short-slug`, for example `fix/sudo-window`.
- Squash-merge only. Each PR is one logical change. The squash commit takes the PR
  title and body, so write both for the history on `main`.
- PR title = Conventional Commits header: `type(scope): summary`, for example
  `fix(auth): refuse expired sudo sessions`. Release automation reads these headers.
- Use the [PR template](.github/pull_request_template.md): what, why, how tested.
- Keep references public-safe. Do not put internal card IDs, instance UI links,
  the internal host, private URLs, tokens or secrets in any title, body, commit,
  comment or branch name.
- Credit the contributors whose work you build on.
- Open issues with the forms in `.github/ISSUE_TEMPLATE/`. Report security
  vulnerabilities privately, as described in [SECURITY.md](SECURITY.md), never in an
  issue.

### Branch protection and required checks

The repository ruleset on `main` requires changes to arrive through a pull request
(squash merge only, no force-push or deletion) and requires `ci-ok`, `gitleaks`
and `e2e-ok` to pass.

The journeys count only through the aggregator in e2e.yml: it fails when the
scope job fails or the browser journeys fail or are cancelled, and passes a
skipped journey run only on an explicit scope verdict (docs/test-only) or a
draft. Production changes follow the [release gate](#production-release-gate).

### Merge and production staging evidence

After merge, the resulting `main` SHA must pass the existing full CI,
staging deploy, staging e2e and soak gates before automatic production
promotion. Here the path is [deploy.yml](.github/workflows/deploy.yml),
[e2e-staging.yml](.github/workflows/e2e-staging.yml), then the promotion guard in
[deploy-production.yml](.github/workflows/deploy-production.yml). A PR-head pass or a different `main` SHA does not qualify the
production candidate. See the [deployment runbook](docs/runbook.md#deploy-and-record-the-rollback-pointer)
for the existing staging, promotion, migration and rollback checks. Missing or
failing post-merge qualification holds production promotion, not a request to
stage the unmerged PR first.

The automatic path is not a promise that every merged SHA becomes eligible.
On automatic runs, `e2e-staging.yml` checks the serving SHA under the staging
deploy lock. A valid mismatch marks the run ineligible and skips all four
qualification jobs. A missing or unreadable identity leaves their own identity
checks in charge. Manual dispatch follows the regular qualification path.
The workflow also scope-skips `staging-journeys` and `staging-passive`
for docs/test-only deploys. Those skips are not passing qualification evidence;
`ci/resolve-promotion-sha.mjs` requires successful journeys and executed quality
checks in a post-deploy `workflow_run`, plus soak, for automatic selection.
If releasing a scope-skipped candidate, run `e2e-staging` by manual dispatch
from the matching deployed `main` revision after merge to obtain the missing
journey/passive evidence. The automatic resolver does not select manual-dispatch
runs, so this does not itself make that SHA auto-promotable. Any explicit
production dispatch requires exact-SHA release approval and all existing
promotion, migration and rollback guards. Hold promotion if matching evidence
cannot be obtained.

### Production release gate

Treat each production deploy, data or schema migration, secret or grant change,
and production configuration or flag change as a separate release task. Before
the change:

1. Required checks passed on the candidate commit or artifact.
2. The candidate ran on staging and passed its staging checks and smoke
   test, including the soak.
3. Resolve recovery blockers and retain incident and staging rollback-drill
   guards. Take and verify a backup or snapshot before data or schema changes.
   Document the previous version and rollback or restore path, rehearsed where supported.

Use authorized identities for all production changes. Run deploys and migrations
through the existing protected workflows. For other operations, use the existing
protected procedure, such as the [secret rotation procedure](docs/runbook.md#secret-rotation-pointer-procedure-only).
If an operation requires a deployment, hold it until the protected deploy
workflow can execute it.
For automatic promotion, [the resolver](ci/resolve-promotion-sha.mjs) requires the
qualified, soaked staging SHA to equal `PRODUCTION_ACCEPTED_SHA`. An authorized
executor sets that variable to the exact approved SHA only through the existing
access boundary. Manual dispatch keeps the existing workflow protections. On a
regression, roll back promptly through the protected path.

### Change-gated CI and `ci-ok`

Heavy CI jobs run only when their inputs changed (TOG-14877 CI standard). The
`scope` jobs (in `ci.yml` and the workflows that mirror it) fetch the
changed-file list and the base commit's scope scripts in the only step that
holds a token, then run those base-branch scripts in a token-free step and
publish only validated verdicts: every expected key exactly once, `true` or
`false`. Fast-pass claims (`docs_only`, `skip_e2e`, `full`) are re-derived
from the file list and only ever downgraded toward running more. The
`scope` job in `ci.yml` classifies every pull request into areas — `app`
(served code, assets, tests, journeys), `worker` (dispatch configs, the Tail
worker, the Kit spike), `db` (migrations) — plus `full` (lockfiles,
`.github/**`, shared config, or anything unknown: run everything) and `draft`.
`a11y` runs on app/db, `lighthouse` and `bundle-budget` on app. The trusted base classifier can
exempt only `a11y` and `lighthouse` on a same-repo PR whose complete diff
consists of edits to the named standalone release-tool selftests in
[`ci/change-scope.sh`](ci/change-scope.sh). Adds, deletes, renames, file type
changes, uncertain diffs and older classifiers use the usual audit selection.
`ci-ok` still requires the bundle budget and every other selected job. Merge
groups, main qualification, nightly runs and dispatches use the existing full
selection and merge-queue reuse rules.

`check` runs unless its run was
cancelled and waits for `scope` and `dependency-admission`, not the independent
accessibility or performance jobs. It skips heavy steps on docs-only and draft PRs.
For non-draft code changes, coverage shards and coverage replay wait for lint and
type checks to pass after dependency admission. Failed static checks still fail
`ci-ok`.
`ci-ok` requires static checks and coverage replay, which verifies shard inputs before enforcing unchanged floors.
Each coverage and Node 22 shard uses two Vitest workers. Each worker gets its
own job-private Postgres cluster and runs the files assigned to it serially.
The `check` job on `main` publishes the shared npm tarball and Playwright
Chromium caches. CI and browser smoke jobs restore those caches
using lockfile hashes and runner platform prefixes. A miss still runs the
locked installs.
Three independent Kit browser jobs run alongside `check` for non-draft,
non-docs-only full, app or worker scopes. `kit-browser-calendar` runs the
shared fixture cases named `calendar …`; `kit-browser-fixture` runs the rest
and the isolation test. `kit-browser-lifeline` runs the Lifeline test and
uploads its eight screenshots. `ci-ok` requires every selected job's success
and a Lifeline upload ID. Failure, cancellation or an unexpected skip fails
the gate. The fixture and calendar jobs retain their screenshots in
`kit-admin-event-fixture` and `kit-calendar-fixture`. The standalone Kit browser
workflow runs the same fixture suite only on manual dispatch.
The Node 22.23.0 `engines` floor is asserted in each of three `node22-shard`
jobs. The first shard also runs lint and typecheck. For a selected run,
`node22-compat` requires the matrix to succeed and checks that each Vitest
report lists exactly the files assigned by the configured sequencer before
replaying all three reports. GitHub Actions can skip a same-repository PR's
selected matrix when the Together We Own GitHub App certifies that Boat already
passed the matrix and report replay for both parents of the checked-out merge
commit. If the hosted matrix is cancelled, `node22-compat` can use a matching
receipt that arrived after the matrix started. This includes timeouts that
GitHub reports as cancellations. A failed matrix, or a cancelled matrix
without a matching receipt, fails compatibility. The scope job selects
the Node 22 matrix on the Sunday schedule and on manual dispatch. On a non-draft
PR, a merge-queue group or a main push, it also selects the matrix when the
change touches any of:

- `package.json`, `package-lock.json` or `npm-shrinkwrap.json`, at the root or
  under `web/`
- `.nvmrc`, `.node-version`, `.tool-versions`, `.npmrc` or `web/.npmrc`
- `vitest.config.*` or `vitest.workspace.*` at the root, or `vitest.config.*`
  under `web/` or `tier0/`
- the `postinstall` scripts `ci/build-ember-tokens.mjs`,
  `ci/build-leaf-css.mjs` and `ci/build-events-css.mjs`, or their helper
  `ci/css-dictionary.mjs`
- `.github/workflows/ci.yml`, `ci/node22-progress*`,
  `ci/verify-vitest-shards.mjs` or `ci/vitest-postgres.sh`

It also selects the matrix whenever it cannot read the exact changed-file list.
Otherwise the Node 24 coverage shards run the same suite, the matrix must stay
skipped, and `node22-compat` fast-passes. It also fast-passes on docs-only,
draft and isolated PRs, which skip both matrices.
The `ci-ok` aggregator requires `docs-links`, `node22-compat` and every
selected job's result, and reports the overall conclusion. In a run
cancelled by a newer run on the same PR, both conclude cancelled rather than
failed, and the newer run's `ci-ok` decides the merge. Main pushes and the Sunday schedule
run the full suite, with the Node 22 replay selected as above. The `ci-ok`-as-required-check ruleset cutover is an
OPERATOR step after merge plus green probes — never part of a PR.

While `main` requires the merge queue, PR heads defer `a11y`, `lighthouse`, `bundle-budget`, the Kit browser jobs and `browser-smoke` to the merge group;
a main push with complete exact-SHA merge-queue CI takes the draft fast pass, which the deploy gates re-verify. To leave the queue, set `CI_MERGE_QUEUE_DEFER=off`
and disable the ruleset only after every open PR head has fresh full green `ci` and `e2e` runs (re-run all jobs, or push); `ci-ok` and `e2e-ok` refuse partial reruns of queued runs.

During each Node 22 shard, `ci/node22-progress.mjs` emits a
`[node22-progress]` JSON snapshot immediately and every 60 seconds, at most
43 times (through minute 42). Each snapshot has at most 32 process rows and
8 KiB of output. It observes the step shell's main-thread descendant tree,
excluding itself: numeric PIDs/parents, state, cumulative CPU ticks, RSS pages,
thread counts and process-start ticks. Compare consecutive rows for CPU or
resource changes alongside the existing test output; these are observations,
not proof of a particular hang or its cause. `truncated` marks incomplete tree
reads/caps; unavailable or replaced roots stop the sampler with a fixed message.
No argv, environment, names, test output, stack/heap dumps or database queries
are collected. The sidecar never signals the suite, and its cleanup does not
replace the original command's exit status or extend the 45-minute job timeout.
Its selftests use only local proc fixtures and controlled child processes.

### Secret-scan allowlists

The required `gitleaks` job (also in `pr-gates.yml`) scans the full history
reachable from the checked-out commit. On pull requests, this starts at GitHub's
PR merge commit, not the submitted branch tip. The scan forces text diffs and
compares each merge with its first parent, including conflict resolutions.
That comparison can report content inherited from another parent under the
merge SHA. Use commit-scoped ignore fingerprints to limit an exception to one
occurrence. A fingerprint scoped to the original commit does not also exempt
the merge occurrence.

On a pull request the job applies the merge commit's first parent's
`.gitleaks.toml` and `.gitleaksignore` and ignores inline `gitleaks:allow`
comments, so a PR cannot allowlist its own leak. If a change legitimately needs a
new allowlist entry, merge that entry first as a small, separately reviewed PR;
the next scan honours it. A new fixture that trips a rule therefore waits for that
entry, or uses a value an existing entry already covers. Push-to-main scans use
the repository's own files. Run `GITLEAKS_BIN=<path>
.github/scripts/test-gitleaks-scan.sh` to repeat the offline self-test the job
runs. The scanner archive is pinned by SHA-256 in `pr-gates.yml`; bump
`GITLEAKS_SHA256` from the release's `gitleaks_<version>_checksums.txt` together
with `GITLEAKS_VERSION`.

## Dependency security and static analysis

The `dependency-admission` job runs the audit selftests, npm policy fixtures,
lockfile audit and dependency-pin guard once, without a database or a workspace
install. `check` requires its success before installing dependencies, and `ci-ok`
requires its explicit success. Both jobs share an exact Node patch release so
`check` installs with the npm release that passed the policy fixtures. To refresh
audit evidence, rerun all jobs; rerunning only failed jobs can reuse successful
admission. Only docs-only and draft PRs fast-pass inside the job. The audit reads
every lockfile root (`package-lock.json` and
`web/package-lock.json`), includes development/optional/peer dependencies, and
blocks high, critical or unknown severity. It prints one result per lockfile
(`.` and `web`) and fails when either has a non-excepted finding. A missing
lockfile for either root fails closed on every event. It forces online
auditing even when npm's environment or `.npmrc`
enables offline mode, using a fresh per-lockfile cache rather than the restored
installation cache (which can retain stale advisory severity). The owned audit
caches are removed on success or failure. A child-only Node preload also validates
the exact raw bulk advisory response before npm can normalize it. A clean `{}`
is valid; `null`, arrays and missing/unknown advisory severities are not. The
preload observes bounded HTTP/HTTPS bodies (including compressed responses),
without changing registry selection, authentication or response bytes. Its
separate validation pipe journals counters/booleans and fixed transport codes/statuses,
not registry data. Progress is written before npm consumes it and survives a timeout kill.
Missing/incomplete validation, unsupported audit redirects/legacy quick fallback,
and a future npm transport that escapes observation fail closed. The gate requires
an observed valid bulk response, even for a lockfile with no audit candidates.
Cyclic `via` references are traversed once per reachable package, retaining every
advisory ID and blocking severity. Invalid JSON, malformed/inconsistent severity
counters, missing references, registry/process failures and invalid/expired
exceptions also fail closed.
Each lockfile gets 3 attempts with 5s/15s backoff and a fresh owned cache per
attempt. When every attempt fails with a positively identified registry
transport fault, the gate records that lockfile as unavailable, never clean:
a 120s timeout with an observed bulk request still pending and no permanent
validation failure, or a fault confirmed by the preload's observation of the
bulk request: a typed request-error code (ECONNREFUSED,
ECONNRESET, EPIPE, ETIMEDOUT, EAI_AGAIN, ENOTFOUND, ECONNABORTED, ENETUNREACH,
EHOSTUNREACH, ENETRESET, ENETDOWN, EHOSTDOWN) at the bulk advisory endpoint, or
an HTTP 5xx from that endpoint. Response-body/message/URL tokens never supply
transport evidence. Invalid responses remain blocking even if npm later stalls;
a timeout before any observed bulk request and mixed crash/outage exhaustion also
remain blocking. Policy schema, duplicates and expiry are validated before any
audit, independently of availability. The gate still audits the other lockfile,
so an advisory there keeps blocking. On `pull_request` (not `merge_group`) an outage with no blocking
finding annotates a bounded, redacted `::warning::` (lockfile, kind, attempts;
no URLs, bodies, or tokens) and exits 0. On `push` (main), `schedule`,
`workflow_dispatch`, and local runs the same outage fails closed with exit 1.
Crashes, signal kills, HTTP 4xx (including 401/403), malformed bodies,
unobserved transport, and a missing npm or preload always fail closed on every
event; completed permanent failures never retry.
Info/low/moderate findings do not block. Dependabot owns dependency upgrades;
the gate never runs `npm audit fix`.

`ci/deps-audit-allowlist.json` starts empty. A reviewed exception has this shape:

```json
{
  "package": "affected-package",
  "range": "<2.0.0",
  "severity": "high",
  "advisoryIds": [100001],
  "reviewed": "2026-09-30",
  "expires": "2026-10-07",
  "reason": "Why this risk is temporarily accepted; tracking issue and mitigation"
}
```

An exception may add an optional `lockfile` scope (`"."` or `"web"`). An
exception without `lockfile` applies to both lockfiles; an exception with
`lockfile` applies only to that lockfile.

Add it to `exceptions` only through a reviewed PR. Match the audit's exact package,
range, severity and complete numeric advisory ID set (including transitive
`via` references). New advisories/ranges/severity invalidate the exception.
Use real UTC dates; the expiry day itself is blocking, even if the exception is
unused. Unknown severity cannot be exempted. Remove expired exceptions rather
than silently extending them. Fixture examples are synthetic, not accepted risks.

Some advisories have no fixed upstream release to upgrade to. Where a patched
transitive release exists but the direct dependency has not adopted it, pin it
with an exact `overrides` entry in `package.json`, scoped under the affected
consumer rather than at the top level, and verify the consumer's actual API
use before merging. A top-level pin rewrites every copy in the tree,
including toolchain copies another tool pins for itself. Remove the pin once
the direct dependency ships the fix itself.

One monitored low-severity exception is open (reviewed 2026-11-01):
`deepmerge` GHSA-gcqx-w48m-w2h4 in `web/`, pulled in by
`@sveltejs/vite-plugin-svelte`. No patched `deepmerge` release exists yet.
It runs only at build time, merging this repository's own plugin and Vite
configuration objects; it takes no untrusted input and ships in no Worker
bundle. Low findings do not block the audit gate, so this note is the record;
delete it when a patched `deepmerge` ships or the plugin drops the
dependency.

CodeQL uses the repository's existing default setup for JavaScript/TypeScript,
Actions and Python. Keep that coverage intact; do not add a competing advanced
workflow or change repository scanning settings as part of the dependency gate.

## Releases

Each successful Web production promotion tags the deployed commit `vYYYY.MDD.P` and
publishes a GitHub Release from the Conventional Commit subjects since the
previous stable tag (`release.yml`, called by `deploy-production`, through the
shared CalVer releaser in `TogetherWeOwn/.github`). There is no release PR and
no release commit. See [`docs/releases.md`](docs/releases.md). Never tag or
release by hand.

Release notes use the [Common Changelog](https://common-changelog.org/)
categories, in its order: **Changed** (`perf`, `revert`), **Added** (`feat`),
**Fixed** (`fix`, `security`). `chore`, `docs`, `test`, `ci`, `build`, `refactor` and `style`
stay out of the notes. Each squash-merged PR title becomes one entry, so
write it for a reader of the release notes: imperative mood, one user-facing change.

Versioning is calendar-based (CalVer, upstream Paperclip syntax): `YYYY.MDD.P`
is the UTC promote date plus a counter from 0, so the second release on
2026-11-04 is `v2026.1104.1`. The commit type no longer changes the version;
`feat!` / `BREAKING CHANGE` only lists the change first in the notes. Earlier
releases used SemVer, from `v1.0.0` at the production cutover (2026-10-18) to
`v1.21.2`; those tags stay.

## Local development

```sh
npm ci --include=dev
cp .dev.vars.example .dev.vars   # fill in locally; never commit
npm run dev
npm run format                   # formatting only; never rewrites lint violations
npm run lint                     # read-only Biome lint + format gate
npm run check                    # lint + format + typecheck + config drift + tests
```

### Verify a change before opening a PR

Run `scripts/install-hooks.sh` once per clone. The installer uses a shared Git
hooks path so linked worktrees inherit it, and preserves existing hooks.
Branches predating the hook keep their existing push behavior until they take
the change. Install Gitleaks and GNU coreutils, fetch `origin/main`, and install
the locked root and Kit dev dependencies in each worktree that runs type checks. `scripts/prepush`
runs the same checks manually on a clean committed HEAD. A failed hook stops
the push. Fix the failure and retry with verification enabled.

The gate scans the commit range with the policy from `origin/main` and runs
formatting, lint, type checks, offline fixtures and bundle checks for the areas
the PR changes. Use the hosted checks for the full suites.

#### Quick checks

Install once per worktree and reuse it unless a lockfile changes. Project npm
configuration disables lifecycle scripts by default; keep `--ignore-scripts`
explicit.

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm run generate:first-party
npm run typecheck
npm run test:unit -- test/<file>.test.ts
```

- `--ignore-scripts` suppresses npm pre and post hooks, so `postinstall` and
  `pretypecheck` do not run. `npm run typecheck` therefore runs the generator
  itself: `node ci/build-leaf-css.mjs && tsc --noEmit && tsc --noEmit -p ci/tsconfig.json`.
- `npm run test:unit` is `node ci/test-unit.mjs`. It requires explicit, exact
  `test/*.test.ts` paths and rejects no arguments, invalid names, directories,
  flags, globs and missing paths. It regenerates the same critical-CSS module
  through the generator before Vitest and does not build the app.
- Choose test files beside the code you changed and the files that import it
  (`git grep -l <module> test/`). Use fixtures that run offline; do not provide
  `DATABASE_URL` or any credential.
- The full suite, database tests, Docker and the browser, a11y and Kit gates run
  in GitHub Actions on the PR.

#### Full local gate

`bin/local-ci.sh` (also `npm run ci:local --`) reproduces the Vitest gates of
the CI `check` job on any host with Docker. It needs no `.dev.vars` and no
credentials. Network access is needed only to pull `node:24-bookworm` and
`postgres:17`, and for `npm ci` to reach the npm registry when the local npm
cache is cold. Each shard gets its own disposable Postgres 17 container on its
own Docker network, aliased `agent-testdb` so the `testDatabaseUrl` guard
accepts it. Nothing is published on host ports. Suites run in the CI job image
as your user. Containers and networks are removed on exit.

```sh
bin/local-ci.sh -- test/events.test.ts test/event-page.test.ts  # only the affected files
bin/local-ci.sh -- test/admin                                   # every file matching a filter
bin/local-ci.sh -j 8                                            # full gate on 8 shards
bin/local-ci.sh -j 8 --no-coverage --no-static                  # suite only, quicker
```

- Focused runs apply migrations to a fresh database and run `vitest run` on the
  given files or filters. Start with the test files beside the code you changed
  and the files that import it (`git grep -l <module> test/`).
- A full run does lint, typecheck, migrations, and `vitest run --coverage`
  split over `-j N` shards (default `nproc / 4` capped at 8; up to 16 explicitly). It then merges the
  shard reports, so pass counts and coverage thresholds cover the whole suite.
  Last, it reruns the hotzone suite under `TZ=America/Los_Angeles` and runs Tier-0.
  Shard logs are in `.local-ci/<run>/logs/`, so concurrent runs never share files.
- `npm ci` (root and `web/`) runs inside the CI image the first time and again
  whenever a lockfile changes. `--install` forces it. Each run holds a shared lock
  on the dependencies while it runs, and an install waits for the exclusive lock, so
  `npm ci` never replaces `node_modules` under another run in the same checkout.
- Run the full local gate before opening a PR that touches `src/`, `test/` or
  migrations.
- Not covered: the browser journeys (`e2e-ok`), the a11y job, the Kit build and
  parity gates, and Semgrep. CI still runs them on the PR.

Biome is pinned in `package-lock.json`. `npm run lint` uses the read-only
[`biome ci`](https://biomejs.dev/reference/cli/#biome-ci) command to enforce both
lint and formatting. `npm run format` only formats; it does not apply lint fixes
or reorder imports. `npm run check` runs this gate; CI runs it before typecheck
and in parallel with coverage. The `check` job proves rejection
of debugger statements, unused variables, floating promises and bad formatting
with `bash ci/biome-selftest.sh`.

The rule set is deliberately opt-in (`preset: none`): basic correctness checks,
unused variables and floating promises, not opinionated style or accessibility
rewrites. Generated Drizzle metadata, the npm lockfile and build/dependency
outputs are excluded. The existing island sources under `assets/islands/`
retain narrow compatibility exceptions: `events-calendar.js` permits the
unused catch variable `e`, and it, `member-profile.js` and `past-events.js`
disable `noFloatingPromises` for their existing fire-and-forget handlers.
The minified build output under `public/islands/` skips both lint and format:
it is reviewed as bytes, with `npm run build:assets:check` failing on drift.
The staging spike
`staging-checks.ts` disables only `noUnsafeFinally` for its existing fail-closed
cleanup-verification throw in `finally`; its control flow remains unchanged.
All other files keep the selected rules. Tightening these exceptions is separate
behavioral work.
The four standalone importer tests (`import-audit.test.ts`,
`import-events-rsvps.test.ts`, `import-events-target-separation.test.ts` and
`import-backfill-portable.test.ts`) use a 140-column formatter override to keep their
existing `@ts-expect-error` imports on one line; wrapping would detach the directive
from TypeScript's module diagnostic. `assets/styles.css`, `public/styles.css`,
`public/theme.css`,
`public/profile-theme.css`, `public/schedule-theme.css`, `public/event-theme.css` and
`ci/a11y.mjs` are not formatted because existing regression tests assert exact stylesheet bytes,
source-order substrings and single-line selector scoping. `ci/featured-proof/**` also retains its immutable,
hash-verified proof inputs byte-for-byte. Their content, hashes and regression
assertions remain unchanged. Biome 2.6 adds Markdown and YAML formatting; this
repo adopts the YAML formatter, but Markdown (`**/*.md`) stays unformatted for
now: the 2.6.2 Markdown formatter joins words around inline code in several
docs, never reaches a fixed point on the retention-ledger table, and rewrites
JSON fences that docs quote as exact machine output. Adopting it also keeps
the published `content/privacy-policy-v*.md` texts byte-stable, as the
privacy-history tests require. Revisit when upstream fixes those defects.
These formatter exemptions disable neither lint nor
typecheck. Lint exemptions are limited to `public/islands/**` and the hash-pinned
`ci/featured-proof/fixtures/**`; `ci/a11y.mjs`, the other featured-proof files and the
stylesheets are still linted.
Configuration options follow the [Biome configuration reference](https://biomejs.dev/reference/configuration/).

Never commit secrets, `.dev.vars` or `node_modules/`. Run tests only against the
disposable test database or local fixtures described in [README.md](README.md),
never against a production or staging database. See the README for the full
configuration reference.
