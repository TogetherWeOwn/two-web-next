import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("promotion runbook distinguishes target identity from healthy content", async () => {
  const runbook = await readFile(new URL("../docs/runbook.md", import.meta.url), "utf8");
  const marker = "Post-promotion smoke proves ordinary traffic identity";
  const start = runbook.indexOf(marker);
  assert.notEqual(start, -1, "post-promotion runbook section not found");
  const section = runbook.slice(start, start + 4000);
  assert.match(section, /--expected-version-id/, section);
  assert.match(section, /promoted/i, section);
  assert.match(section, /ordinary traffic/i, section);
  assert.match(section, /version-override/i, section);
  assert.match(section, /absent or malformed|missing or malformed/i, section);
  assert.match(section, /restoration target|PREV_VERSION/i, section);
  assert.match(section, /healthy/i, section);
  // The restore after a failed verification is the auto-rollback job,
  // through the rollback workflow, never an inline rollback in this step.
  assert.match(section, /auto-rollback/, section);
  assert.match(section, /rollback-production|this workflow/, section);
});
