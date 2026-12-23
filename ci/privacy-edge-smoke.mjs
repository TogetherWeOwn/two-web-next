import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { POLICY_VERSION } from "../src/privacy.ts";
import { readGitHubMetadataJson } from "./github-metadata-json.mjs";
import { rollbackTarget } from "./gradual-promote/gradual-promote.mjs";
import { APEX_ORIGIN } from "./operator-constants.mjs";
import {
  assertProductionHold,
  assertProductionProtection,
  assertProductionRequest,
  autoApproveEnabled,
} from "./production-deploy-gate.mjs";
import { readResponseJson, readResponseText } from "../lib/response-body.mjs";

export async function verifyActivation(env, fetchImpl) {
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF_PROTECTED, "true");
  assert.equal(env.GITHUB_REPOSITORY, "TogetherWeOwn/two-web-next");
  assertProductionRequest(env);
  assertProductionHold(env);
  const sha = env.GITHUB_SHA;
  assert.match(sha ?? "", /^[a-f0-9]{40}$/);
  assert.ok(env.GITHUB_TOKEN);
  const get = async (path) => {
    const response = await fetchImpl(
      `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/${path}`,
      {
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    assert.ok(response.ok, `Cannot verify activation prerequisites (HTTP ${response.status})`);
    return readGitHubMetadataJson(response.body);
  };
  assertProductionProtection(await get("environments/production"), {
    autoApprove: autoApproveEnabled(env),
  });
  const runs = await get(`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}`);
  assert.equal(runs.total_count, 1);
  assert.equal(runs.workflow_runs.length, 1);
  const [run] = runs.workflow_runs;
  assert.equal(run.head_repository.full_name, env.GITHUB_REPOSITORY);
  assert.equal(run.path, ".github/workflows/ci.yml");
  assert.equal(run.head_branch, "main");
  assert.equal(run.event, "push");
  assert.equal(run.head_sha, sha);
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  assert.ok(Number.isSafeInteger(run.id) && run.id > 0);
  assert.ok(Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0);
  const jobs = await get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  assert.equal(jobs.jobs.length, jobs.total_count);
  const checks = jobs.jobs.filter((job) => job.name === "Check");
  assert.equal(checks.length, 1);
  assert.equal(checks[0].head_sha, sha);
  assert.equal(checks[0].status, "completed");
  assert.equal(checks[0].conclusion, "success");
}

export async function verifyServing(deployments, expected, fetchImpl) {
  assert.match(expected ?? "", /^[a-f0-9]{40}$/);
  const versionId = rollbackTarget(deployments);
  const up = await fetchImpl(`${APEX_ORIGIN}/up`, {
    redirect: "error",
    headers: { "cache-control": "no-cache" },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(up.status, 200);
  const { revision } = await readResponseJson(up);
  assert.equal(revision?.commit, expected);
  assert.equal(revision?.version_id, versionId);
}

export async function verifyPrivacy(mode, send) {
  assert.ok(["attached", "detached"].includes(mode));
  const path = `${APEX_ORIGIN}/privacy`;
  // Node's fetch sets Sec-Fetch-Mode to cors. Send the document navigation headers directly.
  const request = (url, headers) =>
    send(url, {
      headers: {
        accept: "text/html",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        ...headers,
      },
      signal: AbortSignal.timeout(10_000),
    });
  const markdown = await request(`${path}.md`, { "cache-control": "no-cache" });
  assert.equal(markdown.statusCode, 200);
  const version = (await readResponseText(markdown.body)).match(/^Version ([1-9]\d*)\r?$/m)?.[1];
  assert.ok(version, "privacy Markdown must identify the published version");
  if (mode === "attached") assert.equal(version, String(POLICY_VERSION));
  const marker = new RegExp(`>\\s*Version ${version}, current policy\\s*<`);
  const header = "x-two-privacy-cache";
  const expectedState = mode === "attached" ? "hit" : undefined;
  let html;
  let page;
  for (let attempt = 0; attempt < 8; attempt++) {
    page = await request(path);
    html = await readResponseText(page.body);
    if (page.statusCode === 200 && page.headers[header] === expectedState) break;
    await delay(1000);
  }
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers[header], expectedState);
  assert.ok(marker.test(html), "unexpected document policy version");
  assert.ok(html.includes(`rel="canonical" href="${path}"`));
  assert.match(page.headers["content-security-policy"] ?? "", /script-src 'self'/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.match(page.headers["strict-transport-security"] ?? "", /max-age=[1-9]/);
  assert.equal(page.headers["set-cookie"], undefined);
  if (mode === "attached") {
    assert.equal(page.headers["x-two-renderer"], "kit");
    assert.equal(page.headers["cache-control"], "private, no-store");
    for (const [url, headers] of [
      [path, { "sec-gpc": "1" }],
      [path, { cookie: "two_edge_smoke=1" }],
      [`${path}?source=edge-smoke`, {}],
    ]) {
      const bypass = await request(url, headers);
      assert.equal(bypass.statusCode, 200);
      assert.equal(bypass.headers[header], undefined);
      assert.ok(
        marker.test(await readResponseText(bypass.body)),
        "unexpected bypass policy version",
      );
    }
  }
  console.log(`Privacy edge ${mode}; published policy version ${version}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (mode === "activation") {
    await verifyActivation(process.env, fetch);
  } else if (mode === "serving-sha") {
    await verifyServing(JSON.parse(readFileSync(0, "utf8")), process.env.GITHUB_SHA, fetch);
  } else {
    const { request } = await import("undici");
    await verifyPrivacy(mode, request);
  }
}
