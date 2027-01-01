# Testing

## What to test

"Assert what the code's users can observe, so that the test fails when that behavior breaks and keeps passing when only the internals change." ([pstack](https://github.com/backnotprop/pstack/blob/main/skills/principle-test-behavior-not-implementation/SKILL.md))

## Where tests live

- Unit and integration: Vitest in `test/` (`make test-unit`). Database suites need `DATABASE_URL` pointing at the disposable test database and skip without it.
- Smoke fixtures: `node --test` files listed in `npm run test:smoke`, `npm run test:deploy-checks`, and `npm run test:cutover-evidence` (`make test-smoke` runs all three).
- Tier 0: `tier0/`, its own Vitest config (`make test-tier0`).
- Browser: Playwright specs in `e2e/` with the `playwright.*.config.ts` files; CI does not run them yet.

Use synthetic members only. `test/global-test-db-guard.ts` refuses any database other than `agent-testdb` or the CI service.
