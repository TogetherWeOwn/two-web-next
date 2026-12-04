import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  detectTriggerDrift,
  fetchLiveState,
  JOBS_SCRIPT,
  readExpectedTopology,
  WEB_SCRIPT,
} from "./check-production-triggers.mjs";
import { readGitHubMetadataJson } from "./github-metadata-json.mjs";
import {
  assertJobsAttachHold,
  checkProductionGate,
  checkPromotionAncestry,
  readLiveProductionCommit,
} from "./production-deploy-gate.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const ACTIVE_RUN_STATUSES = ["queued", "waiting", "in_progress", "pending", "requested"];

export async function assertLiveJobsCandidate(sha, options) {
  if ((await readLiveProductionCommit(options)) !== sha) {
    throw new Error("Jobs candidate must match the commit serving production /up");
  }
}

export function assertJobsTopology(expected, live, attached) {
  const crons = expected.scripts[JOBS_SCRIPT].crons;
  if (
    JSON.stringify(live.schedules[WEB_SCRIPT]) !== JSON.stringify(crons) ||
    (!attached && live.schedules[JOBS_SCRIPT] !== null && live.schedules[JOBS_SCRIPT]?.length !== 0)
  ) {
    throw new Error("Unexpected production schedules during Jobs attach");
  }
  for (const queue of Object.keys(expected.queues)) {
    if (
      live.deliveryPaused?.[queue] !== true ||
      (!attached && live.consumers[queue]?.length !== 0)
    ) {
      throw new Error(`Unexpected delivery or consumer state during Jobs attach on ${queue}`);
    }
  }
  if (attached) {
    // Web's crons intentionally overlap until the operator clears them in step 5.
    const scripts = { ...expected.scripts, [WEB_SCRIPT]: { crons } };
    const drift = detectTriggerDrift({ ...expected, scripts }, live);
    if (drift.length) throw new Error(drift.join("\n"));
  }
}

async function assertNoCompetingRuns(repository, token) {
  const get = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Jobs release evidence unreadable (HTTP ${response.status})`);
    return readGitHubMetadataJson(response.body);
  };
  const activeRuns = async (workflow) =>
    (
      await Promise.all(
        ACTIVE_RUN_STATUSES.map(async (status) => {
          const { total_count, workflow_runs } = await get(
            `/actions/workflows/${workflow}/runs?status=${status}&per_page=100`,
          );
          if (!Array.isArray(workflow_runs) || workflow_runs.length !== total_count) {
            throw new Error(`Incomplete ${workflow} activity evidence`);
          }
          return workflow_runs;
        }),
      )
    ).flat();
  if ((await activeRuns("deploy-production.yml")).length)
    throw new Error("Web production deployment is in flight");
  for (const { id } of await activeRuns("db-migrate.yml")) {
    if (!Number.isSafeInteger(id)) throw new Error("Invalid migration run ID");
    const { jobs } = await get(`/actions/runs/${id}/jobs?filter=latest&per_page=100`);
    if (
      !jobs?.some(
        (job) => job.name === "production-scope-preflight" && job.conclusion === "skipped",
      )
    ) {
      throw new Error("Production migration is in flight or an active migration target is unknown");
    }
  }
}

async function checkRelease(env) {
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REF_PROTECTED !== "true") {
    throw new Error("Jobs attach requires workflow_dispatch on protected main");
  }
  const ci = await checkProductionGate(env, fetch, { jobsAttach: true });
  const { sha } = ci;
  await checkPromotionAncestry(
    { ...env, INPUT_SHA: "", LIVE_SHA: sha, DEPLOY_SHA: env.GITHUB_SHA },
    { refusal: "Jobs candidate must be an ancestor of the protected main dispatch" },
  );
  await assertLiveJobsCandidate(sha);
  await assertNoCompetingRuns(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
  assertJobsAttachHold(env);
  console.log(JSON.stringify(ci));
}

async function checkTransport(env, attached) {
  assertJobsAttachHold(env);
  const webConfig = readWranglerConfig(readFileSync("wrangler.jsonc", "utf8"));
  const jobsConfig = readWranglerConfig(readFileSync("wrangler.jobs.jsonc", "utf8"));
  if (
    [jobsConfig, jobsConfig.env?.production].some(
      (config) =>
        config == null ||
        config.route != null ||
        (config.routes != null && (!Array.isArray(config.routes) || config.routes.length !== 0)),
    )
  ) {
    throw new Error("Jobs attach requires a route-free Jobs configuration");
  }
  const expected = readExpectedTopology({ webConfig, jobsConfig });
  const live = await fetchLiveState({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    token: env.CLOUDFLARE_API_TOKEN,
    expected,
    includeDeliveryState: true,
  });
  assertJobsTopology(expected, live, attached);
  assertJobsAttachHold(env);
  console.log(`Production Jobs ${attached ? "post-attach" : "detached"} trigger check passed`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "release") await checkRelease(process.env);
    else if (process.argv[2] === "detached") await checkTransport(process.env, false);
    else if (process.argv[2] === "attached") await checkTransport(process.env, true);
    else throw new Error("Unknown production Jobs attach check");
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
