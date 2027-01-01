import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runGate } from "../../ci/check-staging-journeys.mjs";
import { formatLedgerMarkdown, REPORT_LIMITS, summarizeJourneys } from "./journey-ledger.mjs";

const spec = (title = "fixture journey") => ({
  id: title,
  file: "e2e/staging/auth.spec.ts",
  title,
  tests: [
    {
      projectId: "chromium",
      projectName: "chromium",
      status: "expected",
      results: [],
      annotations: [],
    },
  ],
});
const report = (specs = [spec()]) => ({
  config: { projects: [{ id: "chromium", name: "chromium", repeatEach: 1 }] },
  suites: [{ specs }],
  errors: [],
  stats: { expected: specs.length, skipped: 0, unexpected: 0, flaky: 0 },
});
const code = (summary, value) => summary.diagnostics.find((entry) => entry.code === value);

function scratch(t) {
  const dir = mkdtempSync(
    join(
      process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR ?? tmpdir(),
      "journey-receipt-bounds-",
    ),
  );
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  let output = "";
  return {
    dir,
    reportPath: join(dir, "report.json"),
    ledgerJsonPath: join(dir, "ledger.json"),
    ledgerMdPath: join(dir, "ledger.md"),
    stepSummaryPath: join(dir, "summary.md"),
    stdout: {
      write: (text) => {
        output += text;
      },
    },
    stderr: {
      write: (text) => {
        output += text;
      },
    },
    output: () => output,
  };
}

function listReport() {
  const projects = ["chromium", "mobile-375", "reduced-motion"].map((name) => ({
    id: name,
    name,
    repeatEach: 1,
  }));
  const tests = projects.map(({ id, name }) => ({
    projectId: id,
    projectName: name,
    status: "expected",
  }));
  return {
    ...report([{ id: "list", file: "events-list.spec.ts", title: "calendar", tests }]),
    config: { projects },
    stats: { expected: 3, skipped: 0, unexpected: 0, flaky: 0 },
  };
}

for (const [fault, projects, change] of [
  [
    "missing project row",
    ["chromium", "mobile-375"],
    (input) => input.suites[0].specs[0].tests.pop(),
  ],
  [
    "missing row without stats",
    ["chromium", "mobile-375"],
    (input) => {
      input.suites[0].specs[0].tests.pop();
      delete input.stats;
    },
  ],
  ["duplicate project replacing another", ["chromium", "mobile-375", "mobile-375"], () => {}],
  [
    "duplicate without config",
    ["chromium", "mobile-375", "mobile-375"],
    (input) => delete input.config,
  ],
  [
    "duplicate with unusable repeat counts",
    ["chromium", "mobile-375", "mobile-375"],
    (input) => {
      input.config.projects[1].repeatEach = "2";
    },
  ],
  [
    "duplicate for an unknown project",
    ["chromium", "mobile-375", "mobile-375"],
    (input) => {
      input.config.projects.splice(1, 1);
    },
  ],
  [
    "duplicate with missing identifiers",
    ["chromium", "mobile-375", "mobile-375"],
    (input) => {
      const [spec] = input.suites[0].specs;
      delete spec.id;
      delete spec.tests[2].projectId;
    },
  ],
  [
    "duplicate without project IDs or names",
    ["chromium", "default", "default"],
    (input) => {
      const [spec] = input.suites[0].specs;
      delete spec.id;
      spec.tests[1] = { status: "expected" };
      spec.tests[2] = { status: "expected" };
    },
  ],
]) {
  test(`journey accounting rejects a ${fault} and retains the actual rows`, (t) => {
    const input = listReport();
    const { tests } = input.suites[0].specs[0];
    if (projects.length === 3) tests[2] = { ...tests[1] };
    change(input);
    const paths = scratch(t);
    writeFileSync(paths.reportPath, JSON.stringify(input));
    assert.equal(runGate(paths), 2);
    const summary = JSON.parse(readFileSync(paths.ledgerJsonPath, "utf8"));
    assert.equal(summary.verdict, "fail");
    assert.ok(code(summary, "report_invalid_shape"));
    assert.equal(summary.counts.passed, tests.length);
    assert.equal(summary.counts.failed, 0);
    assert.deepEqual(
      summary.journeys.map(({ name, file, project, status, reason }) => [
        name,
        file,
        project,
        status,
        reason,
      ]),
      projects.map((project) => [
        project === "default" ? "calendar" : `calendar [${project}]`,
        "events-list.spec.ts",
        project,
        "passed",
        null,
      ]),
    );
  });
}

for (const [label, change] of [
  ["missing projects", (r) => delete r.config.projects],
  [
    "empty projects",
    (r) => {
      r.config.projects = [];
    },
  ],
  ["duplicate project ID", (r) => r.config.projects.push({ ...r.config.projects[0] })],
  ["missing repeat limit", (r) => delete r.config.projects[0].repeatEach],
  [
    "zero repeat limit",
    (r) => {
      r.config.projects[0].repeatEach = 0;
    },
  ],
  [
    "non-string configured name with a different row name",
    (r) => {
      r.config.projects[0].name = 99;
      r.suites[0].specs[0].tests[0].projectName = "foreign";
    },
  ],
  [
    "missing configured and row names",
    (r) => {
      delete r.config.projects[0].name;
      delete r.suites[0].specs[0].tests[0].projectName;
    },
  ],
  ["missing spec ID", (r) => delete r.suites[0].specs[0].id],
  ["missing project ID", (r) => delete r.suites[0].specs[0].tests[0].projectId],
  [
    "unknown project ID",
    (r) => {
      r.suites[0].specs[0].tests[0].projectId = "unknown";
    },
  ],
  [
    "mismatched project name",
    (r) => {
      r.suites[0].specs[0].tests[0].projectName = "mobile-375";
    },
  ],
]) {
  test(`staging accounting rejects ${label} even with matching totals`, () => {
    const input = listReport();
    change(input);
    const summary = summarizeJourneys(input);
    assert.equal(summary.verdict, "fail");
    assert.ok(code(summary, "report_invalid_shape"));
  });
}

test("staging accounting rejects missing and invalid stats", async (t) => {
  for (const [label, stats] of [
    ["missing", undefined],
    ["null", null],
    ["array", []],
    ["partial", { expected: 3 }],
    ["negative", { expected: 3, skipped: -1, unexpected: 0, flaky: 0 }],
    ["numeric string", { expected: "3", skipped: 0, unexpected: 0, flaky: 0 }],
  ]) {
    await t.test(label, () => {
      const input = listReport();
      if (stats === undefined) delete input.stats;
      else input.stats = stats;
      const summary = summarizeJourneys(input);
      assert.equal(summary.verdict, "fail");
      assert.ok(code(summary, "report_invalid_shape"));
    });
  }
});

test("journey accounting follows the reported scope, skips and repeat count", () => {
  const input = listReport();
  const { tests } = input.suites[0].specs[0];
  assert.equal(summarizeJourneys(input).verdict, "pass");
  tests[1].status = "skipped";
  input.stats.expected = 2;
  input.stats.skipped = 1;
  assert.equal(summarizeJourneys(input).verdict, "pass");
  tests.splice(1);
  input.stats.expected = 1;
  input.stats.skipped = 0;
  assert.equal(summarizeJourneys(input).verdict, "pass");
  input.config.projects[0].repeatEach = 2;
  tests.push({ ...tests[0] });
  input.stats.expected = 2;
  assert.equal(summarizeJourneys(input).verdict, "pass");
});

test("journey accounting retains results from an interrupted Playwright run", () => {
  const input = listReport();
  const { tests } = input.suites[0].specs[0];
  tests[1].status = tests[2].status = "skipped";
  tests[1].results = [{ status: "interrupted" }];
  tests[2].results = [];
  input.stats.expected = 1;
  input.stats.skipped = 2;
  const summary = summarizeJourneys(input);
  assert.equal(code(summary, "report_invalid_shape"), undefined);
  assert.deepEqual(
    summary.journeys.map(({ project, status }) => [project, status]),
    [
      ["chromium", "passed"],
      ["mobile-375", "skipped"],
      ["reduced-motion", "skipped"],
    ],
  );
});

test("journey accounting accepts distinct repeat specs and rejects a substituted repeat", () => {
  const input = listReport();
  const { specs } = input.suites[0];
  const [first] = specs;
  first.tests.splice(1);
  input.stats.expected = 2;
  input.config.projects[0].repeatEach = 2;
  specs.push({ ...first, id: "list-repeat-1", tests: [{ ...first.tests[0] }] });
  const summary = summarizeJourneys(input);
  assert.equal(summary.verdict, "pass");
  assert.equal(summary.journeys.length, 2);
  specs[1].id = first.id;
  const substituted = summarizeJourneys(input);
  assert.equal(substituted.verdict, "fail");
  assert.ok(code(substituted, "report_invalid_shape"));
  assert.deepEqual(substituted.journeys, summary.journeys);
});

test("journey accounting allows unnamed projects and projects with the same name", () => {
  const input = listReport();
  const { tests } = input.suites[0].specs[0];
  input.config.projects = [
    { id: "", name: "", repeatEach: 2 },
    { id: "1", name: "", repeatEach: 1 },
  ];
  tests[0].projectId = tests[1].projectId = "";
  tests[2].projectId = "1";
  for (const test of tests) test.projectName = "";
  const summary = summarizeJourneys(input);
  assert.equal(summary.verdict, "pass");
  assert.deepEqual(
    summary.journeys.map(({ project }) => project),
    ["default", "default", "default"],
  );
});

test("journey accounting rejects repeats above the configured limit", () => {
  const input = listReport();
  const tests = input.suites[0].specs[0].tests;
  input.config.projects[0].repeatEach = 2;
  tests.splice(1, 2, { ...tests[0] }, { ...tests[0] });
  const summary = summarizeJourneys(input);
  assert.equal(summary.verdict, "fail");
  assert.ok(code(summary, "report_invalid_shape"));
  assert.equal(summary.counts.passed, 3);
});

test("journey accounting compares flaky and unexpected counts separately", () => {
  const input = listReport();
  input.suites[0].specs[0].tests[1].status = "flaky";
  input.suites[0].specs[0].tests[2].status = "unexpected";
  input.stats = { expected: 1, skipped: 0, flaky: 1, unexpected: 1 };
  assert.equal(code(summarizeJourneys(input), "report_invalid_shape"), undefined);
  input.stats.flaky = 0;
  input.stats.unexpected = 2;
  assert.ok(code(summarizeJourneys(input), "report_invalid_shape"));
});

test("staging accounting does not apply to kit parity reports", () => {
  const input = listReport();
  input.stats.expected = 4;
  assert.ok(code(summarizeJourneys(input), "report_invalid_shape"));
  assert.equal(summarizeJourneys(input, { reportKind: "kit-parity" }).verdict, "pass");
});

test("row cap retains bounded real rows and never gives a partial clean pass", () => {
  const summary = summarizeJourneys(
    report(
      Array.from({ length: REPORT_LIMITS.journeys + 1 }, (_, index) => spec(`journey ${index}`)),
    ),
  );
  assert.equal(summary.verdict, "fail");
  assert.equal(summary.counts.total, REPORT_LIMITS.journeys);
  assert.equal(summary.counts.passed, REPORT_LIMITS.journeys);
  assert.ok(code(summary, "report_too_large"));
});

test("node, string-volume and cycle bounds reject before collection without recursion", () => {
  const cyclic = report();
  cyclic.metadata = cyclic;
  for (const [value, expected] of [
    [
      { ...report(), metadata: Array.from({ length: REPORT_LIMITS.nodes + 1 }, () => 0) },
      "report_too_large",
    ],
    [{ ...report(), metadata: "x".repeat(REPORT_LIMITS.bytes + 1) }, "report_too_large"],
    [cyclic, "report_invalid_shape"],
  ]) {
    const summary = summarizeJourneys(value);
    assert.notEqual(summary.verdict, "pass");
    assert.equal(summary.counts.total, 0);
    assert.ok(code(summary, expected));
  }
});

test("runner errors fail even an empty or all-skipped run without invented failed tests", () => {
  const skipped = spec();
  skipped.tests[0].status = "skipped";
  for (const specs of [[], [skipped]]) {
    const summary = summarizeJourneys({ ...report(specs), errors: [{}] });
    assert.equal(summary.verdict, "fail");
    assert.equal(summary.counts.failed, 0);
    assert.ok(code(summary, "runner_error"));
  }
});

test("diagnostic counts saturate at the documented ceiling", () => {
  const summary = summarizeJourneys({
    ...report(),
    errors: Array.from({ length: 10001 }, () => ({})),
  });
  assert.equal(summary.verdict, "fail");
  assert.equal(code(summary, "runner_error").count, 10000);
  assert.equal(summary.counts.total, 1);
});

test("malformed report exit takes precedence over a real failed journey and runner error", (t) => {
  const paths = scratch(t);
  const failed = spec();
  failed.tests[0].status = "unexpected";
  writeFileSync(
    paths.reportPath,
    JSON.stringify({ suites: [{ specs: [failed, null] }], errors: [{}] }),
  );
  assert.equal(runGate(paths), 2);
  const summary = JSON.parse(readFileSync(paths.ledgerJsonPath, "utf8"));
  assert.equal(summary.counts.failed, 1);
  assert.equal(summary.verdict, "fail");
  assert.ok(code(summary, "runner_error"));
  assert.ok(code(summary, "report_invalid_shape"));
});

test("untrusted provenance is withheld instead of copied into either format", () => {
  const summary = summarizeJourneys(report(), {
    provenance: {
      sha: "https://example.com/private",
      runId: "member@example.com",
      runAttempt: "Cookie: fixture-canary",
    },
  });
  assert.deepEqual(summary.provenance, { sha: "unknown", runId: "unknown", runAttempt: "unknown" });
  assert.doesNotMatch(
    JSON.stringify(summary) + formatLedgerMarkdown(summary),
    /fixture-canary|member@example|https:\/\//,
  );
});

test("display metadata uses existing token, URL, member and control-character redaction", () => {
  const value = spec("fixture-canary\nprivate second line");
  value.file = "https://example.com/private";
  value.tests[0].projectName = "memberId=123456789012345678";
  const summary = summarizeJourneys(report([value]), { qaAuthToken: "fixture-canary" });
  const emitted = JSON.stringify(summary) + formatLedgerMarkdown(summary);
  assert.doesNotMatch(
    emitted,
    /fixture-canary|private second line|example\.com|123456789012345678/,
  );
  assert.match(summary.journeys[0].name, /redacted token/);
});

test("oversized reasons are withheld whole rather than split or scanned unboundedly", () => {
  const value = spec();
  value.tests[0].status = "flaky";
  value.tests[0].results = [
    { status: "failed", error: { message: `${"x".repeat(16384)} fixture-canary` } },
  ];
  const summary = summarizeJourneys(report([value]));
  assert.equal(summary.journeys[0].reason, "[redacted oversized diagnostic]");
  assert.equal(summary.verdict, "fail");
  assert.doesNotMatch(JSON.stringify(summary), /fixture-canary/);
});

for (const destination of ["ledgerJsonPath", "ledgerMdPath", "stepSummaryPath"]) {
  test(`unwritable ${destination} fails safely and any writable companion is non-pass`, (t) => {
    const paths = scratch(t);
    writeFileSync(paths.reportPath, JSON.stringify(report()));
    mkdirSync(paths[destination]);
    assert.equal(runGate(paths), 2);
    assert.match(paths.output(), /output_unwritable/);
    assert.doesNotMatch(paths.output(), /\n\s+at |verdict: pass/);
    const companion = destination === "ledgerJsonPath" ? paths.ledgerMdPath : paths.ledgerJsonPath;
    const content = readFileSync(companion, "utf8");
    assert.match(content, /output_unwritable/);
    if (destination !== "ledgerJsonPath") {
      const ledger = JSON.parse(content);
      assert.equal(ledger.verdict, "fail");
      assert.equal(ledger.counts.passed, 1, "output failure preserves observed rows");
    }
    if (destination !== "stepSummaryPath")
      assert.doesNotMatch(readFileSync(paths.stepSummaryPath, "utf8"), /Verdict: \*\*pass\*\*/);
  });
}

test("colliding paths are refused before overwriting the report", (t) => {
  const paths = scratch(t);
  const raw = JSON.stringify(report());
  writeFileSync(paths.reportPath, raw);
  assert.equal(runGate({ ...paths, ledgerJsonPath: paths.reportPath }), 2);
  assert.equal(readFileSync(paths.reportPath, "utf8"), raw);
  assert.match(paths.output(), /output_unwritable/);
});

const pathRoles = ["reportPath", "ledgerJsonPath", "ledgerMdPath", "stepSummaryPath"];
for (const [kind, makeLink] of [
  ["symlink", symlinkSync],
  ["hard link", linkSync],
]) {
  for (let first = 0; first < pathRoles.length; first++) {
    for (const secondRole of pathRoles.slice(first + 1)) {
      const firstRole = pathRoles[first];
      test(`${kind} between ${firstRole} and ${secondRole} refuses all writes`, (t) => {
        const paths = scratch(t);
        const raw = JSON.stringify(report());
        for (const role of pathRoles) {
          if (role !== secondRole) writeFileSync(paths[role], raw);
        }
        makeLink(paths[firstRole], paths[secondRole]);
        assert.equal(runGate(paths), 2);
        for (const role of pathRoles) assert.equal(readFileSync(paths[role], "utf8"), raw);
        assert.equal(
          paths.output(),
          "output_unwritable: choose distinct local input, receipt and summary paths.\n",
        );
      });
    }
  }
}

test("distinct existing report, receipts and summary remain writable", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  for (const role of pathRoles.slice(1)) writeFileSync(paths[role], "prior fixture output\n");
  assert.equal(runGate(paths), 0);
  assert.equal(JSON.parse(readFileSync(paths.ledgerJsonPath, "utf8")).verdict, "pass");
  assert.match(readFileSync(paths.ledgerMdPath, "utf8"), /Verdict: \*\*pass\*\*/);
  assert.match(readFileSync(paths.stepSummaryPath, "utf8"), /^prior fixture output\n/);
  assert.deepEqual(JSON.parse(readFileSync(paths.reportPath, "utf8")), report());
});

test("CLI invalid flags fail with fixed usage diagnostics, not arguments or stacks", (t) => {
  const paths = scratch(t);
  for (const args of [["--fixture-canary"], ["--report"], ["--report", "a", "--report", "b"]]) {
    const child = spawnSync(
      process.execPath,
      [new URL("../../ci/check-staging-journeys.mjs", import.meta.url).pathname, ...args],
      { cwd: paths.dir, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH } },
    );
    assert.equal(child.status, 2);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /^invalid_arguments:/);
    assert.doesNotMatch(child.stderr, /fixture-canary|\n\s+at /);
  }
});

test("absent specs or tests collections fail closed while retaining good siblings", () => {
  const good = spec("good journey");
  const cases = [
    {
      suites: [{ title: "good suite", specs: [good] }, { title: "truncated suite" }],
      errors: [],
    },
    {
      suites: [
        {
          title: "good suite",
          specs: [good, { file: "e2e/staging/auth.spec.ts", title: "truncated spec" }],
        },
      ],
      errors: [],
    },
  ];
  for (const bad of cases) {
    const summary = summarizeJourneys(bad);
    assert.equal(summary.verdict, "fail");
    assert.equal(summary.counts.total, 1);
    assert.ok(code(summary, "report_invalid_shape"));
    assert.equal(summary.journeys[0].name, "good journey [chromium]");
  }
});

test("CLI exits 2 on absent specs or tests without raw stacks", (t) => {
  const good = spec("good journey");
  const cases = [
    {
      suites: [{ title: "good suite", specs: [good] }, { title: "truncated suite" }],
      errors: [],
    },
    {
      suites: [
        {
          title: "good suite",
          specs: [good, { file: "e2e/staging/auth.spec.ts", title: "truncated spec" }],
        },
      ],
      errors: [],
    },
  ];
  for (const bad of cases) {
    const paths = scratch(t);
    writeFileSync(paths.reportPath, JSON.stringify(bad));
    assert.equal(runGate(paths), 2);
    const ledger = JSON.parse(readFileSync(paths.ledgerJsonPath, "utf8"));
    assert.equal(ledger.verdict, "fail");
    assert.ok(code(ledger, "report_invalid_shape"));
    assert.doesNotMatch(paths.output(), /\n\s+at /);
  }
});

test("dangling symlink output alias is refused before any write", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  symlinkSync(paths.ledgerMdPath, paths.ledgerJsonPath);
  assert.equal(runGate(paths), 2);
  assert.equal(
    paths.output(),
    "output_unwritable: choose distinct local input, receipt and summary paths.\n",
  );
  assert.equal(existsSync(paths.ledgerMdPath), false);
  assert.ok(lstatSync(paths.ledgerJsonPath).isSymbolicLink());
});

test("long dangling symlink chains between outputs are refused before any write", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  let target = paths.ledgerMdPath;
  for (let index = 11; index >= 0; index--) {
    const link = join(paths.dir, `chain-${index}`);
    symlinkSync(target, link);
    target = link;
  }
  const jsonPath = join(paths.dir, "chain-0");
  assert.equal(runGate({ ...paths, ledgerJsonPath: jsonPath }), 2);
  assert.equal(
    paths.output(),
    "output_unwritable: choose distinct local input, receipt and summary paths.\n",
  );
  assert.equal(existsSync(paths.ledgerMdPath), false);
  assert.ok(lstatSync(jsonPath).isSymbolicLink());
});

test("symlinked parent directories aliasing the same output are refused", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  const realDir = join(paths.dir, "real");
  mkdirSync(realDir);
  const parentA = join(paths.dir, "parent-a");
  const parentB = join(paths.dir, "parent-b");
  symlinkSync(realDir, parentA);
  symlinkSync(realDir, parentB);
  const jsonPath = join(parentA, "receipt");
  const mdPath = join(parentB, "receipt");
  assert.equal(runGate({ ...paths, ledgerJsonPath: jsonPath, ledgerMdPath: mdPath }), 2);
  assert.equal(
    paths.output(),
    "output_unwritable: choose distinct local input, receipt and summary paths.\n",
  );
  assert.equal(existsSync(join(realDir, "receipt")), false);
});

test("step-summary parent symlink aliasing the JSON receipt is refused", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  const realDir = join(paths.dir, "real-summary");
  mkdirSync(realDir);
  const jsonPath = join(realDir, "ledger.json");
  const summaryParent = join(paths.dir, "summary-parent");
  symlinkSync(realDir, summaryParent);
  const summaryPath = join(summaryParent, "ledger.json");
  assert.equal(runGate({ ...paths, ledgerJsonPath: jsonPath, stepSummaryPath: summaryPath }), 2);
  assert.equal(
    paths.output(),
    "output_unwritable: choose distinct local input, receipt and summary paths.\n",
  );
  assert.equal(existsSync(jsonPath), false);
});

test("existing non-regular receipt output exits 2 without discarding the companion", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  assert.equal(runGate({ ...paths, ledgerJsonPath: "/dev/null" }), 2);
  assert.match(paths.output(), /output_unwritable/);
  assert.doesNotMatch(paths.output(), /verdict: pass/);
  const companion = readFileSync(paths.ledgerMdPath, "utf8");
  assert.match(companion, /output_unwritable/);
  assert.match(companion, /Verdict: \*\*fail\*\*/);
});

test("FIFO output exits 2 instead of hanging the gate", (t) => {
  const paths = scratch(t);
  writeFileSync(paths.reportPath, JSON.stringify(report()));
  const fifoPath = join(paths.dir, "fifo.json");
  const mkfifo = spawnSync("mkfifo", [fifoPath], { timeout: 5000 });
  assert.equal(mkfifo.status, 0, "mkfifo must succeed on the test runner");
  const child = spawnSync(
    process.execPath,
    [
      new URL("../../ci/check-staging-journeys.mjs", import.meta.url).pathname,
      "--report",
      paths.reportPath,
      "--out-json",
      fifoPath,
      "--out-md",
      paths.ledgerMdPath,
    ],
    { cwd: paths.dir, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH } },
  );
  assert.equal(child.signal, null, "CLI must exit normally, not from a timeout signal");
  assert.equal(child.status, 2);
  assert.match(child.stderr, /output_unwritable/);
  const companion = readFileSync(paths.ledgerMdPath, "utf8");
  assert.match(companion, /output_unwritable/);
  assert.match(companion, /Verdict: \*\*fail\*\*/);
});

test("journey IDs distinguish suite ancestry and survive suite reorder", () => {
  const makeSpec = () => ({
    file: "e2e/staging/auth.spec.ts",
    title: "same journey",
    tests: [{ projectName: "chromium", status: "expected", results: [], annotations: [] }],
  });
  const summary = summarizeJourneys({
    suites: [
      { title: "suite A", specs: [makeSpec()] },
      { title: "suite B", specs: [makeSpec()] },
    ],
    errors: [],
  });
  assert.equal(summary.journeys.length, 2);
  assert.notEqual(summary.journeys[0].id, summary.journeys[1].id);
  const reordered = summarizeJourneys({
    suites: [
      { title: "suite B", specs: [makeSpec()] },
      { title: "suite A", specs: [makeSpec()] },
    ],
    errors: [],
  });
  assert.deepEqual(
    new Set(reordered.journeys.map((row) => row.id)),
    new Set(summary.journeys.map((row) => row.id)),
  );
});
