import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import {
  analyzeRedundancy,
  applySpecimenInDir,
  buildDependencyGraph,
  classifySensitivity,
  createHardlinkWorker,
  extractCuratedMutants,
  extractHistoricalFixes,
  extractScriptBlocks,
  generateAstMutantsForFile,
  listRepoFiles,
  resolveMaxPerFile,
  runJudge,
  runnerForTestFile,
  runVerifyBatch,
  verifyResults,
} from "./test-judge.mjs";

function initTempGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

test("applySpecimenInDir mutates worker copy without altering source repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "two-judge-test-"));
  const repo = join(dir, "repo");
  const worker = join(dir, "worker");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(worker, "src"), { recursive: true });
  try {
    const original = "export const ok = (n: number) => n > 0;\n";
    writeFileSync(join(repo, "src/example.ts"), original);
    writeFileSync(join(worker, "src/example.ts"), original);
    const edits = generateAstMutantsForFile("src/example.ts", original, 4);
    assert.ok(edits.length >= 1);
    const res = applySpecimenInDir(repo, worker, {
      id: "AST-example",
      kind: "ast-mutant",
      files: ["src/example.ts"],
      file: "src/example.ts",
      edits: [edits[0]],
    });
    assert.equal(res.ok, true);
    assert.equal(readFileSync(join(repo, "src/example.ts"), "utf8"), original);
    assert.notEqual(readFileSync(join(worker, "src/example.ts"), "utf8"), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runnerForTestFile maps vitest, smoke node-test, tier0, ci, and playwright", () => {
  assert.equal(runnerForTestFile("test/admin.test.ts"), "vitest");
  assert.equal(runnerForTestFile("test/smoke.test.mjs"), "node-test");
  assert.equal(runnerForTestFile("test/operator-constants-parity.mjs"), "node-test");
  assert.equal(runnerForTestFile("ci/audit-lifecycle.test.mjs"), "vitest");
  assert.equal(runnerForTestFile("ci/test-judge.test.mjs"), "node-test");
  assert.equal(runnerForTestFile("tier0/authz-matrix.test.ts"), "tier0");
  assert.equal(runnerForTestFile("e2e/kit-parity/parity.spec.ts"), "playwright");
  assert.equal(runnerForTestFile("e2e/safety.test.mjs"), "node-test");
  assert.equal(runnerForTestFile(".github/scripts/pr-limits.test.cjs"), "node-test");
});

test("classifySensitivity distinguishes privacy, sign-in, guard, protected, price and deletion", () => {
  for (const path of [
    "src/privacy-content.ts",
    "src/jobs/retention.ts",
    "src/auth/login.ts",
    "src/sessions.ts",
    "src/admin/guard.ts",
    "src/http/protected-request.ts",
    "src/kit-sign-out.ts",
    "src/games/gda-read.ts",
    "src/games/deals-hub.ts",
    "src/games/alert-send.ts",
  ]) {
    assert.equal(classifySensitivity([path]), "sensitive", path);
  }
  for (const path of [
    "src/events/keys.ts",
    "src/admin/table-list.ts",
    "src/agent-events/service.ts",
    "src/seo.ts",
  ]) {
    assert.equal(classifySensitivity([path]), "standard", path);
  }
});

test("verifyResults fails closed on empty/incomplete runs, errors, and dropped standard or sensitive catches", () => {
  const empty = verifyResults({ complete: true, results: [] }, { complete: true, results: [] });
  assert.equal(empty.ok, false);
  assert.equal(empty.regressions[0].rule, "EMPTY_BASELINE_CATCHES");

  const base = {
    complete: true,
    results: [
      {
        id: "A",
        kind: "historical-fix",
        sensitivity: "standard",
        files: ["src/events/keys.ts"],
        status: "caught",
        catchingFiles: ["test/a.test.ts", "test/b.test.ts"],
        catchingTests: { "test/a.test.ts": ["x"], "test/b.test.ts": ["y"] },
      },
      {
        id: "B",
        kind: "ast-mutant",
        sensitivity: "sensitive",
        files: ["src/privacy-history.ts"],
        status: "caught",
        catchingFiles: ["test/p1.test.ts", "test/p2.test.ts"],
        catchingTests: { "test/p1.test.ts": ["x"], "test/p2.test.ts": ["y"] },
      },
    ],
  };

  const erroredBase = verifyResults(
    { ...base, complete: false, incompleteReasons: ["specimen-errors:1"] },
    base,
  );
  assert.equal(erroredBase.ok, false);
  assert.ok(erroredBase.regressions.some((r) => r.rule === "INCOMPLETE_BASELINE"));

  const erroredCurrent = verifyResults(base, {
    complete: false,
    incompleteReasons: ["specimen-errors:1"],
    results: [{ ...base.results[0], status: "error", reason: "worker-env" }, base.results[1]],
  });
  assert.equal(erroredCurrent.ok, false);
  assert.ok(erroredCurrent.regressions.some((r) => r.rule === "INCOMPLETE_CURRENT"));
  assert.ok(erroredCurrent.regressions.some((r) => r.rule === "SPECIMEN_ERROR"));

  const singleSensitive = {
    complete: true,
    results: [
      base.results[0],
      {
        ...base.results[1],
        catchingFiles: ["test/p1.test.ts"],
        catchingTests: { "test/p1.test.ts": ["x"] },
      },
    ],
  };
  const v = verifyResults(base, singleSensitive);
  assert.equal(v.ok, false);
  assert.equal(v.regressions.length, 1);
  assert.equal(v.regressions[0].id, "B");
  assert.equal(v.regressions[0].rule, "SENSITIVE_NEEDS_TWO_INDEPENDENT_CATCHES");
});

test("createHardlinkWorker hardlinks web/node_modules inside worker realpath and skips caches", () => {
  const dir = mkdtempSync(join(tmpdir(), "two-judge-hardlink-"));
  const repo = join(dir, "repo");
  const worker = join(dir, "worker");
  mkdirSync(join(repo, "node_modules/pkg"), { recursive: true });
  mkdirSync(join(repo, "node_modules/.vitest-cache"), { recursive: true });
  mkdirSync(join(repo, "web/node_modules/@sveltejs/kit"), { recursive: true });
  mkdirSync(join(repo, "web/.svelte-kit/generated"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"name":"fixture"}\n');
  writeFileSync(join(repo, "node_modules/pkg/index.js"), "export const a = 1;\n");
  writeFileSync(join(repo, "node_modules/.vitest-cache/skip.bin"), "cache\n");
  writeFileSync(join(repo, "web/package.json"), '{"name":"web-fixture"}\n');
  writeFileSync(join(repo, "web/node_modules/@sveltejs/kit/index.js"), "export const k = 1;\n");
  writeFileSync(join(repo, "web/.svelte-kit/generated/root.svelte"), "<slot />\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  execFileSync("git", ["add", "package.json"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  try {
    createHardlinkWorker(repo, worker);
    for (const rel of ["node_modules", "web/node_modules", "web/.svelte-kit"]) {
      const stat = lstatSync(join(worker, rel));
      assert.equal(stat.isSymbolicLink(), false, `${rel} must not be a symlink`);
      assert.equal(stat.isDirectory(), true, `${rel} must be a directory`);
    }
    const workerWebReal = realpathSync(join(worker, "web"));
    const kitReal = realpathSync(join(worker, "web/node_modules/@sveltejs/kit/index.js"));
    assert.ok(
      kitReal.startsWith(`${workerWebReal}${sep}`),
      `expected ${kitReal} inside ${workerWebReal}`,
    );
    assert.equal(existsSync(join(worker, "node_modules/.vitest-cache")), false);
    assert.equal(
      execFileSync("git", ["ls-files", "--error-unmatch", "package.json"], {
        cwd: worker,
        encoding: "utf8",
      }).trim(),
      "package.json",
    );
    assert.equal(lstatSync(join(worker, ".git")).isSymbolicLink(), false);

    rmSync(join(repo, "web/node_modules"), { recursive: true, force: true });
    assert.throws(() => createHardlinkWorker(repo, worker), /web\/node_modules missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runJudge and runVerifyBatch filter pre-existing broken tests, catch real mutations, and fail closed on lost catches and missing catalog IDs", async () => {
  const repo = initTempGitRepo("two-judge-e2e-");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "ci"), { recursive: true });
  try {
    const mathSrc = "export function isPositive(n) {\n  return n > 0;\n}\n";
    writeFileSync(join(repo, "src/math.mjs"), mathSrc);
    writeFileSync(
      join(repo, "ci/math.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { isPositive } from "../src/math.mjs";',
        'test("isPositive accepts positive and rejects zero", () => {',
        "  assert.equal(isPositive(3), true);",
        "  assert.equal(isPositive(0), false);",
        "});",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "ci/always-broken.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { isPositive } from "../src/math.mjs";',
        'test("always broken on clean main", () => {',
        "  assert.equal(typeof isPositive, 'function');",
        "  assert.equal(1, 2);",
        "});",
        "",
      ].join("\n"),
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const edits = generateAstMutantsForFile("src/math.mjs", mathSrc, 4);
    assert.ok(edits.length >= 1);
    const realSpecimen = {
      id: "AST-src_math_mjs-L2-cmp-flip",
      kind: "ast-mutant",
      sensitivity: "standard",
      files: ["src/math.mjs"],
      file: "src/math.mjs",
      description: "flip > to <=",
      edits: [edits[0]],
    };
    const noopSpecimen = {
      id: "NOOP-src_math_mjs",
      kind: "ast-mutant",
      sensitivity: "standard",
      files: ["src/math.mjs"],
      file: "src/math.mjs",
      description: "no-op char replacement",
      edits: [
        {
          start: 0,
          end: 1,
          original: mathSrc[0],
          replacement: mathSrc[0],
          line: 1,
          op: "noop",
        },
      ],
    };
    const catalog = { specimens: [realSpecimen, noopSpecimen] };

    const baseline = await runJudge(repo, catalog, { workers: 1 });
    assert.equal(baseline.complete, true);
    assert.equal(baseline.summary.errors, 0);
    assert.equal(baseline.summary.cleanControlBrokenTests, 1);

    const noopResult = baseline.results.find((r) => r.id === noopSpecimen.id);
    assert.equal(noopResult.status, "uncaught");
    assert.deepEqual(noopResult.catchingFiles, []);
    assert.ok(noopResult.falseCatches["ci/always-broken.test.mjs"]);

    const realResult = baseline.results.find((r) => r.id === realSpecimen.id);
    assert.equal(realResult.status, "caught");
    assert.deepEqual(realResult.catchingFiles, ["ci/math.test.mjs"]);
    assert.ok(realResult.falseCatches["ci/always-broken.test.mjs"]);

    const excludedVerdict = await runVerifyBatch(repo, baseline, catalog, {
      workers: 1,
      excludedTests: ["ci/math.test.mjs"],
    });
    assert.equal(excludedVerdict.ok, false);
    assert.equal(excludedVerdict.affectedRerun, 1);
    assert.equal(excludedVerdict.regressions[0].rule, "LOST_CATCH");
    assert.equal(excludedVerdict.regressions[0].id, realSpecimen.id);

    rmSync(join(repo, "ci/math.test.mjs"));
    const lostVerdict = await runVerifyBatch(repo, baseline, catalog, { workers: 1 });
    assert.equal(lostVerdict.ok, false);
    assert.equal(lostVerdict.affectedRerun, 1);
    assert.equal(lostVerdict.regressions[0].rule, "LOST_CATCH");
    assert.equal(lostVerdict.regressions[0].id, realSpecimen.id);

    execFileSync("git", ["checkout", "--", "ci/math.test.mjs"], { cwd: repo });
    const missingIdVerdict = await runVerifyBatch(
      repo,
      baseline,
      { specimens: [noopSpecimen] },
      { workers: 1 },
    );
    assert.equal(missingIdVerdict.ok, false);
    assert.deepEqual(missingIdVerdict.missingFromCatalog, [realSpecimen.id]);
    assert.equal(missingIdVerdict.regressions[0].rule, "MISSING_SPECIMEN_IN_CATALOG");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("buildDependencyGraph covers all five Check 3 categories and protects browser tests", () => {
  const repo = initTempGitRepo("two-judge-graph-");
  mkdirSync(join(repo, "web/src/routes/join"), { recursive: true });
  mkdirSync(join(repo, "web/src/routes/events/past"), { recursive: true });
  mkdirSync(join(repo, "web/src/lib/server"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "assets/islands"), { recursive: true });
  mkdirSync(join(repo, "public/islands"), { recursive: true });
  mkdirSync(join(repo, "bin/backup"), { recursive: true });
  mkdirSync(join(repo, "ci"), { recursive: true });
  mkdirSync(join(repo, "test/helpers"), { recursive: true });
  mkdirSync(join(repo, "e2e"), { recursive: true });
  try {
    writeFileSync(join(repo, "web/src/routes/join/+page.server.ts"), "export const csr = false;\n");
    writeFileSync(
      join(repo, "web/src/routes/events/past/+page.svelte"),
      '<script lang="ts">export const count = 1;</script>\n',
    );
    writeFileSync(join(repo, "web/src/lib/site-context.ts"), "export const siteContext = 1;\n");
    writeFileSync(
      join(repo, "web/src/lib/server/render-events-html.ts"),
      "export const renderEventsHtml = () => '';\n",
    );
    writeFileSync(join(repo, "ci/kit-fixture-worker.ts"), "export const buildKitApp = () => '';\n");
    writeFileSync(join(repo, "ci/build-leaf-css.mjs"), "export const buildLeaf = () => '';\n");
    writeFileSync(join(repo, "src/leaf-critical-css.ts"), "export const LEAF_CSS = '';\n");
    writeFileSync(join(repo, "assets/islands/widget.js"), "export const w = 1;\n");
    writeFileSync(join(repo, "public/islands/widget.js"), "export const w = 1;\n");
    writeFileSync(join(repo, "bin/db-backup.sh"), "#!/usr/bin/env bash\necho ok\n");
    writeFileSync(join(repo, "bin/backup/connection-helper"), "#!/usr/bin/env bash\necho ok\n");

    writeFileSync(
      join(repo, "test/helpers/site-app.ts"),
      'import { inject } from "vitest";\nexport const app = () => inject("kitApp");\n',
    );
    writeFileSync(
      join(repo, "test/helpers/site-pages.ts"),
      [
        'import { join } from "node:path";',
        'const p1 = join(web, "routes/events/past/+page.svelte");',
        'const p2 = join(lib, "server/render-events-html.ts");',
        'const ctx = "#lib/site-context.ts";',
        "export { p1, p2, ctx };",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "test/helpers/event-pages.ts"),
      'import { inject } from "vitest";\nexport const pages = () => inject("sitePages");\n',
    );
    writeFileSync(
      join(repo, "test/join-literal.test.ts"),
      'const p = "web/src/routes/join/+page.server.ts";\n',
    );
    writeFileSync(
      join(repo, "test/join-kit-page.test.ts"),
      'import { app } from "./helpers/site-app";\nexport const u = "/join";\nvoid app;\n',
    );
    writeFileSync(
      join(repo, "test/join-segments.test.ts"),
      'import { join } from "node:path";\nexport const f = join(root, "web", "src", "routes", "join", "+page.server.ts");\n',
    );
    writeFileSync(
      join(repo, "test/alias-lib.test.ts"),
      'import { siteContext } from "$lib/site-context";\nvoid siteContext;\n',
    );
    writeFileSync(
      join(repo, "test/events-past.test.ts"),
      'import { pages } from "./helpers/event-pages";\nexport const route = "/events/past";\nvoid pages;\n',
    );
    writeFileSync(
      join(repo, "test/db-backup.test.ts"),
      'const a = "bin/db-backup.sh";\nconst b = join(root, "bin", "backup", "connection-helper");\n',
    );
    writeFileSync(
      join(repo, "test/leaf-css.test.ts"),
      'import { LEAF_CSS } from "../src/leaf-critical-css";\nvoid LEAF_CSS;\n',
    );
    writeFileSync(
      join(repo, "test/widget-island.test.ts"),
      'const u = "public/islands/widget.js";\n',
    );
    writeFileSync(
      join(repo, "ci/sample-browser.test.mjs"),
      'import { chromium } from "playwright";\nvoid chromium;\n',
    );
    writeFileSync(
      join(repo, "ci/multiline-browser.test.mjs"),
      'import {\n  withKitOfflineBrowser,\n} from "./kit-offline-browser.mjs";\nvoid withKitOfflineBrowser;\n',
    );
    writeFileSync(
      join(repo, "ci/mentions-playwright.test.mjs"),
      "const doc = 'import { chromium } from \"playwright\";';\nvoid doc;\n",
    );
    writeFileSync(join(repo, "e2e/sample.spec.ts"), "export {};\n");

    const graph = buildDependencyGraph(repo);

    const joinCands = graph.productToTests(["web/src/routes/join/+page.server.ts"]);
    assert.ok(joinCands.includes("test/join-literal.test.ts"));
    assert.ok(joinCands.includes("test/join-kit-page.test.ts"));
    assert.ok(joinCands.includes("test/join-segments.test.ts"));
    const csrEdits = generateAstMutantsForFile(
      "web/src/routes/join/+page.server.ts",
      "export const csr = false;\n",
      4,
    );
    assert.ok(csrEdits.some((e) => e.op === "bool-flip" && e.replacement === "true"));

    const aliasCands = graph.productToTests(["web/src/lib/site-context.ts"]);
    assert.ok(aliasCands.includes("test/alias-lib.test.ts"));

    const pastCands = graph.productToTests(["web/src/routes/events/past/+page.svelte"]);
    assert.ok(pastCands.includes("test/events-past.test.ts"));
    const helperProducts = graph.testToProducts(["test/events-past.test.ts"]);
    assert.ok(helperProducts.includes("web/src/lib/server/render-events-html.ts"));

    assert.ok(graph.productToTests(["bin/db-backup.sh"]).includes("test/db-backup.test.ts"));
    assert.ok(
      graph.productToTests(["bin/backup/connection-helper"]).includes("test/db-backup.test.ts"),
    );

    assert.ok(graph.productToTests(["ci/build-leaf-css.mjs"]).includes("test/leaf-css.test.ts"));
    assert.ok(
      graph.productToTests(["assets/islands/widget.js"]).includes("test/widget-island.test.ts"),
    );

    assert.ok(graph.playwrightTests.includes("e2e/sample.spec.ts"));
    assert.ok(graph.playwrightTests.includes("ci/sample-browser.test.mjs"));
    assert.ok(graph.playwrightTests.includes("ci/multiline-browser.test.mjs"));
    assert.ok(!graph.runnableTests.includes("ci/sample-browser.test.mjs"));
    assert.ok(!graph.runnableTests.includes("ci/multiline-browser.test.mjs"));
    assert.ok(graph.runnableTests.includes("ci/mentions-playwright.test.mjs"));
    assert.ok(!graph.playwrightTests.includes("ci/mentions-playwright.test.mjs"));

    const red = analyzeRedundancy(
      repo,
      ["e2e/sample.spec.ts", "ci/sample-browser.test.mjs", "test/leaf-css.test.ts"],
      { results: [] },
    );
    assert.deepEqual(red.notExecutedByJudge.map((x) => x.file).sort(), [
      "ci/sample-browser.test.mjs",
      "e2e/sample.spec.ts",
    ]);
    assert.deepEqual(
      red.zeroCatch.map((x) => x.file),
      ["test/leaf-css.test.ts"],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("extractHistoricalFixes assigns commit-anchored stable IDs and extractCuratedMutants reports unapplicable targets", () => {
  const repo = initTempGitRepo("two-judge-fixes-");
  mkdirSync(join(repo, "src"), { recursive: true });
  try {
    writeFileSync(join(repo, "src/a.ts"), "export const x = 1;\n");
    writeFileSync(join(repo, "src/b.ts"), "export const y = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "chore: initial"], { cwd: repo });

    writeFileSync(join(repo, "src/a.ts"), "export const x = 2;\n");
    execFileSync("git", ["add", "src/a.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "fix(a): tighten x (#410)"], { cwd: repo });
    const first = extractHistoricalFixes(repo, 10);
    assert.equal(first.specimens.length, 1);
    const firstId = first.specimens[0].id;
    assert.match(firstId, /^FIX-pr410-[0-9a-f]{9}$/);

    writeFileSync(join(repo, "src/b.ts"), "export const y = 2;\n");
    execFileSync("git", ["add", "src/b.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "fix(b): tighten y (#411)"], { cwd: repo });
    const second = extractHistoricalFixes(repo, 10);
    assert.equal(second.specimens.length, 2);
    assert.ok(second.specimens.some((s) => s.id === firstId));

    const scoped = extractHistoricalFixes(repo, 1, null, ["src/a.ts"]);
    assert.equal(scoped.specimens.length, 1);
    assert.equal(scoped.specimens[0].id, firstId);

    const curated = extractCuratedMutants(repo);
    assert.equal(curated.specimens.length, 0);
    assert.ok(curated.unapplicable.length > 0);
    assert.ok(curated.unapplicable.every((u) => u.reason === "missing-file"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("buildDependencyGraph bridges hooks.server.ts, links gitignored generated files, and resolves CamelCase Svelte components", () => {
  const repo = initTempGitRepo("two-judge-hooks-gen-");
  mkdirSync(join(repo, "web/src/lib/server"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "ci"), { recursive: true });
  mkdirSync(join(repo, "test/helpers"), { recursive: true });
  mkdirSync(join(repo, "test/fixtures"), { recursive: true });
  try {
    writeFileSync(join(repo, ".gitignore"), "src/*-critical-css.ts\n");
    writeFileSync(
      join(repo, "web/src/lib/server/site-page.ts"),
      "export function sitePage(ok: boolean) { if (ok) return 200; return 404; }\n",
    );
    writeFileSync(
      join(repo, "web/src/hooks.server.ts"),
      'import { sitePage } from "#lib/server/site-page";\nexport const handle = () => sitePage(true);\n',
    );
    writeFileSync(join(repo, "ci/kit-fixture-worker.ts"), "export const buildKitApp = () => '';\n");
    writeFileSync(
      join(repo, "test/helpers/site-app.ts"),
      'import { inject } from "vitest";\nexport const site = () => inject("kitApp");\n',
    );
    writeFileSync(
      join(repo, "test/kit-auth-defaults.test.ts"),
      'import { site } from "./helpers/site-app";\nvoid site;\n',
    );
    writeFileSync(join(repo, "ci/build-leaf-css.mjs"), "export const build = () => '';\n");
    writeFileSync(join(repo, "src/leaf-critical-css.ts"), "export const LEAF_CSS = '';\n");
    writeFileSync(
      join(repo, "test/leaf-consumer.test.ts"),
      'import { LEAF_CSS } from "../src/leaf-critical-css";\nvoid LEAF_CSS;\n',
    );
    writeFileSync(
      join(repo, "web/src/lib/AdminError.svelte"),
      '<script lang="ts">export let code = 500;</script>\n',
    );
    writeFileSync(
      join(repo, "web/src/lib/MembersDirectory.svelte"),
      '<script lang="ts">export let items = [];</script>\n',
    );
    writeFileSync(
      join(repo, "test/helpers/site-pages.ts"),
      'import AdminError from "../../web/src/lib/AdminError.svelte";\nexport const renderAdminError = () => AdminError;\n',
    );
    writeFileSync(
      join(repo, "test/kit-admin-error-reference.test.ts"),
      'import { inject } from "vitest";\nconst p = inject("sitePages");\nexport const x = () => p.renderAdminError();\n',
    );
    writeFileSync(
      join(repo, "test/fixtures/kit-members-directory-parts.svelte"),
      '<script lang="ts">import MembersDirectory from "../../web/src/lib/MembersDirectory.svelte"; void MembersDirectory;</script>\n',
    );
    writeFileSync(
      join(repo, "test/kit-members-directory.test.ts"),
      'const fixture = "kit-members-directory-parts.svelte";\nvoid fixture;\n',
    );

    const graph = buildDependencyGraph(repo);
    assert.ok(
      graph
        .productToTests(["web/src/lib/server/site-page.ts"])
        .includes("test/kit-auth-defaults.test.ts"),
    );
    assert.ok(
      graph.productToTests(["ci/build-leaf-css.mjs"]).includes("test/leaf-consumer.test.ts"),
    );
    assert.ok(
      graph.productToTests(["src/leaf-critical-css.ts"]).includes("test/leaf-consumer.test.ts"),
    );
    assert.ok(
      graph
        .productToTests(["web/src/lib/AdminError.svelte"])
        .includes("test/kit-admin-error-reference.test.ts"),
    );
    assert.ok(
      graph
        .productToTests(["web/src/lib/MembersDirectory.svelte"])
        .includes("test/kit-members-directory.test.ts"),
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("generateAstMutantsForFile covers expanded operators, skips loop-exit infinite loops, and scales auto/area/unlimited limits", () => {
  const sample = [
    "export async function run(reader: any, limit: number, a: number, b: number) {",
    "  const top = Math.max(a, b);",
    "  const flag = top < limit;",
    "  const res = await reader.fetch('/health');",
    "  while (true) {",
    "    const { done } = await reader.read();",
    "    if (done) break;",
    "  }",
    "  let total = a + b;",
    "  total += 5;",
    "  if (flag) {",
    '    return { status: "ok", total };',
    "  }",
    "  return res ? top : 0;",
    "}",
    "",
  ].join("\n");
  const allEdits = generateAstMutantsForFile("src/sample.ts", sample, 0);
  const ops = new Set(allEdits.map((e) => e.op));
  for (const op of [
    "math-minmax-flip",
    "cmp-boundary",
    "cmp-flip",
    "await-drop",
    "arith-flip",
    "arith-assign-flip",
    "if-negate",
    "if-true",
    "if-false",
    "str-mutate",
    "return-empty",
    "ternary-then",
    "ternary-else",
    "num-boundary",
  ]) {
    assert.ok(ops.has(op), `expected operator ${op}, got ${[...ops]}`);
  }
  const line7Edits = allEdits.filter((e) => e.line === 7);
  assert.equal(line7Edits.length, 0, "must not negate while-loop exit guard `if (done) break;`");
  for (const edit of allEdits) {
    assert.equal(sample.slice(edit.start, edit.end), edit.original);
  }
  assert.equal(resolveMaxPerFile("a\n".repeat(1500), "auto"), 50);
  assert.equal(resolveMaxPerFile("a\n".repeat(1500), "area"), 108);
  assert.equal(resolveMaxPerFile("a\n".repeat(2000), "area"), 120);
  assert.equal(resolveMaxPerFile("a\n".repeat(1500), 0), 0);
});

test("analyzeRedundancy marks strictly dominated files redundant while protecting locked files", () => {
  const dir = mkdtempSync(join(tmpdir(), "two-judge-red-"));
  mkdirSync(join(dir, "test"), { recursive: true });
  try {
    writeFileSync(join(dir, "test/small.test.ts"), "a\nb\n");
    writeFileSync(join(dir, "test/big-dup.test.ts"), "a\n".repeat(200));
    writeFileSync(join(dir, "test/zero.test.ts"), "a\n".repeat(50));
    const judge = {
      results: [
        {
          id: "M1",
          sensitivity: "standard",
          status: "caught",
          catchingFiles: ["test/small.test.ts", "test/big-dup.test.ts"],
        },
      ],
    };
    const out = analyzeRedundancy(
      dir,
      ["test/small.test.ts", "test/big-dup.test.ts", "test/zero.test.ts"],
      judge,
    );
    assert.deepEqual(
      out.strictlyRedundant.map((x) => x.file),
      ["test/big-dup.test.ts"],
    );
    assert.deepEqual(
      out.zeroCatch.map((x) => x.file),
      ["test/zero.test.ts"],
    );
    assert.deepEqual(
      out.kept.map((x) => x.file),
      ["test/small.test.ts"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listRepoFiles includes tracked and untracked non-ignored files", () => {
  const dir = initTempGitRepo("two-judge-files-");
  mkdirSync(join(dir, "test"), { recursive: true });
  try {
    writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
    writeFileSync(join(dir, "test/tracked.test.ts"), "export {};\n");
    execFileSync("git", ["add", ".gitignore", "test/tracked.test.ts"], { cwd: dir });
    writeFileSync(join(dir, "test/untracked.test.ts"), "export {};\n");
    writeFileSync(join(dir, "ignored.log"), "skip\n");
    const files = listRepoFiles(dir);
    assert.ok(files.includes("test/tracked.test.ts"));
    assert.ok(files.includes("test/untracked.test.ts"));
    assert.ok(!files.includes("ignored.log"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateAstMutantsForFile extracts Svelte script blocks with closing-tag whitespace, case sensitivity, Unicode offsets, empty blocks, and multiple blocks", () => {
  const spacedClose = [
    '<script lang="ts">',
    "  export function isReady(count: number) {",
    "    if (count > 0) return true;",
    "    return false;",
    "  }",
    "</script >",
    "<p>hello</p>",
    "",
  ].join("\n");
  const spacedEdits = generateAstMutantsForFile("web/src/lib/Sample.svelte", spacedClose, 10);
  assert.ok(spacedEdits.length >= 2, `expected mutants for </script >, got ${spacedEdits.length}`);
  for (const edit of spacedEdits) {
    assert.equal(spacedClose.slice(edit.start, edit.end), edit.original);
    const expectedLine = spacedClose.slice(0, edit.start).split("\n").length;
    assert.equal(edit.line, expectedLine);
  }
  const dir = mkdtempSync(join(tmpdir(), "two-judge-svelte-"));
  const repo = join(dir, "repo");
  const worker = join(dir, "worker");
  mkdirSync(join(repo, "web/src/lib"), { recursive: true });
  mkdirSync(join(worker, "web/src/lib"), { recursive: true });
  try {
    writeFileSync(join(repo, "web/src/lib/Sample.svelte"), spacedClose);
    writeFileSync(join(worker, "web/src/lib/Sample.svelte"), spacedClose);
    const applied = applySpecimenInDir(repo, worker, {
      id: "AST-svelte-spaced-close",
      kind: "ast-mutant",
      files: ["web/src/lib/Sample.svelte"],
      file: "web/src/lib/Sample.svelte",
      edits: [spacedEdits[0]],
    });
    assert.equal(applied.ok, true);
    const mutated = readFileSync(join(worker, "web/src/lib/Sample.svelte"), "utf8");
    assert.equal(
      mutated,
      spacedClose.slice(0, spacedEdits[0].start) +
        spacedEdits[0].replacement +
        spacedClose.slice(spacedEdits[0].end),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const unicodeAndCase = [
    '<div title="<!--"></div>',
    "<p>İstanbul</p>",
    "<SCRIPT>const uppercaseIgnored = a > b;</SCRIPT>",
    "<script></script>",
    '<script lang="ts">',
    "  export const ok = (n: number) => n > 0;",
    "</script >",
    "",
  ].join("\n");
  const blocks = extractScriptBlocks("web/src/lib/Unicode.svelte", unicodeAndCase);
  assert.equal(blocks.length, 1);
  const uniEdits = generateAstMutantsForFile("web/src/lib/Unicode.svelte", unicodeAndCase, 10);
  assert.ok(uniEdits.length >= 2);
  for (const edit of uniEdits) {
    assert.equal(unicodeAndCase.slice(edit.start, edit.end), edit.original);
    assert.equal(edit.line, 6);
  }

  const multiBlock = [
    "<!-- <script>const ignored = a > b;</script> -->",
    '<script module lang="ts">',
    "  export const firstCheck = (n: number) => n >= 2;",
    "</script>",
    '<script lang="ts" data-hint="a>b">',
    '  const marker = "<!-- not an html comment";',
    "  export const secondCheck = (flag: boolean) => {",
    "    if (!flag) return 403;",
    "    return 200;",
    "  };",
    "</script\n\t>",
    "<div>{marker}</div>",
    "",
  ].join("\n");
  const multiEdits = generateAstMutantsForFile("web/src/lib/Multi.svelte", multiBlock, 10);
  const lines = new Set(multiEdits.map((e) => e.line));
  assert.ok(!lines.has(1), "must not mutate commented-out script tag");
  assert.ok(lines.has(3), `expected mutant on line 3 (first ordinary block), got ${[...lines]}`);
  assert.ok(
    lines.has(8),
    `expected mutant on line 8 (second block with </script\\n\\t>), got ${[...lines]}`,
  );
  for (const edit of multiEdits) {
    assert.equal(multiBlock.slice(edit.start, edit.end), edit.original);
    const expectedLine = multiBlock.slice(0, edit.start).split("\n").length;
    assert.equal(edit.line, expectedLine);
  }
});
