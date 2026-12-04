#!/usr/bin/env node
// Archive one `staging-soak/1` receipt for the staging Worker serving a main
// SHA, inside Actions where the analytics credential lives. `resolve` checks the
// exact-SHA deploy and first-attempt E2E evidence and names the E2E run whose
// retained /version pair the caller downloads. `capture` samples and writes the
// receipt. Neither command prints the receipt.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readRevision } from "../bin/revision-check.mjs";
import { STAGING_ORIGIN } from "./operator-constants.mjs";
import { requireStagingEvidence } from "./production-deploy-gate.mjs";
import { captureStagingSoakReceipt, validateStagingSoakReceipt } from "./staging-soak-receipt.mjs";

const SHA = /^[0-9a-f]{40}$/;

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
  if (!SHA.test(sha ?? "") || !token || !repository) throw new Error("Missing soak inputs");
  const evidence = await requireStagingEvidence(
    { repository, sha },
    { token, fetchImpl, nowMs: now() },
  );
  const runId = (file) => evidence.find((entry) => entry.workflow === file)?.runId;
  const [deploy, e2e] = await Promise.all(
    [runId("deploy.yml"), runId("e2e-staging.yml")].map((id) =>
      githubRun(repository, id, token, fetchImpl),
    ),
  );
  if (e2e.run_attempt !== 1) throw new Error("E2E evidence is past its first attempt");
  return { sha, deploy, e2e };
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

async function main([command, identityDir, out]) {
  const runs = await resolveSoakRuns(process.env);
  if (command === "resolve") {
    appendFileSync(process.env.GITHUB_OUTPUT, `e2e_run_id=${runs.e2e.id}\n`);
    return;
  }
  if (command !== "capture" || !identityDir || !out) throw new Error("Unknown command");
  const read = (phase) => JSON.parse(readFileSync(join(identityDir, `critical.${phase}.json`)));
  // The serving UUID; the helper re-reads it with /version around the sample.
  const { version_id: workerVersion } = await readRevision(STAGING_ORIGIN);
  const evidence = soakEvidence(
    runs,
    { before: read("before"), after: read("after") },
    workerVersion,
  );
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
