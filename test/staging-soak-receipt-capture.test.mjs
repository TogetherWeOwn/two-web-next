import assert from "node:assert/strict";
import { test } from "vitest";
import {
  requireUploadInStep,
  soakEvidence,
  versionInStep,
} from "../ci/staging-soak-receipt-capture.mjs";
import { validateStagingSoakReceipt } from "../ci/staging-soak-receipt.mjs";
import fixture from "./fixtures/staging-soak-receipt.json" with { type: "json" };

const { evidence, receipt } = fixture;
const runs = {
  sha: evidence.sha,
  deploy: { id: evidence.deployment.runId, run_attempt: evidence.deployment.attempt },
  e2e: {
    id: evidence.e2e.runId,
    run_attempt: 1,
    conclusion: "success",
    updated_at: evidence.e2e.completedAt,
  },
};
const pair = { before: evidence.e2e.before, after: evidence.e2e.after };

test("GitHub runs and the retained /version pair rebuild the archived evidence", () => {
  const rebuilt = soakEvidence(runs, pair, evidence.deployment.workerVersion);
  assert.deepEqual(rebuilt, evidence);
  assert.deepEqual(
    validateStagingSoakReceipt(rebuilt, receipt, { nowMs: Date.parse(receipt.sample.observedAt) }),
    receipt,
  );
});

test("a /version pair from another upload is refused", () => {
  const stale = { sha: evidence.sha, deployedAt: "2026-01-01T09:00:00.000Z" };
  const rebuilt = soakEvidence(runs, { ...pair, after: stale }, evidence.deployment.workerVersion);
  assert.throws(() => validateStagingSoakReceipt(rebuilt, receipt), /Staging deployment changed/);
});

test("the retained upload must fall inside the named deploy upload step", () => {
  const step = { started_at: "2026-01-01T09:59:50Z", completed_at: "2026-01-01T10:00:00Z" };
  assert.doesNotThrow(() => requireUploadInStep(step, evidence.e2e.before));
  const earlier = { started_at: "2026-01-01T09:00:00Z", completed_at: "2026-01-01T09:59:59Z" };
  assert.throws(() => requireUploadInStep(earlier, evidence.e2e.before), /not uploaded/);
});

test("the upload step's log names the Worker version it uploaded", () => {
  const step = { started_at: "2026-12-03T22:32:02Z", completed_at: "2026-12-03T22:32:15Z" };
  const line = (at, id) => `${at} Current Version ID: ${id}`;
  const tail = "00e48efd-278e-465d-a0b8-979013b7bd15";
  const web = "81a9932a-d3fd-4ddb-a1be-250c942146fe";
  const jobs = "58d00ee5-7c06-475d-bcf9-9c34e0d6f3b6";
  const log = [
    line("2026-12-03T22:31:59.3242806Z", tail),
    line("2026-12-03T22:32:15.7088921Z", web),
    line("2026-12-03T22:32:36.4778206Z", jobs),
  ].join("\n");
  assert.equal(versionInStep(log, step), web);
  assert.throws(() => versionInStep(line("2026-12-03T22:31:59.3242806Z", tail), step), /no single/);
  const twice = `${log}\n${line("2026-12-03T22:32:10.0000000Z", jobs)}`;
  assert.throws(() => versionInStep(twice, step), /no single/);
});
