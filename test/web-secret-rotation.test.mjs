import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertHistory, WEB_SECRETS, webSecretUpdates } from "../ci/web-secret-updates.mjs";

const COMMIT = "a".repeat(40);
const TAG = `${COMMIT}-42-1`;
const version = (n) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const PREV = version(1);
const NEW = version(2);
const VALUE = "synthetic-session-secret-0123456789";
// Read once, so two IDs never become equal because the tests between them took long.
const LOADED = Date.now();
const updateId = (msAgo = 0) => new Date(LOADED - msAgo).toISOString().replace(/[-:]|\.\d+/g, "");
const ID = updateId(60_000);
const LATER_ID = updateId();
const stored = (secrets, id = ID) => JSON.stringify({ UPDATE_ID: id, ...secrets });
const UPDATES = stored({ SESSION_SECRET: VALUE });

const temporary = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Runs the real scripts/deploy.sh. Commands that build, reach a database or reach
// Cloudflare are replaced, and record what they were given. `npx wrangler` keeps the
// versions and the traffic, so one test can run several deploys after each other.
function production(
  secrets = ["SESSION_SECRET", "DISCORD_CLIENT_SECRET", "DISCORD_BOT_TOKEN"],
  jobsExports,
) {
  const dir = mkdtempSync(join(tmpdir(), "web-secret-rotation-"));
  temporary.push(dir);
  const bin = join(dir, "bin");
  const calls = join(dir, "calls.jsonl");
  const state = join(dir, "state.json");
  mkdirSync(bin);
  let script = "scripts/deploy.sh";
  if (jobsExports) {
    mkdirSync(join(dir, "scripts"));
    for (const path of [script, "scripts/leaderboard-gate.sh", "ci", "lib"]) {
      symlinkSync(resolve(path), join(dir, path));
    }
    script = join(dir, script);
    const jobs = { name: "two-web-jobs-production", exports: jobsExports };
    writeFileSync(join(dir, "wrangler.jobs.jsonc"), JSON.stringify({ env: { production: jobs } }));
  }
  const old = { id: PREV, values: {}, annotations: { "workers/tag": `${"b".repeat(40)}-41-1` } };
  writeFileSync(state, JSON.stringify({ secrets, versions: [old], traffic: { [PREV]: 100 } }));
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
const args = process.argv.slice(2).filter((arg) => arg !== "--no-install");
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const call = { command: "npx", args, leaked: "WEB_SECRET_UPDATES" in process.env };
const state = JSON.parse(fs.readFileSync(process.env.STATE, "utf8"));
const [, topic, action] = args;
if (after("--secrets-file")) {
  call.file = after("--secrets-file");
  call.mode = (fs.statSync(call.file).mode & 0o777).toString(8);
  call.secrets = JSON.parse(fs.readFileSync(call.file, "utf8"));
}
fs.appendFileSync(process.env.CALLS, JSON.stringify(call) + "\\n");
// Jobs has a separate version history and never receives web secrets.
if (after("--config") === "wrangler.jobs.jsonc") {
  if (call.secrets) process.exit(1);
  if (action === "upload") fs.writeFileSync(process.env.STATE + ".jobs", after("--tag"));
  if (action === "list") console.log(JSON.stringify([{ id: "${version(99)}", annotations: { "workers/tag": fs.readFileSync(process.env.STATE + ".jobs", "utf8") } }]));
  process.exit(0);
}
const versions = () => Object.entries(state.traffic).map(([version_id, percentage]) => ({ version_id, percentage }));
if (topic === "versions" && action === "upload") {
  const id = String(state.versions.length + 1).padStart(8, "0") + "-1111-4111-8111-111111111111";
  // Secrets that an upload leaves out come from the upload before it, live or not.
  const values = { ...state.versions.at(-1).values, ...call.secrets };
  state.versions.push({ id, values, annotations: { "workers/tag": after("--tag"), "workers/message": after("--message") } });
} else if (topic === "versions" && action === "list") {
  console.log(JSON.stringify(state.versions.slice(-10)));
} else if (topic === "versions" && action === "deploy") {
  state.traffic = Object.fromEntries(args.filter((arg) => arg.includes("@")).map((arg) => arg.split("@")).map(([id, share]) => [id, Number(share)]));
} else if (topic === "deployments" && action === "list") {
  console.log(JSON.stringify([{ created_on: "2026-12-25", versions: versions() }]));
} else if (topic === "deployments" && action === "status") {
  console.log(JSON.stringify({ versions: versions() }));
} else if (topic === "secret" && action === "list") {
  console.log(JSON.stringify(state.secrets.map((name) => ({ name }))));
} else if (topic === "rollback") {
  if (process.env.ROLLBACK_STATUS) process.exit(Number(process.env.ROLLBACK_STATUS));
  state.traffic = { [action]: 100 };
}
fs.writeFileSync(process.env.STATE, JSON.stringify(state));
`,
  );
  command(
    "npm",
    `#!${process.execPath}
require("node:fs").appendFileSync(process.env.CALLS, JSON.stringify({
  command: "npm", args: process.argv.slice(2), leaked: "WEB_SECRET_UPDATES" in process.env,
}) + "\\n");
process.exit(Number(process.env.NPM_STATUS ?? 0));
`,
  );
  // Cloudflare lists the newest version first, and up to 100. Wrangler shows only the last 10.
  writeFileSync(
    join(dir, "cloudflare.mjs"),
    `import { readFileSync } from "node:fs";
let namespaceRead = 0;
globalThis.fetch = async (url, { headers, method = "GET" }) => {
  if (method !== "GET" || headers.authorization !== "Bearer synthetic") return new Response("", { status: 403 });
  const namespaces = "https://api.cloudflare.com/client/v4/accounts/synthetic/workers/durable_objects/namespaces";
  if (url.startsWith(namespaces + "?")) {
    if (process.env.NAMESPACES_STATUS) return new Response("", { status: Number(process.env.NAMESPACES_STATUS) });
    const script = "two-web-jobs-production";
    const page = Number(new URL(url).searchParams.get("page") ?? 1);
    if (page === 1) namespaceRead++;
    const later = namespaceRead > 1 ? process.env.LATER_NAMESPACE_PAGES : undefined;
    const pages = JSON.parse(later ?? process.env.NAMESPACE_PAGES ?? "null") ?? [[{ id: "a".repeat(32), script, class: "LiveHub" }]];
    const result = pages[page - 1];
    return Response.json({ success: true, result, result_info: {
      page, count: result.length, total_pages: pages.length, total_count: pages.flat().length,
    } });
  }
  const path = "/accounts/synthetic/workers/scripts/two-web-next-production/versions?deployable=true";
  if (url !== "https://api.cloudflare.com/client/v4" + path) throw new Error("unexpected " + url);
  if (process.env.VERSIONS_STATUS) return new Response("", { status: Number(process.env.VERSIONS_STATUS) });
  const items = JSON.parse(readFileSync(process.env.STATE, "utf8")).versions.map((version, i) => ({
    ...version, number: i + 1,
  }));
  return Response.json({ success: true, result: { items: items.slice(-100).reverse() } });
};
`,
  );
  command(
    "curl",
    `#!/bin/sh
case "$*" in
  *--dump-header*) printf 'HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: withheld\\r\\n' ;;
  */leaderboards/discord-sync*)
    ver="\${*#*production=\\"}"
    ver="\${ver%%\\"*}"
    printf 'HTTP/2 200 \\r\\nX-Worker-Version-Id: %s\\r\\n\\r\\n{"list":"2026-12-20T09:00:00.000000Z"}\\n' "$ver" ;;
esac
`,
  );
  command(
    "node",
    `#!/bin/sh
case "$1" in
  ci/traffic-gate.mjs)
    [ "$2" = production ] || exit 1
    shift 2
    if [ "$1" = --rotation-from ]; then shift 2; fi
    [ "$1" = -- ] || exit 1
    shift; exec "$@" ;;
  ci/web-release.mjs)
    case "$2" in
      recover) [ -z "$RESTORE" ] || exec npx wrangler rollback "$RESTORE" ;;
      step) echo "$5" > "$4"; shift 6; exec "$@" ;;
      back) exec npx wrangler rollback "$(cat "$4")" --name two-web-next-production --yes ;;
      jobs) shift 5; exec "$@" ;;
    esac
    exit 0 ;;
  ci/web-secret-updates.mjs|ci/check-jobs-classes.mjs) exec "${process.execPath}" --import "${dir}/cloudflare.mjs" "$@" ;;
  -e | ci/check-production-secrets.mjs | ci/gradual-promote/gradual-promote.mjs) exec "${process.execPath}" "$@" ;;
  ci/check-jobs-secrets.mjs) exit 0 ;;
  bin/smoke.mjs) echo "smoke $*"; exit "\${SMOKE_STATUS:-0}" ;;
  ci/db-migrate.mjs) exit "\${MIGRATE_STATUS:-0}" ;;
esac
`,
  );
  const run = (args, env) => {
    writeFileSync(calls, "");
    const result = spawnSync("bash", args, {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        CALLS: calls,
        STATE: state,
        ...(jobsExports && { NODE_OPTIONS: "--preserve-symlinks-main" }),
        ...env,
      },
    });
    const made = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    const wrangler = made
      .filter(({ command }) => command === "npx")
      .map(({ args }) => args.join(" "));
    const { traffic, versions } = JSON.parse(readFileSync(state, "utf8"));
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls: made,
      built: made.some(({ command }) => command === "npm"),
      upload: made.find(({ args }) => args.join(" ").startsWith("wrangler versions upload")),
      wrangler,
      moves: wrangler.filter(
        (line) => /versions deploy|rollback/.test(line) && !line.includes("wrangler.jobs.jsonc"),
      ),
      traffic,
      live: versions.filter(({ id }) => traffic[id]).map(({ values }) => values),
    };
  };
  return {
    shell: (script) => run(["-euo", "pipefail", "-c", script]),
    deploy: (env) =>
      run([script, COMMIT], {
        CLOUDFLARE_API_TOKEN: "synthetic",
        CLOUDFLARE_ACCOUNT_ID: "synthetic",
        PRODUCTION_DATABASE_URL: "synthetic",
        PRODUCTION_MIGRATION_IDENTITY_SHA256: "synthetic",
        GITHUB_RUN_ID: "42",
        ...env,
      }),
  };
}
const deploy = (env) => production().deploy(env);

const rotate = {
  ROTATE_WEB_SECRETS: "true",
  WEB_SECRET_NAMES: "SESSION_SECRET",
  WEB_SECRET_UPDATE_ID: ID,
  WEB_SECRET_UPDATES: UPDATES,
};
const rotateLater = {
  ...rotate,
  GITHUB_RUN_ID: "43",
  WEB_SECRET_UPDATE_ID: LATER_ID,
  WEB_SECRET_UPDATES: stored({ SESSION_SECRET: `${VALUE}-later` }, LATER_ID),
};

describe("production Jobs Durable Object classes", () => {
  const object = { type: "durable-object", storage: "sqlite" };
  const script = "two-web-jobs-production";
  const live = { id: "a".repeat(32), script, class: "LiveHub" };
  const staging = { id: "b".repeat(32), script: "two-web-jobs", class: "Staging" };
  const preview = { id: "c".repeat(32), script, class: "Preview", preview: { id: "test" } };
  const extra = { id: "d".repeat(32), script, class: "Extra" };

  it.each([
    ["adds", { LiveHub: object, Extra: object }],
    [
      "renames",
      { LiveHub: { type: "durable-object", state: "renamed", renamed_to: "Hub" }, Hub: object },
    ],
    ["removes", {}],
    ["deletes", { LiveHub: { type: "durable-object", state: "deleted" } }],
  ])("stops before any upload when the release %s a class", (_, exports) => {
    const run = production(undefined, exports).deploy({});
    expect(run.upload).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.output).toMatch(/Jobs Durable Object classes.*LiveHub/);
  });

  it("stops a rotation before uploading if a later page has another live class", () => {
    const run = deploy({
      ...rotate,
      NAMESPACE_PAGES: JSON.stringify([[live], [extra]]),
    });
    expect(run.upload).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.output).toContain("Extra");
  });

  it.each([
    ["a missing ID", [[live, { script: "unrelated", class: "Other" }]]],
    ["a non-string ID", [[live, { ...staging, id: [staging.id] }]]],
    ["a short ID", [[live], [{ ...preview, id: "c".repeat(31) }]]],
    ["a non-hex ID", [[{ ...live, id: "z".repeat(32) }]]],
    ["a repeated ID on one page", [[live, staging, staging]]],
    [
      "a repeated ID across pages",
      [
        [live, staging],
        [preview, staging],
      ],
    ],
    ["a case variant of a live ID", [[live], [{ ...preview, id: live.id.toUpperCase() }]]],
  ])("stops before uploading when the namespace list has %s", (_, pages) => {
    const run = deploy({ NAMESPACE_PAGES: JSON.stringify(pages) });
    expect(run.upload).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.output).toContain("namespace ID");
  });

  it.each([
    ["a new Jobs namespace", extra],
    ["a replacement outside Jobs", { ...staging, id: extra.id }],
    ["a transfer to Jobs", { ...extra, id: staging.id }],
  ])("stops before uploading if a second read finds %s with the same total", (_, replacement) => {
    const run = deploy({
      NAMESPACE_PAGES: JSON.stringify([[staging], [live]]),
      LATER_NAMESPACE_PAGES: JSON.stringify([[replacement], [live]]),
    });
    expect(run.upload).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.output).toContain("namespace list changed");
  });

  it("uploads with unique IDs and matching classes in another order across pages", () => {
    const run = production(undefined, {
      Extra: object,
      LiveHub: object,
      Api: { type: "worker" },
    }).deploy({
      NAMESPACE_PAGES: JSON.stringify([
        [live, staging],
        [extra, preview],
      ]),
      LATER_NAMESPACE_PAGES: JSON.stringify([
        [preview, extra],
        [staging, live],
      ]),
    });
    expect(run.status, run.output).toBe(0);
    expect(run.upload).toBeDefined();
    expect(run.moves[0]).toContain(`${PREV}@100 ${NEW}@0`);
  });

  it.each([
    [{ NAMESPACES_STATUS: "403" }, "403"],
    [{ NAMESPACE_PAGES: JSON.stringify([[live, { id: extra.id, script }]]) }, "class"],
  ])("stops before uploading and explains an unreadable list %j", (env, reason) => {
    const run = deploy(env);
    expect(run.upload).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.output).toContain(reason);
  });
});

describe("operation=rotate-web-secrets", () => {
  it("ships the new value in a version that keeps the commit tag, then promotes it", () => {
    const run = deploy(rotate);
    expect(run.status, run.output).toBe(0);
    expect(run.upload.secrets).toEqual({ SESSION_SECRET: VALUE });
    expect(run.upload.args).toEqual(
      expect.arrayContaining([
        "--tag",
        TAG,
        "--message",
        `rotate-web-secrets ${ID} SESSION_SECRET`,
      ]),
    );
    expect(run.moves).toEqual([
      expect.stringContaining(`${PREV}@100 ${NEW}@0`),
      expect.stringContaining(`${PREV}@95 ${NEW}@5`),
      expect.stringContaining(`${PREV}@50 ${NEW}@50`),
      expect.stringContaining(`${NEW}@100`),
    ]);
    expect(run.output).toContain(`changed web Worker secrets: SESSION_SECRET (${ID})`);
  });

  it("keeps the value out of the log, arguments, environment and disk", () => {
    const run = deploy(rotate);
    expect(run.output).not.toContain(VALUE);
    expect(JSON.stringify(run.calls.map(({ args }) => args))).not.toContain(VALUE);
    expect(run.calls.filter(({ leaked }) => leaked)).toEqual([]);
    expect(run.upload.mode).toBe("600");
    expect(existsSync(run.upload.file)).toBe(false);
  });

  it("says after a failed promotion that the old value is live and how to go on after a leak", () => {
    const run = deploy({ ...rotate, SMOKE_STATUS: "1" });
    expect(run.status).not.toBe(0);
    expect(run.traffic).toEqual({ [PREV]: 100 });
    expect(run.output).toContain(`${PREV} has the old secret values`);
    expect(run.output).toContain("Other deploys stop until a rotation succeeds");
    expect(run.output).toContain("do NOT run wrangler rollback");
    expect(run.output).not.toContain("The rollback failed");
  });

  it.each([
    ["the Environment secret is not set", { WEB_SECRET_UPDATES: "" }],
    [
      "the stored update is for another secret",
      { WEB_SECRET_UPDATES: stored({ GDA_ENABLED: "false" }) },
    ],
    ["the stored update for the same secret is an older one", { WEB_SECRET_UPDATE_ID: LATER_ID }],
    [
      "the stored update has no ID",
      { WEB_SECRET_UPDATES: JSON.stringify({ SESSION_SECRET: VALUE }) },
    ],
    ["no name was typed", { WEB_SECRET_NAMES: "" }],
    ["no ID was typed", { WEB_SECRET_UPDATE_ID: "" }],
  ])("stops before it builds or uploads when %s", (_case, env) => {
    const run = deploy({ ...rotate, ...env });
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("Refusing to change web Worker secrets");
    expect(run.calls).toEqual([]);
  });

  it("does not ship the same stored update twice", () => {
    const site = production();
    expect(site.deploy(rotate).status).toBe(0);
    const again = site.deploy({ ...rotate, GITHUB_RUN_ID: "43" });
    expect(again.status).not.toBe(0);
    expect(again.output).toContain("a version with this update_id exists");
    expect([again.built, again.upload, again.moves]).toEqual([false, undefined, []]);
    expect(site.deploy({ ...rotateLater, GITHUB_RUN_ID: "44" }).status).toBe(0);
  });

  it("keeps a waiting deploy from shipping the values of a failed rotation", () => {
    const site = production();
    expect(site.deploy({ ...rotate, SMOKE_STATUS: "1" }).traffic).toEqual({ [PREV]: 100 });
    const waiting = site.deploy({ GITHUB_RUN_ID: "43" });
    expect(waiting.status).not.toBe(0);
    expect(waiting.output).toContain("an earlier rotation of SESSION_SECRET is not live at 100%");
    expect([waiting.built, waiting.upload, waiting.moves]).toEqual([false, undefined, []]);

    expect(site.deploy({ ...rotateLater, GITHUB_RUN_ID: "44" }).status).toBe(0);
    const next = site.deploy({ GITHUB_RUN_ID: "45" });
    expect(next.status, next.output).toBe(0);
    expect(site.deploy({ GITHUB_RUN_ID: "46" }).status).toBe(0);
  });

  const gdaOnly = (id, more = {}) => ({
    ROTATE_WEB_SECRETS: "true",
    WEB_SECRET_NAMES: ["GDA_ENABLED", ...Object.keys(more)].join(", "),
    WEB_SECRET_UPDATE_ID: id,
    WEB_SECRET_UPDATES: stored({ GDA_ENABLED: "false", ...more }, id),
  });

  it("keeps a rotation of another secret from shipping the values of a failed one", () => {
    const site = production();
    site.deploy({ ...rotate, SMOKE_STATUS: "1" });
    const other = site.deploy({ ...gdaOnly(LATER_ID), GITHUB_RUN_ID: "43" });
    expect(other.status).not.toBe(0);
    expect(other.output).toContain("Store SESSION_SECRET as well");
    expect([other.built, other.upload, other.moves]).toEqual([false, undefined, []]);
    expect(other.live).toEqual([{}]);

    // A second failure leaves both names to replace, also for a rotation of the first alone.
    const both = gdaOnly(LATER_ID, { SESSION_SECRET: `${VALUE}-old` });
    site.deploy({ ...both, GITHUB_RUN_ID: "44", SMOKE_STATUS: "1" });
    const id = updateId(30_000);
    const first = { ...rotate, WEB_SECRET_UPDATE_ID: id };
    first.WEB_SECRET_UPDATES = stored({ SESSION_SECRET: VALUE }, id);
    const partial = site.deploy({ ...first, GITHUB_RUN_ID: "45" });
    expect(partial.output).toContain("Store GDA_ENABLED as well");
    const done = site.deploy({
      ...gdaOnly(id, { SESSION_SECRET: `${VALUE}-old` }),
      GITHUB_RUN_ID: "46",
    });
    expect(done.status, done.output).toBe(0);
    expect(done.live).toEqual([{ GDA_ENABLED: "false", SESSION_SECRET: `${VALUE}-old` }]);
    expect(site.deploy({ GITHUB_RUN_ID: "47" }).status).toBe(0);
    expect(site.deploy({ ...gdaOnly(updateId(20_000)), GITHUB_RUN_ID: "48" }).status).toBe(0);
  });

  it("still knows a rotation that was rolled back after a later deploy", () => {
    const site = production();
    expect(site.deploy(rotate).status).toBe(0);
    expect(site.deploy({ GITHUB_RUN_ID: "43" }).status).toBe(0);
    site.shell(`npx wrangler rollback ${PREV}`);
    for (const env of [{}, gdaOnly(LATER_ID)]) {
      const run = site.deploy({ ...env, GITHUB_RUN_ID: "44" });
      expect(run.output).toContain("an earlier rotation of SESSION_SECRET is not live at 100%");
      expect([run.status, run.upload, run.live]).toEqual([1, undefined, [{}]]);
    }
  });

  // Wrangler lists only 10 versions, but a rollback can go back 100.
  it("still knows a rotation when the rollback went back more than ten uploads", () => {
    const site = production();
    expect(site.deploy(rotate).status).toBe(0);
    for (let run = 50; run < 60; run++) {
      expect(site.deploy({ GITHUB_RUN_ID: String(run) }).status).toBe(0);
    }
    const reused = site.deploy({ ...rotate, GITHUB_RUN_ID: "60" });
    expect(reused.output).toContain("a version with this update_id exists");

    expect(site.shell(`npx wrangler rollback ${PREV}`).live).toEqual([{}]);
    const ordinary = site.deploy({ GITHUB_RUN_ID: "61" });
    expect(ordinary.output).toContain("an earlier rotation of SESSION_SECRET is not live at 100%");
    expect([ordinary.status, ordinary.upload, ordinary.live]).toEqual([1, undefined, [{}]]);
    const both = { ...rotateLater, GITHUB_RUN_ID: "62" };
    expect(site.deploy(both).live).toEqual([{ SESSION_SECRET: `${VALUE}-later` }]);
    expect(site.deploy({ GITHUB_RUN_ID: "63" }).status).toBe(0);
  }, 60_000);

  it("deploys after such a rollback when no secret was rotated", () => {
    const site = production();
    for (let run = 50; run < 61; run++) site.deploy({ GITHUB_RUN_ID: String(run) });
    expect(site.shell(`npx wrangler rollback ${PREV}`).traffic).toEqual({ [PREV]: 100 });
    const fix = site.deploy({ GITHUB_RUN_ID: "61" });
    expect(fix.status, fix.output).toBe(0);
  }, 60_000);

  it("stops before the build when Cloudflare does not list the versions", () => {
    const run = deploy({ VERSIONS_STATUS: "500" });
    expect(run.output).toContain("the list of Worker versions answers 500");
    expect([run.status, run.built, run.upload]).toEqual([1, false, undefined]);
  });

  it("can add a required secret that the Worker lacks, and only then deploys without it", () => {
    const lacking = () => production(["DISCORD_CLIENT_SECRET", "DISCORD_BOT_TOKEN"]);
    const added = lacking().deploy(rotate);
    expect(added.status, added.output).toBe(0);
    const other = {
      WEB_SECRET_NAMES: "GDA_ENABLED",
      WEB_SECRET_UPDATES: stored({ GDA_ENABLED: "false" }),
    };
    for (const env of [{}, { ...rotate, ...other }]) {
      const run = lacking().deploy(env);
      expect(run.status).not.toBe(0);
      expect(run.output).toContain("Missing production Worker secret(s): SESSION_SECRET");
      expect(run.upload).toBeUndefined();
    }
  });

  it("leaves secrets alone on an ordinary deploy", () => {
    const run = deploy({
      ROTATE_WEB_SECRETS: "false",
      WEB_SECRET_NAMES: "",
      WEB_SECRET_UPDATE_ID: "",
    });
    expect(run.status, run.output).toBe(0);
    expect(run.upload.args).not.toContain("--secrets-file");
    expect(run.upload.args).not.toContain("--message");
    expect(run.upload.args).toEqual(expect.arrayContaining(["--tag", TAG]));
  });

  it.each([{ WEB_SECRET_NAMES: "SESSION_SECRET" }, { WEB_SECRET_UPDATE_ID: ID }])(
    "refuses rotation inputs typed for an ordinary deploy",
    (typed) => {
      const run = deploy({ ROTATE_WEB_SECRETS: "false", ...typed });
      expect(run.status).toBe(2);
      expect(run.calls).toEqual([]);
    },
  );
});

describe("recovery of a failed rotation after a leak", () => {
  const section = readFileSync("docs/runbook.md", "utf8")
    .split("### Recover a failed rotation after a leak")[1]
    .split("\n### ")[0];
  const [tryIt, promote] = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(([, code]) => code);
  const fill = (leaked, share, safe) =>
    tryIt
      .replace("<live-old-version-id>", leaked)
      .replace("<percentage>", share)
      .replace("<rotated-version-id>", safe);

  // A smoke failure at 5%, and then a rollback that fails too.
  function split() {
    const site = production();
    const failed = site.deploy({ ...rotate, SMOKE_STATUS: "1", ROLLBACK_STATUS: "1" });
    expect(failed.traffic).toEqual({ [PREV]: 95, [NEW]: 5 });
    expect(failed.output).toContain(`Traffic can be split between ${PREV} and ${NEW}`);
    expect(failed.output).toContain("do NOT run wrangler rollback");
    return site;
  }

  it("stops a new rotation in the split, and says where its version is", () => {
    const run = split().deploy(rotateLater);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("is not a single-version 100% deployment");
    expect(run.output).toContain("moved no traffic");
    expect(run.output).toContain(`rotate-web-secrets ${LATER_ID}`);
    expect(run.output).toContain("do NOT run wrangler rollback");
    expect(run.moves).toEqual([]);
    expect(run.traffic).toEqual({ [PREV]: 95, [NEW]: 5 });
  });

  it("puts only the rotated version live with the runbook's commands, then rotates from it", () => {
    expect(tryIt).toContain('node ci/traffic-gate.mjs production --rotation-from "$leaked" -- ');
    expect(promote).toContain("node ci/traffic-gate.mjs production -- ");
    const site = split();
    const tried = site.shell(fill(PREV, 95, NEW));
    expect(tried.status, tried.output).toBe(0);
    expect(tried.traffic).toEqual({ [PREV]: 95, [NEW]: 5 });
    expect(tried.output).toContain(`--version-override two-web-next-production="${NEW}"`);
    const done = site.shell(`safe=${NEW}\n${promote}`);
    expect(done.status, done.output).toBe(0);
    expect(done.traffic).toEqual({ [NEW]: 100 });
    expect(done.output).toContain(`--expected-version-id ${NEW}`);
    expect([...tried.wrangler, ...done.wrangler].join()).not.toContain("rollback");

    // From here on, also an automatic rollback returns to a version without the leaked value.
    const retry = site.deploy({ ...rotateLater, SMOKE_STATUS: "1" });
    expect(retry.traffic).toEqual({ [NEW]: 100 });
  });

  it("checks the rotation again if recovery restored a version before it", () => {
    const site = production();
    expect(site.deploy(rotate).status).toBe(0);
    const run = site.deploy({ GITHUB_RUN_ID: "43", RESTORE: PREV });
    expect(run.status).not.toBe(0);
    expect(run.output).toContain("an earlier rotation of SESSION_SECRET is not live at 100%");
    expect(run.traffic).toEqual({ [PREV]: 100 });
  });

  it("keeps a failed migration off traffic after the rotation upload", () => {
    const site = production();
    const run = site.deploy({ ...rotate, MIGRATE_STATUS: "1" });
    expect(run.status).not.toBe(0);
    expect(run.upload.secrets).toEqual({ SESSION_SECRET: VALUE });
    expect(run.moves).toEqual([]);
    expect(site.deploy({ GITHUB_RUN_ID: "43" }).built).toBe(false);
  });

  // Such a run leaves no version to move forward to, so the commands above cannot help.
  it.each([["the build", { NPM_STATUS: "1" }]])(
    "rotates again when %s failed before the upload",
    (_case, failure) => {
      const [, noVersion] = section.split("**If no version has this ID,**");
      const steps = (noVersion ?? "").split("\n3. ")[0].replace(/\s+/g, " ");
      expect(steps).toContain("failed before the upload");
      expect(steps).toContain("Do not start `operation=deploy`");
      expect(steps).toContain("step 2 of **Rotate**, with a new ID");

      const failed = (site) => {
        const run = site.deploy({ ...rotate, ...failure });
        expect(run.status).not.toBe(0);
        expect([run.upload, run.moves, run.traffic]).toEqual([undefined, [], { [PREV]: 100 }]);
        const listed = site.shell(/`(npx [^`]*wrangler versions list [^`]*)`/.exec(section)[1]);
        expect(listed.output).toContain(PREV);
        expect(listed.output).not.toContain(ID);
        return site;
      };
      // Why the steps forbid an ordinary deploy: nothing stops it, and it keeps the leaked value.
      const ordinary = failed(production()).deploy({ GITHUB_RUN_ID: "43" });
      expect(ordinary.status, ordinary.output).toBe(0);
      expect(ordinary.upload.secrets).toBeUndefined();

      const again = failed(production()).deploy(rotateLater);
      expect(again.status, again.output).toBe(0);
      expect(again.upload.secrets).toEqual({ SESSION_SECRET: `${VALUE}-later` });
      expect(again.traffic).toEqual({ [NEW]: 100 });
    },
  );

  it("can swap in a later rotated version without more traffic for the leaked one", () => {
    const site = split();
    site.deploy(rotateLater);
    expect(site.shell(fill(PREV, 50, version(3))).traffic).toEqual({
      [PREV]: 50,
      [version(3)]: 50,
    });
    expect(site.shell(`safe=${version(3)}\n${promote}`).traffic).toEqual({ [version(3)]: 100 });
  });
});

describe("the history of uploads", () => {
  const upload = (id, message) => ({ id, annotations: { "workers/message": message } });
  const failed = upload("failed", `rotate-web-secrets ${ID} SESSION_SECRET`);
  const serve = (...ids) => [
    { created_on: "1", versions: ids.map((version_id) => ({ version_id })) },
  ];
  const serveWithShares = (shares) => [
    {
      created_on: "1",
      versions: Object.entries(shares).map(([version_id, percentage]) => ({
        version_id,
        percentage,
      })),
    },
  ];

  it.each(["old", "unlisted"])("ignores a zero-traffic entry for %s", (inactive) => {
    const deployments = serveWithShares({ [inactive]: 0, failed: 100 });
    expect(() => assertHistory([[upload("old"), failed], deployments], false)).not.toThrow();
  });

  it("still blocks an ordinary deploy when the older version serves traffic", () => {
    const deployments = serveWithShares({ old: 5, failed: 95 });
    expect(() => assertHistory([[upload("old"), failed], deployments], false)).toThrow(
      "an earlier rotation of SESSION_SECRET is not live at 100%",
    );
  });

  it("rejects a deployment with no version serving traffic", () => {
    const deployments = serveWithShares({ failed: 0 });
    expect(() => assertHistory([[failed], deployments], false)).toThrow(
      "the live version is not readable",
    );
  });

  it.each([
    ["the live version is not listed", [upload("new")], serve("gone")],
    ["the older part of a split is not listed", [failed], serve("gone", "failed")],
    [
      "a rotation names no secret",
      [upload("old"), upload("x", "rotate-web-secrets x")],
      serve("old"),
    ],
    ["no version is live", [failed], serve()],
    ["there is no deployment", [failed], []],
    ["the versions are not a list", {}, serve("failed")],
  ])("stops an ordinary deploy when %s", (_case, versions, deployments) => {
    expect(() => assertHistory([versions, deployments], false)).toThrow();
  });

  it.each([
    ["only the rotated version is live", [upload("old"), failed], serve("failed")],
    ["no upload was a rotation", [upload("old"), upload("new")], serve("old", "new")],
  ])("allows an ordinary deploy when %s", (_case, versions, deployments) => {
    expect(() => assertHistory([versions, deployments], false)).not.toThrow();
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

  // The production environment admits only `production-*` tags, so a run of `main` never starts.
  it("starts the rotation on a tag in the runbook", () => {
    const commands = readFileSync("docs/runbook.md", "utf8").match(
      /gh workflow run [^`]*operation=rotate-web-secrets[^`]*/g,
    );
    expect(commands).toEqual([expect.stringContaining('deploy-production.yml --ref "$tag" ')]);
  });

  it("accepts pairs in any order", () => {
    const twitch = { TWITCH_CLIENT_ID: "id", TWITCH_CLIENT_SECRET: "secret" };
    expect(webSecretUpdates(stored(twitch), "TWITCH_CLIENT_SECRET, TWITCH_CLIENT_ID", ID)).toEqual(
      twitch,
    );
    const gda = { GDA_API_URL, GDA_API_KEY: "key" };
    expect(webSecretUpdates(stored(gda), "GDA_API_KEY GDA_API_URL", ID)).toEqual(gda);
    const ahead = updateId(-60_000);
    expect(webSecretUpdates(stored(gda, ahead), "GDA_API_KEY GDA_API_URL", ahead)).toEqual(gda);
    const off = { GDA_ENABLED: "false" };
    expect(webSecretUpdates(stored(off), "GDA_ENABLED", ID)).toEqual(off);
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
    expect(() => webSecretUpdates(stored(updates), names, ID)).toThrow(
      /^(?!.*update_id).*(must|cannot be changed)/i,
    );
  });

  it.each([
    ["an ID older than a day", updateId(25 * 60 * 60 * 1000), "24 hours"],
    ["an ID from the future", updateId(-60 * 60 * 1000), "24 hours"],
    ["an ID that is not a time", "20261399T000000Z", "looks like"],
    ["a value typed as the ID", VALUE, "looks like"],
  ])("refuses %s", (_case, id, reason) => {
    const attempt = () =>
      webSecretUpdates(stored({ SESSION_SECRET: VALUE }, id), "SESSION_SECRET", id);
    expect(attempt).toThrow(reason);
    expect(attempt).not.toThrow(VALUE);
  });

  // `Date.parse` reads each of these as the time in the second column.
  it.each([
    ["20260230T120000Z", "2026-03-02T12:00:00Z"],
    ["20270229T120000Z", "2027-03-01T12:00:00Z"],
    ["20260431T120000Z", "2026-05-01T12:00:00Z"],
    ["20260301T240000Z", "2026-03-02T00:00:00Z"],
  ])("refuses the ID %s, which is not a real time", (id, now) => {
    const attempt = (typed) => () =>
      webSecretUpdates(
        stored({ SESSION_SECRET: VALUE }, typed),
        "SESSION_SECRET",
        typed,
        Date.parse(now),
      );
    expect(attempt(id)).toThrow("must be a real UTC time");
    expect(attempt(now.replace(/[-:]/g, ""))()).toEqual({ SESSION_SECRET: VALUE });
  });

  it.each([`{"SESSION_SECRET":"${VALUE}"`, `{"${VALUE}":"SESSION_SECRET"}`, `"${VALUE}"`])(
    "does not quote a malformed update",
    (updates) => {
      let message = "";
      try {
        webSecretUpdates(updates, "SESSION_SECRET", ID);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("PRODUCTION_WORKER_SECRET_UPDATES");
      expect(message).not.toContain(VALUE);
    },
  );
});
