import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  analyzeRedundancy,
  applySpecimenInDir,
  classifySensitivity,
  generateAstMutantsForFile,
  listRepoFiles,
  runnerForTestFile,
  verifyResults,
} from "./test-judge.mjs";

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
  assert.equal(runnerForTestFile("ci/audit-lifecycle.test.mjs"), "vitest");
  assert.equal(runnerForTestFile("ci/test-judge.test.mjs"), "node-test");
  assert.equal(runnerForTestFile("tier0/authz-matrix.test.ts"), "tier0");
  assert.equal(runnerForTestFile("e2e/kit-parity/parity.spec.ts"), "playwright");
  assert.equal(runnerForTestFile("e2e/safety.test.mjs"), "node-test");
  assert.equal(runnerForTestFile(".github/scripts/pr-limits.test.cjs"), "node-test");
});

test("classifySensitivity distinguishes privacy, sign-in, price and deletion", () => {
  for (const path of [
    "src/privacy-content.ts",
    "src/jobs/retention.ts",
    "src/auth/login.ts",
    "src/sessions.ts",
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

test("verifyResults catches dropped standard and sensitive dual-catch regressions", () => {
  const base = {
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

  const singleSensitive = {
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
  const dir = mkdtempSync(join(tmpdir(), "two-judge-files-"));
  mkdirSync(join(dir, "test"), { recursive: true });
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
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

test("generateAstMutantsForFile extracts Svelte script blocks with closing-tag whitespace, ordinary tags, and multiple blocks", () => {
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
