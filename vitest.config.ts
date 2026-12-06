import { configDefaults, defineConfig } from "vitest/config";

const coverageShard = process.env.VITEST_COVERAGE_SHARD === "1";
const parallelCi = process.env.CI_VITEST_POSTGRES_WORKERS === "2";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.mjs", "ci/audit-lifecycle.test.mjs"],
    // Smoke fixtures use node:test and run separately through test:smoke.
    exclude: [
      ...configDefaults.exclude,
      "test/smoke.test.mjs",
      "test/json-smoke.test.mjs",
      "test/revision-check.test.mjs",
      "test/version-check.test.mjs",
      "test/smoke-ordinary-traffic-identity-acceptance.test.mjs",
      "test/smoke-public-api-acceptance.test.mjs",
      "test/promotion-smoke-identity-acceptance.test.mjs",
    ],
    // Live suites truncate shared tables. Only the CI shards supply a separate
    // Postgres service for each worker.
    fileParallelism: parallelCi,
    maxWorkers: parallelCi ? 2 : undefined,
    // TOG-12549: refuse non-test DATABASE_URLs before any suite connects.
    // globalSetup (not setupFiles): runs in a separate process, so importing
    // the helper here cannot bind the real `postgres` driver ahead of suites
    // that vi.mock it (e.g. test/member-data-fixture.test.ts).
    globalSetup: ["./test/global-test-db-guard.ts"],
    // The Discord events cache is module state shared across requests; reset it per case.
    setupFiles: ["./test/setup-ci-vitest-postgres.ts", "./test/setup-discord-events-cache.ts"],
    sequence: { setupFiles: "list" },
    // Hang detectors, not performance budgets: shared self-hosted runners are 4-5x
    // slower than hosted ones and DB-heavy tests blew the 5s/10s defaults under load
    // (TOG-12177). Deliberate per-test limits and timing asserts are listed in
    // docs/ci-load-sensitive-tests.md.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}", "tail/**/*.ts"],
      // CI uploads the artifact and the job summary reads only
      // json-summary; lcov/html are unread artifacts, so they stay off the
      // hot path (CI timing audit: `check` mean 9.5 min across 20 main runs).
      // The `json` reporter additionally writes coverage-final.json, the
      // per-line input of the changed-lines gate (ci/patch-coverage.mjs).
      reporter: ["text", "json-summary", "json"],
      reportOnFailure: true,
      // Node 24 + full test-DB suite: baseline minus 1 point, rounded down to 0.1.
      // Floors that the 2026-12-06 test purge broke were re-based to the merged
      // coverage-shard run of that PR, minus 1 point, rounded down to 0.1.
      // Aggregate area floors prevent unrelated coverage from masking a regression.
      thresholds: {
        statements: 84.6,
        branches: 81.3,
        functions: 83.9,
        lines: 86.8,
        "src/admin/**": { statements: 93.7, branches: 91.3, functions: 96.7, lines: 96.3 },
        "src/events/**": { statements: 92, branches: 86.3, functions: 92.9, lines: 93.5 },
        // Keep shared throttle cleanup under the join-area floor after extraction.
        "src/{join/**,http/throttle.ts}": {
          statements: 91.8,
          branches: 85.4,
          functions: 92.9,
          lines: 93.4,
        },
        "src/sessions.ts": { statements: 94.7, branches: 79.9, functions: 99, lines: 94.4 },
        "src/jobs/**": { statements: 91.9, branches: 92.4, functions: 84.1, lines: 93 },
        "src/bot/**": { statements: 89, branches: 88.8, functions: 94.2, lines: 92 },
        "src/agent-events/**": { statements: 93.8, branches: 92, functions: 94.6, lines: 94.2 },
        "src/profiles/**": { statements: 91.8, branches: 88.5, functions: 92.5, lines: 93.5 },
        "src/auth/**": { statements: 95.7, branches: 93.3, functions: 84.7, lines: 97.7 },
        "src/invite.ts": { statements: 80.8, branches: 89, functions: 79, lines: 83.2 },
        "src/return-journey.ts": { statements: 99, branches: 94.4, functions: 99, lines: 99 },
        "src/write-recovery.tsx": { statements: 99, branches: 94.4, functions: 99, lines: 99 },
        // kit-access-sink.ts is 0%: it is only imported by
        // web/src/hooks.server.ts, never by root tests.
        "src/kit-*": { statements: 83.7, branches: 76.3, functions: 78.8, lines: 86.9 },
        "src/counts.ts": { statements: 99, branches: 99, functions: 99, lines: 99 },
        "src/seo.ts": { statements: 95.5, branches: 99, functions: 99, lines: 95.1 },
      },
      ...(coverageShard ? { reporter: [], thresholds: undefined } : {}),
    },
  },
});
