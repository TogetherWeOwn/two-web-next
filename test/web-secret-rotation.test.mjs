import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WEB_SECRETS, webSecretUpdates } from "../ci/web-secret-updates.mjs";

const COMMIT = "a".repeat(40);
const TAG = `${COMMIT}-42-1`;
const PREV = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const VALUE = "synthetic-session-secret-0123456789";
const UPDATES = JSON.stringify({ SESSION_SECRET: VALUE });

const temporary = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Runs the real scripts/deploy.sh. Commands that build, reach a database or reach
// Cloudflare are replaced, and record what they were given.
function deploy(env) {
  const dir = mkdtempSync(join(tmpdir(), "web-secret-rotation-"));
  temporary.push(dir);
  const bin = join(dir, "bin");
  const calls = join(dir, "calls.jsonl");
  mkdirSync(bin);
  writeFileSync(calls, "");
  const command = (name, body) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };
  command("git", `#!/bin/sh\necho ${COMMIT}\n`);
  command("sleep", "#!/bin/sh\n");
  command(
    "npx",
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = args.indexOf("--secrets-file");
const call = { command: "npx", args, leaked: "WEB_SECRET_UPDATES" in process.env };
if (at !== -1) {
  call.file = args[at + 1];
  call.mode = (fs.statSync(call.file).mode & 0o777).toString(8);
  call.secrets = JSON.parse(fs.readFileSync(call.file, "utf8"));
}
fs.appendFileSync(process.env.CALLS, JSON.stringify(call) + "\\n");
const text = args.join(" ");
if (text.startsWith("wrangler deployments list --env")) {
  console.log(JSON.stringify([{ created_on: "2026-12-25", versions: [{ version_id: "${PREV}", percentage: 100 }] }]));
} else if (text.startsWith("wrangler versions list")) {
  console.log(JSON.stringify([{ id: "${NEW}", annotations: { "workers/tag": "${TAG}" } }]));
}
`,
  );
  command(
    "npm",
    `#!${process.execPath}
require("node:fs").appendFileSync(process.env.CALLS, JSON.stringify({
  command: "npm", args: process.argv.slice(2), leaked: "WEB_SECRET_UPDATES" in process.env,
}) + "\\n");
`,
  );
  command(
    "node",
    `#!/bin/sh
case "$1" in
  -e | ci/web-secret-updates.mjs | ci/gradual-promote/gradual-promote.mjs) exec "${process.execPath}" "$@" ;;
  bin/smoke.mjs) exit "\${SMOKE_STATUS:-0}" ;;
esac
`,
  );
  const result = spawnSync("bash", ["scripts/deploy.sh", COMMIT], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      CALLS: calls,
      CLOUDFLARE_API_TOKEN: "synthetic",
      CLOUDFLARE_ACCOUNT_ID: "synthetic",
      PRODUCTION_DATABASE_URL: "synthetic",
      PRODUCTION_MIGRATION_IDENTITY_SHA256: "synthetic",
      GITHUB_RUN_ID: "42",
      ...env,
    },
  });
  const made = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    calls: made,
    upload: made.find(({ args }) => args.join(" ").startsWith("wrangler versions upload")),
    wrangler: made.filter(({ command }) => command === "npx").map(({ args }) => args.join(" ")),
  };
}

const rotate = { ROTATE_WEB_SECRETS: "true", WEB_SECRET_NAMES: "SESSION_SECRET" };

describe("operation=rotate-web-secrets", () => {
  it("ships the new value in a version that keeps the commit tag, then promotes it", () => {
    const run = deploy({ ...rotate, WEB_SECRET_UPDATES: UPDATES });
    expect(run.status, run.output).toBe(0);
    expect(run.upload.secrets).toEqual({ SESSION_SECRET: VALUE });
    expect(run.upload.args).toEqual(expect.arrayContaining(["--tag", TAG]));
    expect(run.wrangler.filter((line) => line.includes("versions deploy"))).toEqual([
      expect.stringContaining(`${PREV}@95 ${NEW}@5`),
      expect.stringContaining(`${PREV}@50 ${NEW}@50`),
      expect.stringContaining(`${NEW}@100`),
    ]);
    expect(run.output).toContain("changed web Worker secrets: SESSION_SECRET");
  });

  it("keeps the value out of the log, arguments, environment and disk", () => {
    const run = deploy({ ...rotate, WEB_SECRET_UPDATES: UPDATES });
    expect(run.output).not.toContain(VALUE);
    expect(JSON.stringify(run.calls.map(({ args }) => args))).not.toContain(VALUE);
    expect(run.calls.filter(({ leaked }) => leaked)).toEqual([]);
    expect(run.upload.mode).toBe("600");
    expect(existsSync(run.upload.file)).toBe(false);
  });

  it("says after a failed promotion that the old value is live and the new one can still ship", () => {
    const run = deploy({ ...rotate, WEB_SECRET_UPDATES: UPDATES, SMOKE_STATUS: "1" });
    expect(run.status).not.toBe(0);
    expect(run.wrangler.at(-1)).toContain(`wrangler rollback ${PREV}`);
    expect(run.output).toContain("That version has the old secret values");
    expect(run.output).toContain("The next deploy can still ship the new ones");
  });

  it.each([
    ["the Environment secret is not set", { WEB_SECRET_UPDATES: "" }],
    ["an earlier update is still there", { WEB_SECRET_UPDATES: '{"STEAM_WEB_API_KEY":"old"}' }],
    ["no name was typed", { WEB_SECRET_UPDATES: UPDATES, WEB_SECRET_NAMES: "" }],
  ])("stops before it builds or uploads when %s", (_case, env) => {
    const run = deploy({ ...rotate, ...env });
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("Refusing to change web Worker secrets");
    expect(run.calls).toEqual([]);
  });

  it("leaves secrets alone on an ordinary deploy", () => {
    const run = deploy({ ROTATE_WEB_SECRETS: "false", WEB_SECRET_NAMES: "" });
    expect(run.status, run.output).toBe(0);
    expect(run.upload.args).not.toContain("--secrets-file");
    expect(run.upload.args).toEqual(expect.arrayContaining(["--tag", TAG]));
  });

  it("refuses names typed for an ordinary deploy", () => {
    const run = deploy({ ROTATE_WEB_SECRETS: "false", WEB_SECRET_NAMES: "SESSION_SECRET" });
    expect(run.status).toBe(2);
    expect(run.calls).toEqual([]);
  });
});

describe("web secret updates", () => {
  const GDA_API_URL = "https://game-data-api-production.5150.workers.dev";

  it.each([
    ["docs/config.md", "**Accepted names:**"],
    ["docs/runbook.md", "It accepts only "],
  ])("accepts exactly the names that %s lists", (file, start) => {
    const text = readFileSync(file, "utf8");
    const at = text.indexOf(start);
    expect(at).toBeGreaterThan(-1);
    const sentence = text.slice(at, text.indexOf(".", at + start.length));
    expect([...sentence.matchAll(/`([A-Z_]+)`/g)].map(([, name]) => name)).toEqual([
      ...WEB_SECRETS,
    ]);
  });

  it("accepts pairs in any order", () => {
    const twitch = { TWITCH_CLIENT_ID: "id", TWITCH_CLIENT_SECRET: "secret" };
    expect(
      webSecretUpdates(JSON.stringify(twitch), "TWITCH_CLIENT_SECRET, TWITCH_CLIENT_ID"),
    ).toEqual(twitch);
    const gda = { GDA_API_URL, GDA_API_KEY: "key" };
    expect(webSecretUpdates(JSON.stringify(gda), "GDA_API_KEY GDA_API_URL")).toEqual(gda);
    const off = { GDA_ENABLED: "false" };
    expect(webSecretUpdates(JSON.stringify(off), "GDA_ENABLED")).toEqual(off);
  });

  it.each([
    ["a name that is not a web secret", { QA_AUTH_TOKEN: "x" }],
    ["a short session secret", { SESSION_SECRET: "x".repeat(31) }],
    ["a value with a line break", { DISCORD_CLIENT_SECRET: "x\n" }],
    ["a null, which Wrangler would skip", { DISCORD_CLIENT_SECRET: null }],
    ["an empty value", { ALERT_STOP_SECRET: "" }],
    ["GDA_ENABLED true without the address", { GDA_ENABLED: "true" }],
    ["a Game Data API key without its address", { GDA_API_KEY: "x" }],
    ["another Game Data API address", { GDA_API_KEY: "x", GDA_API_URL: `${GDA_API_URL}.example` }],
  ])("refuses %s", (_case, updates) => {
    const names = Object.keys(updates).join();
    expect(() => webSecretUpdates(JSON.stringify(updates), names)).toThrow();
  });

  it.each([`{"SESSION_SECRET":"${VALUE}"`, `{"${VALUE}":"SESSION_SECRET"}`, `"${VALUE}"`])(
    "does not quote a malformed update",
    (updates) => {
      let message = "";
      try {
        webSecretUpdates(updates, "SESSION_SECRET");
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("PRODUCTION_WORKER_SECRET_UPDATES");
      expect(message).not.toContain(VALUE);
    },
  );
});
