# Visual regression

`e2e/visual/public-pages.visual.ts` takes full-page screenshots of the routes and
event states below at desktop (1280×800) and mobile (390×844) widths and compares
them with the committed baselines in `e2e/visual/__screenshots__/`.

| Baseline | Route | Viewer | Status |
| --- | --- | --- | --- |
| `home` | `/` (`/community` redirects here) | guest | 200 |
| `events` | `/events` | guest | 200 |
| `event` | `/e/01J00000000000000000000001` (the seeded event) | guest | 200 |
| `past` | `/events/past` | guest | 200 |
| `about` | `/about` | guest | 200 |
| `rules` | `/rules` | guest | 200 |
| `privacy` | `/privacy` | guest | 200 |
| `event-paused` | `/e/01J00000000000000000000005` (published, RSVPs paused) | signed-in member | 200 |
| `event-cancelled` | `/e/01J00000000000000000000006` (cancelled) | guest | 410 |

Each baseline exists at both widths (`<name>-desktop.png`, `<name>-mobile.png`).

- **Event states:** the paused and cancelled events are not in the seed. A future
  paused or cancelled row would show up in `/events`, in the seeded event's "more
  events" cards and in the journeys' lists, so the spec inserts both rows after the
  public routes have been compared and deletes them when its block ends (the same
  disposable Postgres guard as `e2e/seed.mjs`). Only a signed-in member sees the
  paused notice (a guest gets the sign-in link), so that test signs in once through
  the stubbed Discord OAuth round trip that `e2e/join.spec.ts` uses, for both
  widths. It does not use the QA login: the journeys that run next already spend
  the whole `qa-login` throttle (10 per minute, `e2e/fixtures.ts`), and one more
  login there turns the last journey login into a 429. The cancelled page is the
  same 410 for a guest and a member, so it needs no login.
- **Where it runs:** the `browser-smoke` job of the `e2e.yml` workflow ([removed with the old setup layer](https://github.com/TogetherWeOwn/two-web-next/pull/3520); CI does not run it now), before
  the critical journeys, on the freshly seeded local stack (no secrets, no
  staging or production). `e2e-ok` is the required check: a visual diff
  fails `browser-smoke`, which fails `e2e-ok` and blocks the merge. Docs-only,
  test-only and draft PRs skip it (the aggregator passes the skip only on the
  scope verdict or a draft).
- **Stability:** `<time>` elements are masked (server-rendered times follow the
  wall clock), animations are disabled, and the caret is hidden. A route must
  return the status in the table above.
- **Threshold:** `maxDiffPixels: 300` per screenshot
  (`playwright.visual.config.ts`). An absolute budget, not a ratio: a ratio
  grows with page height, so a vanished primary button still passes. CI never
  rewrites an existing baseline (`updateSnapshots: "missing"` only creates
  absent ones), and the job fails while any generated baseline is uncommitted.
- **Runner images:** The opt-in Blacksmith runner and the GitHub-hosted
  fallback both use Ubuntu 24.04. Body text uses system fonts, so run the
  existing visual checks when either image or Playwright changes. Review any
  intentional rendering changes in the failure artifact before accepting
  baselines.

## Evidence lookup

The stable lookup keys here are existing spec/config paths, not a new gate.
The commands and artifact paths below describe the former `e2e.yml` workflow.
The suites use local Workers and require a GitHub Actions Linux runner.

| Spec / gate | Existing command | Evidence location |
| --- | --- | --- |
| [`public-pages.visual.ts`](../e2e/visual/public-pages.visual.ts) (public pages) | `npx playwright test --config playwright.visual.config.ts` in `browser-smoke` | `test-results-visual/`, `playwright-report-visual/`, `e2e/visual/__screenshots__/` |
| [`events-index.visual.spec.ts`](../e2e/kit-parity/events-index.visual.spec.ts) (imports viewer visuals) | `npx playwright test --config playwright.kit-visual.config.ts` in `browser-smoke`, before mutable journeys | `test-results-kit-visual/`, `e2e/visual/__screenshots-kit__/`; list reporter only, no Kit-visual HTML report |
| [`parity.spec.ts`](../e2e/kit-parity/parity.spec.ts) and [`auth-boundaries.spec.ts`](../e2e/kit-parity/auth-boundaries.spec.ts) | `npx playwright test --config playwright.kit-parity.config.ts e2e/kit-parity/parity.spec.ts e2e/kit-parity/auth-boundaries.spec.ts` in `browser-smoke`, after critical journeys | `test-results-kit-parity/`, `playwright-report-kit-parity/`, `test-results/kit-parity-journeys.json`; `ci/check-kit-parity.mjs` writes `test-results/kit-parity-ledger.{json,md}` |

For a read-only local reachability check, use
`node ci/test-inventory.mjs --strict --json`: existing machine output includes
`checkId: "playwright-spec-reachability"`, `ok`, `code`, `total`, `reachable`,
`orphans` and `next_action`. It follows the viewer import without
loading browser configs or starting workers. Reachability is not executed-test
evidence. Do not fake runner variables to bypass
[`e2e/ci-only.mjs`](../e2e/ci-only.mjs), even to load a config for `--list`.
See [Kit visual states](kit-parity-gates.md#visual-gates) and the
[read-only performance lookup](performance-budgets.md#read-only-evidence-lookup).

The public visual suite runs the built SvelteKit pages through
[`e2e/worker.ts`](../e2e/worker.ts). The separate Kit visual suite keeps its
own baselines. Accessibility checks use local database fixtures and Lighthouse
uses synthetic guest reads. Both exercise Kit pages within their own route
lists. Each report covers only the states that suite ran. Use the
[release contract](operations/03_release.md) for exact-revision deployed evidence.

## Font evidence primitives

[`font-evidence.ts`](../e2e/visual/font-evidence.ts) exports Chromium helpers:
- `loadVisualFont(page, { url, weight? })` loads a unique FontFace before adding it;
  returns its family/status/weight without changing CSS or selecting it for any node.
- `renderedPlatformFonts(page, selector)` reports actual glyph usage via CDP.
  Select exactly one light-DOM element; `familyName` is the font's internal name,
  not necessarily the unique CSS alias. Check `isCustomFont` and `glyphCount`.
- `readCaptureGeometry(page, namedSelectors)` returns CSS-pixel viewport, scroll,
  body/document scroll/offset/client sizes and named bounding rects.
- `captureWithGeometry(page, namedSelectors)` retains the first full-page PNG,
  its pixel dimensions, and before/after geometry; it never warms up or retries.
- `captureWithoutFontWait(page)` returns a viewport PNG through direct CDP.
  It does not wait for fonts or prove text painted; callers must prove paint.

[`font-evidence.visual.ts`](../e2e/visual/font-evidence.visual.ts) tests these primitives
at both widths through the existing config, with synthetic DOM and no baselines.
The identity control compares two independently loaded aliases of the shipped Mona
Sans weight file with the shipped Instrument Serif italic file. It attaches the
exact CDP font records as `font-identity-observations.json`; names are observations,
not fixed assumptions about Chromium's internal font names.
Brand callers select the alias only on the content root and verify glyphs/stability.
In controlled cold scenarios, hold the font response, prove painted fallback, and check stability.

[`real-font-capture.visual.ts`](../e2e/visual/real-font-capture.visual.ts) uses fresh guest contexts, optionally warmed by visiting `/`. No font is forced or intercepted.
The visual report retains viewport and selected compositor PNGs, plus heading, timing and network JSON for 7 days. Frame comparisons cover the sampled heading only; fixture cache observations do not prove deployed behavior.

## When a diff is intentional

1. Download `e2e-failure-<run_id>-<run_attempt>` from the failed `browser-smoke`
   run and attempt; the exact workflow name is
   `e2e-failure-${{ github.run_id }}-${{ github.run_attempt }}`. The failure-only
   upload retains files for 7 days and ignores missing paths. It includes public-page
   expected/actual/diff images under `test-results-visual/`, committed and newly
   generated baselines in `e2e/visual/__screenshots__/`, and the HTML report in
   `playwright-report-visual/`. It also collects `test-results/`,
   `playwright-report/`, `test-results-kit-visual/`, `test-results-kit-parity/`,
   `playwright-report-kit-parity/` and `e2e/visual/__screenshots-kit__/` when
   present. Use the Kit accept script below for the separate Kit suite.
   If the artifact or a required image is missing, check the exact attempt's
   step logs, upload condition and retention. A skipped/not-started suite or an
   expired/missing upload is not a visual PASS. Obtain the matching evidence
   through the existing CI flow; do not substitute a different attempt's images
   or regenerate baselines locally.
2. Check every diff image. Only accept changes the PR meant to make.
3. Run `node ci/visual-accept.mjs <unzipped-artifact-dir>`, which copies each
   `*-actual.png` over its baseline and each new baseline into place. Only
   actual images under the exact `test-results-visual` directory segment inside
   the extracted artifact can replace public-page baselines. An extraction folder
   named like a suite does not itself confer authority. Unrelated, lookalike
   and Kit suite screenshots are ignored. A reviewed actual supersedes the
   stale committed copy of the same baseline inside the artifact. Copies under
   the existing public-page baseline path can add absent baselines or match identical
   bytes, but cannot replace differing checkout bytes; a reviewed matching
   actual outranks its stale artifact copy. A baseline-directory copy alone can
   add a genuinely absent baseline or match an existing one (a byte-identical
   no-op). A stale-copy conflict names that baseline and refuses the entire
   plan. Use a current artifact or review a matching actual; do not delete the
   newer checkout baseline to force acceptance. Conflicting actuals, differing
   copies without an actual, and unreadable sources or existing targets also
   refuse before any baseline is written.

   Preview with `node ci/visual-accept.mjs --dry-run <artifact-root>`, or add
   `--format json` for the versioned verdict with the dry-run plan and next
   action. Apply uses the same validated plan with `node ci/visual-accept.mjs
   <artifact-root>`. Validate flags and the entire bounded plan before creating
   any directory or writing any destination. Input roots must be real
   directories; reject symlinks at the root, in its ancestry and among
   discovered descendants, including cycles. The walk permits regular files and
   directories only; pipes, sockets and devices refuse with `IO_ERROR` before
   any read. Existing baseline targets must be regular files too. Reject linked
   destination files, the destination root and linked ancestors. The artifact
   budget is 64 directory levels (root is level 1) and 4096 visited entries
   (files and directories, including ignored entries); exceeding either refuses
   with `ARTIFACT_LIMIT`. Keep resolved sources and
   destinations inside their intended roots, and apply the source bytes cached
   during preflight. Any boundary refusal leaves existing destinations and
   outside files unchanged. All source bytes and local targets are preflighted
   first. This assumes no concurrent hostile filesystem writer; apply-time disk
   failures are not rolled back.

   Suite ownership uses exact directory segments relative to the unzipped
   artifact root, not substrings or the extraction folder's name. Kit output
   directories (`test-results-kit-visual/`, `test-results-kit-parity/`, and
   `__screenshots-kit__/`) are excluded; use the
   [Kit acceptance guide](kit-parity-gates.md#visual-gates) for those images.

   Both accept scripts take `[--dry-run] [--format json] <artifact-dir>`.
   `--dry-run` prints a bounded preview of the plan (destinations and sources,
   skipped sources with a reason, the collision verdict), writes nothing, and
   exits as the real run would. Human and JSON reports stay within 16 KiB of
   UTF-8, replace filename controls with `_`, and bound each displayed path to
   256 characters. JSON retains complete items and counts omissions in
   `truncated` (including omissions for the byte budget). Display names are
   diagnostics, not authoritative filesystem paths; output truncation never
   changes the validated plan or its writes. `--format json` prints one versioned verdict
   (`version`, `tool`, `mode`, `ok`, `code`, `next_action`, `destinations`,
   `sources`, plus the dry-run `plan` when previewing). Any other flag, a
   missing or extra positional, or a missing directory exits 2 before the
   artifact is read or a baseline written. Refusals exit 1. Output names files
   by baseline filename or artifact-relative path, never an absolute path or
   file bytes. Stable `code` values: `OK`, `UNKNOWN_FLAG`, `MISSING_ARG`,
   `EXTRA_ARGS`, `ARTIFACT_NOT_FOUND`, `NO_CANDIDATES`, `NO_CHANGES` (public suite
   only), `COLLISION`, `STALE_COPY_CONFLICT`, `IO_ERROR`, `SOURCE_SYMLINK`,
   `DESTINATION_SYMLINK`, `ARTIFACT_LIMIT`; each comes with a `next_action`.
4. Commit the updated baselines in the same PR and say why in the PR body.
   Reviewers treat a baseline change like code: an unexplained one is a finding.

Raising the threshold or masking more of a page needs its own PR with a
justification, never a drive-by edit.
