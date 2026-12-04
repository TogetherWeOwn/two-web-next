import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  checkProductionGate,
  checkPromotionAncestry,
  requireStagingEvidence,
} from "./production-deploy-gate.mjs";
import {
  assertRollbackDrillGreen,
  liveVersion,
  previousVersion,
  rollbackAction,
} from "./rollback-target.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const WORKER = "two-web-next-alerts-production";
const CONFIG = "tail/wrangler.jsonc";

export function assertAlertsTarget(config) {
  const target = {
    name: WORKER,
    workers_dev: false,
    preview_urls: false,
    observability: { enabled: true, traces: { enabled: false } },
    vars: { UPTIME_URL: "https://togetherweown.com/up" },
    triggers: { crons: ["* * * * *"] },
    durable_objects: { bindings: [{ name: "ALERT_AGGREGATOR", class_name: "AlertAggregator" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["AlertAggregator"] }],
  };
  const shared = ["$schema", "env", "main", "compatibility_date", ...Object.keys(target)];
  assert.ok(
    config.main === "worker.ts" &&
      Object.keys(config).every((key) => shared.includes(key)) &&
      isDeepStrictEqual(config.env?.production, target),
    "Candidate does not match the route-free production Alerts Worker",
  );
}

function wrangler(...args) {
  try {
    const output = execFileSync("npx", ["--no-install", "wrangler", ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_TOKEN: undefined },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 120_000,
    });
    if (args.includes("--json")) return JSON.parse(output);
  } catch {
    throw new Error("Alerts Wrangler command or metadata read failed");
  }
}

export function updateAlerts({ expected, target, tag }, run = wrangler, log = console.log) {
  const deployments = () => run("deployments", "list", "--name", WORKER, "--json");
  const version = (id) => {
    const result = run("versions", "view", id, "--name", WORKER, "--json");
    assert.ok(
      result?.resources?.bindings?.some(
        ({ name, type }) => name === "OPS_ALERT_WEBHOOK_URL" && type === "secret_text",
      ),
      "Alerts pager binding missing",
    );
    return result;
  };
  const history = deployments();
  if (target) {
    assert.notEqual(expected, target, "Alerts version pins must differ");
    if (rollbackAction(history, { expected, target }) === "rollback") {
      assert.equal(
        previousVersion(history),
        target,
        "Alerts rollback target was not the previous serving version",
      );
      version(target);
      run("rollback", target, "--name", WORKER);
    }
    assert.equal(liveVersion(deployments()), target, "Alerts rollback readback failed");
    log(JSON.stringify({ worker: WORKER, restored_version: target }));
    return;
  }
  assert.equal(liveVersion(history), expected, "Alerts rollback pointer is stale");
  version(expected);
  log(JSON.stringify({ worker: WORKER, rollback_version: expected }));
  run("deploy", "--config", CONFIG, "--env", "production", "--tag", tag);
  const current = liveVersion(deployments());
  assert.ok(
    current !== expected && version(current).annotations?.["workers/tag"] === tag,
    "Alerts deployment readback did not match the candidate tag",
  );
  log(JSON.stringify({ worker: WORKER, version: current, tag }));
}

if (import.meta.main) {
  try {
    const env = process.env;
    const { EXPECTED_VERSION: expected, ROLLBACK_VERSION: target } = env;
    const rollback = Boolean(target);
    assert.ok(
      env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF_PROTECTED === "true",
      "Alerts release requires dispatch on protected main",
    );
    const sha = env.DEPLOY_SHA;
    const ci = await checkProductionGate({ ...env, INPUT_SHA: sha }, fetch, { rollback });
    await checkPromotionAncestry({
      ...env,
      INPUT_SHA: "",
      LIVE_SHA: sha,
      DEPLOY_SHA: env.GITHUB_SHA,
    });
    if (!rollback) {
      const access = { repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN };
      await assertRollbackDrillGreen(access);
      assertAlertsTarget(readWranglerConfig(readFileSync(CONFIG, "utf8")));
      const staging =
        ci.staging ??
        (await requireStagingEvidence(
          { repository: access.repository, sha },
          { token: access.token, allowManual: true },
        ));
      console.log(JSON.stringify({ sha, staging }));
    }
    updateAlerts({
      expected,
      target,
      tag: `${sha}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
    });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
