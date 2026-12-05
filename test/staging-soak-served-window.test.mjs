import assert from "node:assert/strict";
import { test } from "vitest";
import { evaluateSoakErrorRate } from "../ci/production-deploy-gate.mjs";
import { first, restored, rollback } from "./fixtures/staging-soak-http.mjs";
import {
  afterFloor,
  analyticsRow,
  capture,
  e2e,
  floorAt,
  graph,
  rollbackMs,
  servingReads,
  sha,
  workerVersion,
} from "./fixtures/staging-soak-window.mjs";
import fixture from "./fixtures/staging-soak-receipt.json" with { type: "json" };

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

test("a later withdrawal of the candidate does not qualify it", async () => {
  const older = "2026-01-01T09:00:00.000Z";
  const [oldId, newId] = [rollback.versions[0].version_id, "44444444-4444-4444-4444-444444444440"];
  const at = (id, created_on, version) => ({
    ...rollback,
    id,
    created_on,
    versions: [{ version_id: version, percentage: 100 }],
  });
  const withdrawn = { message: "Staging rolled the candidate back instead of deploying forward" };
  const refused = async (deployments, uploads) => {
    const run = capture({ deployments, nowMs: afterFloor, uploads });
    await assert.rejects(run.result, withdrawn);
    assert.deepEqual(run.queries, []);
  };
  // An older Worker that staging never restored, or withdrew again after a drill.
  await refused([rollback, first], { [oldId]: older });
  await refused(
    [
      at("88888888-8888-8888-8888-888888888888", "2026-01-01T10:50:00.123456Z", oldId),
      restored,
      rollback,
      first,
    ],
    { [oldId]: older },
  );
  // A forward deploy followed by a rollback to before the candidate.
  const forward = at("66666666-6666-6666-6666-666666666666", "2026-01-01T10:41:00.123456Z", newId);
  const back = at("77777777-7777-7777-7777-777777777777", "2026-01-01T10:50:00.123456Z", oldId);
  await refused([back, forward, first], { [newId]: "2026-01-01T10:40:00.000Z", [oldId]: older });
  // A drill that restores the candidate still qualifies it.
  const drill = capture({
    deployments: [restored, rollback, first],
    nowMs: afterFloor,
    uploads: { [oldId]: older },
  });
  assert.equal((await drill.result).replacementId, rollback.id);
});

test("a replacement that cannot be proven a forward deploy is refused", async () => {
  const split = {
    ...rollback,
    versions: [{ version_id: workerVersion, percentage: 50 }, ...rollback.versions],
  };
  const sameUpload = { [rollback.versions[0].version_id]: "2026-01-01T10:00:00.000Z" };
  for (const [deployments, uploads, message] of [
    [[split, first], undefined, "Staging rolled the candidate back instead of deploying forward"],
    [
      [rollback, first],
      sameUpload,
      "Staging rolled the candidate back instead of deploying forward",
    ],
    [[rollback, first], {}, "Cannot read staging provider evidence"],
  ]) {
    await assert.rejects(capture({ deployments, nowMs: afterFloor, uploads }).result, { message });
  }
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
