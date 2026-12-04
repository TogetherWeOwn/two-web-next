import assert from "node:assert/strict";
import test from "node:test";
import { cleanArtifacts } from "./expire-ci-artifacts.mjs";

const repository = { id: 100, full_name: "TogetherWeOwn/two-web-next" };
const sha = "a".repeat(40);
const now = Date.parse("2026-12-04T20:00:00Z");
const passing = {
  id: 10,
  path: ".github/workflows/ci.yml",
  run_attempt: 2,
  run_started_at: "2026-12-03T18:00:00Z",
  status: "completed",
  conclusion: "success",
  event: "merge_group",
  head_branch: "gh-readonly-queue/main/example",
  head_sha: sha,
  repository,
  head_repository: repository,
};

function artifact(id, name, created_at = "2026-12-03T19:00:00Z") {
  return {
    id,
    name,
    created_at,
    expired: false,
    workflow_run: { id: passing.id, head_sha: sha, repository_id: 100, head_repository_id: 100 },
  };
}

async function exercise({
  run = passing,
  attempt = passing,
  artifacts = [],
  apply = true,
  eventName = "workflow_run",
} = {}) {
  const calls = [];
  const logs = [];
  await cleanArtifacts({
    eventName,
    event: { action: "completed", workflow_run: run },
    now,
    apply,
    log: (message) => logs.push(message),
    async request(method, path) {
      calls.push([method, path]);
      if (path === "/runs/10/attempts/2") return attempt;
      if (path.startsWith("/runs/10/artifacts?")) return { artifacts };
      if (path.startsWith("/workflows/ci.yml/runs?")) return { workflow_runs: [run] };
      assert.equal(method, "DELETE");
    },
  });
  return { calls, logs, deletes: calls.filter(([method]) => method === "DELETE") };
}

test("failed, cancelled, and review CI runs never reach the artifact API", async () => {
  for (const change of [
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { status: "in_progress" },
    { event: "pull_request" },
    { event: "workflow_dispatch" },
    { path: ".github/workflows/deploy-production.yml" },
    { head_repository: { id: 101, full_name: "fork/two-web-next" } },
  ]) {
    const { calls } = await exercise({ run: { ...passing, ...change } });
    assert.deepEqual(calls, [], JSON.stringify(change));
  }
});

test("the exact attempt must independently be successful before listing artifacts", async () => {
  for (const change of [{ conclusion: "failure" }, { run_attempt: 1 }, { id: 11 }]) {
    const { calls } = await exercise({ attempt: { ...passing, ...change } });
    assert.deepEqual(calls, [["GET", "/runs/10/attempts/2"]]);
  }
});

test("only the four exact attempt-scoped names are deleted, after a full day", async () => {
  const { deletes } = await exercise({
    artifacts: [
      artifact(1, `kit-lifeline-${sha}-2`),
      artifact(2, `coverage-${sha}-2`),
      artifact(3, "kit-profile-write-2"),
      artifact(4, "worker-startup-local-clean-2"),
      artifact(5, `kit-lifeline-${sha}-1`),
      artifact(6, "kit-profile-write"),
      artifact(7, "worker-startup-local"),
      artifact(8, "coverage-vitest-2"),
      artifact(9, "production-promotion-2"),
      artifact(10, "kit-profile-write-2", "2026-12-03T20:00:01Z"),
      artifact(11, "kit-profile-write-2", "2026-12-03T17:59:59Z"),
      { ...artifact(12, "kit-profile-write-2"), workflow_run: { id: 11, head_sha: sha } },
    ],
  });
  assert.deepEqual(
    deletes,
    [1, 2, 3, 4].map((id) => ["DELETE", `/artifacts/${id}`]),
  );
});

test("the scheduled sweep rechecks attempts, and dry run only reports due artifacts", async () => {
  const { calls, deletes, logs } = await exercise({
    eventName: "schedule",
    artifacts: [artifact(1, "kit-profile-write-2")],
    apply: false,
  });
  const [method, path] = calls[0];
  assert.equal(method, "GET");
  const url = new URL(path, "https://example.com");
  assert.equal(url.pathname, "/workflows/ci.yml/runs");
  assert.equal(url.searchParams.get("status"), "success");
  assert.deepEqual(calls[1], ["GET", "/runs/10/attempts/2"]);
  assert.deepEqual(deletes, []);
  assert.deepEqual(logs, ["Dry run: would expire kit-profile-write-2 (1, CI run 10 attempt 2)"]);
});
