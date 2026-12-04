# CI artifact retention inventory

Snapshot of `main` at [`7b61c0dd`](https://github.com/TogetherWeOwn/two-web-next/commit/7b61c0dd0801499a57bd562c7d87e033ba99d5f0),
checked on 2026-12-04. The checkout has **85 upload steps across 34 workflows**,
including on-demand and disabled workflows. There is one additional upload in
the pinned organization review workflow. A step can generate multiple archives
through a matrix. Retention values below are per archive. GitHub reported a
**90-day repository default** for the two local steps that omit `retention-days`.

## One-day candidates

| Workflow / job | Exact archive | Eligibility on passing runs | Current → proposed |
| --- | --- | --- | --- |
| CI / `check` | `kit-admin-contrast` | Synthetic screenshots, axe results and TAP. The assertion that all 23 cases ran reads the local TAP before upload. The original visual review has [committed evidence](evidence/kit-admin-contrast/README.md). | 14 → 1 day |
| CI / `check` | `kit-profile-write` | Synthetic screenshots. The runtime fixture checks profile writes and parity in the producer job without downloading the archive. | 14 → 1 day |

These are the only proposed cuts. Source and runbook searches found no archive
readers for either family beyond manual diagnostics. Keep any archive explicitly
used as the visual evidence for a specific change with that change's review
record. Downloads through the Actions UI and scripts outside the audited
repositories are unobserved. The manual `kit-activity-log-viewports` capture
already expires after one day.

Both proposed uploads currently run under `always()` partway through `check`.
A successful test step or job can still belong to a failing workflow. Preserve
the current 14 days for failed, cancelled or unresolved attempts. A later
implementation must use the final attempt result before shortening retention,
with exact run, attempt and artifact identity when reruns are involved. A literal
retention edit on either current step would also shorten failure evidence.
A way to apply the cut is to retain the uploads initially, give future
archives attempt-specific names, and expire the two allowlisted families after
24 hours through a trusted cleanup job. If the matching attempt's successful
conclusion cannot be verified, leave its normal expiry in effect. Keep the
existing test gates and upload error handling when qualifying the cut.

## CI and browser E2E

Name placeholders such as `<sha>`, `<run>` and `<attempt>` represent the workflow
expressions. `Default` is the repository retention at the time of this audit.
For literal names repeated across files, the workflow is part of the identity.

| Producer | Archive(s) | Days | Consumer or reason to keep |
| --- | --- | ---: | --- |
| [CI / a11y](../.github/workflows/ci.yml#L573) | `session-recovery-evidence`, `auth-browser-evidence`, `a11y-evidence` | 14 | Reviewers inspect browser and accessibility reports, including failure evidence. [Accessibility gate](a11y-ci.md) |
| [CI / check](../.github/workflows/ci.yml#L970) | `route-parity-<sha>` | 14 | Review and golden re-recording use the retained artifact. [Parity gates](kit-parity-gates.md#pure-hono-route-parity-goldens-ciparity) |
| [CI / check](../.github/workflows/ci.yml#L1122) | `worker-startup-selftest` | 14 | Failure-only startup diagnostics. |
| [CI / check](../.github/workflows/ci.yml#L1135) | `worker-startup-local` | 14 | CPU profiles, measurements and summary for startup investigations. The CI wiring test pins the window. [Wiring test](../ci/worker-startup-ci-wiring.test.mjs) |
| [CI / check](../.github/workflows/ci.yml#L1157) | `kit-admin-contrast` | 14 | One-day candidate on passing attempts. |
| [CI / check](../.github/workflows/ci.yml#L1182) | `kit-css-budget-<sha>` | 3 | Failure-only CSS budget investigation. Three days is the existing setting. |
| [CI / check](../.github/workflows/ci.yml#L1214) | `kit-profile-write` | 14 | One-day candidate on passing attempts. |
| [CI / check](../.github/workflows/ci.yml#L1402) | `worker-main-graph-<sha>-<run>-<attempt>`, `worker-bundle-build-<sha>-<run>-<attempt>` | 30 | Exact-build graph and bundle provenance for operator comparison. The bundle archive is documented build evidence. [Bundle inventory](worker-bundle-inventory.md) |
| [CI / coverage-shard](../.github/workflows/ci.yml#L1522) | `coverage-vitest-<shard>` | 30 | `coverage-merge` downloads all shards, including available blobs from failed shards. A failed-job rerun can reuse successful shard artifacts. |
| [CI / coverage-merge](../.github/workflows/ci.yml#L1575) | `coverage-<sha>` | 14 | Final report for coverage investigation, including warnings on green runs. No archive reader found in the repository. Manual review window is unverified. |
| [CI / node22-shard](../.github/workflows/ci.yml#L1678) | `node22-vitest-<shard>` | 30 | `node22-compat` downloads the shards and can reuse them on failed-job reruns. Both shard families explicitly match the Actions rerun window. |
| [CI / bundle-budget](../.github/workflows/ci.yml#L1785) | `asset-drift-<sha>` | 3 | Failure-only patch for generated asset repair. Three days is the existing setting. |
| [CI / lighthouse](../.github/workflows/ci.yml#L1861) | `lighthouse-<sha>` | 14 | Raw mobile and desktop evidence on pass and failure. The [48-hour watch](48h-watch-spec.md) calls out the 14-day archive. |
| [CI / Kit browser jobs](../.github/workflows/ci.yml#L1910) | `kit-admin-event-fixture`, `kit-calendar-fixture` | 14 | Visual review and failed fixture investigation. |
| [CI / kit-browser-lifeline](../.github/workflows/ci.yml#L2010) | `kit-lifeline-<sha>-<attempt>` | Default | Required screenshots for the fixture. `ci-ok` validates the artifact ID output. It does not download the archive. |
| [E2E / browser-smoke](../.github/workflows/e2e.yml#L291) | `featured-home-evidence-<sha>`, `authored-breaks-evidence-<run>-<attempt>`, `ember-ui-evidence-<run>-<attempt>`, `waitlist-roster-before-<run>-<attempt>` | 7 | Requested review captures and Ember launch evidence. |
| [E2E / browser-smoke](../.github/workflows/e2e.yml#L383) | `visual-report-<run>-<attempt>` | 7 | Raw font and screenshot evidence, including passing runs. [Visual regression handbook](visual-regression.md#when-a-diff-is-intentional) |
| [E2E / browser-smoke](../.github/workflows/e2e.yml#L471) | `saved-review-<run>-<attempt>`, `waitlist-roster-evidence-<run>-<attempt>`, `brand-header-captures-<run>-<attempt>` | 7 | Reviewer captures, including matching-run evidence on pass. [Brand review](evidence/brand-logo-icon1/README.md) |
| [E2E / browser-smoke](../.github/workflows/e2e.yml#L500) | `e2e-failure-<run>-<attempt>` | 7 | Browser triage and exact-attempt input to the Hono and Kit baseline accept scripts. [Failure recovery](visual-regression.md#when-a-diff-is-intentional) |
| [Client budget ratchet / measure](../.github/workflows/client-budget-ratchet.yml#L39) | `client-measurement` | 14 | `propose` downloads the measurement to publish the ratchet proposal. Also needed if the consumer alone reruns. Disabled at audit time. |

Keep the seven-day E2E failure evidence and existing longer diagnostic windows.
The three-day CSS and asset drift uploads are pre-existing shorter failure
windows. Treat any move to the seven-day failure target as separate from the
passing-run cut.

## Staging, release and recovery

| Producer | Archive(s) | Days | Consumer or reason to keep |
| --- | --- | ---: | --- |
| [E2E staging / staging-passive](../.github/workflows/e2e-staging.yml#L185) | `staging-passive-ledger-<run>` | 30 | Production regression gate fetches the latest matching staging run's unexpired archive. [Ledger reader](../ci/production-deploy-gate.mjs#L1120) |
| [E2E staging / staging-journeys](../.github/workflows/e2e-staging.yml#L254) | `e2e-staging-failure-<run>-<attempt>`, `e2e-staging-ledger-<run>-<attempt>` | 7 | First is scrubbed failure evidence. The staging soak receipt workflow downloads the second from the exact first attempt. [Receipt consumer](../.github/workflows/staging-soak-receipt.yml#L51) |
| [Staging soak receipt / receipt](../.github/workflows/staging-soak-receipt.yml#L67) | `staging-soak-receipt-<sha>-<run>` | 30 | Archived manual soak evidence with source and serving identity. [Runbook](runbook.md#archived-staging-soak-receipts) |
| [Staging catalog preflight / preflight](../.github/workflows/staging-catalog-preflight.yml#L59) | `staging-catalog-preflight` | 30 | Catalog release review and diagnosis. |
| [XFS qualification / kit-fatal-proof](../.github/workflows/xfs-qualification.yml#L235) | `kit-worker-fatal-<sha>-<attempt>`, `production-kit-parity-<sha>-<attempt>`, `kit-public-voice-<sha>-<attempt>` | 14 | Qualification and reviewer readback. The public-voice archive is from PR/queue qualification and is distinct from the staged cutover packet. |
| [XFS qualification / kit-fatal-proof, isolated-cutover](../.github/workflows/xfs-qualification.yml#L315) | `kit-cutover-packet-<attempt>`, `kit-cutover-proof-<attempt>` | 30 | Isolated cutover downloads the packet. Production downloads both by qualifying run and attempt to validate the staged packet and rollback proof. [Protected consumer](../.github/workflows/deploy-production.yml#L545) |
| [Production deploy / staging-soak](../.github/workflows/deploy-production.yml#L285) | `staging-soak-<run>-<attempt>` | 30 | Staging soak history per promotion attempt. |
| [Production deploy / deploy-production](../.github/workflows/deploy-production.yml#L519) | `worker-bundle-production-kit-<sha>-<run>-<attempt>`, `worker-bundle-production-<sha>-<run>-<attempt>` | 30 | Bundle and version provenance for release review, diagnosis and rollback comparison. |
| [Production deploy / deploy-production](../.github/workflows/deploy-production.yml#L748) | `production-promotion-<sha>-<run>-<attempt>` | 30 | Release consumer requires an unexpired receipt and checks the exact successful producing job even when the overall run is still running or failed later. [Release proof](releases.md#promotion-evidence) |
| [Gradual promote proof / proof](../.github/workflows/gradual-promote-proof.yml#L315) | `gradual-promote-proof-<mode>-<run>-<attempt>` | 90 | Operator downloads positive and rollback rehearsal evidence. [Proof runbook](gradual-promote-proof.md) |
| [Backup restore proof / proof](../.github/workflows/backup-restore-proof.yml#L262) | `backup-restore-proof-<run>-<attempt>` | 7 | Restore verification and failure report. Disabled at audit time. |
| [Origin quality / quality](../.github/workflows/web-quality-origin.yml#L105) | `web-quality-origin-<run>-<attempt>` | 14 | Watch and performance reviewers use origin reports and identity. The pinned reusable producer called by staging also specifies 14. [Performance budgets](performance-budgets.md) |
| [ZAP staging / zap-baseline](../.github/workflows/zap-staging.yml#L106) | `staging-zap-identity-<run>-<attempt>` | 14 | Operator evidence of the version scanned. The pinned reusable producer called by staging also specifies 14. |
| [Watch guest journeys](../.github/workflows/watch-guest-journeys.yml#L59), [watch Lighthouse](../.github/workflows/watch-lighthouse.yml#L56) | `watch-guest-journeys-<run>-<attempt>`, `lighthouse-origin-<run>` | 14 | Operators use these after deployment during the release watch. [Watch record](watch-run-record.md) |

## Other evidence workflows

These uploads are primarily for human review or investigation. The audit found
no automated archive readers for them. A manual capture can be the sole record
of a test and can be reviewed days later. The table includes disabled workflow
definitions because enabling them again would restore their upload behavior.

| Producer | Archive(s) | Days | Intended reader |
| --- | --- | ---: | --- |
| [Admin stale save](../.github/workflows/admin-stale-save-proof.yml#L44), [Ubuntu 24 proof](../.github/workflows/admin-stale-save-ubuntu24-proof.yml#L45) | `generated-admin-editor-<sha>` in both workflows | 7 | Reviewer compares generated editor output. |
| Same two admin recovery workflows | `admin-stale-save-evidence-<sha>` in both workflows | 14 | Reviewer inspects recovery reports and screenshots on either outcome. |
| [Discovery title](../.github/workflows/discovery-title-evidence.yml#L121), [event share](../.github/workflows/event-share-evidence.yml#L73) | `discovery-title-evidence-<sha>`, `event-share-<phase>` | 14 | Search and social-preview reviewers. |
| [Explore staging](../.github/workflows/explore-staging.yml#L50) | `explore-findings` | 14 | Human triage reads the latest findings and screenshots. [Triage instructions](explore-staging.md) |
| [Featured offline proof](../.github/workflows/featured-offline-proof.yml#L174) | `featured-offline-proof-<run>-<attempt>`, `featured-current-source-<run>-<attempt>` | 14 | Reviewers compare the captured and current-source proof. |
| [Kit activity log diagnostic](../.github/workflows/kit-activity-log-diagnostic.yml#L129) | `kit-activity-log-viewports` | 1 | On-demand viewport review. Already at one day. |
| [Kit browser fixture](../.github/workflows/kit-browser-fixture.yml#L64) | `kit-join-<state>-<sha>-<attempt>`, `kit-home-voice-<sha>`, `kit-event-voice-<sha>`, `kit-ember-shell`, `kit-rank-fixture`, `kit-members-directory` | 14 | Join, voice, shell, rank and member UI reviewers. |
| [Kit browser fixture](../.github/workflows/kit-browser-fixture.yml#L226) | `profile-comparison-diagnostic`, `kit-time-block-fixture`, `kit-calendar-fixture`, `kit-profile-record-fixture` | 14 | Profile and calendar reviewers. Calendar here is a dispatch upload distinct from CI's. |
| [Kit browser fixture](../.github/workflows/kit-browser-fixture.yml#L290) | `kit-button-screenshots` | Default | Button visual review. |
| [Kit CSS diagnostic](../.github/workflows/kit-css-diagnostic.yml#L172) | `kit-css-<leg>` | 14 | Reviewers compare head/base CSS diagnostics. |
| [Kit day group](../.github/workflows/kit-day-group-browser.yml#L35), [Kit footer](../.github/workflows/kit-footer-browser.yml#L33) | `day-group-screenshots`, `kit-footer-evidence-<run>-<attempt>` | 7 | Responsive visual review. |
| [Kit edit regression](../.github/workflows/kit-edit-regression-proof.yml#L110), [Kit event newline](../.github/workflows/kit-event-newline-proof.yml#L117) | `kit-edit-regression-<sha>`, `kit-event-newlines-<phase>-<sha>` | 14 | Regression review, including provenance and failed captures. |
| [Kit event](../.github/workflows/kit-event-evidence.yml#L70), [Kit home](../.github/workflows/kit-home-evidence.yml#L103) | `kit-event-<state>-<sha>`, `kit-home-<state>-<sha>` | 14 | State-specific visual reviewers. |
| [Kit tag](../.github/workflows/kit-tag-evidence.yml#L51), [Kit text links](../.github/workflows/kit-text-links-browser.yml#L36) | `kit-tag-evidence`, `kit-text-links-screenshots` | 14 | Visual review of tags, links and calendar controls. |
| [Mutation roles](../.github/workflows/mutation-roles-wall-time.yml#L65), [mutation sessions](../.github/workflows/mutation-sessions-join.yml#L58) | `mutation-roles-wall-time-<sha>`, `mutation-sessions-join-<sha>` | 14 | Maintainers inspect kill and survivor evidence. |
| [State glyph evidence](../.github/workflows/state-glyph-evidence.yml#L68) | `state-glyph-desktop`, `state-glyph-compact`, `state-glyph-mobile`, `state-glyph-provenance` | 14 | Responsive design review and capture provenance. |
| [Organization review rules](https://github.com/TogetherWeOwn/.github/blob/649943c1ed8a1af8f8760e075f3923237dd72e50/.github/workflows/review-rules.yml#L109) | `review-rules` | 7 | Review verdict and diagnostics. Local caller was disabled at audit time. |

## Observed sizes and gaps

Sizes are compressed archive bytes from the GitHub Actions REST API. The sample
is a point-in-time comparison. Family counts over the billing window, expired
archive sizes, and sizes of families absent from these named runs are unknown.
GitHub artifact metadata does not expose who downloaded an archive. Organization
ruleset workflows and third-party consumers outside the inspected pins are
unverified. Actions caches, job logs, release assets, Cloudflare uploads and
CodeQL's service-side records have separate lifecycles.

| Archive or group | Observed compressed size | Sample |
| --- | ---: | --- |
| `kit-admin-contrast` | 5,520,543–5,520,545 B | Four successful CI runs below |
| `kit-profile-write` | 1,314,783–1,315,747 B | Same four runs |
| `coverage-<sha>` | 928,477–929,630 B | Same four runs |
| `a11y-evidence`, `lighthouse-<sha>` | 27,108,790 B and 27,575,863 B | [Passing merge-group CI](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47389732209) |
| `coverage-vitest-*`, `node22-vitest-*` | 8,568,273 B across three and 4,378,685 B across three | [Passing dispatch CI](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47388687671) |
| `visual-report-<run>-<attempt>`, `e2e-failure-<run>-<attempt>` | 24,232,318 B and 117,771,443 B | [Failed merge-group E2E](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47393292696) |
| XFS fatal, parity and public voice archives | 1,731 B, 635,411 B and 3,924,217 B | [Passing PR qualification](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47394708340) |

The four passing CI samples are [merge group](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47389732209),
[dispatch](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47388687671),
[PR first attempt](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47382325184)
and [PR rerun](https://github.com/TogetherWeOwn/two-web-next/actions/runs/47380806921/attempts/2).
The proposed two archives total about **6.84 MB per sampled passing run**.
Cutting 13 retained days avoids about **2.13 GB-hours per qualifying run**
at those sizes. Multiply by the count of qualifying uploads to estimate the
storage effect. The sample does not establish a monthly savings figure.
