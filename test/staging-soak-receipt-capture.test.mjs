import assert from "node:assert/strict";
import { test } from "vitest";
import { requireUploadInDeploy, soakEvidence } from "../ci/staging-soak-receipt-capture.mjs";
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

test("the retained upload must fall inside the named deploy run", () => {
  const deploy = { run_started_at: "2026-01-01T09:55:00Z", updated_at: "2026-01-01T10:05:00Z" };
  assert.doesNotThrow(() => requireUploadInDeploy(deploy, evidence.e2e.before));
  const earlier = { run_started_at: "2026-01-01T09:00:00Z", updated_at: "2026-01-01T09:30:00Z" };
  assert.throws(() => requireUploadInDeploy(earlier, evidence.e2e.before), /not uploaded/);
});
