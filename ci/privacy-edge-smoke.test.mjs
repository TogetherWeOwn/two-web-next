import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { POLICY_VERSION } from "../src/privacy.ts";
import { detachPrivacy } from "./privacy-edge-detach.mjs";
import { verifyActivation, verifyPrivacy, verifyServing } from "./privacy-edge-smoke.mjs";

const productionTag = "refs/tags/production-20261228-050000";

test("attach requires the sole serving version and the dispatched main commit", async () => {
  const commit = "a".repeat(40);
  const version_id = "12345678-1234-1234-1234-123456789abc";
  const deployment = [{ versions: [{ version_id, percentage: 100 }] }];
  const up = async () => Response.json({ revision: { commit, version_id } });
  await verifyServing(deployment, commit, up);
  await assert.rejects(verifyServing(deployment, "b".repeat(40), up));
  await assert.rejects(
    verifyServing(deployment, commit, async () =>
      Response.json({ revision: { commit, version_id: "other" } }),
    ),
  );
  const split = [{ versions: [{ version_id, percentage: 50 }, { percentage: 50 }] }];
  await assert.rejects(verifyServing(split, commit, up), /single-version/);
});

function fixture({
  attached = true,
  version = POLICY_VERSION,
  bypassVersion = version,
  visible = false,
} = {}) {
  return async (url, { headers }) => {
    assert.equal(headers["sec-fetch-mode"], "navigate");
    assert.equal(headers["sec-fetch-dest"], "document");
    const { pathname, search, origin } = new URL(url);
    if (pathname === "/privacy.md") {
      return {
        statusCode: 200,
        body: new Response(
          visible ? `Version ${version}\n` : `<!-- two-policy-version: ${version} -->\n`,
        ),
      };
    }
    const bypass = search || headers.cookie || headers["sec-gpc"];
    const policy = bypass ? bypassVersion : version;
    return {
      statusCode: 200,
      headers: {
        "content-security-policy": "script-src 'self'",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "strict-transport-security": "max-age=300",
        ...(attached &&
          !bypass && {
            "x-two-privacy-cache": "hit",
            "x-two-renderer": "kit",
            "cache-control": "private, no-store",
          }),
      },
      body: new Response(
        `<link rel="canonical" href="${origin}/privacy">${
          visible
            ? `<p>Version ${policy}, current policy</p>`
            : `<meta name="two-policy-version" content="${policy}"/>`
        }`,
      ),
    };
  };
}

test("attach compares Markdown and bypasses with the release policy, detach supports rollback", async () => {
  const previous = POLICY_VERSION - 1;
  await verifyPrivacy("attached", fixture());
  await assert.rejects(verifyPrivacy("attached", fixture({ version: previous })));
  await assert.rejects(
    verifyPrivacy("attached", fixture({ bypassVersion: previous })),
    /bypass policy/,
  );
  // The rollback target can still serve the visible version line.
  for (const visible of [true, false])
    await verifyPrivacy("detached", fixture({ attached: false, version: previous, visible }));
});

test("production deploy and privacy operations are mutually exclusive", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/deploy-production.yml", import.meta.url), "utf8"),
  );
  const job = workflow.jobs.deploy_production;
  // Without queue: max, GitHub cancels a waiting detach or deploy when the next run arrives.
  assert.deepEqual(workflow.concurrency, {
    group: "two-web-next-production",
    "cancel-in-progress": false,
    queue: "max",
  });
  assert.equal(job.environment.name, "production");
  assert.equal(workflow.on.workflow_dispatch.inputs.operation.default, "deploy");
  const select = (operation, ref = productionTag, outcome = "skipped", status = outcome) => {
    const github = {
      event_name: "workflow_dispatch",
      ref,
      ref_protected: true,
      repository: "TogetherWeOwn/two-web-next",
    };
    const allows = (expression) =>
      new Function(
        "github",
        "inputs",
        "steps",
        "success",
        "failure",
        "cancelled",
        "always",
        "startsWith",
        `return (${expression.replace(/^\$\{\{|\}\}$/g, "")})`,
      )(
        github,
        { operation },
        {
          attach: { outcome },
          deploy: { outcome: operation.startsWith("privacy-edge-") ? "skipped" : "success" },
        },
        () => status === "skipped",
        () => status === "failure",
        () => status === "cancelled",
        () => true,
        (value, prefix) => value.startsWith(prefix),
      );
    if (!allows(job.if)) return [];
    return job.steps.filter((step) => step.if && allows(step.if)).map((step) => step.name);
  };
  const deploy = [
    "Check the release commit",
    "Read when this release was requested",
    "Deploy production",
    "Smoke test production",
    "Publish production deploy commit status",
  ];
  assert.deepEqual(select("deploy"), deploy);
  assert.deepEqual(select("rotate-web-secrets"), deploy);
  const onMain = "Check that the tagged commit is on main";
  const detach = "Detach the privacy route for rollback";
  assert.deepEqual(select("privacy-edge-detach"), [onMain, detach]);
  assert.deepEqual(
    job.steps
      .find((step) => step.name === detach)
      .run.trim()
      .split("\n"),
    [
      "node ci/production-deploy-gate.mjs --credentials",
      "node ci/privacy-edge-detach.mjs",
      "node ci/privacy-edge-smoke.mjs detached",
    ],
  );
  assert.deepEqual(select("privacy-edge-attach"), [
    onMain,
    "Check privacy activation safeguards",
    "Verify the serving Kit release before attaching",
    "Attach and verify the privacy route",
  ]);
  for (const operation of ["privacy-edge-attach", "privacy-edge-detach"]) {
    for (const ref of ["refs/heads/main", "refs/tags/v2026.1228.0"]) {
      assert.deepEqual(select(operation, ref), []);
    }
  }
  for (const outcome of ["failure", "cancelled"]) {
    assert.ok(select("privacy-edge-attach", productionTag, outcome).includes(detach));
    assert.ok(!select("privacy-edge-attach", productionTag, "skipped", outcome).includes(detach));
  }
});

test("activation respects holds, environment protection and exact main CI", async () => {
  const env = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: productionTag,
    GITHUB_REPOSITORY: "TogetherWeOwn/two-web-next",
    GITHUB_SHA: "c".repeat(40),
    GITHUB_TOKEN: "fixture",
    PRODUCTION_DEPLOY_ENABLED: "true",
    PRODUCTION_AUTO_APPROVE: "true",
  };
  const environment = {
    name: "production",
    protection_rules: [{ type: "branch_policy" }],
    deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
  };
  const run = {
    id: 123,
    run_attempt: 2,
    status: "completed",
    conclusion: "success",
    head_sha: env.GITHUB_SHA,
    head_branch: "main",
    event: "push",
    path: ".github/workflows/ci.yml",
    head_repository: { full_name: env.GITHUB_REPOSITORY },
  };
  const check = {
    name: "Check",
    head_sha: env.GITHUB_SHA,
    status: "completed",
    conclusion: "success",
  };
  const github =
    (job = check, protection = environment, candidate = run) =>
    async (url) => {
      if (url.endsWith("/environments/production")) return Response.json(protection);
      if (url.includes("/actions/workflows/ci.yml/runs?")) {
        assert.equal(new URL(url).searchParams.get("head_sha"), env.GITHUB_SHA);
        return Response.json({ total_count: 1, workflow_runs: [candidate] });
      }
      assert.ok(url.endsWith("/actions/runs/123/attempts/2/jobs?per_page=100"));
      return Response.json({ total_count: 1, jobs: [job] });
    };
  await verifyActivation(env, github());
  for (const overrides of [
    { PRODUCTION_HOLD_UNTIL: new Date(Date.now() + 600000).toISOString() },
    { PRODUCTION_HOLD_UNTIL: "invalid" },
    { PRODUCTION_DEPLOY_ENABLED: "false" },
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF: "refs/heads/production-x" },
    { GITHUB_REF: "refs/tags/v2026.1228.0" },
    { GITHUB_EVENT_NAME: "push" },
  ]) {
    await assert.rejects(verifyActivation({ ...env, ...overrides }, github()));
  }
  await assert.rejects(verifyActivation(env, github(check, {})));
  await assert.rejects(verifyActivation(env, async () => new Response(null, { status: 403 })));
  await assert.rejects(verifyActivation({ ...env, PRODUCTION_AUTO_APPROVE: "false" }, github()));
  await assert.rejects(
    verifyActivation(env, github(check, environment, { ...run, head_sha: "other" })),
  );
  await assert.rejects(
    verifyActivation(env, github(check, environment, { ...run, head_branch: "other" })),
  );
  await assert.rejects(verifyActivation(env, github({ ...check, conclusion: "skipped" })));
  await assert.rejects(verifyActivation(env, github({ ...check, head_sha: "other" })));
});

test("detach targets only the privacy Worker and accepts only recognized absence", async () => {
  const account = "a".repeat(32);
  const env = { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: "fixture" };
  const config = JSON.parse(
    readFileSync(new URL("../edge/wrangler.privacy.jsonc", import.meta.url), "utf8"),
  );
  const detach = (response) =>
    detachPrivacy(env, async (url, options) => {
      assert.equal(
        url,
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${config.name}`,
      );
      assert.equal(options.method, "DELETE");
      assert.equal(options.redirect, "error");
      return response;
    });
  const failure = (status, ...errors) => Response.json({ success: false, errors }, { status });
  const missing = { code: 10007 };
  assert.match(await detach(new Response(null, { status: 204 })), /deleted/);
  assert.match(await detach(failure(404, missing)), /already absent/);
  assert.match(await detach(failure(404, { message: "Route not found" })), /already absent/);
  for (const status of [401, 403, 429, 500, 503]) {
    await assert.rejects(detach(failure(status, missing)), new RegExp(`HTTP ${status}`));
  }
  for (const response of [
    failure(404, { code: 99999, message: "Route not found" }),
    failure(404, missing, { code: 99999 }),
    failure(404, { message: "Account not found" }),
    failure(200, missing),
    new Response("Not Found", { status: 404 }),
    new Response("not JSON"),
  ]) {
    await assert.rejects(detach(response), /deletion failed/);
  }
  await assert.rejects(
    detachPrivacy(env, async () => {
      throw new Error("offline");
    }),
    /offline/,
  );
});
