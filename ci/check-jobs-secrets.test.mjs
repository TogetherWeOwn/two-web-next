import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { secretListArgs } from "./check-jobs-secrets.mjs";

function runCheck(t, cloudflareEnv, ...args) {
  const bin = mkdtempSync(join(tmpdir(), "jobs-secrets-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(
    join(bin, "npx"),
    `#!${process.execPath}
const flag = process.argv.indexOf("--env");
const env = flag === -1 ? process.env.CLOUDFLARE_ENV : process.argv[flag + 1];
const names = ["BOT_ENDPOINT_URL", "BOT_KEY_ID"];
if (env === "production") {
  names.push("BOT_SHARED_SECRET", "TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET");
} else if (env !== "") {
  process.exit(2);
}
console.log(JSON.stringify(names.map(name => ({ name }))));
`,
    { mode: 0o755 },
  );
  return spawnSync(process.execPath, ["ci/check-jobs-secrets.mjs", ...args], {
    cwd: new URL("../", import.meta.url),
    env: { PATH: bin, CLOUDFLARE_ENV: cloudflareEnv },
    encoding: "utf8",
  });
}

test("the default checks staging even with CLOUDFLARE_ENV=production", (t) => {
  const result = runCheck(t, "production");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Missing jobs Worker secret\(s\): BOT_SHARED_SECRET/);
  assert.deepEqual(secretListArgs().slice(-2), ["--env", ""]);
});

test("explicit production overrides the inherited environment", (t) => {
  const result = runCheck(t, "preview", "--env=production");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Jobs Worker secrets present: .*BOT_SHARED_SECRET/);
});

test("unknown environments are rejected", (t) => {
  assert.equal(runCheck(t, "production", "--env=preview").status, 2);
  assert.throws(() => secretListArgs("preview"), /unknown environment/);
});
