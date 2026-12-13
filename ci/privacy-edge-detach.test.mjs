import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { detachPrivacy } from "./privacy-edge-detach.mjs";

const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "fixture" };
const config = JSON.parse(
  readFileSync(new URL("../edge/wrangler.privacy.jsonc", import.meta.url), "utf8"),
);

function failure(status, ...errors) {
  return Response.json({ success: false, errors }, { status });
}

for (const [name, response] of [
  ["absent Worker", failure(404, { code: 10007 })],
  ["absent route", failure(404, { message: "Route not found" })],
]) {
  test(`${name} logs a no-op`, async () => {
    const message = await detachPrivacy(env, async () => response);
    assert.match(message, /already absent/);
  });
}

test("deletes only the privacy Worker without force, even if its route is already removed", async () => {
  const calls = [];
  const message = await detachPrivacy(env, async (url, options) => {
    calls.push(url);
    assert.equal(options.method, "DELETE");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer fixture");
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(calls, [
    `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${config.name}`,
  ]);
  assert.match(message, /deleted/);
});

for (const status of [401, 403, 429, 500, 503]) {
  test(`HTTP ${status} fails even with a missing Worker code`, async () => {
    await assert.rejects(
      detachPrivacy(env, async () => failure(status, { code: 10007 })),
      new RegExp(`HTTP ${status}`),
    );
  });
}

test("unexpected and mixed errors, malformed replies and network failures propagate", async () => {
  for (const response of [
    failure(404, { code: 99999, message: "Route not found" }),
    failure(404, { code: 10007 }, { code: 99999 }),
    failure(404, { message: "Account not found" }),
    failure(200, { code: 10007 }),
    new Response("Not Found", { status: 404 }),
    new Response("not JSON"),
  ]) {
    await assert.rejects(detachPrivacy(env, async () => response));
  }
  await assert.rejects(
    detachPrivacy(env, async () => {
      throw new Error("offline");
    }),
    /offline/,
  );
});

test("rollback checks credentials first and verifies the detached document after either success", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/deploy-production.yml", import.meta.url), "utf8"),
  );
  const step = workflow.jobs.deploy_production.steps.find(
    (s) => s.name === "Detach the privacy route for rollback",
  );
  assert.deepEqual(step.run.trim().split("\n"), [
    "node ci/production-deploy-gate.mjs --credentials",
    "node ci/privacy-edge-detach.mjs",
    "node ci/privacy-edge-smoke.mjs detached",
  ]);
});

test("the workflow command distinguishes a missing resource from access and server failures", () => {
  for (const status of [404, 403, 500]) {
    const mock = `globalThis.fetch = async () => Response.json(
      {success: false, errors: [{code: 10007}]}, {status: ${status}}
    );`;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(mock)}`,
        "ci/privacy-edge-detach.mjs",
      ],
      { env, cwd: new URL("../", import.meta.url), encoding: "utf8" },
    );
    if (status === 404) {
      assert.equal(result.status, 0);
      assert.match(result.stdout, /already absent/);
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(`HTTP ${status}`));
    }
  }
});
