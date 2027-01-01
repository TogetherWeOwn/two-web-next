# Quality gates

See [the CI workflow](../.github/workflows/ci.yml) for required checks and
[development](operations/00_development.md#product-checks-outside-make-check) for manual checks.

## Rules and what enforces them

This table pairs each rule with the check that fails when a change breaks it. Add
a row when you add a check.

| Rule | Check | Command |
| --- | --- | --- |
| Read a response body with a byte limit, through `lib/response-body.mjs`. | [`no-unbounded-response-read.grit`](../ci/biome/no-unbounded-response-read.grit) | `make lint` |
| Close a database client with `closeClient`, so a failed close cannot replace finished work. | [`close-client-through-helper.grit`](../ci/biome/close-client-through-helper.grit) and `noRestrictedImports` in [`biome.json`](../biome.json) | `make lint` |
| Use `statement_timestamp()` for current data in `src` SQL. Use `clock_timestamp()` after a wait within a statement. Explain any shared `transaction_timestamp()` beside the query. | [`no-frozen-sql-clock.grit`](../ci/biome/no-frozen-sql-clock.grit) | `make lint` |
| Use the answer of a call that says whether a write was stored. | [`ignored-outcomes.test.ts`](../test/ignored-outcomes.test.ts) | `make test-unit` |
| Say what the daily prune does with each account table after a member goes inactive. | `AFTER_INACTIVITY` in [`retention.ts`](../src/jobs/retention.ts) | `make typecheck` |
| Delete what `AFTER_INACTIVITY` marks as deleted. | [`member-inactivity.test.ts`](../test/member-inactivity.test.ts) | `make test-unit` |
| Give every member table a row in the [retention ledger](retention-ledger.md). | [`member-erasure-coverage.test.ts`](../test/member-erasure-coverage.test.ts) | `make test-unit` |
| Erase every member column, or document why it stays. | [`member-erasure-coverage.test.ts`](../test/member-erasure-coverage.test.ts) | `make test-unit` |
| Seed confirmed and unconfirmed alert addresses together. | [`seed-both-alert-address-kinds.grit`](../ci/biome/seed-both-alert-address-kinds.grit) | `make lint` |
| Don't give a database test a fallback database. | [`no-default-test-database.grit`](../ci/biome/no-default-test-database.grit) | `make lint` |
| Point script paths and doc links at files that exist. | [`check-script-paths.mjs`](../ci/check-script-paths.mjs) | `make lint` |
| Keep generated critical CSS out of git. | [`leaf-css-build-time.test.ts`](../test/leaf-css-build-time.test.ts) | `make test-unit` |
| Keep [`config.md`](config.md) in step with the code. | [`check-config-docs.mjs`](../ci/check-config-docs.mjs) | `npm run config:check` |
| Require literal `--env` (or an exempt `--name`/worker) on guide Wrangler commands. | [`check-wrangler-guide-env.mjs`](../ci/check-wrangler-guide-env.mjs) | `npm run config:check` |
| Write migrations that the previous release can run on. | [`check-migration-safety.cjs`](../.github/scripts/check-migration-safety.cjs) | `node .github/scripts/check-migration-safety.cjs` |

CI runs all of these on every pull request, except that a change to docs alone
skips `make test-unit` and `make typecheck`.

### What the response read rule misses

The rule matches how a call is written, not its type. These reads still pass:

- A read of the kind that a file is listed for at the end of the rule. 27 files
  already read whole bodies when the rule was added, and 26 already had a bounded
  reader of their own. Take a file off a list once it uses the shared reader.
- An exact expression that the rule names for one file, such as
  `response.clone().text()` in `src/freeze-banner.ts`. A second read written the
  same way in the same file also passes.
- A response in a variable or property named `req` or `request`.
- A read written another way, such as `res["json"]()`, a method taken off the
  response, `for await (const chunk of res.body)`, or `res.body.pipeTo()`.
- A read through the shared reader with a limit that is too high.

The rule doesn't cover tests or fixtures.
[`unbounded-response-read-rule.test.ts`](../test/unbounded-response-read-rule.test.ts)
holds examples of what passes and what fails.

### What the ignored answer test misses

The test reads `src/`, not `web/src/`. It finds an awaited boolean, or a value with
a `persisted` flag. A promise that nothing awaits passes, such as
`save().catch(log)`.

### What the Wrangler guide rule misses

The guard reads shell or unlabeled fences and inline backticks. It checks executable command substitutions and shell scripts supplied through here-documents, including direct same-line `cat` pipes that copy stdin into a shell. It recognizes `cat -u` and `cat -s` in these pipes. It does not read other files, model output-formatting options, follow arbitrary file descriptor routing, or track stdin forwarded through later calls to shell functions. A here-document consumed as data can still run parent shell substitutions when its delimiter is unquoted. The guard recognizes literal `env -S` strings with ordinary quoting. Split strings containing backslash escapes or dollar expansions are outside its coverage. Use a shell fence for deployment examples. Variable-hidden command names or subcommands, non-shell fences, indented Markdown code blocks, and HTML `<code>` or `<pre>` blocks are outside its coverage.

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

`npm run patch:coverage:selftest` exercises the CLI with local Git fixtures.
It checks counts, line IDs, exit codes, malformed reports, repeatability and
the absence of writes, network calls, timers and retries.
It needs no coverage run. Generating a real report still requires
the [disposable test database](operations/00_development.md#test-database).
