# Testing

> For maintainers. What to test and how.

## What to test

Keep a test when it pins a trust boundary (sign-in, sessions, moderator rights, reads of another member's data), member data safety (migrations, erasure, imports), an RSVP or event invariant, a public API or URL contract, or a performance budget. Proof that a one-off bug is fixed does not need a permanent test.

## Where tests live

- Unit and integration: Vitest in `test/` (`make test-unit`). Database suites need `DATABASE_URL` pointing at the disposable test database and skip without it.
- Smoke fixtures: `node --test` files listed in `npm run test:smoke` (`make test-smoke`).
- Tier 0: `tier0/`, its own Vitest config (`make test-tier0`).
- Browser: Playwright specs in `e2e/` with the `playwright.*.config.ts` files; CI does not run them yet.

Use synthetic members only. `test/global-test-db-guard.ts` refuses any database other than `agent-testdb` or the CI service.
