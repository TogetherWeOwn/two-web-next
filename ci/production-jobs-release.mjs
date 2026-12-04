import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { missingRequiredSecrets } from "./check-jobs-secrets.mjs";
import { parseVersionSecretNames } from "./check-production-secrets.mjs";
import {
  detectTriggerDrift,
  fetchLiveState,
  JOBS_SCRIPT,
  readExpectedTopology,
  WEB_SCRIPT,
} from "./check-production-triggers.mjs";
import {
  assertProductionCredentials,
  assertProductionHold,
  assertRollbackVersionId,
  checkProductionGate,
  checkPromotionAncestry,
  readLiveProductionLedger,
  requireStagingEvidence,
} from "./production-deploy-gate.mjs";
import {
  assertRollbackDrillGreen,
  liveVersion,
  previousVersion,
  rollbackCompatibility,
} from "./rollback-target.mjs";
import { readWranglerOutput, uploadedWorkerVersion } from "./worker-bundle-evidence.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const SHA = /^[0-9a-f]{40}$/;
const CONFIG = "wrangler.jobs.jsonc";

export function jobsReleaseRequest(env) {
  if (
    env.GITHUB_REPOSITORY !== "TogetherWeOwn/two-web-next" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    !SHA.test(env.DEPLOY_SHA ?? "")
  ) {
    throw new Error("Jobs release requires an exact SHA and workflow_dispatch on protected main");
  }
  const expected = env.EXPECTED_JOBS_VERSION;
  const rollback = env.JOBS_ROLLBACK_VERSION || null;
  assertRollbackVersionId(expected, "expected_version");
  if (rollback) {
    assertRollbackVersionId(rollback, "rollback_version");
    if (expected === rollback) throw new Error("Current and rollback Jobs versions must differ");
  }
  return { expected, rollback };
}

export function jobsReleaseTopology(webConfig, jobsConfig) {
  const production = jobsConfig?.env?.production;
  for (const config of [jobsConfig, production]) {
    if (
      !config ||
      config.route != null ||
      (config.routes != null && (!Array.isArray(config.routes) || config.routes.length !== 0))
    ) {
      throw new Error("Jobs release requires a route-free configuration");
    }
  }
  const expected = readExpectedTopology({ webConfig, jobsConfig });
  if (
    production.workers_dev !== false ||
    production.preview_urls !== false ||
    expected.scripts[WEB_SCRIPT].crons.length !== 0 ||
    !expected.scripts[JOBS_SCRIPT].crons.includes("0 0 * * *")
  ) {
    throw new Error(
      "Jobs release requires the dedicated production cron owner without public routes",
    );
  }
  return expected;
}

export function assertJobsDelivery(expected, live) {
  const drift = detectTriggerDrift(expected, live);
  for (const queue of Object.keys(expected.queues)) {
    if (live.deliveryPaused?.[queue] !== false) drift.push(`${queue}: delivery is not active`);
  }
  if (drift.length) throw new Error(drift.join("\n"));
}

export function assertJobsReleaseVersion(deployments, { expected, rollback }) {
  if (liveVersion(deployments) !== expected) {
    throw new Error("Serving Jobs version differs from the reviewed expected_version");
  }
  if (rollback && previousVersion(deployments) !== rollback) {
    throw new Error("Jobs rollback target is not the previous single 100% version");
  }
}

export function wrangler(...args) {
  const env = { ...process.env };
  // Wrangler writes a session record even for metadata reads.
  if (args[0] !== "versions" || args[1] !== "upload") {
    delete env.WRANGLER_OUTPUT_FILE_PATH;
  }
  try {
    return execFileSync("npx", ["--no-install", "wrangler", ...args], {
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const status = Number.isSafeInteger(error.status) ? ` (exit ${error.status})` : "";
    throw new Error(`Jobs Wrangler ${args.slice(0, 2).join(" ")} failed${status}`);
  }
}

function deployments() {
  return readMetadata(wrangler("deployments", "list", "--name", JOBS_SCRIPT, "--json"));
}

function readMetadata(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Jobs Wrangler metadata is not valid JSON");
  }
}

function jobsVersionCommit(versionId) {
  const raw = wrangler("versions", "view", versionId, "--name", JOBS_SCRIPT, "--json");
  const version = readMetadata(raw);
  if (version?.id !== versionId) {
    throw new Error("Jobs version metadata did not match the requested ID");
  }
  const sha = version.annotations?.["workers/tag"];
  if (typeof sha !== "string" || !SHA.test(sha)) {
    throw new Error("Jobs version lacks an exact commit tag");
  }
  const missing = missingRequiredSecrets(parseVersionSecretNames(raw));
  if (missing.length) {
    throw new Error(`Jobs version is missing required secret(s): ${missing.join(", ")}`);
  }
  return sha;
}

async function qualify(env, { rollback }) {
  const ci = await checkProductionGate(env, fetch, { rollback: Boolean(rollback) });
  await checkPromotionAncestry(
    { ...env, INPUT_SHA: "", LIVE_SHA: ci.sha, DEPLOY_SHA: env.GITHUB_SHA },
    { refusal: "Jobs candidate must be an ancestor of the protected main dispatch" },
  );
  if (!rollback) {
    const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = env;
    if (!ci.staging) {
      await requireStagingEvidence({ repository, sha: ci.sha }, { token, allowManual: true });
    }
    await assertRollbackDrillGreen({ repository, token });
  }
  console.log(`Jobs candidate ${ci.sha} passed release qualification (CI ${ci.runId})`);
}

async function changeVersion(env, request) {
  if (!request.rollback) assertProductionHold(env);
  assertProductionCredentials(env);
  const expected = jobsReleaseTopology(
    readWranglerConfig(readFileSync("wrangler.jsonc", "utf8")),
    readWranglerConfig(readFileSync(CONFIG, "utf8")),
  );
  const topology = async () => {
    const live = await fetchLiveState({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.CLOUDFLARE_API_TOKEN,
      expected,
      includeDeliveryState: true,
    });
    assertJobsDelivery(expected, live);
  };
  await topology();
  assertJobsReleaseVersion(deployments(), request);
  let version = request.rollback;
  if (!version) {
    const currentSha = jobsVersionCommit(request.expected);
    await checkPromotionAncestry(
      { ...env, INPUT_SHA: "", LIVE_SHA: currentSha },
      {
        refusal:
          "Jobs release must advance the serving commit; use a pinned rollback to restore it",
      },
    );
    const { unsafe } = await rollbackCompatibility({
      repository: env.GITHUB_REPOSITORY,
      targetSha: env.DEPLOY_SHA,
      previousSha: currentSha,
      token: env.GITHUB_TOKEN,
    });
    if (unsafe.length) {
      throw new Error(`Jobs rollback version is incompatible with ${unsafe.join(", ")}`);
    }
    const output = env.WRANGLER_OUTPUT_FILE_PATH;
    if (!output || existsSync(output)) throw new Error("Jobs upload receipt path must be unused");
    wrangler(
      "versions",
      "upload",
      "--config",
      CONFIG,
      "--env",
      "production",
      "--tag",
      env.DEPLOY_SHA,
    );
    version = uploadedWorkerVersion(readWranglerOutput(output), {
      target: JOBS_SCRIPT,
      environment: "production",
    });
    if (jobsVersionCommit(version) !== env.DEPLOY_SHA || version === request.expected) {
      throw new Error("Uploaded Jobs version did not match the exact candidate");
    }
  } else if (jobsVersionCommit(version) !== env.DEPLOY_SHA) {
    throw new Error("Jobs rollback SHA must match the target version's commit tag");
  }

  // Recheck the live pointer and transport immediately before touching allocation.
  await topology();
  assertJobsReleaseVersion(deployments(), request);
  if (!request.rollback) assertProductionHold(env);
  console.log(`Jobs allocation target ${version}; current ${request.expected}`);
  wrangler(
    "versions",
    "deploy",
    `${version}@100%`,
    "--config",
    CONFIG,
    "--env",
    "production",
    "--yes",
  );
  assertJobsReleaseVersion(deployments(), { expected: version });
  await topology();
  await readLiveProductionLedger();
  console.log(`Jobs version ${version} serves 100%; both queues and crons remain attached to Jobs`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const request = jobsReleaseRequest(process.env);
    if (process.argv[2] === "qualify") await qualify(process.env, request);
    else if (process.argv[2] === "change-version") await changeVersion(process.env, request);
    else throw new Error("Unknown production Jobs release phase");
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
