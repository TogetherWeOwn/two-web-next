import { resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const coverageShard = process.env.VITEST_COVERAGE_SHARD === "1";
const parallelCi = process.env.CI_VITEST_POSTGRES_WORKERS === "2";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": resolve(import.meta.dirname, "test/helpers/cloudflare-workers.ts"),
    },
  },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.mjs", "ci/audit-lifecycle.test.mjs"],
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
    fileParallelism: parallelCi,
    maxWorkers: parallelCi ? 2 : undefined,
    // TOG-12549: refuse non-test DATABASE_URLs before any suite connects.
    // globalSetup (not setupFiles): runs in a separate process, so importing
    // the helper here cannot bind the real `postgres` driver ahead of suites
    // that vi.mock it (e.g. test/member-data-fixture.test.ts).
    globalSetup: [
      "./test/global-test-db-guard.ts",
      "./test/global-site-pages.ts",
      "./test/global-kit-app.ts",
    ],
    setupFiles: [
      "./test/setup-ci-vitest-postgres.ts",
      "./test/setup-discord-events-cache.ts",
      "./test/setup-site-pages.ts",
    ],
    sequence: { setupFiles: "list" },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}", "tail/**/*.ts"],
      reporter: ["text", "json-summary", "json"],
      reportOnFailure: true,
      thresholds: {
        statements: 90.8,
        branches: 84.2,
        functions: 92.3,
        lines: 94.4,
        "src/admin/**": { statements: 95.9, branches: 94.8, functions: 99, lines: 98.3 },
        "src/events/**": { statements: 92, branches: 86.3, functions: 96.1, lines: 96.7 },
        "src/{join/**,http/throttle.ts}": {
          statements: 96,
          branches: 92.8,
          functions: 99,
          lines: 98.1,
        },
        "src/sessions.ts": { statements: 94.7, branches: 79.9, functions: 99, lines: 94.4 },
        "src/jobs/**": { statements: 98.2, branches: 95.8, functions: 95.7, lines: 98.7 },
        "src/bot/**": { statements: 92, branches: 88.8, functions: 99, lines: 93.5 },
        "src/agent-events/**": { statements: 93.8, branches: 92, functions: 96.8, lines: 95.4 },
        "src/profiles/**": { statements: 96.3, branches: 92, functions: 95.4, lines: 97.7 },
        "src/auth/**": { statements: 95.7, branches: 95.2, functions: 84.7, lines: 97.7 },
        "src/invite.ts": { statements: 92.7, branches: 99, functions: 99, lines: 91.8 },
        "src/return-journey.ts": { statements: 99, branches: 94.4, functions: 99, lines: 99 },
        "src/write-recovery.tsx": { statements: 99, branches: 94.4, functions: 99, lines: 99 },
        "src/kit-*": { statements: 95.1, branches: 92.8, functions: 94.2, lines: 96 },
        "src/counts.ts": { statements: 99, branches: 99, functions: 99, lines: 99 },
        "src/seo.ts": { statements: 99, branches: 99, functions: 99, lines: 99 },
      },
      ...(coverageShard ? { reporter: [], thresholds: undefined } : {}),
    },
  },
});
