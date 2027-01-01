# Development

> For maintainers and agents working on TWO web. Members never need this page.

## First checkout

Use Node.js 24 (CI pins the exact version in `.github/actions/setup-ci-deps`) and npm.

```sh
make setup
```

`make setup` installs the root package and the separate `web/` package (each has its own lockfile), then points git at `.githooks`. Both use `npm ci`, so a stale lockfile fails instead of being rewritten. `.npmrc` sets `ignore-scripts=true` and a minimum release age for new dependency versions.

## Commands

| Command | What it runs |
| --- | --- |
| `make fmt` / `make fmt-check` | Biome formatting (`biome.json`) |
| `make lint` | checks for Hono imports and dependencies, runs `oxlint` (missing awaits, misused promises and incomplete switches in `src`, `edge`, `tail`, `lib` and `integrations`) and Biome lint, and verifies script paths |
| `make typecheck` | `npm run typecheck` (Worker and `ci/`), `npm run e2e:typecheck`, and `svelte-check` in `web/` |
| `make test` | `make test-unit` (Vitest), `make test-smoke` (node:test smoke fixtures) and `make test-tier0` (tier-0 suite) |
| `make build` | builds SvelteKit and runs a dry-run `wrangler deploy` to bundle the web Worker without deploying |

`make test TEST_ARGS=test/some.test.ts` runs one Vitest file.

## Test database

Database suites skip unless `DATABASE_URL` is set, and `test/global-test-db-guard.ts` accepts only `agent-testdb` or the CI Postgres service. CI starts Postgres 17, runs `ci/disposable-runtime-role.sql` twice (it must be idempotent), applies migrations with `npm run db:migrate`, then runs the suite in shards. For local full-suite runs on `agent-testdb`, create a fresh run-owned database named `two_web_next_tog<digits>` (never the shared `two_web_next` database), point `DATABASE_URL` at that database, run `ci/disposable-runtime-role.sql` if the cluster does not yet have the `two_web_app` role, and run `npm run db:migrate` before running the database tests.

## Product checks outside `make check`

`package.json` keeps the product's own gates (`npm run a11y`, `npm run lighthouse`, `npm run budget`, `npm run kit-parity`, the Playwright configs and more). CI does not run them yet; run the one that covers your change.
