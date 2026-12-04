import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  fetchLiveState,
  JOBS_SCRIPT,
  readExpectedTopology,
  WEB_SCRIPT,
} from "./check-production-triggers.mjs";
import { readGitHubMetadataJson } from "./github-metadata-json.mjs";
import {
  assertProductionProtection,
  assertProductionRequest,
  autoApproveEnabled,
  checkPromotionAncestry,
  requireStagingEvidence,
} from "./production-deploy-gate.mjs";
import { requireSuccessfulMainPushCi } from "./staging-deploy-gate.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const MAX_HOLD_MS = 2 * 60 * 60 * 1000;
const HOLD_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ACTIVE_RUN_STATUSES = ["queued", "waiting", "in_progress", "pending", "requested"];

export function assertJobsAttachHold(env, nowMs = Date.now()) {
  const hold = env.PRODUCTION_HOLD_UNTIL ?? "";
  const until = Date.parse(hold);
  if (
    hold !== env.HANDOFF_HOLD_UNTIL ||
    !HOLD_FORMAT.test(hold) ||
    !Number.isFinite(until) ||
    new Date(until).toISOString() !== hold.replace(/Z$/, ".000Z") ||
    until <= nowMs ||
    until - nowMs > MAX_HOLD_MS
  ) {
    throw new Error("Jobs attach requires the matching active production hold, at most 2h ahead");
  }
}

export function assertDetachedJobsTopology(expected, live) {
  if (
    JSON.stringify(live.schedules[WEB_SCRIPT]) !==
      JSON.stringify(expected.scripts[JOBS_SCRIPT].crons) ||
    (live.schedules[JOBS_SCRIPT] !== null && live.schedules[JOBS_SCRIPT]?.length !== 0)
  ) {
    throw new Error("Jobs attach requires both live crons to still belong to the web Worker");
  }
  for (const queue of Object.keys(expected.queues)) {
    if (live.deliveryPaused?.[queue] !== true || live.consumers[queue]?.length !== 0) {
      throw new Error(`Jobs attach requires ${queue} to be paused with zero consumers`);
    }
  }
}

async function assertNoCompetingRuns(get) {
  const conflicts = await Promise.all(
    ["deploy-production.yml", "db-migrate.yml"].flatMap((workflow) =>
      ACTIVE_RUN_STATUSES.map(async (status) => {
        const { total_count: total, workflow_runs: runs } = await get(
          `/actions/workflows/${workflow}/runs?status=${status}&per_page=100`,
        );
        if (
          !Array.isArray(runs) ||
          runs.length !== total ||
          !runs.every((run) => Number.isSafeInteger(run.id))
        ) {
          throw new Error(`Incomplete ${workflow} activity evidence`);
        }
        if (workflow === "deploy-production.yml") return runs.length > 0;
        const production = await Promise.all(
          runs.map(async ({ id }) => {
            const { jobs } = await get(`/actions/runs/${id}/jobs?filter=latest&per_page=100`);
            // A queued run with no jobs is also unknown. Only a skipped production
            // preflight conclusively identifies an active staging migration.
            return !jobs?.some(
              (job) => job.name === "production-scope-preflight" && job.conclusion === "skipped",
            );
          }),
        );
        return production.some(Boolean);
      }),
    ),
  );
  if (conflicts.some(Boolean)) throw new Error("A production deployment or migration is in flight");
}

async function checkRelease(env) {
  assertProductionRequest(env);
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REF_PROTECTED !== "true") {
    throw new Error("Jobs attach requires workflow_dispatch on protected main");
  }
  assertJobsAttachHold(env);
  const sha = env.DEPLOY_SHA;
  if (
    !/^[0-9a-f]{40}$/.test(sha ?? "") ||
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== sha
  ) {
    throw new Error("Jobs attach requires the exact SHA checkout");
  }
  const repository = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN;
  if (repository !== "TogetherWeOwn/two-web-next" || !token)
    throw new Error("Missing release repository or Actions token");
  const get = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Jobs release evidence unreadable (HTTP ${response.status})`);
    return readGitHubMetadataJson(response.body);
  };
  assertProductionProtection(await get("/environments/production"), {
    autoApprove: autoApproveEnabled(env),
  });
  await checkPromotionAncestry(
    { ...env, INPUT_SHA: "", LIVE_SHA: sha, DEPLOY_SHA: env.GITHUB_SHA },
    { refusal: "Jobs candidate must be an ancestor of the protected main dispatch" },
  );
  const ci = await requireSuccessfulMainPushCi({ repository, sha }, { token });
  const staging = await requireStagingEvidence({ repository, sha }, { token });
  await assertNoCompetingRuns(get);
  assertJobsAttachHold(env);
  console.log(JSON.stringify({ sha, ci, staging }));
}

async function checkDetachedQueues(env) {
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
  assertDetachedJobsTopology(expected, live);
  assertJobsAttachHold(env);
  console.log("Both production queues are paused and detached. Both crons still belong to web.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "release") await checkRelease(process.env);
    else if (process.argv[2] === "detached") await checkDetachedQueues(process.env);
    else throw new Error("Choose the Jobs attach release or detached preflight");
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
