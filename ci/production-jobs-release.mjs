import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { wrangler } from "./kit-cutover-evidence.mjs";
import { PRODUCTION_GDA_ORIGIN } from "./kit-cutover-deploy.mjs";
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
const PRODUCTION_CONFIG = ["--config", CONFIG, "--env", "production"];
const GDA_BINDINGS = ["GDA_API_URL", "GDA_API_KEY"];

function jobsReleaseRequest(env) {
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
  if (rollback) assertRollbackVersionId(rollback, "rollback_version");
  if (expected === rollback) throw new Error("Current and rollback Jobs versions must differ");
  return { expected, rollback };
}

function jobsReleaseTopology(webConfig, jobsConfig) {
  const expected = readExpectedTopology({ webConfig, jobsConfig });
  const production = jobsConfig.env.production;
  for (const config of [jobsConfig, production]) {
    if (
      config.build != null ||
      config.route != null ||
      (config.routes != null && (!Array.isArray(config.routes) || config.routes.length !== 0))
    ) {
      throw new Error("Jobs release requires no routes or custom build commands");
    }
  }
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
  const dbId = webConfig.env.production.hyperdrive.find(({ binding }) => binding === "DB")?.id;
  const db = production.hyperdrive;
  if (!dbId || db?.length !== 1 || db[0]?.binding !== "DB" || db[0].id !== dbId) {
    throw new Error("Jobs DB must use the protected production Hyperdrive binding");
  }
  return expected;
}

function assertJobsDelivery(expected, live) {
  const drift = detectTriggerDrift(expected, live);
  for (const queue of Object.keys(expected.queues)) {
    if (live.deliveryPaused?.[queue] !== false) drift.push(`${queue}: delivery is not active`);
  }
  if (drift.length) throw new Error(drift.join("\n"));
}

function assertJobsReleaseVersion(deployments, { expected, rollback }) {
  if (liveVersion(deployments) !== expected) {
    throw new Error("Serving Jobs version differs from the reviewed expected_version");
  }
  if (rollback && previousVersion(deployments) !== rollback) {
    throw new Error("Jobs rollback target is not the previous single 100% version");
  }
}

function readMetadata(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Jobs Wrangler metadata is not valid JSON");
  }
}

function jobsVersion(run, versionId, requiredSecrets = []) {
  const raw = run(["versions", "view", versionId, "--name", JOBS_SCRIPT, "--json"]);
  const version = readMetadata(raw);
  const sha = version?.annotations?.["workers/tag"];
  if (version?.id !== versionId || typeof sha !== "string" || !SHA.test(sha)) {
    throw new Error("Requested Jobs version must report its ID and exact commit tag");
  }
  const secrets = parseVersionSecretNames(raw);
  const missing = new Set(missingRequiredSecrets(secrets));
  for (const name of requiredSecrets) if (!secrets.has(name)) missing.add(name);
  if (missing.size) {
    throw new Error(`Jobs version is missing required secret(s): ${[...missing].join(", ")}`);
  }
  return { sha, secrets };
}

function jobsGdaBindings(raw) {
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error("Invalid production Game Data API configuration");
  }
  if (
    config?.GDA_API_URL !== PRODUCTION_GDA_ORIGIN ||
    typeof config.GDA_API_KEY !== "string" ||
    !config.GDA_API_KEY.trim()
  ) {
    throw new Error("Jobs requires the pinned Game Data API origin and a key");
  }
  return { GDA_API_URL: config.GDA_API_URL, GDA_API_KEY: config.GDA_API_KEY };
}

function uploadJobs(run, uploadEnv, rawGdaConfig) {
  const args = ["versions", "upload", ...PRODUCTION_CONFIG, "--tag", uploadEnv.DEPLOY_SHA];
  if (rawGdaConfig === undefined) return run(args, uploadEnv);
  const secrets = jobsGdaBindings(rawGdaConfig);
  const scratch = mkdtempSync(join(tmpdir(), "jobs-gda-"));
  try {
    const file = join(scratch, "secrets.json");
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
    return run([...args, "--secrets-file", file], uploadEnv);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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

export async function changeVersion(env, request, { execute = wrangler, fetchImpl = fetch } = {}) {
  if (!request.rollback) assertProductionHold(env);
  assertProductionCredentials(env);
  const {
    WRANGLER_OUTPUT_FILE_PATH: output,
    GITHUB_TOKEN: token,
    JOBS_PROVISION_GDA: provisionGda,
    JOBS_GDA_CONFIG: rawGdaConfig,
    ...wranglerEnv
  } = env;
  const jobsConfig = readWranglerConfig(readFileSync(CONFIG, "utf8"));
  const vars = jobsConfig.env.production.vars;
  const requiresGda =
    vars.DEALS_HUB_ENABLED === "true" &&
    Boolean(JSON.parse(vars.DEALS_PRODUCT_MAP ?? "{}").indiegala);
  if (provisionGda === "true" && (request.rollback || !requiresGda)) {
    throw new Error("Only a Jobs version configured for IndieGala can add Game Data API bindings");
  }
  // Only upload gets the receipt path. Wrangler writes a session record even for reads.
  const run = (args, uploadEnv = wranglerEnv) => execute("hono", args, uploadEnv);
  const deployments = () =>
    readMetadata(run(["deployments", "list", "--name", JOBS_SCRIPT, "--json"]));
  const expected = jobsReleaseTopology(
    readWranglerConfig(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")),
    jobsConfig,
  );
  const topology = async () => {
    const live = await fetchLiveState({
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.CLOUDFLARE_API_TOKEN,
      expected,
      includeDeliveryState: true,
      fetchImpl,
    });
    assertJobsDelivery(expected, live);
  };
  await topology();
  assertJobsReleaseVersion(deployments(), request);
  let version = request.rollback;
  const requiredSecrets = !version && requiresGda ? [...GDA_BINDINGS] : [];
  if (!version) {
    const { sha: currentSha, secrets } = jobsVersion(run, request.expected);
    requiredSecrets.push(...secrets);
    await checkPromotionAncestry(
      { ...env, INPUT_SHA: "", LIVE_SHA: currentSha },
      { fetchImpl, refusal: "Jobs candidate must include the serving commit" },
    );
    const { unsafe } = await rollbackCompatibility({
      repository: env.GITHUB_REPOSITORY,
      targetSha: env.DEPLOY_SHA,
      previousSha: currentSha,
      token,
      fetchImpl,
    });
    if (unsafe.length) {
      throw new Error(`Jobs rollback version is incompatible with ${unsafe.join(", ")}`);
    }
    if (!output || existsSync(output)) throw new Error("Jobs upload receipt path must be unused");
    uploadJobs(
      run,
      { ...wranglerEnv, WRANGLER_OUTPUT_FILE_PATH: output },
      provisionGda === "true" ? (rawGdaConfig ?? "") : undefined,
    );
    version = uploadedWorkerVersion(readWranglerOutput(output), {
      target: JOBS_SCRIPT,
      environment: "production",
    });
  }
  if (
    version === request.expected ||
    jobsVersion(run, version, requiredSecrets).sha !== env.DEPLOY_SHA
  ) {
    throw new Error("Jobs candidate SHA must match the target version's commit tag");
  }
  // Recheck the live pointer and transport immediately before touching allocation.
  await topology();
  assertJobsReleaseVersion(deployments(), request);
  if (!request.rollback) assertProductionHold(env);
  console.log(`Jobs allocation target ${version}; current ${request.expected}`);
  run(["versions", "deploy", `${version}@100%`, ...PRODUCTION_CONFIG, "--yes"]);
  assertJobsReleaseVersion(deployments(), { expected: version });
  await topology();
  await readLiveProductionLedger({ fetchImpl });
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
