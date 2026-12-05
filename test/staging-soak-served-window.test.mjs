import assert from "node:assert/strict";
import { test } from "vitest";
import { STAGING_ORIGIN } from "../ci/operator-constants.mjs";
import { evaluateSoakErrorRate } from "../ci/production-deploy-gate.mjs";
import { captureAllocationSoak } from "../ci/staging-soak-receipt.mjs";
import {
  first,
  preRollback,
  restored,
  rollback,
  trustedReads,
} from "./fixtures/staging-soak-http.mjs";
import fixture from "./fixtures/staging-soak-receipt.json" with { type: "json" };

// Served from 10:01:00.123456; E2E 10:02-10:09, so the floor is 10:39:00. `rollback` replaces it at 10:41:00.123456.
const { sha, workerVersion, deployedAt, floorAt } = fixture.receipt;
const e2e = {
  runId: preRollback.id,
  startedAt: preRollback.run_started_at,
  completedAt: preRollback.updated_at,
};
const graphUrl = "https://api.cloudflare.com/client/v4/graphql";
const versionPath = `/workers/scripts/two-web-next/versions/${workerVersion}`;
const afterFloor = Date.parse("2026-01-01T11:00:00Z");
const rollbackMs = "2026-01-01T10:41:00.123Z";
const analyticsRow = (requests = 250, errors = 2) => ({
  dimensions: { scriptVersion: workerVersion },
  sum: { requests, errors },
});
const graph = (...rows) => ({
  errors: null,
  data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } },
});

function capture({
  deployments,
  nowMs = Date.parse(floorAt),
  analytics = graph(analyticsRow()),
  analyticsStatus = 200,
  versionTag = sha,
  replacementUpload = "2026-01-01T10:40:00.000Z",
}) {
  const urls = [];
  const queries = [];
  const inner = trustedReads(
    {
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url === graphUrl) {
          queries.push(JSON.parse(init.body).variables);
          return Response.json(analytics, { status: analyticsStatus });
        }
        if (url === `${STAGING_ORIGIN}/version`) return Response.json({ sha, deployedAt });
        assert.equal(url, `${STAGING_ORIGIN}/up`);
        return Response.json(
          { revision: { commit: sha, version_id: workerVersion } },
          { headers: { "x-two-origin": "two-web-next", "cache-control": "no-store" } },
        );
      },
    },
    {
      deployments: () => deployments,
      run: preRollback,
      uploads: { [rollback.versions[0].version_id]: replacementUpload },
    },
  );
  const result = captureAllocationSoak(
    { sha, e2e },
    {
      accountId: "c".repeat(32),
      token: "synthetic-analytics-token",
      now: () => nowMs,
      fetchImpl: async (input, init) => {
        const url = new URL(input);
        urls.push(url.origin === STAGING_ORIGIN ? url.href : url.pathname);
        if (url.pathname.endsWith(versionPath) && versionTag !== sha) {
          return Response.json({
            success: true,
            result: {
              id: workerVersion,
              annotations: { "workers/tag": versionTag },
              metadata: { created_on: deployedAt },
            },
          });
        }
        return inner(input, init);
      },
    },
  );
  return { result, urls, queries };
}
const servingReads = (urls) => urls.filter((url) => url.startsWith(STAGING_ORIGIN));

test("a candidate that still serves staging passes from its served window", async () => {
  const run = capture({ deployments: [first] });
  const receipt = await run.result;
  assert.equal(receipt.schema, "staging-soak/3");
  assert.equal(receipt.allocationId, first.id);
  assert.equal(receipt.workerVersion, workerVersion);
  assert.equal(receipt.replacedAt, null);
  assert.equal(receipt.replacementId, null);
  assert.deepEqual(receipt.sample, fixture.receipt.sample);
  assert.equal(servingReads(run.urls).length, 4);
  assert.deepEqual(run.queries, [
    {
      accountTag: "c".repeat(32),
      scriptName: "two-web-next",
      versionId: workerVersion,
      since: e2e.startedAt,
      until: floorAt,
    },
  ]);
});

test("a candidate replaced after its soak floor passes from provider history", async () => {
  for (const deployments of [
    [rollback, first],
    [restored, rollback, first],
  ]) {
    const run = capture({ deployments, nowMs: afterFloor });
    const receipt = await run.result;
    assert.equal(receipt.schema, "staging-soak/3");
    assert.equal(receipt.allocationId, first.id);
    assert.equal(receipt.workerVersion, workerVersion);
    assert.equal(receipt.replacedAt, "2026-01-01T10:41:00.123456000Z");
    assert.equal(receipt.replacementId, rollback.id);
    assert.deepEqual(receipt.sample, {
      observedAt: rollbackMs,
      workerVersion,
      requests: 250,
      errors: 2,
    });
    // Staging serves another Worker now, so it is never asked who serves it.
    assert.deepEqual(servingReads(run.urls), []);
    assert.equal(run.queries.length, 1);
    assert.equal(run.queries[0].since, e2e.startedAt);
    assert.equal(run.queries[0].until, rollbackMs);
  }
});

test("the soak floor is inclusive and a replacement a millisecond earlier is refused", async () => {
  const at = (created_on) => [{ ...rollback, created_on }, first];
  assert.equal(
    (await capture({ deployments: at(floorAt), nowMs: afterFloor }).result).replacedAt.slice(0, 19),
    floorAt.slice(0, 19),
  );
  const early = capture({ deployments: at("2026-01-01T10:38:59.999Z"), nowMs: afterFloor });
  await assert.rejects(early.result, {
    message: "Staging replaced the candidate before its soak floor",
  });
  assert.deepEqual(early.queries, []);
});

test("a candidate replaced before its soak floor is refused without sampling", async () => {
  const replaced = { ...rollback, created_on: "2026-01-01T10:30:00.123456Z" };
  for (const deployments of [
    [replaced, first],
    [restored, replaced, first],
  ]) {
    const run = capture({ deployments, nowMs: afterFloor });
    await assert.rejects(run.result, {
      message: "Staging replaced the candidate before its soak floor",
    });
    assert.deepEqual(run.queries, []);
  }
});

test("an unknown, untagged or unprovable candidate version is refused", async () => {
  const refused = async (message, options) => {
    const run = capture({ nowMs: afterFloor, ...options });
    await assert.rejects(run.result, { message });
    assert.deepEqual(run.queries, [], message);
    assert.deepEqual(servingReads(run.urls), [], message);
  };
  const mismatch = "Staging provider version does not match the allocation and candidate";
  await refused(mismatch, { deployments: [rollback, first], versionTag: "b".repeat(40) });
  await refused(mismatch, { deployments: [rollback, first], versionTag: null });
  const late = { ...first, created_on: "2026-01-01T10:02:30.123456Z" };
  await refused("Staging deployment history has no allocation before the E2E", {
    deployments: [rollback, late],
  });
  const split = {
    ...first,
    versions: [
      { version_id: workerVersion, percentage: 50 },
      { version_id: "22222222-2222-2222-2222-222222222222", percentage: 50 },
    ],
  };
  await refused("refusing: latest deployment is not a single-version 100% deployment", {
    deployments: [rollback, split],
  });
});

test("a window without usable version-tagged signals is refused", async () => {
  const signals = "Missing or invalid version-tagged staging counts";
  for (const deployments of [[first], [rollback, first]]) {
    const nowMs = deployments.length === 1 ? Date.parse(floorAt) : afterFloor;
    await assert.rejects(capture({ deployments, nowMs, analytics: graph() }).result, {
      message: signals,
    });
    await assert.rejects(capture({ deployments, nowMs, analyticsStatus: 502 }).result, {
      message: "Version-tagged staging analytics could not be verified",
    });
  }
});

test("a rollback that staging never restored does not qualify the candidate", async () => {
  const replacementUpload = "2026-01-01T09:00:00.000Z";
  const run = capture({ deployments: [rollback, first], nowMs: afterFloor, replacementUpload });
  await assert.rejects(run.result, {
    message: "Staging rolled the candidate back instead of deploying forward",
  });
  assert.deepEqual(run.queries, []);
  const drill = capture({
    deployments: [restored, rollback, first],
    nowMs: afterFloor,
    replacementUpload,
  });
  assert.equal((await drill.result).replacementId, rollback.id);
});

test("an unhealthy replaced window is judged by the regression error-rate rule", async () => {
  const analytics = graph(analyticsRow(100, 3));
  const { sample } = await capture({ deployments: [rollback, first], nowMs: afterFloor, analytics })
    .result;
  const verdict = (errors) =>
    evaluateSoakErrorRate({
      staging: { ...sample, errors },
      production: { requests: 10_000, errors: 100 },
    }).verdict;
  assert.deepEqual([verdict(3), verdict(0)], ["fail", "pass"]);
});
