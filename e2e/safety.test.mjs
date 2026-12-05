import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { requireGithubRunner, requireTestDatabase } from "./ci-only.mjs";
import { requireStagingOrigin } from "./staging-guard.mjs";

const runner = { GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_ENVIRONMENT: "github-hosted" };

test("browser runner runs in GitHub Actions on Linux and refuses the controller", () => {
  // RUNNER_ENVIRONMENT is not a default GitHub variable; any value (or none)
  // is accepted. The invariant is Actions-on-Linux; the controller never sets
  // GITHUB_ACTIONS.
  assert.doesNotThrow(() => requireGithubRunner(runner));
  assert.doesNotThrow(() => requireGithubRunner({ GITHUB_ACTIONS: "true", RUNNER_OS: "Linux" }));
  for (const env of [
    {},
    { ...runner, GITHUB_ACTIONS: "false" },
    { ...runner, RUNNER_OS: "Windows" },
    { ...runner, RUNNER_OS: "macOS" },
  ]) {
    assert.throws(() => requireGithubRunner(env), /only in GitHub Actions on Linux/);
  }
});

test("staging guard permits only the exact staging origin", () => {
  assert.equal(
    requireStagingOrigin("https://next.togetherweown.com"),
    "https://next.togetherweown.com",
  );
  assert.equal(
    requireStagingOrigin("https://next.togetherweown.com/"),
    "https://next.togetherweown.com",
  );
  for (const raw of [
    undefined,
    "",
    "https://togetherweown.com",
    "https://togetherweown.com/",
    "http://next.togetherweown.com/",
    "https://next.togetherweown.com:8443/",
    "https://user:pass@next.togetherweown.com/",
    "https://next.togetherweown.com/e/seed-calendar-01",
    "https://next.togetherweown.com/?q=x",
    "https://next.togetherweown.com/#main",
    "https://evil-next.togetherweown.com/",
    "https://next.togetherweown.com.example/",
    "https://localhost:8787",
    "https://two-web-next.example.workers.dev/",
  ]) {
    assert.throws(() => requireStagingOrigin(raw), /only against/);
  }
});

test("default Playwright project ignores staging specs and wires a local-only teardown", () => {
  // Staging specs need the deployed Worker (QA seam + Hyperdrive/queues) and
  // fail under wrangler dev + CI Postgres. Only e2e-staging.yml may run them.
  const config = readFileSync(new URL("../playwright.config.ts", import.meta.url), "utf8");
  assert.match(config, /testIgnore:\s*"[^"]*staging[^"]*"/);
  assert.match(config, /globalTeardown:\s*"\.\/e2e\/local-global-teardown\.ts"/);

  const teardown = readFileSync(new URL("./local-global-teardown.ts", import.meta.url), "utf8");
  assert.match(teardown, /requireGithubRunner\(\)/);
  // DB-direct backstop: disposable CI Postgres only, zero QA logins, no HTTP.
  assert.match(teardown, /requireTestDatabase\(process\.env\.DATABASE_URL\)/);
  assert.match(teardown, /sweepLocalFixturesDb\(sql\)/);
  assert.doesNotMatch(teardown, /\/auth\/qa|E2E_QA_TOKEN|request\.newContext/);
  assert.doesNotMatch(teardown, /stagingOrigin|playwright\.staging\.config/);
});

test("intentional RSVP controls suppress raw failure uploads with the exact predicate", () => {
  const workflow = readFileSync(new URL("../.github/workflows/e2e.yml", import.meta.url), "utf8");
  const uploads = workflow
    .split(/(?=^      - )/m)
    .filter((step) => step.startsWith("      - name: Failure traces and report\n"));
  assert.equal(uploads.length, 1);
  const condition = uploads[0].match(/^        if: (.+)$/m)?.[1];
  assert.equal(
    condition,
    "${{ failure() && !(github.event_name == 'workflow_dispatch' && startsWith(github.ref_name, 'test/rsvp-pending-control-')) }}",
  );
  assert.match(uploads[0], /^        uses: actions\/upload-artifact@/m);
});

test("intentional RSVP controls suppress retained visual reports", () => {
  const workflow = readFileSync(new URL("../.github/workflows/e2e.yml", import.meta.url), "utf8");
  const uploads = workflow
    .split(/(?=^      - )/m)
    .filter((step) => step.startsWith("      - name: Retain visual report\n"));
  assert.equal(uploads.length, 1);
  assert.equal(
    uploads[0].match(/^        if: (.+)$/m)?.[1],
    "${{ always() && steps.visual.outcome != 'skipped' && !(github.event_name == 'workflow_dispatch' && startsWith(github.ref_name, 'test/rsvp-pending-control-')) }}",
  );
  assert.match(uploads[0], /^        uses: actions\/upload-artifact@/m);
  assert.match(uploads[0], /path: playwright-report-visual\//);
  assert.match(uploads[0], /if-no-files-found: error/);
  assert.match(uploads[0], /retention-days: \$\{\{ job\.status == 'success' && 1 \|\| 7 \}\}/);
});

test("RSVP control upload predicate never gates browser checks or cleanup", () => {
  const workflow = readFileSync(new URL("../.github/workflows/e2e.yml", import.meta.url), "utf8");
  const steps = workflow.split(/(?=^      - )/m);
  const screenshots = steps.filter((step) =>
    step.startsWith("      - name: Saved review screenshots\n"),
  );
  assert.equal(screenshots.length, 1);
  assert.equal(
    screenshots[0].match(/^        if: (.+)$/m)?.[1],
    "${{ !cancelled() && !(github.event_name == 'workflow_dispatch' && startsWith(github.ref_name, 'test/rsvp-pending-control-')) }}",
  );
  assert.match(screenshots[0], /^        uses: actions\/upload-artifact@/m);
  assert.match(screenshots[0], /test-results\/\*\*\/attachments\/hono-review-\*\.png/);
  assert.match(screenshots[0], /test-results-kit-parity\/\*\*\/attachments\/kit-review-\*\.png/);
  assert.match(
    screenshots[0],
    /test-results-kit-visual\/\*\*\/attachments\/kit-review-calendar-\*\.png/,
  );
  assert.match(screenshots[0], /if-no-files-found: error/);
  assert.match(screenshots[0], /retention-days: \$\{\{ job\.status == 'success' && 1 \|\| 7 \}\}/);
  const execution = steps
    .filter(
      (step) =>
        !step.startsWith("      - name: Failure traces and report\n") &&
        !step.startsWith("      - name: Saved review screenshots\n") &&
        !step.startsWith("      - name: Retain visual report\n"),
    )
    .join("");
  for (const name of [
    "Verify CI isolation",
    "Kit visual regression",
    "Visual regression",
    "Critical browser journeys",
    "Kit journey parity (Hono vs built Kit Worker)",
    "Kit parity ledger (no quiet green)",
    "Authenticated perf budgets (session-cookie journeys)",
    "Uncommitted visual baselines",
    "Remove ephemeral QA material",
    "Verdict",
  ]) {
    assert.ok(execution.includes(`      - name: ${name}\n`), `missing execution step: ${name}`);
  }
  // Exclude only the three verified uploads: job-level gates and every execution step stay checked.
  assert.doesNotMatch(execution, /test\/rsvp-pending-control-/);
});

test("database guard permits only the disposable CI target", () => {
  assert.equal(
    requireTestDatabase("postgres://agent_test@127.0.0.1:5432/two_web_next"),
    "postgres://agent_test@127.0.0.1:5432/two_web_next",
  );
  for (const url of [
    undefined,
    "postgres://agent_test@staging.example:5432/two_web_next",
    "postgres://agent_test@127.0.0.1:5432/production",
    "postgres://postgres@127.0.0.1:5432/two_web_next",
    "postgres://agent_test:secret@127.0.0.1:5432/two_web_next",
    "postgres://agent_test@127.0.0.1:5432/two_web_next?host=staging.example",
  ]) {
    assert.throws(() => requireTestDatabase(url));
  }
});
