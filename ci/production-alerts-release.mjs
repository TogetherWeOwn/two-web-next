import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { parseVersionSecretNames } from "./check-production-secrets.mjs";
import {
  assertProductionCredentials,
  assertRollbackVersionId,
  checkProductionGate,
  checkPromotionAncestry,
  requireStagingEvidence,
} from "./production-deploy-gate.mjs";
import { liveVersion, rollbackAction } from "./rollback-target.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const WORKER = "two-web-next-alerts-production";

export function assertAlertsTarget(config) {
  const target = config.env?.production;
  const logs = target?.observability?.logs;
  const allowedFields = new Set([
    "name",
    "workers_dev",
    "preview_urls",
    "observability",
    "triggers",
    "durable_objects",
    "migrations",
    "vars",
  ]);
  const aggregator = { bindings: [{ name: "ALERT_AGGREGATOR", class_name: "AlertAggregator" }] };
  const migrations = [{ tag: "v1", new_sqlite_classes: ["AlertAggregator"] }];
  if (
    config.main !== "worker.ts" ||
    target?.name !== WORKER ||
    Object.keys(target).some((key) => !allowedFields.has(key)) ||
    !isDeepStrictEqual(target.durable_objects, aggregator) ||
    !isDeepStrictEqual(target.migrations, migrations) ||
    !isDeepStrictEqual(target.vars, { UPTIME_URL: "https://togetherweown.com/up" }) ||
    !isDeepStrictEqual(target.triggers, { crons: ["* * * * *"] }) ||
    target.workers_dev !== false ||
    target.preview_urls !== false ||
    target.observability?.enabled !== true ||
    target.observability.traces?.enabled !== false ||
    logs?.enabled !== true ||
    logs.persist !== true ||
    logs.invocation_logs !== true ||
    logs.head_sampling_rate !== 1 ||
    config.route != null ||
    config.routes?.length ||
    config.tail_consumers?.length
  ) {
    throw new Error("Candidate does not match the route-free production Alerts Worker");
  }
}

async function qualify(env, rollback) {
  if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    env.GITHUB_REPOSITORY !== "TogetherWeOwn/two-web-next"
  ) {
    throw new Error("Alerts release requires dispatch on this repository's protected main");
  }
  assertRollbackVersionId(env.EXPECTED_VERSION, "expected_version");
  if (rollback) {
    assertRollbackVersionId(env.ROLLBACK_VERSION, "rollback_version");
    if (env.EXPECTED_VERSION === env.ROLLBACK_VERSION)
      throw new Error("Rollback versions must differ");
  } else if (env.ROLLBACK_VERSION) {
    throw new Error("A deploy dispatch cannot supply a rollback version");
  }
  const ci = await checkProductionGate({ ...env, INPUT_SHA: env.DEPLOY_SHA }, fetch, { rollback });
  await checkPromotionAncestry(
    { ...env, INPUT_SHA: "", LIVE_SHA: ci.sha, DEPLOY_SHA: env.GITHUB_SHA },
    { refusal: "Alerts candidate must be an ancestor of the protected main dispatch" },
  );
  if (!rollback) {
    assertAlertsTarget(readWranglerConfig(readFileSync("tail/wrangler.jsonc", "utf8")));
    const staging =
      ci.staging ??
      (await requireStagingEvidence(
        { repository: env.GITHUB_REPOSITORY, sha: ci.sha },
        { token: env.GITHUB_TOKEN, allowManual: true },
      ));
    console.log(JSON.stringify({ sha: ci.sha, staging }));
  }
}

function wrangler(...args) {
  return execFileSync("npx", ["--no-install", "wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 120_000,
  });
}

function deployments() {
  return JSON.parse(wrangler("deployments", "list", "--name", WORKER, "--json"));
}

function versionWithPager(version) {
  const stdout = wrangler("versions", "view", version, "--name", WORKER, "--json");
  if (!parseVersionSecretNames(stdout).has("OPS_ALERT_WEBHOOK_URL")) {
    throw new Error("Alerts Worker version is missing its pager secret binding");
  }
  return JSON.parse(stdout);
}

async function execute(env, rollback) {
  assertProductionCredentials(env);
  const { EXPECTED_VERSION: expected, ROLLBACK_VERSION: target, DEPLOY_SHA: sha } = env;
  const previous = deployments();
  if (rollback) {
    if (rollbackAction(previous, { expected, target }) === "rollback") {
      versionWithPager(target);
      wrangler("rollback", target, "--name", WORKER);
    }
    if (liveVersion(deployments()) !== target) throw new Error("Alerts rollback readback failed");
    console.log(JSON.stringify({ worker: WORKER, restored_version: target }));
    return;
  }
  if (liveVersion(previous) !== expected) throw new Error("Alerts rollback pointer is stale");
  versionWithPager(expected);
  console.log(JSON.stringify({ worker: WORKER, rollback_version: expected }));
  const tag = `${sha}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  wrangler("deploy", "--config", "tail/wrangler.jsonc", "--env", "production", "--tag", tag);
  const version = liveVersion(deployments());
  if (version === expected || versionWithPager(version).annotations?.["workers/tag"] !== tag) {
    throw new Error("Alerts deployment readback did not match the candidate tag");
  }
  console.log(JSON.stringify({ worker: WORKER, sha, version, tag }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [stage, operation] = process.argv.slice(2);
    if (!["qualify", "execute"].includes(stage) || !["deploy", "rollback"].includes(operation))
      throw new Error("Usage: production-alerts-release.mjs qualify|execute deploy|rollback");
    const rollback = operation === "rollback";
    await qualify(process.env, rollback);
    if (stage === "execute") await execute(process.env, rollback);
  } catch (error) {
    // Child process errors can contain Wrangler output. Print fixed metadata only.
    console.error(`::error::${error.cmd ? "Alerts Wrangler command failed" : error.message}`);
    process.exitCode = 1;
  }
}
