import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { main as checkProductionTriggers, WEB_SCRIPT } from "./check-production-triggers.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function readProfile(profile) {
  assert.ok(
    typeof profile?.enabled === "boolean" &&
      typeof profile.logs?.enabled === "boolean" &&
      typeof profile.traces?.enabled === "boolean",
    "Cloudflare returned an incomplete Worker observability profile",
  );
  return profile;
}

function fullTrafficVersion(deployment) {
  return deployment?.versions?.length === 1 && deployment.versions[0].percentage === 100
    ? deployment.versions[0].version_id
    : undefined;
}

export async function restoreProfile({ request, before, undoVersion, failedVersion }) {
  readProfile(before);
  if (undoVersion || failedVersion) {
    assert.ok(uuid.test(undoVersion) && uuid.test(failedVersion) && undoVersion !== failedVersion);
    const { deployments } = await request("deployments");
    const current = fullTrafficVersion(deployments?.[0]);
    assert.ok(
      current === failedVersion ||
        (current === undoVersion && fullTrafficVersion(deployments?.[1]) === failedVersion),
      "Production no longer serves the failed promotion or its immediate rollback",
    );
  }
  const { observability } = await request("settings");
  if (!isDeepStrictEqual(readProfile(observability), before)) {
    await request("script-settings", { observability: before });
  }
  const restored = readProfile((await request("settings")).observability);
  assert.ok(
    isDeepStrictEqual(restored, before),
    "Production observability restoration readback differs",
  );
}

async function main(mode, env = process.env) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  assert.ok(
    /^[0-9a-f]{32}$/.test(account ?? "") && token,
    "Production Cloudflare credentials required",
  );
  const request = async (path, body) => {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${WEB_SCRIPT}/${path}`,
      {
        method: body ? "PATCH" : "GET",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    assert.ok(response.ok, `Cloudflare ${path} failed with HTTP ${response.status}`);
    const data = await response.json();
    assert.ok(data.success === true && data.result, `Cloudflare ${path} returned no result`);
    return data.result;
  };

  if (mode === "capture") {
    const root = process.cwd();
    const config = readWranglerConfig(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
    if (config.env?.production?.observability?.traces?.enabled === true) {
      assert.deepEqual(
        config.env.production.triggers?.crons,
        [],
        "The traced apex must own no crons",
      );
      const drift = await checkProductionTriggers({
        root,
        env: { ...env, CF_ACCOUNT_ID: account },
      });
      assert.equal(drift.length, 0, `Production trigger drift: ${drift.join("; ")}`);
    }
    const before = readProfile((await request("settings")).observability);
    appendFileSync(env.GITHUB_OUTPUT, `profile=${JSON.stringify(before)}\n`);
    console.log("Captured production Worker observability before promotion.");
    return;
  }
  assert.ok(
    mode === "restore" || mode === "restore-after-rollback",
    "Unknown observability action",
  );
  if (mode === "restore-after-rollback") {
    assert.ok(env.OBSERVABILITY_UNDO_VERSION && env.OBSERVABILITY_FAILED_VERSION);
  }
  await restoreProfile({
    request,
    before: JSON.parse(env.OBSERVABILITY_BASELINE),
    undoVersion: env.OBSERVABILITY_UNDO_VERSION,
    failedVersion: env.OBSERVABILITY_FAILED_VERSION,
  });
  console.log("Verified the pre-promotion production Worker observability profile.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
