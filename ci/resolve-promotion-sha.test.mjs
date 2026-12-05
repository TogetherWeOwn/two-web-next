import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stagingQualityJob, stagingQualitySteps } from "./production-deploy-gate.mjs";
import { resolvePromotionSha } from "./resolve-promotion-sha.mjs";
import { resolveStagingCandidate } from "./staging-provenance.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const TIP = "f".repeat(40);

// Step fixtures for the staging-quality job, named from the deploy gate's own
// constants so a rename in the gate (or a stale literal in the resolver) breaks here.
const lhSteps = (conclusions) =>
  stagingQualitySteps.map((name, i) => ({ name, conclusion: conclusions[i] ?? "success" }));

// runs: newest first, as the API returns them; jobs: run id -> staging-journeys conclusion, or
// { journeys, quality, qualitySteps, qualityJobs } (quality defaults to success with
// web standards executed successfully; null leaves the job out, like runs before the gate existed).
// history: the full per-commit e2e-staging history (stagingRunsSinceCommit),
// served for the `created` query; it defaults to runs. committed: the commit's
// committer date, or null for a commit the API cannot date.
function stub(runs, jobs, { history = runs, committed = "2025-12-01T00:00:00Z" } = {}) {
  return async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (/\/commits\/[0-9a-f]{40}$/.test(pathname)) {
      return { ok: true, json: async () => ({ commit: { committer: { date: committed } } }) };
    }
    if (
      pathname.endsWith("/actions/workflows/e2e-staging.yml/runs") &&
      searchParams.has("created")
    ) {
      assert.equal(searchParams.get("branch"), "main");
      assert.equal(searchParams.get("created"), ">=2025-11-30T00:00:00.000Z");
      const page = Number(searchParams.get("page"));
      return {
        ok: true,
        json: async () => ({
          total_count: history.length,
          workflow_runs: history.slice((page - 1) * 100, page * 100),
        }),
      };
    }
    if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
      assert.equal(searchParams.get("branch"), "main");
      assert.equal(searchParams.get("event"), "workflow_run");
      assert.equal(
        searchParams.get("status"),
        null,
        "never hide failed runs behind a success filter",
      );
      const page = Number(searchParams.get("page"));
      const size = Number(searchParams.get("per_page"));
      return {
        ok: true,
        json: async () => ({ workflow_runs: runs.slice((page - 1) * size, page * size) }),
      };
    }
    const id = pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1];
    if (id) {
      const spec =
        typeof jobs[id] === "object" && jobs[id] !== null ? jobs[id] : { journeys: jobs[id] };
      const quality = "quality" in spec ? spec.quality : "success";
      const qualitySteps = "qualitySteps" in spec ? spec.qualitySteps : lhSteps([]);
      const qualityJobs = spec.qualityJobs ?? (quality ? 1 : 0);
      const list = [];
      if (spec.journeys) list.push({ name: "staging-journeys", conclusion: spec.journeys });
      for (let i = 0; i < qualityJobs; i++) {
        list.push({ name: stagingQualityJob, conclusion: quality, steps: qualitySteps });
      }
      return { ok: true, json: async () => ({ jobs: list }) };
    }
    assert.fail(`unexpected ${pathname}`);
  };
}
const OLD_AT = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const run = (id, deployed, conclusion = "success", status = "completed", updated_at = OLD_AT) => ({
  id,
  // API head_sha is main's tip for workflow_run runs; only the run-name names the deployed commit.
  head_sha: TIP,
  display_title: `e2e-staging deploy ${deployed}`,
  status,
  conclusion,
  run_attempt: 1,
  updated_at,
});
const resolve = (runs, jobs, nowMs, history) =>
  resolvePromotionSha({
    repository: "o/r",
    token: "t",
    fetchImpl: stub(runs, jobs, history),
    ...(nowMs ? { nowMs } : {}),
  });

test("promotes the deployed commit from the run-name, not the run's head_sha", async () => {
  assert.equal(await resolve([run(2, A)], { 2: "success" }), A);
});

test("skips a commit whose journeys were skipped and takes the newest verified one", async () => {
  assert.equal(await resolve([run(3, A), run(2, B)], { 3: "skipped", 2: "success" }), B);
});

test("a superseded run with all qualification jobs skipped cannot promote its SHA", async () => {
  const superseded = { journeys: "skipped", quality: "skipped", qualitySteps: [] };
  assert.equal(await resolve([run(3, A), run(2, A)], { 3: superseded, 2: "success" }), null);
  assert.equal(
    await resolve([run(3, A), run(2, B, "failure"), run(1, B)], { 3: superseded, 1: "success" }),
    null,
  );
});

test("a newer failed run of a commit is not outvoted by an older pass of the same commit", async () => {
  // Automatic promotion never rides an older green while staging is red: the
  // newer failure blocks every older candidate (manual dispatch with an
  // explicit sha still promotes B through the exact-SHA gate).
  assert.equal(
    await resolve([run(3, A, "failure"), run(2, A), run(1, B)], { 2: "success", 1: "success" }),
    null,
  );
});

test("a newer unfinished run blocks an older pass of the same commit", async () => {
  assert.equal(
    await resolve([run(3, A, null, "in_progress"), run(2, A), run(1, B)], {
      2: "success",
      1: "success",
    }),
    B,
  );
});

test("every unfinished state of the newest run blocks an older pass of its commit", async () => {
  for (const status of ["queued", "waiting", "requested", "pending", "in_progress"]) {
    assert.equal(
      await resolve([run(3, A, null, status), run(2, A), run(1, B)], {
        2: "success",
        1: "success",
      }),
      B,
      status,
    );
  }
});

test("an unfinished run is not promotable even while it carries a success conclusion", async () => {
  assert.equal(
    await resolve([run(3, A, "success", "in_progress"), run(2, A), run(1, B)], {
      3: "success",
      2: "success",
      1: "success",
    }),
    B,
  );
});

test("a commit whose only verification is unfinished is not promoted", async () => {
  assert.equal(await resolve([run(2, A, null, "queued")], {}), null);
});

test("an unfinished run on an earlier page still blocks an older pass on a later page", async () => {
  const filler = Array.from({ length: 19 }, (_, i) => ({
    ...run(100 + i, A),
    display_title: "e2e-staging",
  }));
  assert.equal(
    await resolve([...filler, run(3, A, null, "in_progress"), run(2, A), run(1, B)], {
      2: "success",
      1: "success",
    }),
    B,
  );
});

test("a newer completed pass is not blocked by an older unfinished run of its commit", async () => {
  assert.equal(await resolve([run(3, A), run(2, A, null, "in_progress")], { 3: "success" }), A);
});

test("runs without a deployed SHA in their name (pre run-name) are ignored", async () => {
  const old = { ...run(5, A), display_title: "e2e-staging" };
  assert.equal(await resolve([old], { 5: "success" }), null);
});

test("only an admitted deploy names a candidate for staging qualification", () => {
  const deploy = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const e2e = readFileSync(
    new URL("../.github/workflows/e2e-staging.yml", import.meta.url),
    "utf8",
  );
  assert.match(
    e2e,
    /^run-name: e2e-staging \$\{\{ github\.event\.workflow_run\.display_title \|\| github\.sha \}\}$/m,
  );

  const format = (pattern, value) => pattern.replace("{0}", value);
  const evaluate = (expression, github) =>
    new Function("github", "format", `return (${expression})`)(github, format);
  const [, foldedTitle, inlineTitle] = deploy.match(/^run-name: (?:>-\n((?:  .*\n)+)|(.+)$)/m);
  const deployTitle = (foldedTitle ?? inlineTitle).trim();
  const deployJob = deploy.match(/^    if: >-\n((?:      .*\n)+)/m)[1];
  const scopeJob = e2e.match(/^    if: >-\n((?:      .*\n)+)/m)[1];
  const lock = e2e.match(/^  group: \$\{\{ (.+) \}\}$/m)[1];
  const repository = "example/site";
  const head_repository = { full_name: repository };
  const ci = {
    event: "push",
    head_sha: A,
    conclusion: "success",
    head_branch: "main",
    head_repository,
  };
  const context = { repository, ref: "refs/heads/main" };

  const verifyHandoff = (trigger, expected) => {
    assert.equal(evaluate(deployJob, trigger), expected !== null);
    // A workflow whose deploy job was skipped can still complete successfully.
    const run = {
      path: ".github/workflows/deploy.yml",
      status: "completed",
      conclusion: "success",
      event: trigger.event_name,
      head_branch:
        trigger.event_name === "workflow_dispatch"
          ? trigger.ref.slice("refs/heads/".length)
          : "main",
      head_repository,
      head_sha: trigger.sha,
      display_title: deployTitle.replace(/\$\{\{([\s\S]+?)\}\}/g, (_, expression) =>
        evaluate(expression, trigger),
      ),
    };
    const event = { workflow_run: run };
    const qualification = { ...context, event_name: "workflow_run", event, run_id: 21 };
    const candidate = () =>
      resolveStagingCandidate({ ...context, eventName: "workflow_run", event, sha: TIP });
    assert.equal(evaluate(scopeJob, qualification), expected !== null);
    assert.equal(
      evaluate(lock, qualification),
      expected ? "deploy-staging" : "e2e-staging-rejected-21",
    );
    if (expected === null) {
      assert.equal(run.display_title, "staging deploy not admitted");
      assert.throws(candidate, /requires a successful same-repository main deploy title/);
    } else {
      assert.equal(run.display_title, `deploy ${expected}`);
      assert.equal(candidate(), expected);
    }
  };

  const fromCi = { ...context, event_name: "workflow_run", sha: B };
  verifyHandoff({ ...fromCi, event: { workflow_run: ci } }, A);
  for (const override of [
    { event: "schedule" },
    { conclusion: "failure" },
    { head_branch: "feature" },
    { head_repository: { full_name: "fork/site" } },
  ]) {
    verifyHandoff({ ...fromCi, event: { workflow_run: { ...ci, ...override } } }, null);
  }
  const manualDeploy = { ...context, event_name: "workflow_dispatch", event: {}, sha: B };
  verifyHandoff(manualDeploy, B);
  verifyHandoff({ ...manualDeploy, ref: "refs/heads/feature" }, null);

  const manual = { ...context, event_name: "workflow_dispatch", event: {}, run_id: 21 };
  assert.equal(evaluate(scopeJob, manual), true);
  assert.equal(evaluate(lock, manual), "deploy-staging");
  assert.equal(
    resolveStagingCandidate({ ...context, eventName: manual.event_name, sha: TIP }),
    TIP,
  );
});

test("deploy-production resolves through this script and gates the resolved DEPLOY_SHA", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/deploy-production.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /run: node ci\/resolve-promotion-sha\.mjs\n/);
  assert.ok(!workflow.includes("e2e-staging.yml/runs"), "no inline resolver left");
});

test("a deploy whose web quality gate failed is never promoted", async () => {
  assert.equal(
    await resolve([run(3, A), run(2, B)], {
      3: { journeys: "success", quality: "failure" },
      2: "success",
    }),
    B,
  );
});

test("a deploy without the web quality gate (older runs) is not promotable", async () => {
  assert.equal(await resolve([run(2, A)], { 2: { journeys: "success", quality: null } }), null);
});

// The resolver and deploy gate require successful web standards independently
// of the advisory Lighthouse step outcomes.
test("failed or skipped web standards falls through to an older eligible SHA", async () => {
  for (const conclusion of ["failure", "skipped"]) {
    assert.equal(
      await resolve([run(3, A), run(2, B)], {
        3: { journeys: "success", quality: "success", qualitySteps: lhSteps([conclusion]) },
        2: "success",
      }),
      B,
    );
  }
});

test("a green quality job with no standards evidence does not resolve", async () => {
  for (const qualitySteps of [[], undefined]) {
    assert.equal(
      await resolve([run(2, A)], {
        2: { journeys: "success", quality: "success", qualitySteps },
      }),
      null,
      `steps=${JSON.stringify(qualitySteps)}`,
    );
  }
});

test("Lighthouse budget failures do not block a standards-passing candidate", async () => {
  const qualitySteps = [
    ...lhSteps([]),
    { name: "Lighthouse performance budgets (mobile, ci/lighthouserc.cjs)", conclusion: "failure" },
    {
      name: "Lighthouse quality scores (desktop, categories vs ci/quality-budget.json)",
      conclusion: "failure",
    },
  ];
  assert.equal(await resolve([run(2, A)], { 2: { journeys: "success", qualitySteps } }), A);
  assert.equal(
    await resolve([run(2, A)], {
      2: {
        journeys: "success",
        qualitySteps: qualitySteps.map((step) => ({
          ...step,
          conclusion: step.name.startsWith("Lighthouse") ? "skipped" : step.conclusion,
        })),
      },
    }),
    A,
  );
});

test("ambiguous staging-quality evidence (two quality jobs) falls through to the older eligible SHA", async () => {
  assert.equal(
    await resolve([run(3, A), run(2, B)], {
      3: { journeys: "success", quality: "success", qualityJobs: 2 },
      2: "success",
    }),
    B,
  );
});

test("quality job/step names stay pinned to the deploy gate, and executed steps resolve while skipped steps do not", async () => {
  assert.equal(stagingQualityJob, "staging-quality / quality");
  assert.deepEqual(stagingQualitySteps, [
    "Web standards (security headers, HTML basics, internal links)",
  ]);
  // Positive control: exactly one quality job, web standards success
  // (unrelated extra steps do not matter) still resolves.
  assert.equal(
    await resolve([run(2, A)], {
      2: {
        journeys: "success",
        quality: "success",
        qualitySteps: [{ name: "Check out repository", conclusion: "success" }, ...lhSteps([])],
      },
    }),
    A,
  );
  // The same run with a skipped web standards step must not resolve.
  assert.equal(
    await resolve([run(2, A)], {
      2: {
        journeys: "success",
        quality: "success",
        qualitySteps: lhSteps(["skipped", "success"]),
      },
    }),
    null,
  );
});

// Evidence-failure refusal contract: HTTP, transport, and decoding failures must
// reject instead of silently falling back to an older SHA or null. Test-only pin
// of ci/resolve-promotion-sha.mjs:47-59; no promotion-policy change.
const EVIDENCE_HTTP_STATUSES = [401, 403, 429, 500];

function failingRunsFetch(status, requested) {
  return async (url) => {
    const { pathname } = new URL(url);
    requested.push(pathname);
    if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
      return { ok: false, status, json: async () => ({}) };
    }
    assert.fail(`no job lookup should occur after workflow-list HTTP ${status}`);
  };
}

function failingJobsFetch(runsList, status, requestedJobIds) {
  return async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
      const page = Number(searchParams.get("page"));
      const size = Number(searchParams.get("per_page"));
      return {
        ok: true,
        json: async () => ({ workflow_runs: runsList.slice((page - 1) * size, page * size) }),
      };
    }
    const id = pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1];
    if (id) {
      requestedJobIds.push(id);
      if (id === "3") return { ok: false, status, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          jobs: [
            { name: "staging-journeys", conclusion: "success" },
            { name: "staging-quality / quality", conclusion: "success" },
          ],
        }),
      };
    }
    assert.fail(`unexpected ${pathname}`);
  };
}

test("workflow-list HTTP failures refuse promotion selection without a job lookup", async () => {
  for (const status of EVIDENCE_HTTP_STATUSES) {
    const requested = [];
    await assert.rejects(
      resolvePromotionSha({
        repository: "o/r",
        token: "t",
        fetchImpl: failingRunsFetch(status, requested),
      }),
      new RegExp(`Promotion lookup failed \\(HTTP ${status}\\)`),
      `workflow-list HTTP ${status}`,
    );
    assert.deepEqual(
      requested,
      ["/repos/o/r/actions/workflows/e2e-staging.yml/runs"],
      `no job lookup after workflow-list HTTP ${status}`,
    );
  }
});

test("per-run job-list HTTP failures refuse promotion instead of falling back to the older SHA", async () => {
  for (const status of EVIDENCE_HTTP_STATUSES) {
    const runs = [run(3, A), run(2, B)];
    const requestedJobIds = [];
    await assert.rejects(
      resolvePromotionSha({
        repository: "o/r",
        token: "t",
        fetchImpl: failingJobsFetch(runs, status, requestedJobIds),
      }),
      new RegExp(`Promotion lookup failed \\(HTTP ${status}\\)`),
      `job-list HTTP ${status}`,
    );
    assert.deepEqual(
      requestedJobIds,
      ["3"],
      `older SHA must not be looked up after newest job-list HTTP ${status}`,
    );
  }
  // Positive control: the same evidence with successful lookups selects the newest
  // deployed run-name SHA, and valid ineligibility (not transport failure) falls back.
  assert.equal(await resolve([run(3, A), run(2, B)], { 3: "success", 2: "success" }), A);
  assert.equal(
    await resolve([run(3, A), run(2, B)], {
      3: { journeys: "failure", quality: "success" },
      2: "success",
    }),
    B,
    "valid failure evidence for the newest candidate still falls back to the older SHA",
  );
});

test("a later workflow-list page failure refuses selection instead of returning null", async () => {
  const newestUnfinished = run(3, A, null, "in_progress");
  const olderEligible = run(2, B);
  const failingPageTwo = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
      if (searchParams.get("page") === "2")
        return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, json: async () => ({ workflow_runs: [newestUnfinished] }) };
    }
    assert.fail("no job lookup should occur when the later workflow-list page fails");
  };
  await assert.rejects(
    resolvePromotionSha({ repository: "o/r", token: "t", fetchImpl: failingPageTwo }),
    /Promotion lookup failed \(HTTP 500\)/,
  );
  // Positive control: the same two pages with a successful second page select the
  // older deployed run-name SHA once the newest is unfinished.
  const succeedingPageTwo = stub([newestUnfinished, olderEligible], { 2: "success" });
  assert.equal(
    await resolvePromotionSha({ repository: "o/r", token: "t", fetchImpl: succeedingPageTwo }),
    B,
  );
});

test("fetch rejection refuses promotion selection on both lookups", async () => {
  const runsFetchRejected = [];
  await assert.rejects(
    resolvePromotionSha({
      repository: "o/r",
      token: "t",
      fetchImpl: async (url) => {
        runsFetchRejected.push(new URL(url).pathname);
        throw new TypeError("fetch failed");
      },
    }),
    /fetch failed/,
  );
  assert.deepEqual(runsFetchRejected, ["/repos/o/r/actions/workflows/e2e-staging.yml/runs"]);

  const requestedJobIds = [];
  const jobsFetchRejected = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
      const page = Number(searchParams.get("page"));
      const size = Number(searchParams.get("per_page"));
      const runs = [run(3, A), run(2, B)];
      return {
        ok: true,
        json: async () => ({ workflow_runs: runs.slice((page - 1) * size, page * size) }),
      };
    }
    const id = pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1];
    if (id) {
      requestedJobIds.push(id);
      throw new TypeError("fetch failed");
    }
    assert.fail(`unexpected ${pathname}`);
  };
  await assert.rejects(
    resolvePromotionSha({ repository: "o/r", token: "t", fetchImpl: jobsFetchRejected }),
    /fetch failed/,
  );
  assert.deepEqual(requestedJobIds, ["3"], "older SHA must not be looked up after fetch rejection");
});

test("JSON decoding rejection refuses promotion selection on both lookups", async () => {
  await assert.rejects(
    resolvePromotionSha({
      repository: "o/r",
      token: "t",
      fetchImpl: async (url) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
          return {
            ok: true,
            json: async () => {
              throw new SyntaxError("Unexpected token in JSON");
            },
          };
        }
        assert.fail("no job lookup should occur after workflow-list JSON failure");
      },
    }),
    /Unexpected token in JSON/,
  );

  const requestedJobIds = [];
  const jobsJsonRejected = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/actions/workflows/e2e-staging.yml/runs")) {
      const page = Number(searchParams.get("page"));
      const size = Number(searchParams.get("per_page"));
      const runs = [run(3, A), run(2, B)];
      return {
        ok: true,
        json: async () => ({ workflow_runs: runs.slice((page - 1) * size, page * size) }),
      };
    }
    const id = pathname.match(/\/actions\/runs\/(\d+)\/jobs$/)?.[1];
    if (id) {
      requestedJobIds.push(id);
      if (id === "3") {
        return {
          ok: true,
          json: async () => {
            throw new SyntaxError("Unexpected token in JSON");
          },
        };
      }
      return {
        ok: true,
        json: async () => ({
          jobs: [
            { name: "staging-journeys", conclusion: "success" },
            { name: "staging-quality / quality", conclusion: "success" },
          ],
        }),
      };
    }
    assert.fail(`unexpected ${pathname}`);
  };
  await assert.rejects(
    resolvePromotionSha({ repository: "o/r", token: "t", fetchImpl: jobsJsonRejected }),
    /Unexpected token in JSON/,
  );
  assert.deepEqual(requestedJobIds, ["3"], "older SHA must not be looked up after JSON failure");
});

test("negative control: catch-and-continue would silently return the older SHA", async () => {
  // Proves the newest-failure/older-eligible scenario above is discriminating: a
  // resolver that swallowed the newest job-lookup failure and continued would
  // return B, so the assert.rejects refusal tests detect that mutation.
  const runs = [run(3, A), run(2, B)];
  const requestedJobIds = [];
  const fetchImpl = failingJobsFetch(runs, 500, requestedJobIds);
  async function catchAndContinue() {
    try {
      return await resolvePromotionSha({ repository: "o/r", token: "t", fetchImpl });
    } catch {
      return B;
    }
  }
  assert.equal(await catchAndContinue(), B);
  assert.deepEqual(requestedJobIds, ["3"]);
});

// Automatic-promotion soak and red-run rules: a green must be 30 minutes old
// and no newer red run may exist. Pinned to PROMOTION_SOAK_MS so a window
// change breaks here.
const { PROMOTION_SOAK_MS } = await import("./resolve-promotion-sha.mjs");

test("soak window is 30 minutes", () => {
  assert.equal(PROMOTION_SOAK_MS, 30 * 60 * 1000);
});

test("a fresh green (under 30 minutes old) falls through to the older soaked green", async () => {
  const now = Date.now();
  const freshAt = new Date(now - 10 * 60 * 1000).toISOString();
  const oldAt = new Date(now - 60 * 60 * 1000).toISOString();
  assert.equal(
    await resolve(
      [run(3, A, "success", "completed", freshAt), run(2, B, "success", "completed", oldAt)],
      {
        3: "success",
        2: "success",
      },
      now,
    ),
    B,
  );
});

test("a fresh green with no older soaked green resolves nothing", async () => {
  const now = Date.now();
  const freshAt = new Date(now - 5 * 60 * 1000).toISOString();
  assert.equal(
    await resolve([run(2, A, "success", "completed", freshAt)], { 2: "success" }, now),
    null,
  );
});

test("a green exactly 30 minutes old is promotable", async () => {
  const now = Date.now();
  const soakedAt = new Date(now - PROMOTION_SOAK_MS).toISOString();
  assert.equal(
    await resolve([run(2, A, "success", "completed", soakedAt)], { 2: "success" }, now),
    A,
  );
});

test("a green with a missing timestamp is not promotable", async () => {
  const missing = { ...run(2, A), updated_at: undefined, created_at: undefined };
  assert.equal(await resolve([missing], { 2: "success" }), null);
});

test("a newer timed_out run blocks every older green like a failure", async () => {
  assert.equal(await resolve([run(3, A, "timed_out"), run(2, B)], { 2: "success" }), null);
});

test("a newer red run for a different commit blocks the older green", async () => {
  // Staging is currently red (newest run failed for C); even a soaked green
  // B must wait for staging to go green again.
  const C = "c".repeat(40);
  assert.equal(await resolve([run(4, C, "failure"), run(3, B)], { 3: "success" }), null);
});

test("a newer cancelled run only blocks older greens of the same candidate", async () => {
  assert.equal(await resolve([run(3, A, "cancelled"), run(2, B)], { 2: "success" }), B);
  assert.equal(await resolve([run(3, A, "cancelled"), run(2, A)], { 2: "success" }), null);
});

// Fix forward, never re-run: a red staging verdict is answered by a new
// commit. The run list shows only a run's latest attempt, so a re-run (attempt
// 2+) is red evidence itself, for its commit and for every older candidate.

test("a green re-run attempt is never promoted and blocks older greens (red then re-run until green)", async () => {
  // Run 42301172423 on 9ee70484: attempt 1 failed staging-quality, attempt 2 passed.
  for (const run_attempt of [2, 3, undefined]) {
    assert.equal(
      await resolve([{ ...run(3, A), run_attempt }, run(2, B)], { 3: "success", 2: "success" }),
      null,
      `attempt ${run_attempt}`,
    );
  }
});

test("a re-run still in progress blocks older greens", async () => {
  assert.equal(
    await resolve([{ ...run(3, A, null, "in_progress"), run_attempt: 2 }, run(2, B)], {
      2: "success",
    }),
    null,
  );
});

test("an older failed run of a commit disqualifies its newer first-attempt pass", async () => {
  // A re-run deploy starts a fresh e2e-staging run (attempt 1) for the same
  // commit; the older red verdict still stands. B is older than the red run.
  assert.equal(
    await resolve([run(4, A), run(3, A, "failure"), run(2, B)], { 4: "success", 2: "success" }),
    null,
  );
});

test("an older red run on a later page still disqualifies the newer pass of its commit", async () => {
  const C = "c".repeat(40);
  const filler = Array.from({ length: 19 }, (_, i) => run(200 - i, C));
  assert.equal(
    await resolve([run(300, A), ...filler, run(3, A, "failure")], { 300: "success" }),
    null,
  );
});

test("an older red run past the resolver's window still disqualifies the newer pass of its commit", async () => {
  // The window (5 pages of 20) shows only A's fresh first-attempt pass; A's
  // failed run sits 150 runs back in its full history and still decides.
  const C = "c".repeat(40);
  const filler = Array.from({ length: 150 }, (_, i) => run(1000 - i, C, "cancelled"));
  const history = [run(2000, A), ...filler, run(3, A, "failure")];
  assert.equal(await resolve([run(2000, A)], { 2000: "success" }, undefined, { history }), null);
  // Positive control: the same history without the red run promotes A.
  assert.equal(
    await resolve([run(2000, A)], { 2000: "success" }, undefined, {
      history: history.slice(0, -1),
    }),
    A,
  );
});

test("a commit history too long to read in full, or an undatable commit, is refused", async () => {
  const history = Array.from({ length: 1000 }, (_, i) => run(5000 - i, A));
  await assert.rejects(
    resolve([run(5000, A)], { 5000: "success" }, undefined, { history }),
    /More than 1000 e2e-staging runs since a{40} was committed: cannot prove it never went red/,
  );
  await assert.rejects(
    resolve([run(2, A)], { 2: "success" }, undefined, { committed: null }),
    /Cannot date commit a{40}/,
  );
});

test("a cancelled first attempt of the same commit does not disqualify its pass", async () => {
  assert.equal(await resolve([run(4, A), run(3, A, "cancelled")], { 4: "success" }), A);
});

// Spawned resolver CLI tests: per-event behavior pins, not source greps.
// Inverting the empty-input clean skip (automatic exit 0 with an empty sha)
// or breaking explicit-sha dispatch must fail here.
function spawnResolverCli(env, stub) {
  const dir = mkdtempSync(join(tmpdir(), "resolver-cli-"));
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  try {
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const result = spawnSync(
      process.execPath,
      ["--import", "./ci/test-fetch-stub.mjs", "ci/resolve-promotion-sha.mjs"],
      {
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          FETCH_STUB_JSON: JSON.stringify(stub),
          ...env,
        },
        encoding: "utf8",
      },
    );
    return {
      ...result,
      written: readFileSync(output, "utf8"),
      summary: readFileSync(summary, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function cliRun(id, deployed, at) {
  return {
    id,
    head_sha: TIP,
    display_title: `e2e-staging deploy ${deployed}`,
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    updated_at: at,
  };
}

function cliJobs(runId) {
  return {
    match: `/actions/runs/${runId}/jobs`,
    body: {
      jobs: [
        { name: "staging-journeys", conclusion: "success" },
        {
          name: stagingQualityJob,
          conclusion: "success",
          steps: stagingQualitySteps.map((name) => ({ name, conclusion: "success" })),
        },
      ],
    },
  };
}

const cliBase = {
  GITHUB_REPOSITORY: "o/r",
  GITHUB_TOKEN: "t",
  INPUT_SHA: "",
  PRODUCTION_AUTO_PROMOTE_DISABLED: "false",
  PRODUCTION_ACCEPTED_SHA: A,
};

function assertPromotionSkipped(result, code, reason) {
  assert.equal(result.written, `sha=\npromotion=skipped\nskip_reason=${code}\n`);
  assert.equal(result.summary, `## ⚠️ Production NOT promoted: ${reason}\n`);
  assert.equal(result.stdout, `::warning title=Production not promoted::${reason}\n`);
}

test("automatic promotion requires an exact accepted SHA", () => {
  const oldAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const stub = [
    {
      match: "/actions/workflows/e2e-staging.yml/runs",
      body: { total_count: 1, workflow_runs: [cliRun(7, A, oldAt)] },
    },
    cliJobs(7),
    { match: `/commits/${A}`, body: { commit: { committer: { date: oldAt } } } },
  ];
  for (const event of ["workflow_run", "schedule"]) {
    for (const accepted of [A, B, "", undefined]) {
      const result = spawnResolverCli(
        { ...cliBase, GITHUB_EVENT_NAME: event, PRODUCTION_ACCEPTED_SHA: accepted },
        stub,
      );
      assert.equal(result.status, 0, result.stderr);
      if (accepted === A) {
        assert.equal(result.written, `sha=${A}\npromotion=selected\n`, event);
      } else {
        assertPromotionSkipped(
          result,
          "accepted-sha-mismatch",
          "The selected staging commit does not match the accepted production SHA",
        );
      }
    }
  }
});

test("manual dispatch ignores the accepted SHA", () => {
  for (const accepted of [B, "", undefined]) {
    const result = spawnResolverCli(
      {
        ...cliBase,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        INPUT_SHA: A,
        PRODUCTION_ACCEPTED_SHA: accepted,
      },
      [],
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.written, `sha=${A}\npromotion=selected\n`);
  }
});

test("resolver CLI disables only automatic promotion when the switch is true", () => {
  for (const event of ["workflow_run", "schedule"]) {
    const result = spawnResolverCli(
      {
        ...cliBase,
        GITHUB_EVENT_NAME: event,
        PRODUCTION_AUTO_PROMOTE_DISABLED: "true",
        INPUT_SHA: A,
      },
      [],
    );
    assert.equal(result.status, 0, event);
    assertPromotionSkipped(result, "disabled", "Automatic production promotion is disabled");
  }
});

test("resolver CLI allows manual dispatch with the automatic switch enabled", () => {
  const result = spawnResolverCli(
    {
      ...cliBase,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      PRODUCTION_AUTO_PROMOTE_DISABLED: "true",
      INPUT_SHA: A,
    },
    [],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.written, `sha=${A}\npromotion=selected\n`);
});

test("resolver CLI promotes a soaked green on automatic triggers", () => {
  const oldAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const result = spawnResolverCli({ ...cliBase, GITHUB_EVENT_NAME: "schedule" }, [
    {
      match: "/actions/workflows/e2e-staging.yml/runs",
      body: { total_count: 1, workflow_runs: [cliRun(7, A, oldAt)] },
    },
    cliJobs(7),
    { match: `/commits/${A}`, body: { commit: { committer: { date: oldAt } } } },
  ]);
  assert.equal(result.status, 0);
  assert.equal(result.written, `sha=${A}\npromotion=selected\n`);
  assert.match(result.stdout, /Promoting/);
  assert.doesNotMatch(result.stdout, /::warning/);
  assert.equal(result.summary, "");
});

test("resolver CLI emits exactly one staging coverage notice for explicit and automatic selection", () => {
  const notice =
    "::warning::actual staging coverage: UNKNOWN/INSUFFICIENT - no identity-bound interval receipt; legacy age/journey checks are not coverage proof; retain release holds";
  const oldAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  for (const explicit of [true, false]) {
    const result = spawnResolverCli(
      {
        ...cliBase,
        GITHUB_EVENT_NAME: explicit ? "workflow_dispatch" : "schedule",
        INPUT_SHA: explicit ? A : "",
      },
      explicit
        ? []
        : [
            {
              match: "/actions/workflows/e2e-staging.yml/runs",
              body: { total_count: 1, workflow_runs: [cliRun(7, A, oldAt)] },
            },
            cliJobs(7),
            { match: `/commits/${A}`, body: { commit: { committer: { date: oldAt } } } },
          ],
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.written, `sha=${A}\npromotion=selected\n`);
    assert.equal(result.stderr, `${notice}\n`, explicit ? "explicit" : "automatic");
    assert.ok(!result.stdout.includes(notice), "do not duplicate the notice on stdout");
  }
});

test("resolver CLI skips cleanly on automatic triggers with nothing soaked and green", () => {
  // A fresh green is not promotable yet and there is no older candidate: the
  // run stays green with an empty sha instead of going red.
  const freshAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  for (const event of ["workflow_run", "schedule"]) {
    const result = spawnResolverCli({ ...cliBase, GITHUB_EVENT_NAME: event }, [
      {
        match: "/actions/workflows/e2e-staging.yml/runs",
        body: { workflow_runs: [cliRun(7, A, freshAt)] },
      },
      cliJobs(7),
    ]);
    assert.equal(result.status, 0, event);
    assertPromotionSkipped(
      result,
      "no-soaked-green",
      "No staging commit passed the promotion checks and 30-minute soak",
    );
  }
});

test("resolver CLI refuses a manual dispatch with nothing to promote", () => {
  const freshAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const result = spawnResolverCli({ ...cliBase, GITHUB_EVENT_NAME: "workflow_dispatch" }, [
    {
      match: "/actions/workflows/e2e-staging.yml/runs",
      body: { workflow_runs: [cliRun(7, A, freshAt)] },
    },
    cliJobs(7),
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No commit to promote/);
});

test("resolver CLI deploys an explicit input sha without any staging lookup", () => {
  const result = spawnResolverCli(
    { ...cliBase, GITHUB_EVENT_NAME: "workflow_dispatch", INPUT_SHA: B },
    [],
  );
  assert.equal(result.status, 0);
  assert.equal(result.written, `sha=${B}\npromotion=selected\n`);
  assert.match(result.stdout, /requested commit/);
});
