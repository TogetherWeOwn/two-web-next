import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  auditRemovedAssertions,
  extractAssertionsFromSource,
} from "./audit-removed-assertions.mjs";

test("extractAssertionsFromSource captures expect chains, assert calls, and custom expect helpers with enclosing titles", () => {
  const sample = `
import { describe, expect, it } from "vitest";
describe("suite", () => {
  it("checks response and audit", () => {
    expect(res.status).toBe(200);
    expect(writeBack).not.toHaveBeenCalled();
    expectBusyEnvelope(ans);
    assert.equal(row.event_key, ek);
  });
});
`;
  const parsed = extractAssertionsFromSource("test/sample.test.ts", sample);
  assert.equal(parsed.testCount, 1);
  assert.equal(parsed.assertions.length, 4);
  assert.deepEqual(
    parsed.assertions.map((a) => [a.kind, a.testTitle]),
    [
      ["expect", "suite > checks response and audit"],
      ["expect", "suite > checks response and audit"],
      ["helper", "suite > checks response and audit"],
      ["assert", "suite > checks response and audit"],
    ],
  );
});

test("auditRemovedAssertions flags assertions whose checked tokens disappear from kept files", () => {
  const dir = mkdtempSync(join(tmpdir(), "two-audit-assertions-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.test",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.test",
        },
      });
    git("init");
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "test/old.test.ts"),
      `describe("old", () => {
  it("checks key and writeBack", () => {
    expect(row.event_key).toBe("EK1");
    expect(writeBack).toHaveBeenCalledTimes(0);
  });
});
`,
    );
    writeFileSync(
      join(dir, "test/kept.test.ts"),
      `describe("kept", () => {
  it("checks only writeBack", () => {
    expect(writeBack).toHaveBeenCalledTimes(0);
  });
});
`,
    );
    git("add", ".");
    git("commit", "-m", "base");
    rmSync(join(dir, "test/old.test.ts"));

    const report = auditRemovedAssertions({ root: dir, baseRef: "HEAD", pathPrefix: "test/" });
    assert.equal(report.deletedFileCount, 1);
    assert.equal(report.totalAssertions, 2);
    const [keyAssert, wbAssert] = report.files[0].assertions;
    assert.equal(keyAssert.needsCheck, true);
    assert.ok(keyAssert.missingTokens.includes("event_key"));
    assert.equal(wbAssert.needsCheck, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
