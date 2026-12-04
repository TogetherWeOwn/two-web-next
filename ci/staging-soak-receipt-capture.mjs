#!/usr/bin/env node
// Archive one `staging-soak/1` receipt for the staging Worker serving a main
// SHA, inside Actions where the analytics credential lives. `resolve` checks the
// exact-SHA deploy and first-attempt E2E evidence and names the E2E run whose
// retained /version pair the caller downloads. `capture` samples and writes the
// receipt. Neither command prints the receipt.
import { appendFileSync, closeSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { requireStagingEvidence } from "./production-deploy-gate.mjs";
import { deployTitle } from "./resolve-promotion-sha.mjs";
import { captureStagingSoakReceipt, validateStagingSoakReceipt } from "./staging-soak-receipt.mjs";

const SHA = /^[0-9a-f]{40}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const UPLOAD_STEP = "Deploy to Cloudflare Workers";
const MAX_LOG_CHARS = 16 * 1024 * 1024;
const VERSION_LINE =
  /^\uFEFF?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) Current Version ID: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\r?$/gm;
const MAX_IDENTITY_BYTES = 4096;

async function githubRun(repository, runId, token, fetchImpl) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${repository}/actions/runs/${runId}`,
    {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error(`Run lookup failed (HTTP ${response.status})`);
  return response.json();
}

export async function resolveSoakRuns(env, { fetchImpl = fetch, now = Date.now } = {}) {
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, SOAK_SHA: sha } = env;
  const deployRunId = env.DEPLOY_RUN_ID;
  if (!SHA.test(sha ?? "") || !RUN_ID.test(deployRunId ?? "") || !token || !repository) {
    throw new Error("Missing soak inputs");
  }
  // Journeys, quality, the soak floor and the red-history refusal, including a
  // manual qualification run titled for the SHA.
  const [{ runId }] = await requireStagingEvidence(
    { repository, sha },
    { token, fetchImpl, nowMs: now(), workflows: ["e2e-staging.yml"], allowManual: true },
  );
  const [deploy, e2e] = await Promise.all(
    [deployRunId, runId].map((id) => githubRun(repository, id, token, fetchImpl)),
  );
  if (
    deploy.path !== ".github/workflows/deploy.yml" ||
    deploy.head_branch !== "main" ||
    deploy.head_repository?.full_name !== repository ||
    deploy.display_title !== deployTitle(sha) ||
    deploy.status !== "completed" ||
    deploy.conclusion !== "success"
  ) {
    throw new Error("Deploy run is not a successful staging deploy of the SHA");
  }
  if (e2e.run_attempt !== 1) throw new Error("E2E evidence is past its first attempt");
  if (!(Date.parse(deploy.updated_at) <= Date.parse(e2e.run_started_at))) {
    throw new Error("E2E evidence started before the deploy finished");
  }
  const upload = await uploadStep(repository, deploy, token, fetchImpl);
  const log = await deployJobLog(repository, upload.jobId, token, fetchImpl);
  return { sha, deploy, e2e, upload, workerVersion: versionInStep(log, upload) };
}

// The Worker upload step of the named deploy attempt. Run start includes time
// queued on the staging lock, so only the step bounds the upload.
async function uploadStep(repository, deploy, token, fetchImpl) {
  const response = await fetchImpl(
    `https://api.github.com/repos/${repository}/actions/runs/${deploy.id}/attempts/${deploy.run_attempt}/jobs?per_page=100`,
    {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error(`Deploy jobs lookup failed (HTTP ${response.status})`);
  const steps = ((await response.json()).jobs ?? [])
    .filter((job) => job.name === "deploy-staging")
    .flatMap((job) => (job.steps ?? []).map((step) => ({ ...step, jobId: job.id })))
    .filter((step) => step.name === UPLOAD_STEP);
  if (
    steps.length !== 1 ||
    steps[0].conclusion !== "success" ||
    !Number.isSafeInteger(steps[0].jobId)
  ) {
    throw new Error("Deploy run has no single successful Worker upload step");
  }
  return steps[0];
}

// The deploy job log, fetched from its signed URL without the GitHub token.
async function deployJobLog(repository, jobId, token, fetchImpl) {
  const redirect = await fetchImpl(
    `https://api.github.com/repos/${repository}/actions/jobs/${jobId}/logs`,
    {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    },
  );
  const location = redirect.headers.get("location");
  if (redirect.status !== 302 || !location?.startsWith("https://")) {
    throw new Error("Deploy job log could not be located");
  }
  const response = await fetchImpl(location, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const text = response.ok ? await response.text() : "";
  if (!text || text.length > MAX_LOG_CHARS) throw new Error("Deploy job log could not be read");
  return text;
}

// Wrangler prints one `Current Version ID` per upload; the Worker upload step
// window holds exactly one (the Tail and jobs Workers upload in other steps).
export function versionInStep(log, step) {
  const start = Date.parse(step?.started_at ?? "");
  const end = Date.parse(step?.completed_at ?? "") + 1000;
  const ids = [];
  for (const match of log.matchAll(VERSION_LINE)) {
    const at = Date.parse(match[1]);
    if (start <= at && at < end) ids.push(match[2]);
  }
  if (ids.length !== 1) throw new Error("Deploy step names no single uploaded Worker version");
  return ids[0];
}

// GitHub step times are whole seconds; the upload time carries milliseconds.
export function requireUploadInStep(step, before) {
  const uploaded = Date.parse(before?.deployedAt ?? "");
  const start = Date.parse(step?.started_at ?? "");
  const end = Date.parse(step?.completed_at ?? "") + 1000;
  if (!(start <= uploaded && uploaded < end)) {
    throw new Error("Retained identity was not uploaded by the deploy run");
  }
}

export function soakEvidence({ sha, deploy, e2e }, { before, after }, workerVersion) {
  return {
    sha,
    deployment: {
      sha,
      deployedAt: before.deployedAt,
      workerVersion,
      runId: deploy.id,
      attempt: deploy.run_attempt,
    },
    e2e: {
      runId: e2e.id,
      attempt: e2e.run_attempt,
      conclusion: e2e.conclusion,
      completedAt: e2e.updated_at,
      before,
      after,
    },
  };
}

// Artifact bytes stay out of logs: a parse error can quote its input.
function readIdentity(dir, phase) {
  try {
    const fd = openSync(join(dir, `critical.${phase}.json`), "r");
    const bytes = Buffer.alloc(MAX_IDENTITY_BYTES + 1);
    let size;
    try {
      size = readSync(fd, bytes, 0, bytes.length, 0);
    } finally {
      closeSync(fd);
    }
    if (size > MAX_IDENTITY_BYTES) throw new Error();
    return JSON.parse(bytes.subarray(0, size).toString("utf8"));
  } catch {
    throw new Error(`Retained ${phase} identity could not be read`);
  }
}

async function main([command, identityDir, out]) {
  const runs = await resolveSoakRuns(process.env);
  if (command === "resolve") {
    appendFileSync(process.env.GITHUB_OUTPUT, `e2e_run_id=${runs.e2e.id}\n`);
    return;
  }
  if (command !== "capture" || !identityDir || !out) throw new Error("Unknown command");
  if (process.env.E2E_RUN_ID !== String(runs.e2e.id)) {
    throw new Error("Downloaded identities belong to a different E2E run");
  }
  const pair = {
    before: readIdentity(identityDir, "before"),
    after: readIdentity(identityDir, "after"),
  };
  requireUploadInStep(runs.upload, pair.before);
  // The UUID the named upload printed; the helper requires /up to serve it.
  const evidence = soakEvidence(runs, pair, runs.workerVersion);
  const receipt = await captureStagingSoakReceipt(evidence, {
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
    fetchImpl: fetch,
  });
  validateStagingSoakReceipt(evidence, receipt);
  writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
  console.log(`Archived staging-soak/1 receipt for e2e-staging run ${runs.e2e.id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : "Staging soak receipt failed");
    process.exitCode = 1;
  });
}
