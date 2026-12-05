# Actions runner waste, 5 December 2026

A push to [#3430 at `56eb8cb70a17`](https://github.com/TogetherWeOwn/two-web-next/pull/3430/commits/56eb8cb70a172b04408b5e8138ea7e00fc6b6e7d) produced six `pull_request` runs at 03:47:20 UTC. The baseline uses `gh run list --commit` and resolves the ruleset workflow's name by run ID.

| Run | Runs per matching push |
| --- | ---: |
| [Organization PR standards](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475161747) | 1 |
| [PR size](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475162020) | 1 |
| [PR lint and Gitleaks](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475161790) | 1 |
| [CI](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475161794) | 1 |
| [E2E](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475161795) | 1 |
| [XFS qualification](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475161800) | 1 |

GitHub also started one [dynamic CodeQL run](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47475158511) for the SHA. Later metadata edits and reviews generated separate events. The repository workflows already restrict push CI to `main`. CI and E2E always emit the required check names, with expensive jobs scoped by changed files, draft state and merge-queue mode.

[#3437](https://github.com/TogetherWeOwn/two-web-next/pull/3437) owns source gate and PR-size consolidation. That change would remove one workflow run from this example. [#3332](https://github.com/TogetherWeOwn/two-web-next/pull/3332) owns duplicated admission waits, [#3349](https://github.com/TogetherWeOwn/two-web-next/pull/3349) owns UI audit scoping, [#3379](https://github.com/TogetherWeOwn/two-web-next/pull/3379) owns ordinary review size runs, and [#3439](https://github.com/TogetherWeOwn/two-web-next/pull/3439) owns the local pre-push check. Existing merge-queue deferral already moves PR-head browser smoke, accessibility, Lighthouse and the Kit fixture jobs to the queue when it is active.

## Jobs and suites

The Actions API counted about 256 CI, 256 E2E, 567 PR-gates, 258 PR-size and 145 XFS workflow runs per day on pull_request events over the 30 days ending December 5. These are workflow executions, including metadata events, draft runs and cancellations. A job that runs once per matching event has that rate as a ceiling. Matrix rates count each selected shard. The duration column reports runner minutes from recent successful runs, excluding queue wait. The audit sampled ten recent successes and up to 24 recent failures per PR workflow, plus recent CI and E2E merge-group, main and nightly runs. An empty catch entry means the sampled failures did not establish a source regression.

| Job or suite | Typical min | PR frequency | Signal and most recent catch verified in the sample | Decision |
| --- | ---: | --- | --- | --- |
| `pr-lint` | 0.58 | Source and metadata events | Contributor policy and PR attribution. The latest failures sampled were metadata resolution. | Keep, source consolidation in #3437 |
| `gitleaks` | 0.88 | Source events and metadata verification | Full-history secret scan. Recent metadata verifier failures waited for source evidence. | Keep, verifier recovery in [#3435](https://github.com/TogetherWeOwn/two-web-next/pull/3435) |
| `pr-size-gate / gate` | 0.17 | PR source and label events, qualifying review events | Size limit and override receipt. [Size gate rejection](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47467715747/job/145508544621). | Keep check, consolidate caller in #3437 |
| `pr-admission / evidence` | 0.13 | One each in CI and E2E on ready same-repo PRs | Exact-current cheap gates. Sampled failures were missing or late prerequisite evidence. | Keep, duplication belongs to #3332 and #3437 |
| CI `scope`, `queue-mode`, `queue-syntax-smoke` | 0.15–1.23, 0.07, 0.05 | One each per applicable CI run | Trusted changed-file routing, queue state and queue support. [Workflow lint failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47394708449/job/145268099136). | Keep |
| `join-evidence-source`, `bot-contract-drift`, `docs-links` | 0.15, 0.13, 0.87 | One each per CI run | Join evidence primitives, bot fixture drift, links and anchors. | Keep, preserve the staging receipt's job inventory |
| `dependency-admission`, `check` | 1.16, 11.72 | One each per CI run, heavy steps scoped | npm policy, dependency and pinned-source checks, production payload policy, migrations, runtime and security gates. [Payload check failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47451200770/job/145469018840). | Keep |
| `static-check` | 0.72 | Ready non-docs PRs after admission | Lint and three type-check targets. [Queue batch type failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47389321987/job/145257531449) led to [adding the missing metadata](https://github.com/TogetherWeOwn/two-web-next/commit/67aa0bdb07ec4e2f6e45a75c55435ca7509481a5). | Keep, run before coverage |
| `coverage-shard` ×3, `coverage-merge` | 9.18 each, 2.05 | Ready non-docs, non-isolated PRs | Unit and disposable Postgres regressions, report replay and coverage thresholds. [Queue coverage failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47469625517/job/145525863435). | Skip all four jobs when static checks fail |
| `node22-shard` ×3, `node22-compat` | 11.68 each, 0.33 | Matrix selected on runtime/dependency inputs or nightly. Verdict every CI run. | Exact minimum supported Node with version-specific npm, ICU, types and suite behavior. Recent [timeout and receipt follow-up](https://github.com/TogetherWeOwn/two-web-next/pull/3436). | Keep the scoped compatibility proof |
| `a11y`, `lighthouse`, `bundle-budget` | 11.28, 10.10, 1.11 | Deferred to merge group with the queue active | Accessibility, standards and performance budgets. [Kit error-shell accessibility failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47403087320/job/145290873448). | Keep merge-group and nightly coverage |
| Kit fixture, calendar and Lifeline jobs | 6.28, 2.88, 1.25 | Deferred to merge group with the queue active | Kit browser behavior, calendar controls and member-facing journeys. [Lifeline fixture failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47426432352/job/145377672949). | Keep merge-group and nightly coverage |
| `ci-ok`, E2E `scope`, `queue-mode`, `e2e-ok` | 0.13, 0.05, 0.07, 0.05 | One each per applicable workflow run | Validate scope and propagate failure, cancellation and unexpected skips. | Keep required check names and proof routing |
| `browser-smoke` | 12.92 | Deferred to merge group with the queue active | Critical Playwright, visual and Kit/Hono journey parity. [Ember merge-group failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47403087198/job/145291142696). | Keep merge-group and nightly coverage |
| XFS `scope`, mount fixture, socket proof | 0.17, 0.31–0.38, 4.41 | At most 145 runs/day each, fixture and socket require relevant paths | Installed mounts and cleanup, live socket fan-out. [Socket proof failure](https://github.com/TogetherWeOwn/two-web-next/actions/runs/46868815867/job/143417529609). | Keep existing path scope |
| XFS `kit-fatal-proof`, `isolated-cutover` | 9.88, dispatch only | Installed proof on matching ready PRs, cutover only on protected dispatch | Installed route behavior and release packet parity. [Prefix-1033 readiness returned 503](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47432648460/job/145389641829) after [sitemap index changes](https://github.com/TogetherWeOwn/two-web-next/pull/3363). Fix closure remains unverified. | Keep |
| Organization PR standards and CodeQL | 0.05, 7.68 total in baseline | Ruleset and dynamic analysis | Organization policy and security scanning. | Keep |

The three coverage shards and replay ran successfully for **26.2 runner-minutes** on the exact head that failed the queue batch typecheck. The new dependency would have avoided all four jobs on that push. On a head that passes static checks, the same suites run after static admission. This trades an earlier static-check result for a serial step on green runs.

## Cache and rollback

`gh cache list` measured **76 entries / 10.70 GB** before cleanup and **73 entries / 9.76 GB** after. The cleanup deleted the three PR-ref entries, two npm entries and one Chromium entry. All 73 `main` entries remained.

The pre-change workflow tree is in `0932cab6b9d5271b069bad1acbdc309b23161315`. Revert the squash commit through a PR to restore the previous workflow behavior. Deleted cache entries regenerate on demand under the restored policy.
