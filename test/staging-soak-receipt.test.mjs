import assert from "node:assert/strict";
import { test } from "vitest";
import { STAGING_ORIGIN } from "../ci/operator-constants.mjs";
import { verifyAllocationSoak } from "../ci/production-deploy-gate.mjs";
import {
  assertSoakCli,
  failedManual,
  first,
  fresh,
  preRollback,
  restored,
  rollback,
  soakEnv,
  trustedReads,
} from "./fixtures/staging-soak-http.mjs";
import {
  captureAllocationSoak,
  captureStagingSoakReceipt,
  validateStagingSoakReceipt,
} from "../ci/staging-soak-receipt.mjs";
import fixture from "./fixtures/staging-soak-receipt.json" with { type: "json" };

const { evidence, receipt: expected } = fixture;
const { sha, workerVersion, e2eCompletedAt: completedAt, floorAt } = expected;
const identity = evidence.e2e.before;
const otherSha = "b".repeat(40);
const otherVersion = "22222222-2222-2222-2222-222222222222";
const revision = { commit: sha, version_id: workerVersion };
const byFloor = Date.parse(floorAt);
test("the staging soak CLI writes allocation evidence and outputs", () => assertSoakCli());
test("the staging soak CLI emits no evidence when the final allocation read is unavailable", () => {
  assertSoakCli({ finalReadUnavailable: true });
});
const graphUrl = "https://api.cloudflare.com/client/v4/graphql";
const tag = (version = workerVersion, requests = 250, errors = 2) => ({
  dimensions: { scriptVersion: version },
  sum: { requests, errors },
});
const graph = (...rows) => ({
  errors: null,
  data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } },
});

function mockReads({
  versions = [identity, identity],
  revisions = [revision, revision],
  analytics = graph(tag()),
  headers = { "x-two-origin": "two-web-next", "cache-control": "no-store" },
  upStatus = 200,
  nowMs = byFloor,
} = {}) {
  const calls = [];
  const queries = [];
  const options = {
    accountId: "c".repeat(32),
    token: "synthetic-analytics-token",
    now: () => nowMs,
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url === `${STAGING_ORIGIN}/version`) return Response.json(versions.shift());
      if (url === `${STAGING_ORIGIN}/up`) {
        assert.deepEqual(init.headers, { "cache-control": "no-cache" });
        return Response.json({ revision: revisions.shift() }, { status: upStatus, headers });
      }
      assert.equal(url, graphUrl);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      queries.push(JSON.parse(init.body));
      return Response.json(analytics);
    },
  };
  return { calls, queries, options };
}

test("captures bounded post-floor counts for the same version on ordinary staging routing", async () => {
  const { calls, queries, options } = mockReads();
  const receipt = await captureStagingSoakReceipt(evidence, options);
  const stagingReads = [`${STAGING_ORIGIN}/version`, `${STAGING_ORIGIN}/up`];
  assert.deepEqual(calls, [...stagingReads, graphUrl, ...stagingReads]);
  assert.match(queries[0].query, /scriptVersion: \$versionId/);
  assert.deepEqual(queries[0].variables, {
    accountTag: options.accountId,
    scriptName: "two-web-next",
    versionId: workerVersion,
    since: completedAt,
    until: floorAt,
  });
  assert.deepEqual(receipt, expected);
  assert.deepEqual(validateStagingSoakReceipt(evidence, expected, { nowMs: byFloor }), expected);
});

test("a late sample still queries the interval from E2E completion", async () => {
  const observedAt = "2026-01-01T11:00:00.000Z";
  const { queries, options } = mockReads({ nowMs: Date.parse(observedAt) });
  await captureStagingSoakReceipt(evidence, options);
  assert.equal(queries[0].variables.since, completedAt);
  assert.equal(queries[0].variables.until, observedAt);
});

test("refuses early and mismatched deploy or E2E evidence before any reads", async () => {
  const { calls, options } = mockReads();
  await assert.rejects(
    captureStagingSoakReceipt(evidence, { ...options, now: () => byFloor - 1 }),
    /floor has not elapsed/,
  );
  for (const invalid of [
    { attempt: 2 },
    { conclusion: "skipped" },
    { before: undefined },
    { after: undefined },
    { after: { ...identity, sha: otherSha } },
    { after: { ...identity, deployedAt: completedAt } },
  ]) {
    await assert.rejects(
      captureStagingSoakReceipt({ ...evidence, e2e: { ...evidence.e2e, ...invalid } }, options),
    );
  }
  const invalidDate = { ...evidence.e2e, completedAt: "2026-02-30T10:09:00Z" };
  await assert.rejects(
    captureStagingSoakReceipt({ ...evidence, e2e: invalidDate }, options),
    /Invalid staging soak timestamp/,
  );
  assert.deepEqual(calls, []);
});

test("refuses a replacement or unready Worker and missing or untagged analytics", async () => {
  for (const input of [
    { revisions: [{ ...revision, commit: otherSha }] },
    { revisions: [revision, { ...revision, version_id: otherVersion }] },
    { versions: [identity, { ...identity, deployedAt: completedAt }] },
    { upStatus: 503 },
    { headers: { "cache-control": "no-store" } },
    { headers: { "x-two-origin": "two-web-next", "cache-control": "public" } },
    { analytics: graph(tag(otherVersion)) },
    { analytics: graph({ sum: tag().sum }) },
    { analytics: { ...graph(tag()), errors: [{ message: "synthetic-response-body" }] } },
    { analytics: { ...graph(tag()), errors: "synthetic-response-body" } },
    { analytics: graph(tag(workerVersion, 1, 2)) },
    { analytics: graph() },
    { analytics: graph(tag(workerVersion, 0, 0)) },
  ]) {
    await assert.rejects(captureStagingSoakReceipt(evidence, mockReads(input).options), (error) => {
      assert.doesNotMatch(error.message, /synthetic-/);
      return true;
    });
  }
});

test("validates stored receipts against independent pins and rejects partial or altered evidence", async () => {
  const receipt = await captureStagingSoakReceipt(evidence, mockReads().options);
  for (const altered of [
    { sha: otherSha },
    { workerVersion: otherVersion },
    { deployRunId: 102 },
    { e2eRunId: 102 },
    { floorAt: completedAt },
    { sample: undefined },
    { sample: { ...receipt.sample, observedAt: completedAt } },
    { sample: { ...receipt.sample, observedAt: "2026-01-01T10:39:00.001Z" } },
    { sample: { ...receipt.sample, workerVersion: otherVersion } },
    { sample: { ...receipt.sample, debug: "synthetic-response-body" } },
  ]) {
    assert.throws(() =>
      validateStagingSoakReceipt(evidence, { ...receipt, ...altered }, { nowMs: byFloor }),
    );
  }
});

test("records explicit supersession before or after the floor and preserves earlier receipts", async () => {
  const historical = await captureStagingSoakReceipt(evidence, mockReads().options);
  const saved = JSON.stringify(historical);
  for (const observedAt of [completedAt, "2026-01-01T10:42:00.000Z"]) {
    const replacement = { sha, workerVersion: otherVersion, observedAt };
    const known = { ...evidence, replacement };
    const { calls, options } = mockReads({ nowMs: Date.parse(observedAt) });
    const receipt = await captureStagingSoakReceipt(known, options);
    assert.deepEqual(calls, []);
    assert.equal(receipt.status, "superseded");
    assert.deepEqual(receipt.replacement, replacement);
    assert.equal(receipt.sample, undefined);
    assert.deepEqual(validateStagingSoakReceipt(known, receipt), receipt);
    assert.throws(() => validateStagingSoakReceipt(known, historical), /receipt mismatch/);
  }
  const sameVersion = { sha, workerVersion, observedAt: floorAt };
  await assert.rejects(
    captureStagingSoakReceipt({ ...evidence, replacement: sameVersion }, mockReads().options),
    /Invalid staging supersession/,
  );
  assert.equal(JSON.stringify(historical), saved);
});

test("requires a different Worker's supersession observation to follow the selected deployment", async () => {
  const deployedAtMs = Date.parse(evidence.deployment.deployedAt);
  const { sample: _sample, ...base } = expected;
  const { calls, options } = mockReads();
  const validationClock = { nowMs: byFloor };
  const invalidSupersession = /Invalid staging supersession evidence/;
  const observation = (offset) => ({
    sha: otherSha,
    workerVersion: otherVersion,
    observedAt: new Date(deployedAtMs + offset).toISOString(),
  });

  for (const offset of [-1, 0]) {
    const replacement = observation(offset);
    const observed = { ...evidence, replacement };
    const superseded = { ...base, status: "superseded", replacement };

    await assert.rejects(captureStagingSoakReceipt(observed, options), invalidSupersession);
    assert.throws(
      () => validateStagingSoakReceipt(observed, superseded, validationClock),
      invalidSupersession,
    );
    assert.throws(
      () => validateStagingSoakReceipt(observed, expected, validationClock),
      invalidSupersession,
    );
  }

  const replacement = observation(1);
  const observed = { ...evidence, replacement };
  const superseded = { ...base, status: "superseded", replacement };
  assert.deepEqual(await captureStagingSoakReceipt(observed, options), superseded);
  assert.deepEqual(validateStagingSoakReceipt(observed, superseded, validationClock), superseded);
  assert.throws(
    () => validateStagingSoakReceipt(observed, expected, validationClock),
    /receipt mismatch/,
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(validateStagingSoakReceipt(evidence, expected, validationClock), expected);
});

test("allocation soak refuses a new allocation for the same Worker and candidate", async () => {
  const soakEvidence = {
    sha,
    e2e: { ...evidence.e2e, startedAt: preRollback.run_started_at },
  };
  const sample = (deploymentReads) => {
    const { queries, options } = mockReads();
    return {
      queries,
      result: captureAllocationSoak(soakEvidence, {
        ...options,
        fetchImpl: trustedReads(options, {
          deployments: () => deploymentReads.shift(),
          run: preRollback,
        }),
      }),
    };
  };

  const stableReads = [[first], [first]];
  const receipt = await sample(stableReads).result;
  assert.deepEqual(stableReads, []);
  assert.equal(receipt.schema, "staging-soak/3");
  assert.equal(receipt.allocationId, first.id);
  assert.deepEqual(receipt.sample, expected.sample);

  const replacement = { ...restored, created_on: floorAt };
  const changedReads = [[first], [replacement, first]];
  const during = sample(changedReads);
  await assert.rejects(during.result, { message: "Staging allocation changed during sampling" });
  assert.equal(during.queries.length, 1);
  assert.deepEqual(changedReads, []);
});

test("a restored Worker is judged on the window its E2E ran in, or needs fresh E2E", async () => {
  let deployments = () => [first];
  const sample = ({
    run = preRollback,
    nowMs = byFloor,
    analytics,
    skipped,
    manual = false,
  } = {}) => {
    const { queries, options } = mockReads({ nowMs, analytics });
    const env = {
      ...soakEnv(options),
      ...(manual && { GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_SHA: sha }),
    };
    return {
      queries,
      result: verifyAllocationSoak(env, {
        now: options.now,
        fetchImpl: trustedReads(options, {
          deployments,
          run,
          skipped,
          uploads: { [rollback.versions[0].version_id]: "2026-01-01T09:00:00.000Z" },
        }),
      }),
    };
  };
  const historical = await sample().result;
  assert.equal(historical.allocationId, first.id);
  assert.equal(historical.replacedAt, null);
  assert.deepEqual(historical.sample, expected.sample);
  const saved = JSON.stringify(historical);
  await assert.rejects(sample({ run: failedManual }).result, /failed or was re-run/);

  // Staging rolled back at 10:41 and restored the candidate at 10:43. The first
  // allocation covered the E2E and its soak floor (10:39), so it still qualifies
  // from provider history without asking staging who serves now.
  deployments = () => [rollback, restored, first];
  const replaced = sample({ nowMs: Date.parse("2026-01-01T10:44:00Z") });
  const replacedReceipt = await replaced.result;
  assert.equal(replacedReceipt.allocationId, first.id);
  assert.equal(replacedReceipt.replacementId, rollback.id);
  assert.equal(replacedReceipt.replacedAt, "2026-01-01T10:41:00.123456000Z");
  assert.equal(replaced.queries[0].variables.until, "2026-01-01T10:41:00.123Z");
  assert.equal(JSON.stringify(historical), saved);
  assert.deepEqual(validateStagingSoakReceipt(evidence, expected, { nowMs: byFloor }), expected);

  // A fresh E2E on the restored allocation needs its own floor.
  const floor = Date.parse("2026-01-01T11:20:00Z");
  const manual = { run: fresh, manual: true };
  await assert.rejects(sample({ ...manual, nowMs: floor - 1 }).result, /has not soaked 30 minutes/);
  await assert.rejects(
    sample({ ...manual, nowMs: floor, skipped: true }).result,
    /Missing executed staging-journeys/,
  );
  // Without explicit selection the manual E2E is not evidence: the first E2E decides.
  assert.equal((await sample({ run: fresh, nowMs: floor }).result).allocationId, first.id);
  const ready = sample({ ...manual, nowMs: floor });
  const receipt = await ready.result;
  assert.equal(receipt.allocationId, restored.id);
  assert.equal(receipt.replacedAt, null);
  assert.equal(receipt.workerVersion, workerVersion);
  assert.equal(receipt.e2e.runId, fresh.id);
  assert.deepEqual([receipt.sample.requests, receipt.sample.errors], [250, 2]);
  assert.equal(ready.queries[0].variables.since, fresh.run_started_at);
});
