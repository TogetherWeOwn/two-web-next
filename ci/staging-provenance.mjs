// Bind qualification to the deploy title's candidate, never workflow_run.head_sha.
// Live observations are single attempts: a mismatch is adverse evidence, not a retry.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { versionMismatch } from "../bin/version-check.mjs";

const SHA = /^[0-9a-f]{40}$/;
export const isSha = (value) => typeof value === "string" && value.length === 40 && SHA.test(value);
const DEPLOY_TITLE = /^deploy ([0-9a-f]{40})$/;
export const STAGING_ORIGIN = "https://next.togetherweown.com";
const MAX_IDENTITY_LENGTH = 2048;
// Keep the decoded UTF-16 length policy. UTF-8 needs at most three bytes per
// decoded code unit, plus the two leading BOMs Node's Response.text() can strip.
const MAX_IDENTITY_BYTES = 3 * MAX_IDENTITY_LENGTH + 6;

export function resolveStagingCandidate({ eventName, event, sha, ref, repository }) {
  if (eventName === "workflow_dispatch") {
    if (ref !== "refs/heads/main" || !isSha(sha)) {
      throw new Error("Manual staging qualification requires an exact main revision");
    }
    return sha;
  }
  const run = event?.workflow_run;
  const candidate = DEPLOY_TITLE.exec(run?.display_title ?? "")?.[1];
  if (
    eventName !== "workflow_run" ||
    !repository ||
    run?.conclusion !== "success" ||
    run?.head_branch !== "main" ||
    run?.head_repository?.full_name !== repository ||
    !candidate ||
    run.display_title !== `deploy ${candidate}`
  ) {
    throw new Error(
      "Staging qualification requires a successful same-repository main deploy title",
    );
  }
  return candidate;
}

// One deploy-staging job has roughly 40 steps. Allow 64 KiB for step records,
// job URLs and GitHub metadata, with headroom for workflow growth.
const MAX_DEPLOY_JOBS_BYTES = 64 * 1024;

async function readDeployJobs(body) {
  if (!body) return null;
  const reader = body.getReader();
  const bytes = new Uint8Array(MAX_DEPLOY_JOBS_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Response(bytes.subarray(0, size)).json();
      if (value.byteLength > bytes.length - size) {
        // Request cancellation without delaying full smoke on the transport.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

// Only the exact successful deploy attempt can prove that its smoke scope
// was checked against adjacent staging. Old workflows lack the forward guard.
export async function deploySmokeWasScoped(run, repository, fetchImpl = fetch) {
  if (
    run?.path !== ".github/workflows/deploy.yml" ||
    run.event !== "workflow_run" ||
    run.status !== "completed" ||
    !isSha(run.head_sha) ||
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt <= 0
  )
    return false;

  try {
    // Public Actions metadata. A missing response or proof runs full E2E.
    const response = await fetchImpl(
      `https://api.github.com/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
      { redirect: "error", signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) return false;
    const { total_count, jobs } = (await readDeployJobs(response.body)) ?? {};
    if (total_count !== 1 || !Array.isArray(jobs) || jobs.length !== 1) return false;
    const [job] = jobs;
    if (
      job?.name !== "deploy-staging" ||
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      job.head_sha !== run.head_sha ||
      job.status !== "completed" ||
      job.conclusion !== "success" ||
      !Array.isArray(job.steps)
    )
      return false;

    const proof = job.steps.filter((step) => step?.name === "Record adjacent staging smoke skip");
    return (
      proof.length === 1 && proof[0].status === "completed" && proof[0].conclusion === "success"
    );
  } catch {
    return false;
  }
}

export function validateStagingIdentityPair(expected, before, after, now = Date.now()) {
  if (
    !isSha(expected) ||
    versionMismatch(before, expected, now) ||
    versionMismatch(after, expected, now)
  ) {
    throw new Error("Staging identities do not prove the candidate");
  }
  if (before.deployedAt !== after.deployedAt) {
    throw new Error("Staging deployment changed during qualification");
  }
}

async function readIdentityText(body) {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let atStart = true;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > MAX_IDENTITY_BYTES) break;
      let chunk = decoder.decode(value, { stream: !done });
      if (atStart && chunk.length > 0) {
        // TextDecoder already strips the first BOM. Node strips one more.
        chunk = chunk.replace(/^\uFEFF/, "");
        atStart = false;
      }
      text += chunk;
      if (text.length > MAX_IDENTITY_LENGTH) break;
      if (done) return text;
    }
    // Cancellation is best-effort and must not delay or replace the refusal.
    void reader.cancel().catch(() => undefined);
    throw new Error("Staging identity response too large");
  } finally {
    reader.releaseLock();
  }
}

export async function readStagingIdentity({ fetchImpl = fetch, now = Date.now() } = {}) {
  const response = await fetchImpl(`${STAGING_ORIGIN}/version`, {
    redirect: "error",
    headers: { "cache-control": "no-cache" },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 200) throw new Error("Staging identity HTTP response refused");
  const text = await readIdentityText(response.body);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Staging identity is not JSON");
  }
  if (!isSha(data?.sha) || versionMismatch(data, data.sha, now)) {
    throw new Error("Staging identity is malformed");
  }
  return { sha: data.sha, deployedAt: data.deployedAt };
}

export async function observeStaging({ expected, previous, fetchImpl, now = Date.now() }) {
  if (!isSha(expected)) throw new Error("Invalid staging candidate");
  const data = await readStagingIdentity({ fetchImpl, now });
  if (data.sha !== expected) {
    throw new Error("Staging identity does not prove the candidate");
  }
  if (previous !== undefined) validateStagingIdentityPair(expected, previous, data, now);
  return data;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command, expected, phase, evidence, commitPath, ...extra] = process.argv.slice(2);
    if (command === "candidate" && !expected) {
      const context = {
        eventName: process.env.GITHUB_EVENT_NAME,
        event: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
        sha: process.env.GITHUB_SHA,
        ref: process.env.GITHUB_REF,
        repository: process.env.GITHUB_REPOSITORY,
      };
      const sha = resolveStagingCandidate(context);
      const smokeScoped =
        context.eventName === "workflow_run" &&
        sha === context.sha &&
        (await deploySmokeWasScoped(context.event.workflow_run, context.repository));
      appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\ndeploy_smoke_scoped=${smokeScoped}\n`);
    } else if (command === "preflight" && isSha(expected) && !phase) {
      const eventName = process.env.GITHUB_EVENT_NAME;
      if (eventName !== "workflow_run" && eventName !== "workflow_dispatch") {
        throw new Error("Invalid staging qualification trigger");
      }
      const mainSha = process.env.MAIN_SHA;
      if (eventName === "workflow_run" && !isSha(mainSha)) {
        throw new Error("Invalid main SHA for staging qualification");
      }
      // The workflow already proved ancestry against this exact main tip.
      // This also catches runs created after their main push pruned the queue.
      const supersedingMainSha =
        eventName === "workflow_run" && mainSha !== expected ? mainSha : "";
      // A confirmed staging mismatch can also skip automatic qualification.
      const identity =
        eventName === "workflow_run" && !supersedingMainSha
          ? await readStagingIdentity().catch(() => {
              console.warn(
                "::warning::Staging identity unavailable in preflight. Continuing with qualification checks.",
              );
              return null;
            })
          : null;
      const supersedingSha = identity && identity.sha !== expected ? identity.sha : "";
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `superseded=${Boolean(supersedingMainSha || supersedingSha)}\nsuperseding_sha=${supersedingSha}\nsuperseding_main_sha=${supersedingMainSha}\n`,
      );
    } else if (
      command === "observe" &&
      ["before", "after"].includes(phase) &&
      evidence &&
      !extra.length
    ) {
      const previous =
        phase === "after" ? JSON.parse(readFileSync(`${evidence}.before.json`, "utf8")) : undefined;
      const identity = await observeStaging({ expected, previous });
      mkdirSync(dirname(evidence), { recursive: true });
      writeFileSync(`${evidence}.${phase}.json`, `${JSON.stringify(identity)}\n`);
      // A ledger names the served candidate only after the entire set was observed.
      if (phase === "after" && commitPath) writeFileSync(commitPath, `${identity.sha}\n`);
      console.log(`Staging candidate identity verified (${phase})`);
    } else {
      throw new Error("Invalid staging provenance command");
    }
  } catch {
    // Never echo an origin response, event title, token or arbitrary exception body.
    console.error("::error::Staging provenance refused; qualification is not evidence");
    process.exitCode = 1;
  }
}
