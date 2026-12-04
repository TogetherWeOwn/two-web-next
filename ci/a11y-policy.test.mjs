import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  auditCases,
  auditDatabaseUrl,
  assertNoViolations,
  redactAuditLog,
  WCAG_AA_TAGS,
} from "./a11y-policy.mjs";
import { coverage as documentCoverage } from "./a11y-cases.mjs";
import { loadAuditWorkerRoutes } from "./a11y-test-worker.mjs";

const coverage = {
  "/": { cases: [{ path: "/" }] },
  "/e/:key": { cases: [{ path: "/e/fixture" }, { path: "/e/missing", status: 404 }] },
  "/health": { skip: true, reason: "JSON, not a document" },
};
const routes = Object.keys(coverage).map((path) => ({ path, method: "GET" }));

test("derive cases from registered GETs, deduplicate middleware and omit non-GET routes", () => {
  const cases = auditCases([...routes, routes[0], { method: "POST", path: "/write" }], coverage);
  assert.equal(cases.length, 3);
  assert.equal(cases[0].identity, "guest");
  assert.equal(cases[2].status, 404);
  assert.equal(cases[1].route, "/e/:key");
});

test("new static GETs are audited automatically; new parameterized GETs require fixtures", () => {
  assert(
    auditCases([...routes, { method: "GET", path: "/new-page" }], coverage).some(
      (entry) => entry.path === "/new-page",
    ),
  );
  assert.throws(
    () => auditCases([...routes, { method: "GET", path: "/new-page/:id" }], coverage),
    /missing=\/new-page/,
  );
});

test("event JSON reads are explicitly classified as non-documents, not HTML success pages", () => {
  const paths = ["/events.json", "/events/:key"];
  const entries = Object.fromEntries(paths.map((path) => [path, documentCoverage[path]]));
  for (const entry of Object.values(entries)) {
    assert.equal(entry.skip, true);
    assert.match(entry.reason, /Session-gated JSON/);
  }
  assert.deepEqual(
    auditCases(
      paths.map((path) => ({ method: "GET", path })),
      entries,
    ),
    [],
  );
});

test("operational preview JSON is explicitly a non-document", () => {
  const path = "/admin/queue/failed/:id/preview";
  const entry = documentCoverage[path];
  assert.equal(entry.skip, true);
  assert.match(entry.reason, /operator-only JSON/);
  assert.deepEqual(auditCases([{ method: "GET", path }], { [path]: entry }), []);
});

test("evidence-only source verifier JSON is explicitly a non-document", () => {
  const path = "/admin/queue/source-evidence/:id";
  const entry = documentCoverage[path];
  assert.equal(entry.skip, true);
  assert.match(entry.reason, /evidence-only.*JSON/);
  assert.deepEqual(auditCases([{ method: "GET", path }], { [path]: entry }), []);
});

test("removed routes and unexplained exclusions fail", () => {
  assert.throws(() => auditCases(routes.slice(1), coverage), /stale=\//);
  assert.throws(
    () => auditCases([{ method: "GET", path: "/" }], { "/": { skip: true } }),
    /exclusion reason/,
  );
  assert.throws(
    () => auditCases([{ method: "GET", path: "/" }], { "/": { cases: [] } }),
    /No audit cases/,
  );
});

test("legacy aliases are non-documents while canonical admin destinations remain audited", async () => {
  const aliases = [
    "/auth/discord/redirect",
    "/admin/events/create",
    "/admin/events/:key/edit",
    "/admin/featured-contents",
    "/admin/featured-contents/create",
    "/admin/featured-contents/:id/edit",
  ];
  const destinations = [
    "/admin/events/new",
    "/admin/events/:key",
    "/admin/featured",
    "/admin/featured/new",
    "/admin/featured/:id",
  ];
  const worker = await loadAuditWorkerRoutes();
  const cases = auditCases(worker.routes, worker.coverage);
  for (const alias of aliases) {
    assert.equal(worker.coverage[alias]?.skip, true, alias);
    assert.match(worker.coverage[alias].reason, /alias redirects/, alias);
    assert(!cases.some((entry) => entry.route === alias), alias);
  }
  for (const destination of destinations)
    assert(
      cases.some((entry) => entry.route === destination),
      destination,
    );
});

test("refuse staging, production and ambiguous database configuration before connecting", () => {
  assert.equal(
    auditDatabaseUrl("postgres://agent_test@agent-testdb:5432/two_web_next").hostname,
    "agent-testdb",
  );
  assert.equal(
    auditDatabaseUrl("postgres://postgres:ci@localhost:5432/postgres", true).hostname,
    "localhost",
  );
  for (const raw of [
    "postgres://agent_test@staging.example/two_web_next",
    "postgres://agent_test@production.example/two_web_next",
    "postgres://agent_test@agent-testdb/other_database",
    "postgres://agent_test:unexpected@agent-testdb/two_web_next",
    "postgres://agent_test@agent-testdb:5433/two_web_next",
    "postgres://agent_test@agent-testdb/two_web_next?host=production.example",
    "postgres://postgres:ci@localhost/postgres",
    "invalid",
  ])
    assert.throws(() => auditDatabaseUrl(raw), /refusing before connecting/);
});

test("every audit client pins authorized port/password despite runner PGPORT/PGPASSWORD", () => {
  const execution = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import postgres from "postgres";
    import { auditDatabaseOptions, auditDatabaseUrl } from "./ci/a11y-policy.mjs";
    for (const [raw, ci] of [
      ["postgres://agent_test@agent-testdb/two_web_next", false],
      ["postgres://agent_test@agent-testdb:5432/two_web_next", false],
      ["postgres://postgres:ci@localhost/postgres", true],
    ]) {
      const url = auditDatabaseUrl(raw, ci);
      assert.equal(url.port, "5432");
      for (const schema of ["fixture-session", "worker-db", "worker-session"]) {
        const client = postgres(url.href, auditDatabaseOptions(url, schema));
        assert.deepEqual(client.options.port, [5432]);
        assert.equal(client.options.pass(), ci ? "ci" : "");
        assert.equal(client.options.connection.search_path, schema);
        await client.end(); // Constructor-only: no database connection.
      }
    }
  `,
    ],
    {
      env: { ...process.env, PGPORT: "5433", PGPASSWORD: "unauthorized-fixture-value" },
      encoding: "utf8",
    },
  );
  assert.equal(execution.status, 0, execution.stderr);
});

test("audit artifacts omit Wrangler's synthetic session and DB configuration values", () => {
  const log =
    'env.SESSION_SECRET ("synthetic-value")\nenv.A11Y_DATABASE_URL ("fixture-url")\nenv.APP_URL ("https://127.0.0.1:1234")\nGET /up 200';
  assert.equal(
    redactAuditLog(log),
    'env.SESSION_SECRET: [redacted]\nenv.A11Y_DATABASE_URL: [redacted]\nenv.APP_URL ("https://127.0.0.1:1234")\nGET /up 200',
  );
  assert.equal(redactAuditLog("startup failed"), "startup failed");
});

test("the required ci-ok gate runs after a non-green audit and rejects every non-success result", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const check = workflow.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0];
  // check waits on dependency admission, not the accessibility audit.
  assert.match(check, /\n    needs: \[scope, dependency-admission\]\n/);
  const ciOk = workflow.split("\n  ci-ok:\n")[1];
  const needs = ciOk.match(/\n    needs:\s*\[([^\]]*)\]/)?.[1];
  assert(needs, "ci-ok must declare its dependencies");
  const dependencies = needs
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const required of [
    "a11y",
    "lighthouse",
    "bundle-budget",
    "docs-links",
    "queue-syntax-smoke",
    "dependency-admission",
    "check",
    "kit-browser-fixture",
    "kit-browser-calendar",
    "kit-browser-lifeline",
    "node22-compat",
    "scope",
    "bot-contract-drift",
  ]) {
    assert(dependencies.includes(required), `ci-ok must depend on ${required}`);
  }
  assert.match(ciOk, /\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
  assert.match(ciOk, /A11Y_RESULT: \$\{\{ needs\.a11y\.result \}\}/);
  const guard = ciOk.match(
    /- name: Require successful accessibility audit\n        if: \(needs\.scope\.outputs\.docs_only != 'true' && needs\.scope\.outputs\.draft != 'true'\)\n        env:\n          A11Y_RESULT: [^\n]+\n          A11Y_SELECTED: [^\n]+\n        run: ([^\n]+)/,
  );
  assert(guard, "Audit guard must sit in ci-ok, gated on the audit result");
  for (const [result, selected, expected] of [
    ["success", "true", 0],
    ["success", "false", 0],
    ["failure", "true", 1],
    ["cancelled", "true", 1],
    ["skipped", "false", 0],
    ["skipped", "true", 1],
    ["", "true", 1],
  ]) {
    const execution = spawnSync("bash", ["-c", guard[1]], {
      env: { A11Y_RESULT: result, A11Y_SELECTED: selected },
    });
    assert.equal(
      execution.status,
      expected,
      `Audit result ${result || "missing"} selected=${selected}`,
    );
  }
});

test("the required CI job fails first when scope did not succeed, before any guard reads its outputs", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const check = workflow.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0];
  assert(check, "Required check job must exist");
  const steps = check.split("\n    steps:\n")[1] ?? "";
  // First step, unconditional: no `if:` between its name and its env.
  const guard = steps.match(
    /^      - name: Require successful scope\n        env:\n          SCOPE_RESULT: \$\{\{ needs\.scope\.result \}\}\n        run: ([^\n]+)\n/,
  );
  assert(guard, "Scope guard must be the first, unconditional step of check");
  // `scope` is not a required check; empty outputs would otherwise read as
  // unselected areas and let `check` pass on a skipped audit.
  for (const [result, expected] of [
    ["success", 0],
    ["failure", 1],
    ["cancelled", 1],
    ["skipped", 1],
    ["", 1],
  ]) {
    const execution = spawnSync("bash", ["-c", guard[1]], { env: { SCOPE_RESULT: result } });
    assert.equal(execution.status, expected, `Scope result ${result || "missing"}`);
  }
});

test("dependency admission retains its pre-install gates and fails closed downstream", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = (name) => workflow.split(`\n  ${name}:\n`)[1].split(/\n  [\w-]+:\n/)[0];
  const admission = job("dependency-admission");
  const check = job("check");
  const steps = admission.split("\n    steps:\n")[1];
  const selected =
    "(needs.scope.outputs.docs_only != 'true' && needs.scope.outputs.draft != 'true')";
  assert.match(admission, /\n    needs: \[scope\]\n    if: \$\{\{ !cancelled\(\) \}\}\n/);
  assert.doesNotMatch(admission, /\n    (?:container|services):|\bnpm ci\b/);
  const nodeVersion = workflow.match(/^  ADMISSION_NODE_VERSION: (.+)$/m)?.[1] ?? "";
  assert.match(nodeVersion, /^"24\.\d+\.\d+"$/);
  for (const consumer of [admission, check]) {
    const setup = consumer.split("\n      - uses: actions/setup-node@")[1]?.split("\n      - ")[0];
    assert.match(setup, /\n          node-version: \$\{\{ env\.ADMISSION_NODE_VERSION \}\}\n/);
  }
  assert(
    steps.startsWith(
      '      - name: Require successful scope\n        env:\n          SCOPE_RESULT: ${{ needs.scope.result }}\n        run: test "$SCOPE_RESULT" = success\n',
    ),
  );
  assert.match(
    steps,
    /Docs-only or draft fast pass\n        if: needs\.scope\.outputs\.docs_only == 'true' \|\| needs\.scope\.outputs\.draft == 'true'/,
  );
  assert.match(
    steps,
    /npm_config_ignore_scripts: "true"\n          npm_config_min_release_age: "3"/,
  );
  for (const command of [
    "npm run deps:audit:selftest",
    'node ci/npm-policy-fixtures.mjs "$RUNNER_TEMP/npm-policy-fixtures.json"',
    "npm run deps:audit",
    "npm run deps:pins:selftest && npm run deps:pins",
  ]) {
    const step = steps
      .split("\n      - ")
      .find((entry) => entry.split("\n").includes(`        run: ${command}`));
    assert(step, `Admission gate missing: ${command}`);
    assert(step.includes(`\n        if: ${selected}\n`));
    assert(!step.includes("continue-on-error"));
    assert(!check.includes(`\n        run: ${command}\n`));
  }
  const guard =
    /^name: Require successful dependency admission\n        env:\n          DEPENDENCY_ADMISSION_RESULT: \$\{\{ needs\.dependency-admission\.result \}\}\n        run: ([^\n]+)/;
  for (const downstream of [check, job("ci-ok")]) {
    const step = downstream
      .split("\n      - ")
      .find((entry) => entry.startsWith("name: Require successful dependency admission\n"));
    const match = step?.match(guard);
    assert(match, "Dependency admission must be required unconditionally");
    assert.doesNotMatch(step, /\bcontinue-on-error\b/, "Admission guard failures must block CI");
    for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
      const execution = spawnSync("bash", ["-c", match[1]], {
        env: { DEPENDENCY_ADMISSION_RESULT: result },
      });
      assert.equal(
        execution.status,
        result === "success" ? 0 : 1,
        `Admission result ${result || "missing"}`,
      );
    }
  }
  assert(check.indexOf("Require successful dependency admission") < check.indexOf("run: npm ci"));
});

test("the required CI job has a bounded coverage allowance without relaxing its gates", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const check = workflow.split("\n  check:\n")[1]?.split(/\n  [\w-]+:\n/)[0];
  assert(check, "Required check job must exist");
  assert.match(check.split("\n    steps:\n")[0], /\n    timeout-minutes: 60\n/);
  assert.match(check, /\n      - run: npm ci --no-audit --no-fund\n/);
  const steps = check.split(/\n      - /).slice(1);
  for (const command of [
    "timeout 10s node node_modules/vitest/vitest.mjs run test/admin-validation.property.test.ts --pool=threads",
    "npm run test:smoke",
    "npm run db:migrate",
    "npm run config:check",
    "npm run e2e:safety && node --test ci/a11y-*.test.mjs ci/admin-properties-ci.test.mjs ci/coverage-command.test.mjs ci/kit-preview-e2e-wiring.test.mjs ci/visual-accept.test.mjs ci/tier0-changed-query-files.test.mjs",
    "npm run test:cutover",
    "bash ci/db-backup-selftest.sh",
    "bash ci/check-migration-numbers.sh",
    "node --test ci/production-deploy-gate.test.mjs ci/production-alerts-release.test.mjs",
    "npx wrangler deploy --dry-run --outdir dist --metafile dist/bundle-meta.json",
    "npx wrangler deploy --dry-run --env production --outdir dist-production --metafile dist-production/bundle-meta.json",
    "npm run test:inventory:selftest && npm run test:inventory -- --strict",
  ]) {
    const step = steps.find(
      (entry) =>
        entry.split("\n").includes(`        run: ${command}`) ||
        // Migration fetch auth is command-scoped, not persisted by checkout.
        // Keep the real gate as the final command of a fail-fast run block.
        (command === "bash ci/check-migration-numbers.sh" &&
          /\n        run: \|\n          set -euo pipefail\n/.test(entry) &&
          entry.trimEnd().endsWith(`\n            ${command} "\${migration_args[@]}"`)),
    );
    assert(step, `Required gate missing: ${command}`);
    // The docs-only/draft scope gate (TOG-11811/TOG-14880) is the one sanctioned
    // bypass: the fast-pass step keeps `check` green while every gate keeps
    // its command.
    for (const line of step.split("\n")) {
      if (/^        (?:if|continue-on-error):/.test(line)) {
        // Sanctioned forms: the plain docs/draft gate, that gate plus an
        // area selection (Kit, dry-runs, probes, numbering), and the perf
        // gate (always() plus an app selection). Anything else — including
        // continue-on-error — bypasses a required gate.
        assert.match(
          line,
          /^        if: (always\(\) && )?\(needs\.scope\.outputs\.docs_only != 'true' && needs\.scope\.outputs\.draft != 'true'\)( && \(needs\.scope\.outputs\.full == 'true'[^)]*\))?$/,
          `Required gate must not be bypassed: ${command}`,
        );
      }
    }
  }
});

test("WCAG 2.0, 2.1 and 2.2 A/AA are included, and even minor violations fail", () => {
  assert.deepEqual(WCAG_AA_TAGS, [
    "wcag2a",
    "wcag2aa",
    "wcag21a",
    "wcag21aa",
    "wcag22a",
    "wcag22aa",
  ]);
  assert.doesNotThrow(() => assertNoViolations({ violations: [] }, "clean"));
  assert.throws(
    () =>
      assertNoViolations(
        { violations: [{ id: "image-alt", impact: "minor", nodes: [{}] }] },
        "sentinel",
      ),
    /sentinel: image-alt/,
  );
});
