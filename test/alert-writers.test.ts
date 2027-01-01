import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, createServer as createNetwork, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  WORKERS,
  alertRows,
  claimSwitch,
  clearEndedAlerts,
  describeVersion,
  dropSwitch,
  landedClaims,
  lockSwitches,
  openSwitches,
  openTransactions,
  recordLanded,
  refusals,
  reviveAlerts,
  savesProvenSince,
  servingSince,
  silentAlerts,
} from "../ci/alert-writers.mjs";
import { PLANETSCALE_STAGING_BRANCH_ID, PLANETSCALE_STAGING_HOST } from "../ci/db-migrate.mjs";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import { allowedWrite, requestedSwitch, withClaim } from "../ci/traffic-gate.mjs";
import { useEventReadFixture } from "./helpers/event-read-fixture";
import type { MemberDataFixture } from "./helpers/member-data-db";

const WEB = "two-web-next-production";
const JOBS = "two-web-jobs-production";
const NEW = "a".repeat(40);
const OLD = "b".repeat(40);
const NEXT = "c".repeat(40);
/** Code with price alerts from before the rules. OLD is from before price alerts. */
const MAIN = "d".repeat(40);
/** A later commit with the same rules. */
const LATER = "e".repeat(40);
const NOW = Date.now();
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Version = {
  id: string;
  metadata: { created_on: string };
  annotations: Record<string, string>;
  resources: { bindings: object[]; script?: { handlers: string[] }; script_runtime?: object };
};
type Deployment = {
  id: string;
  created_on: string;
  versions: object[];
  annotations?: Record<string, string>;
};
type World = {
  versions: Record<string, Version[]>;
  deployments: Record<string, Deployment[]>;
};
const flags = (alerts: string) =>
  Object.entries({
    ACCOUNT_GAME_LISTS_ENABLED: "true",
    IGDB_GAMES_ENABLED: "true",
    STEAM_LINKING_ENABLED: "true",
    ACCOUNT_PRICE_ALERTS_ENABLED: alerts,
  }).map(([name, text]) => ({ name, text, type: "plain_text" }));
const version = (n: number, tag: string, alerts = "true"): Version => ({
  id: uuid(n),
  metadata: { created_on: minutesAgo(90) },
  annotations: tag ? { "workers/tag": tag } : {},
  resources: { bindings: flags(alerts), script: { handlers: ["fetch"] }, script_runtime: {} },
});
const HONO = { handlers: ["fetch", "queue", "scheduled"] };
const serves = (n: number, minutes: number) => ({
  id: `${n} ${minutes}`,
  created_on: minutesAgo(minutes),
  versions: [{ version_id: uuid(n), percentage: 100 }],
});

/** Versions and their share, such as `3@95 7@5`. */
const shown = (versions: object[]) =>
  (versions as { version_id: string; percentage: number }[])
    .map(({ version_id, percentage }) => `${Number(version_id.slice(-12))}@${percentage}`)
    .join(" ");

// Web and Jobs run the new code with alerts on. The other versions can be asked for.
const world = (): World => ({
  versions: {
    [WEB]: [
      version(1, `${OLD}-1-1`),
      version(2, `${NEW}-2-1`),
      version(3, `${NEW}-3-1`),
      version(4, ""),
      version(5, `${OLD}-5-1`, "false"),
      version(6, `${NEW}-6-1`, "false"),
    ],
    [JOBS]: [version(11, OLD), version(12, NEW), version(13, NEW)],
  },
  deployments: { [WEB]: [serves(3, 60)], [JOBS]: [serves(13, 60)] },
});

/** What the scripts deploy whole. Web and Jobs are never among them. */
const DEPLOYS = ["tail/wrangler.jsonc", "edge/wrangler.leaderboard-gate.jsonc"];
const JOBS_CONFIG = "wrangler.jobs.jsonc";
const stub = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [, , ...argv] = process.argv;
const live = (call) => { appendFileSync(process.env.STUB_LIVE, call + "\\n"); process.exit(97); };
const log = (line) => appendFileSync(process.env.STUB_LOG, line + "\\n");
const tool = import.meta.filename.split("/").at(-1);
if (tool === "npm") {
  if (argv[0] === "run") log("npm " + argv.join(" "));
  if (argv[1] === "build") await fetch(process.env.CLOUDFLARE_API_BASE_URL + "/built");
  process.exit(0);
}
if (tool === "git") {
  if (argv[0] === "rev-parse") console.log(argv[1] === "HEAD" ? (process.env.STUB_HEAD ?? "${NEW}") : "true");
  // STUB_DIRTY: from which step on the checkout holds a local edit.
  if (argv[0] === "status" && readFileSync(process.env.STUB_LOG, "utf8").includes(process.env.STUB_DIRTY ?? "never")) console.log(" M src/index.tsx");
  if (argv[0] === "show") {
    if (argv[1] === "${MAIN}:src/games/account-lists.ts") console.log("alert_set_at");
    else if (/^(${NEW}|${LATER}):/.test(argv[1])) console.log(process.env.STUB_CONTRACT);
    else process.exit(128);
  }
  process.exit(0);
}
const file = process.env.STUB_WORLD;
const world = JSON.parse(readFileSync(file, "utf8"));
const args = argv.filter((arg) => arg !== "--no-install" && arg !== "wrangler");
const option = (name) => args[args.indexOf(name) + 1];
const production = option("--env") === "production";
const jobs = args.includes("--config") && option("--config") === "${JOBS_CONFIG}";
const name = args.includes("--name") ? option("--name")
  : !jobs ? "${WORKERS.staging.web}" : production ? "${WORKERS.production.jobs}" : "${WORKERS.staging.jobs}";
// Like wrangler: asks the API it was given, with the token it was given.
const deploy = async (worker, versions) => {
  const response = await fetch(process.env.CLOUDFLARE_API_BASE_URL + "/accounts/a/workers/scripts/" + worker + "/deployments", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.CLOUDFLARE_API_TOKEN },
    body: JSON.stringify({ versions }),
  });
  process.exit(response.ok ? 0 : 1);
};
const command = args.slice(0, 2).join(" ");
// Behind the gate wrangler never holds the real token.
const past = process.env.CLOUDFLARE_API_TOKEN === "synthetic" ? "past the gate: " : "";
if (command === "deployments list") console.log(JSON.stringify((world.deployments[name] ?? []).slice(-10)));
else if (command === "versions list") console.log(JSON.stringify(world.versions[name]));
else if (command === "versions view") console.log(JSON.stringify(world.versions[name].find((v) => v.id === args[2])));
else if (command === "versions upload") {
  const worker = jobs || option("--config").includes("staging") ? name : "${WEB}";
  log("versions upload " + args.slice(2).filter((arg) => arg !== option("--tag")).join(" "));
  world.versions[worker].push({ ...JSON.parse(process.env.STUB_UPLOAD), annotations: { "workers/tag": option("--tag") } });
  writeFileSync(file, JSON.stringify(world));
} else if (command === "versions deploy") {
  // Tests of a whole release look at web. deploysJobs moves Jobs, with the real wrangler.
  if (jobs && production) {
    log(past + "deploy ${JOBS_CONFIG}");
    process.exit(0);
  }
  log(past + args.slice(2).join(" "));
  const specs = args.filter((arg) => /@\\d+$/.test(arg)).map((arg) => arg.split("@"));
  await deploy(name, specs.map(([version_id, percentage]) => ({ version_id, percentage: Number(percentage) })));
} else if (args[0] === "deploy" && ${JSON.stringify(DEPLOYS)}.includes(option("--config"))) {
  log(past + "deploy " + option("--config"));
  if (option("--config").startsWith("tail/")) await fetch(process.env.CLOUDFLARE_API_BASE_URL + "/tail");
} else if (command === "triggers deploy" && jobs) {
  log("triggers deploy ${JOBS_CONFIG}");
} else if (args[0] === "rollback") {
  log(past + "rollback " + name + " " + args[1]);
  // STUB_MOVED: a deployment that another command makes while this one starts.
  if (process.env.STUB_MOVED) world.deployments[name].push({ ...JSON.parse(process.env.STUB_MOVED), created_on: new Date().toISOString() });
  writeFileSync(file, JSON.stringify(world));
  await deploy(name, [{ version_id: args[1], percentage: 100 }]);
} else live(tool + " " + argv.join(" "));
`;

/** The only way out for a shell script. */
const curl = `#!/bin/bash
url="\${!#}"
for arg in "\${@:1:$#-1}"; do case "$arg" in http*) url=several; esac; done
case "$url" in
  "$CLOUDFLARE_API_BASE_URL"/*) exec /usr/bin/curl "$@";;
  https://togetherweown.com/leaderboards/discord-sync)
    answer="$(/usr/bin/curl -s "$CLOUDFLARE_API_BASE_URL/leaderboard-bot")"
    [ -n "$answer" ] || exit 22
    ver=""
    for arg in "$@"; do
      case "$arg" in
        Cloudflare-Workers-Version-Overrides:*) ver="\${arg#*production=\\"}"; ver="\${ver%%\\"*}" ;;
      esac
    done
    printf 'HTTP/2 200 \\r\\nX-Worker-Version-Id: %s\\r\\n\\r\\n%s\\n' "$ver" "$answer"
    exit 0;;
  https://togetherweown.com/*)
    printf 'HTTP/2 503 \\r\\nCache-Control: private, no-store\\r\\nX-Leaderboard-Gate: withheld\\r\\n'
    exit 0;;
esac
echo "curl $*" >> "$STUB_LIVE"
exit 97
`;

/** Loaded into every node process that a test starts, the real wrangler too. It reaches this machine and nothing else. */
const network = `import { appendFileSync } from "node:fs";
import net from "node:net";
const { connect } = net.Socket.prototype;
const near = ["127.0.0.1", "localhost", new URL(process.env.STUB_DATABASE).hostname];
net.Socket.prototype.connect = function (...args) {
  const [to] = [args[0]].flat();
  const host = typeof to === "object" ? (to.path ?? to.host ?? "localhost") : typeof to === "string" ? to : typeof args[1] === "string" ? args[1] : "localhost";
  if (near.includes(host)) return connect.apply(this, args);
  appendFileSync(process.env.STUB_LIVE, "connect " + host + "\\n");
  process.nextTick(() => this.destroy(new Error("No test may reach " + host)));
  return this;
};
`;
/** What the scripts take from the system. Everything else is missing, so a new tool fails here first. */
const TOOLS = ["bash", "date", "dirname", "grep", "mktemp", "rm", "timeout", "tr"];

/** What wrangler asks besides versions and deployments. */
const cloudflareAnswers: Record<string, unknown> = {
  "GET ": {
    default_environment: { script: { tag: "t", last_deployed_from: "wrangler" } },
    subdomain: { enabled: false, previews_enabled: false },
  },
  "GET settings": { bindings: [], tags: [] },
  "GET secrets": [],
  "POST versions": {
    ...{ id: uuid(7), startup_time_ms: 1, metadata: { has_preview: false } },
    resources: { script: { etag: "e" } },
  },
};

/** As Cloudflare documents its list: `until` includes that moment, and a read without `per_page` returns 10. */
const asAsked = (all: Deployment[], query: URLSearchParams) =>
  all
    .filter(({ created_on }) => !(Date.parse(created_on) > Date.parse(query.get("until") ?? "")))
    .slice(0, Number(query.get("per_page") ?? 10));

describe("the scripts that move a Worker version", () => {
  let database: URL;
  let fixture: MemberDataFixture;
  let temp = "";
  let cloudflare: Server;
  let posts: string[] = [];
  /** Every write that reached Cloudflare. */
  let writes: string[] = [];
  let status = 200;
  /** Cloudflare accepts a switch, but does not make it yet. */
  let held: (() => World) | null = null;
  let holding = false;
  /** Cloudflare answers, but does not list the deployment or its message. */
  let listed = true;
  /** What Cloudflare makes of a read of the deployment list, newest first. */
  let lists: (all: Deployment[], query: URLSearchParams) => Deployment[] | Promise<Deployment[]>;
  /** Runs before Cloudflare makes a switch. Its answer, if any, replaces the switch. */
  let onSwitch: (versions: string) => number | void | Promise<number | void> = () => {};
  /** The last switch that got such an answer. Cloudflare may still make it: `lands`. */
  let lost: Deployment;
  /** The smoke checks of a release: whether they pass while this deployment serves, or kill it. */
  let healthy: (versions: string) => boolean | "killed" | Promise<boolean | "killed"> = () => true;
  /** Runs while the release applies its migrations. */
  let migrating: () => void | Promise<void>;
  let botProbe: () => string | Promise<string> = () => '{"list":"2026-12-20T09:00:00.000000Z"}';
  /** Runs when the release has built the app, before the upload. */
  let built: () => void | Promise<void>;
  /** Runs when web has finished, before the Jobs deploy. */
  let webDone: () => void | Promise<void>;
  /** Runs when the real wrangler looks at the Jobs version that it is to deploy. */
  let looking: () => unknown;
  useEventReadFixture(async (created) => {
    fixture = created;
    database = new URL(process.env.DATABASE_URL!);
    await fixture.client`CREATE SCHEMA IF NOT EXISTS drizzle`;
  }, "Worker switch tests");
  beforeEach(async () => {
    await fixture.client`DROP TABLE IF EXISTS drizzle.worker_switches`;
    posts = [];
    writes = [];
    status = 200;
    held = null;
    holding = false;
    listed = true;
    lists = asAsked;
    onSwitch = () => {};
    healthy = () => true;
    migrating = built = webDone = looking = () => {};
    botProbe = () => '{"list":"2026-12-20T09:00:00.000000Z"}';
    cloudflare = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const file = join(temp, "world.json");
      if (request.url === "/smoke") return response.end(String(await healthy(served())));
      if (request.url === "/leaderboard-bot") return response.end(await botProbe());
      if (request.url === "/built") {
        await built();
        return response.end();
      }
      if (request.url === "/migration") {
        await migrating();
        return response.end();
      }
      if (request.url === "/tail") {
        await webDone();
        return response.end();
      }
      const upload = request.method === "POST" && /\/versions(?:\?|$)/.test(request.url!);
      const sent =
        request.method === "POST" && !upload && JSON.parse(Buffer.concat(chunks).toString());
      const instead = sent.versions && (await onSwitch(shown(sent.versions)));
      if (instead) {
        lost = { ...sent, id: `late ${sent.annotations["workers/message"]}` };
        return response.writeHead(instead).end("{}");
      }
      const state: World = JSON.parse(readFileSync(file, "utf8"));
      const url = new URL(request.url!, "http://cloudflare");
      const [, name = "", part = "", id] =
        /\/workers\/\w+\/([\w-]+)(?:\/([\w-]+))?(?:\/([\w-]+))?/.exec(url.pathname) ?? [];
      if (request.method === "GET" && name === JOBS && part === "versions" && id) await looking();
      if (request.method !== "GET") writes.push(`${request.method} ${name}/${part}`);
      if (part !== "deployments") {
        const result = id
          ? state.versions[name]!.find((version) => version.id === id)
          : (cloudflareAnswers[`${request.method} ${part}`] ?? {});
        return response.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
      }
      const list = state.deployments[name]!;
      if (request.method === "POST") {
        const { versions, annotations } = sent;
        posts.push(`${request.headers.authorization} ${versions[0].version_id}`);
        const id = posts.length > 1 ? `new ${posts.length}` : "new";
        const made = { id, created_on: new Date().toISOString(), versions, annotations };
        list.push(made);
        if (holding) held = () => state;
        else writeFileSync(file, JSON.stringify(state));
      }
      const shownNow = [...list].reverse().filter(({ id }) => listed || !id.startsWith("new"));
      const result =
        request.method === "POST"
          ? { id: list.at(-1)!.id }
          : { deployments: await lists(shownNow, url.searchParams) };
      response.writeHead(request.method === "POST" ? status : 200, { "cf-ray": "a-ray-id" });
      response.end(JSON.stringify({ success: true, result }));
    });
    await new Promise<void>((resolve) => cloudflare.listen(0, "127.0.0.1", resolve));
    temp = mkdtempSync(join(tmpdir(), "alert-writers-"));
    mkdirSync(join(temp, "bin"));
    writeFileSync(join(temp, "bin/package.json"), '{"type":"module"}');
    for (const tool of ["npx", "npm", "git"])
      writeFileSync(join(temp, "bin", tool), stub, { mode: 0o755 });
    writeFileSync(join(temp, "bin/curl"), curl, { mode: 0o755 });
    for (const tool of TOOLS)
      symlinkSync(
        ["/usr/bin", "/bin"].map((folder) => join(folder, tool)).find((file) => existsSync(file))!,
        join(temp, "bin", tool),
      );
    writeFileSync(join(temp, "network.mjs"), network);
    // Wrangler asks the npm registry for a newer version unless it did so today.
    mkdirSync(join(temp, "update-check"));
    writeFileSync(
      join(temp, "update-check/wrangler-latest.json"),
      JSON.stringify({ latest: null, lastUpdate: Date.now() }),
    );
    // No test may reach the pinned database host. The scripts get the test database instead.
    writeFileSync(
      join(temp, "database.mjs"),
      `import real from ${JSON.stringify(import.meta.resolve("postgres"))};
import { existsSync } from "node:fs";
export default (_url, { max, onnotice, connection }) => {
  const url = new URL(process.env.STUB_DATABASE);
  if (existsSync(${JSON.stringify(join(temp, "database-away"))})) url.pathname = "/two_web_missing";
  return real(url.href, { max, onnotice, connect_timeout: 5, password: () => url.password,
    connection: { ...connection, search_path: "${fixture.schemaName}" } });
};
`,
    );
    writeFileSync(
      join(temp, "offline.mjs"),
      `import { registerHooks } from "node:module";
const fast = "data:text/javascript,export const setTimeout = (ms) => new Promise((done) => globalThis.setTimeout(done, ms / 100));";
registerHooks({ resolve: (id, context, next) => id === "postgres"
  ? { url: ${JSON.stringify(pathToFileURL(join(temp, "database.mjs")).href)}, shortCircuit: true }
  : id === "node:timers/promises" ? { url: fast, shortCircuit: true } : next(id, context) });
`,
    );
    // Everything node runs is real except the steps that would reach a network.
    writeFileSync(
      join(temp, "bin/node"),
      `#!/bin/sh
case "$1" in
  ci/alert-writers.mjs|ci/clean-checkout.mjs|ci/traffic-gate.mjs|ci/web-release.mjs|ci/gradual-promote/gradual-promote.mjs)
    [ "$2" = settle ] || exec ${process.execPath} --import ${temp}/offline.mjs "$@";;
  bin/smoke.mjs)
    case "$(curl -s "$CLOUDFLARE_API_BASE_URL/smoke")" in
      true) exit 0;;
      killed) kill -9 $PPID;;
    esac
    exit 1;;
  ci/web-secret-updates.mjs) exit 0;;
  ci/db-migrate.mjs) [ "$2" = apply ] && curl -s "$CLOUDFLARE_API_BASE_URL/migration";;
esac
echo "node $1 $2" >> "$STUB_LOG"
`,
      { mode: 0o755 },
    );
    writeFileSync(join(temp, "bin/sleep"), "#!/bin/sh\n", { mode: 0o755 });
  });
  /** The calls that would have left this machine. */
  const live = () =>
    existsSync(join(temp, "live")) ? readFileSync(join(temp, "live"), "utf8") : "";
  afterEach(() => {
    cloudflare?.close();
    const calls = live();
    rmSync(temp, { recursive: true, force: true });
    expect(calls).toBe("");
  });

  const current = (): World => JSON.parse(readFileSync(join(temp, "world.json"), "utf8"));
  /** What production web serves. */
  const served = () => shown(current().deployments[WEB]!.at(-1)!.versions);
  const run = async (command: string[], state = world(), extra = {}) => {
    const log = join(temp, "log");
    writeFileSync(log, "");
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    const child = spawn(command[0]!, command.slice(1), {
      env: {
        PATH: `${temp}/bin`,
        NODE_OPTIONS: `--import=${pathToFileURL(join(temp, "network.mjs")).href}`,
        TMPDIR: temp,
        STUB_LIVE: join(temp, "live"),
        HOME: temp,
        STUB_LOG: log,
        STUB_WORLD: join(temp, "world.json"),
        STUB_CONTRACT: readFileSync("src/games/alert-contract.txt", "utf8").trim(),
        CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${(cloudflare.address() as AddressInfo).port}`,
        CLOUDFLARE_API_TOKEN: "synthetic",
        CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
        STUB_DATABASE: database.href,
        PRODUCTION_DATABASE_URL: `postgres://r.mmzi498bs6m5:x@aws-us-east-1-1.pg.psdb.cloud${database.pathname}?sslmode=require`,
        PRODUCTION_MIGRATION_IDENTITY_SHA256: createHash("sha256")
          .update(`${database.pathname.slice(1)}\0${database.username}`)
          .digest("hex"),
        ...extra,
      },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { status: code, output, log: readFileSync(log, "utf8") };
  };
  const rollback = (worker: string, n: number, ...rest: [World?, object?]) =>
    run(["bash", "scripts/rollback.sh", "production", worker, uuid(n)], ...rest);
  const stagingDatabase = () => ({
    PRODUCTION_DATABASE_URL: "",
    PLANETSCALE_STAGING_DATABASE_URL: `postgres://r.${PLANETSCALE_STAGING_BRANCH_ID}:x@${PLANETSCALE_STAGING_HOST}${database.pathname}?sslmode=require`,
  });
  const gate = (...command: string[]) =>
    run([join(temp, "bin/node"), "ci/traffic-gate.mjs", "production", "--", "npx", ...command]);

  it("records both rotation writers and refuses to increase the leaked share", async () => {
    const trial = (share: number, state: World) =>
      run(
        [
          join(temp, "bin/node"),
          "ci/traffic-gate.mjs",
          "production",
          "--rotation-from",
          uuid(3),
          "--",
          "npx",
          "wrangler",
          "versions",
          "deploy",
          "--name",
          WEB,
          `${uuid(3)}@${share}`,
          `${uuid(2)}@${100 - share}`,
          "--yes",
        ],
        state,
      );
    const first = await trial(95, world());
    expect(first.status, first.output).toBe(0);
    expect(served()).toBe("3@95 2@5");
    const rows = await fixture.client<
      { version: string }[]
    >`SELECT version FROM drizzle.worker_switches ORDER BY version`;
    expect(rows.map((row) => row.version)).toEqual([uuid(2), uuid(3)]);
    const next = await trial(99, current());
    expect(next.status).toBe(1);
    expect(next.output).toContain("must not increase");
    expect(served()).toBe("3@95 2@5");
  });

  it("exits when the gated command cannot start", async () => {
    const result = await run([
      join(temp, "bin/node"),
      "ci/traffic-gate.mjs",
      "production",
      "--",
      "missing-command",
    ]);
    expect(result.status).toBe(1);
    expect(writes).toEqual([]);
  });

  it("stops every call that would leave this machine", async () => {
    const calls = [
      ["curl", "-s", "https://guard.invalid/up"],
      ["npx", "wrangler", "deploy", "--config", "web/wrangler.production.jsonc"],
      ["npx", "wrangler", "secret", "list"],
      [process.execPath, "-e", "fetch('https://guard.invalid/').catch(() => process.exit(97))"],
    ];
    for (const [i, call] of calls.entries()) {
      expect((await run(call)).status, call.join(" ")).toBe(97);
      expect(live().trim().split("\n")).toHaveLength(i + 1);
    }
    expect((await run(["bash", "-c", "wget https://guard.invalid/"])).status).toBe(127);
    rmSync(join(temp, "live"));
  });

  it("moves web or Jobs to another compatible version, then cleans up", async () => {
    for (const [worker, name, n] of [
      ["web", WEB, 2],
      ["jobs", JOBS, 12],
    ] as const) {
      posts = [];
      const r = await rollback(worker, n);
      expect(r.status, r.output).toBe(0);
      expect(posts).toEqual([`Bearer synthetic ${uuid(n)}`]);
      expect(r.log).toBe(`rollback ${name} ${uuid(n)}\nnode ci/alert-writers.mjs settle\n`);
    }
  });

  it.each([
    ["web version from before the rules", "web", 1],
    ["web version without a commit tag", "web", 4],
    ["Jobs version from before the rules", "jobs", 11],
  ])("refuses a %s before anything changes", async (_, worker, n) => {
    const r = await rollback(worker, n);
    expect(r.status).not.toBe(0);
    expect(r.log).toBe("");
  });

  it("decides on the switch itself, whatever was checked before", async () => {
    const r = await gate("wrangler", "rollback", uuid(1), "--name", WEB);
    expect(r.log).toBe(`rollback ${WEB} ${uuid(1)}\n`);
    expect(r.status).toBe(1);
    expect(posts).toEqual([]);
  });

  it("does not let wrangler reach Cloudflare without the gate", async () => {
    const seen = join(temp, "seen");
    const script = `import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));`;
    const r = await run(
      [join(temp, "bin/node"), "ci/traffic-gate.mjs", "production", "--", process.execPath].concat(
        "--input-type=module",
        "-e",
        script,
      ),
      world(),
      { CLOUDFLARE_API_TOKEN: "the-real-token", CF_API_TOKEN: "the-real-token" },
    );
    expect(r.status, r.output).toBe(0);
    const env = readFileSync(seen, "utf8");
    expect(env).not.toContain("the-real-token");
    expect(env).not.toContain("PRODUCTION_DATABASE_URL");
  });

  it("reports a switch that Cloudflare did not confirm", async () => {
    status = 502;
    const r = await rollback("web", 2);
    expect(r.status).not.toBe(0);
    expect(r.output).toContain("did not confirm the switch");
    expect(posts).toHaveLength(1);
  });

  it("never forgets an accepted switch, however late Cloudflare makes it", async () => {
    // Alerts are off everywhere, so older web may take over. Then the answer never comes.
    const state = world();
    state.versions[JOBS]!.push(version(14, NEW, "false"));
    state.deployments = { [WEB]: [serves(6, 60)], [JOBS]: [serves(14, 60)] };
    holding = true;
    status = 502;
    expect((await rollback("web", 5, state)).output).toContain("did not confirm the switch");
    await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = now() - interval '1 year'`;
    posts = [];
    const early = await rollback("web", 3, state);
    expect(early.output).toContain("an unanswered request may still switch to it");
    expect(posts).toEqual([]);
    // It lands and is replaced again. The deployment itself is the proof that nothing is left.
    const after = held!();
    after.deployments[WEB]!.at(-1)!.created_on = minutesAgo(40);
    after.deployments[WEB]!.push(serves(6, 30));
    holding = false;
    status = 200;
    const late = await rollback("web", 3, after);
    expect(late.status, late.output).toBe(0);
    expect(await openSwitches(fixture.client)).toHaveLength(0);
  });

  /** Alerts are off everywhere, and Cloudflare never answered a switch to web version `n`, by default an older one. */
  const unanswered = async (n = 5) => {
    const state = world();
    state.versions[WEB]!.push(version(8, `${NEW}-8-1`, "false"));
    state.versions[JOBS]!.push(version(14, NEW, "false"));
    state.deployments = { [WEB]: [serves(6, 60)], [JOBS]: [serves(14, 60)] };
    holding = true;
    status = 502;
    expect((await rollback("web", n, state)).output).toContain("did not confirm the switch");
    holding = false;
    status = 200;
    posts = [];
    return { state, landed: held!() };
  };
  const without = (state: World, n: number) => {
    state.versions[WEB] = state.versions[WEB]!.filter(({ id }) => id !== uuid(n));
    return state;
  };
  const resolve = (state: World) =>
    run([join(temp, "bin/node"), "ci/alert-writers.mjs", "resolve", "production"], state);

  it("still moves to a safe version when Cloudflare no longer shows one that may land", async () => {
    const { state } = await unanswered();
    without(state, 5);
    const safe = await rollback("web", 8, state);
    expect(safe.status, safe.output).toBe(0);
    const on = await rollback("web", 3, state);
    expect(on.output).toContain("an unanswered request may still switch to it");
    expect(posts).toEqual([`Bearer synthetic ${uuid(8)}`]);
  });

  it("judges a version that is gone by what was read before the switch", async () => {
    const { state } = await unanswered(3);
    without(state, 3);
    const older = await rollback("web", 5, state);
    expect(older.output).toContain(`price alerts are on in ${uuid(3)}`);
    const mute = await rollback("web", 8, state);
    expect(mute.output).toContain("could not turn them off in this version");
    expect(posts).toEqual([]);
    const on = await rollback("web", 2, state);
    expect(on.status, on.output).toBe(0);
  });

  it("refuses to guess about a version that nobody read before it was gone", async () => {
    const { state } = await unanswered();
    const r = await rollback("web", 8, without(state, 6));
    expect(r.output).toContain(`Could not read Cloudflare: wrangler versions view ${uuid(6)}`);
    expect(posts).toEqual([]);
  });

  it("recognizes a switch that landed although its version is gone", async () => {
    const { landed } = await unanswered();
    landed.deployments[WEB]!.at(-1)!.created_on = minutesAgo(40);
    landed.deployments[WEB]!.push(serves(6, 30));
    const on = await rollback("web", 3, without(landed, 5));
    expect(on.status, on.output).toBe(0);
  });

  it("finds the proof of a landing behind the last 10 deployments", async () => {
    const { landed } = await unanswered();
    landed.deployments[WEB]!.at(-1)!.created_on = minutesAgo(40);
    for (let i = 0; i < 120; i++) landed.deployments[WEB]!.push(serves(6, 30 - i / 10));
    const early = await rollback("web", 3, landed);
    expect(early.output).toContain("alert-writers.mjs resolve production");
    const found = await resolve(landed);
    expect(found.status, found.output).toBe(0);
    const on = await rollback("web", 3, landed);
    expect(on.status, on.output).toBe(0);
  });

  it("does not take a missing, a repeated or a foreign deployment for the proof", async () => {
    const { state } = await unanswered();
    const [{ claim } = { claim: "" }] = await openSwitches(fixture.client);
    const annotations = { "workers/message": `${claim} copied` };
    state.deployments[WEB]!.push(serves(5, 50), { ...serves(6, 40), annotations });
    state.deployments[JOBS]!.push({ ...serves(14, 40), annotations });
    const r = await resolve(state);
    expect(r.status).toBe(1);
    expect(r.output).toContain(`web to ${uuid(5)}`);
    expect(r.output).toContain("HTTP 502, Ray ID a-ray-id");
    expect(await openSwitches(fixture.client)).toHaveLength(1);
    const on = await rollback("web", 3, state);
    expect(on.output).toContain("an unanswered request may still switch to it");
    expect(posts).toEqual([]);
  });

  it("retries confirmation when a deployment list stalls", async () => {
    let stalled = false;
    lists = (all, query) => {
      if (!stalled && all[0]?.id === "new") {
        stalled = true;
        return new Promise<Deployment[]>(() => {});
      }
      return asAsked(all, query);
    };
    expect((await rollback("jobs", 12)).status).toBe(0);
    expect(stalled).toBe(true);
    expect(await openSwitches(fixture.client)).toEqual([]);
  });

  it("proves an answered switch by its id when the list shows no message", async () => {
    listed = false;
    expect((await rollback("jobs", 12)).status).toBe(0);
    expect(await openSwitches(fixture.client)).toMatchObject([{ answer: "new" }]);
    const state: World = JSON.parse(readFileSync(join(temp, "world.json"), "utf8"));
    delete state.deployments[JOBS]!.at(-1)!.annotations;
    listed = true;
    const r = await resolve(state);
    expect(r.status, r.output).toBe(0);
    expect(await openSwitches(fixture.client)).toEqual([]);
  }, 30_000);

  it("ends only the claim that the staging deployment list proves", async () => {
    // Shaped like Cloudflare's list after a same-version Jobs switch whose answer was lost.
    const jobs = WORKERS.staging.jobs;
    const facts = { id: uuid(14), commit: OLD, alerts: false, cancel: false };
    const claim = await claimSwitch(fixture.client, "jobs", [facts]);
    await claimSwitch(fixture.client, "jobs", [facts]);
    await claimSwitch(fixture.client, "web", [{ ...facts, id: uuid(5) }]);
    const record = {
      id: uuid(100),
      created_on: "2026-01-02T03:04:05.67891Z",
      versions: [{ version_id: facts.id, percentage: 100 }],
      annotations: { "workers/message": `${claim} same version again` },
    };
    await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = '2026-01-02T03:04:04Z'`;
    const rows = () =>
      fixture.client`SELECT *, xmin::text FROM drizzle.worker_switches ORDER BY claim`;
    const before = await rows();
    const resolveStaging = (deployments: World["deployments"]) =>
      run(
        [join(temp, "bin/node"), "ci/alert-writers.mjs", "resolve", "staging"],
        { versions: {}, deployments: { [WORKERS.staging.web]: [], [jobs]: [], ...deployments } },
        stagingDatabase(),
      );

    const wrong = { version_id: uuid(9), percentage: 100 };
    const noProof: Record<string, World["deployments"]> = {
      "nothing new": {},
      "no message": { [jobs]: [{ ...record, annotations: {} }] },
      "another claim": {
        [jobs]: [{ ...record, annotations: { "workers/message": `${uuid(99)} for ${claim}` } }],
      },
      "another Worker": { [WORKERS.staging.web]: [record] },
      "another version": { [jobs]: [{ ...record, versions: [wrong] }] },
    };
    for (const [what, list] of Object.entries(noProof)) {
      const r = await resolveStaging(list);
      expect(r.status, what).toBe(1);
      expect(r.output, what).toContain(`claim ${claim}`);
      expect(await rows(), what).toEqual(before);
    }

    const found = await resolveStaging({ [jobs]: [record] });
    expect(found.output).toContain(`Claim ${claim} landed as deployment ${record.id}.`);
    const after = await rows();
    expect(after.filter((row) => row.claim !== claim)).toEqual(
      before.filter((row) => row.claim !== claim),
    );
    expect(after.find((row) => row.claim === claim)).toMatchObject({ deployment: record.id });
    const again = await resolveStaging({ [jobs]: [record] });
    expect(again.output).not.toContain(claim);
    expect(await rows()).toEqual(after);
    expect(posts).toEqual([]);
  }, 30_000);

  it("switches nothing when it cannot record the switch", async () => {
    const missing = new URL(database);
    missing.pathname = "/two_web_missing";
    const r = await rollback("web", 2, world(), { STUB_DATABASE: missing.href });
    expect(r.status).not.toBe(0);
    expect(posts).toEqual([]);
  });

  const { web: STAGING_WEB, jobs: STAGING_JOBS } = WORKERS.staging;
  /** Staging serves the new code with alerts on. */
  const stagingWorld = (): World => ({
    versions: {
      [STAGING_WEB]: [version(3, `${NEW}-3-1`), version(7, `${NEW}-7-1`)],
      [STAGING_JOBS]: [version(13, NEW)],
    },
    deployments: { [STAGING_WEB]: [serves(3, 60)], [STAGING_JOBS]: [serves(13, 60)] },
  });
  /** The package command, with what Cloudflare makes of its upload. */
  const deployStaging = (uploaded: Version, extra = {}, ...args: string[]) => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const state = stagingWorld();
    state.versions[STAGING_WEB]!.pop();
    return run(["bash", scripts.deploy, ...args], state, {
      ...stagingDatabase(),
      STUB_UPLOAD: JSON.stringify(uploaded),
      ...extra,
    });
  };
  const hono = (v: Version) => ({ ...v, resources: { ...v.resources, script: HONO } });

  it("releases the Kit app of the checked-out commit to staging", async () => {
    const r = await deployStaging(version(7, ""), {}, "--var", "KIT_ROUTE_HOME:false");
    expect(r.status, r.output).toBe(0);
    expect(r.log.trim().split("\n")).toEqual([
      "npm run build --prefix web",
      "versions upload --config web/wrangler.staging.jsonc --env= --tag --var KIT_ROUTE_HOME:false",
      `--config web/wrangler.staging.jsonc --env= ${uuid(7)}@100 --yes`,
      "node ci/alert-writers.mjs settle",
    ]);
    expect(posts).toEqual([`Bearer synthetic ${uuid(7)}`]);
  });

  it("releases Jobs of the checked-out commit to staging, then its crons and consumers", async () => {
    const r = await deployStaging(version(7, ""), {}, "jobs");
    expect(r.status, r.output).toBe(0);
    expect(r.log.trim().split("\n")).toEqual([
      "versions upload --config wrangler.jobs.jsonc --env= --tag",
      `--config wrangler.jobs.jsonc --env= ${uuid(7)}@100 --yes`,
      "triggers deploy wrangler.jobs.jsonc",
      "node ci/alert-writers.mjs settle",
    ]);
    expect(current().deployments[STAGING_JOBS]!.map(({ versions }) => shown(versions))).toEqual([
      "13@100",
      "7@100",
    ]);
  });

  it.each([
    ["local edits", ""],
    ["edits made during the upload", "versions upload"],
  ])("does not release Jobs with %s to staging", async (_, STUB_DIRTY) => {
    const r = await deployStaging(version(7, ""), { STUB_DIRTY }, "jobs");
    expect(r.status).toBe(1);
    expect(r.output).toContain("holds changes");
    expect(posts).toEqual([]);
  });

  it.each([
    ["local edits", version(7, ""), { STUB_DIRTY: "" }, "holds changes"],
    ["edits made during the build", version(7, ""), { STUB_DIRTY: "npm run" }, "holds changes"],
    ["the Hono app", hono(version(7, "")), {}, "not show it as the Kit app"],
    ["alerts that cannot be canceled", version(7, "", "false"), {}, "could not turn them off"],
  ])("does not release %s to staging", async (_, uploaded, extra, reason) => {
    const r = await deployStaging(uploaded, extra);
    expect(r.status).toBe(1);
    expect(r.output).toContain(reason);
    expect(posts).toEqual([]);
  });

  it("takes only variables as options of a staging release", async () => {
    const r = await deployStaging(version(7, ""), {}, "--name", STAGING_JOBS);
    expect(r.status).toBe(2);
    expect(r.log).toBe("");
  });

  it("does not move web to the Hono app by hand either", async () => {
    const state = world();
    state.versions[WEB]!.push(hono(version(7, `${NEW}-7-1`)));
    const r = await rollback("web", 7, state);
    expect(r.output).toContain("not show it as the Kit app");
    expect(posts).toEqual([]);
  });

  /** What decides how wrangler releases Jobs, as production has it. The code is a small Worker. */
  const { exports: jobsExports, triggers } = readWranglerConfig(readFileSync(JOBS_CONFIG, "utf8"))
    .env.production;
  const jobsWorker = { exports: jobsExports, triggers };

  /** The real wrangler behind the gate, with a small Worker under the name and domain of staging. */
  const realWrangler = async (name: string, command: string[], extra = {}) => {
    const project = join(temp, "project");
    mkdirSync(join(project, "assets"), { recursive: true });
    writeFileSync(join(project, "assets/a.txt"), "a");
    writeFileSync(
      join(project, "worker.js"),
      "export class LiveHub {}\nexport default { fetch: () => new Response() };",
    );
    const config = {
      name,
      main: "worker.js",
      compatibility_date: "2026-09-29",
      ...(name === STAGING_WEB
        ? {
            assets: { directory: "assets", binding: "ASSETS" },
            routes: [{ pattern: "next.togetherweown.com", custom_domain: true }],
            tail_consumers: [{ service: "two-web-next-alerts" }],
          }
        : jobsWorker),
    };
    writeFileSync(join(project, "wrangler.jsonc"), JSON.stringify(config));
    return run(
      [join(temp, "bin/node"), "ci/traffic-gate.mjs", "staging", "--", process.execPath].concat(
        "node_modules/wrangler/bin/wrangler.js",
        command,
        "--config",
        join(project, "wrangler.jsonc"),
      ),
      stagingWorld(),
      { ...stagingDatabase(), WRANGLER_SEND_METRICS: "false", ...extra },
    );
  };

  it("stops a full wrangler deploy of web at its first write", async () => {
    const r = await realWrangler(STAGING_WEB, ["deploy", "--tag", NEW]);
    expect(r.status, r.output).toBe(1);
    expect(r.output).toContain("Release with scripts/deploy-staging.sh, not with wrangler deploy");
    expect(writes).toEqual([]);
  }, 30_000);

  it("moves web with the real wrangler and never touches its domain", async () => {
    const r = await realWrangler(STAGING_WEB, ["versions", "deploy", `${uuid(7)}@100`, "--yes"]);
    expect(r.status, r.output).toBe(0);
    expect(posts).toEqual([`Bearer synthetic ${uuid(7)}`]);
    expect(writes).toEqual([
      `POST ${STAGING_WEB}/deployments`,
      `PATCH ${STAGING_WEB}/script-settings`,
    ]);
  }, 30_000);

  it("stops a full wrangler deploy of Jobs, whose upload would move the traffic", async () => {
    expect(jobsExports).toHaveProperty("LiveHub");
    const r = await realWrangler(STAGING_JOBS, ["deploy", "--tag", NEW]);
    expect(r.status, r.output).toBe(1);
    expect(r.output).toContain(`PUT /accounts/${"0".repeat(32)}/workers/scripts/${STAGING_JOBS}`);
    expect(writes).toEqual([]);
  }, 30_000);

  it("stops a release before the migration when the live version is no safe fallback", async () => {
    const upload = { STUB_UPLOAD: JSON.stringify(version(7, "")) };
    const safe = await run(["bash", "scripts/deploy.sh", NEW], world(), upload);
    expect(safe.log).toContain("node ci/db-migrate.mjs apply");
    const state = world();
    state.deployments[WEB] = [serves(1, 60)];
    const refused = await run(["bash", "scripts/deploy.sh", NEW], state, upload);
    expect(refused.status).not.toBe(0);
    expect(refused.log).not.toMatch(/db-migrate|versions deploy|rollback/);
  });

  /** Production serves version 3. The release brings in version 7, which has the same code. */
  const release = (extra = {}, state = world()) =>
    run(["bash", "scripts/deploy.sh", NEW], state, {
      STUB_UPLOAD: JSON.stringify(version(7, "")),
      ...extra,
    });
  /** As the deploy workflow runs it: `minutes` ago somebody asked for it. A re-run keeps that. */
  const requested = (minutes: number, GITHUB_RUN_ID = "next") => ({
    GITHUB_RUN_ID,
    RELEASE_REQUESTED_AT: new Date(Date.now() - minutes * 60_000).toISOString(),
  });
  /** Requested after all that a test did so far, by more than the clocks may differ. */
  const requestedLast = () => requested(-2);
  const recover = (commit = NEW, ...options: string[]) =>
    run(
      [join(temp, "bin/node"), "ci/web-release.mjs", "recover", "production", commit, ...options],
      current(),
    );
  const link = {
    leaves: () => writeFileSync(join(temp, "database-away"), ""),
    returns: () => rmSync(join(temp, "database-away"), { force: true }),
  };
  const switches: string[] = [];
  /** Records every switch that Cloudflare makes, and lets `then` act on it first. */
  const watch = (then: (versions: string) => number | void = () => {}) => {
    switches.length = 0;
    onSwitch = (versions) => {
      const instead = then(versions);
      switches.push(instead ? `${versions} answered ${instead}` : versions);
      return instead;
    };
  };
  /** The checks fail from this share of traffic on, and the database leaves with them. */
  const failsAt = (share: number, away = true) => {
    healthy = (versions) => {
      if (!versions.endsWith(`7@${share}`)) return true;
      if (away) link.leaves();
      return false;
    };
  };
  const PROBE = "3@100 7@0";
  const STEPS = ["3@95 7@5", "3@50 7@50", "7@100"];

  /** Cloudflare makes a switch now that it had left without an answer. */
  const lands = (deployment: Omit<Deployment, "created_on">, worker = WEB) => {
    const state = current();
    state.deployments[worker]!.push({ ...deployment, created_on: new Date().toISOString() });
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
  };

  /** What the deploy job does after its script has ended, however it ended. */
  const afterScript = (extra = {}) =>
    run(
      [
        join(temp, "bin/node"),
        ...["ci/web-release.mjs", "back", "production", join(temp, "web-release.json")],
      ],
      current(),
      extra,
    );

  it("finishes a release and keeps no way back", async () => {
    watch();
    const r = await release({ RUNNER_TEMP: temp });
    expect(r.status, r.output).toBe(0);
    // A 0% probe also writes the previous version at 100% and must use the release gate.
    expect(r.log).not.toMatch(/past the gate: (?!deploy (?:tail|edge)\/)/);
    expect(r.log).toContain("deploy edge/wrangler.leaderboard-gate.jsonc");
    expect(r.log).toContain("deploy tail/wrangler.jsonc");
    expect(r.log).toContain("deploy wrangler.jobs.jsonc");
    expect(r.log).toContain("triggers deploy wrangler.jobs.jsonc");
    expect(r.log).toContain("node ci/alert-writers.mjs settle");
    expect(switches).toEqual([PROBE, ...STEPS]);
    expect(await openSwitches(fixture.client)).toEqual([]);
    expect((await afterScript()).output).toContain("Nothing to take back");
    expect((await recover()).output).toContain("Nothing to take back");
    expect(served()).toBe("7@100");
  }, 60_000);

  it("refuses the 0% probe step after an operator rollback during migrations", async () => {
    watch();
    let gateAttached = false;
    migrating = async () => {
      // operatorMovesTo runs a nested stubbed command, which resets STUB_LOG.
      gateAttached = readFileSync(join(temp, "log"), "utf8").includes(
        "deploy edge/wrangler.leaderboard-gate.jsonc",
      );
      await operatorMovesTo(2);
    };
    const r = await release({ RUNNER_TEMP: temp });
    expect(r.status).toBe(1);
    expect(r.output).toContain("Another command has moved web since");
    expect(switches).toEqual(["2@100"]);
    expect(served()).toBe("2@100");
    expect(await openSwitches(fixture.client)).toEqual([]);
    expect(gateAttached).toBe(true);
  }, 60_000);

  it("withdraws instead of overwriting an operator rollback made during the 0% bot check", async () => {
    watch();
    let moved = false;
    let gateAttached = false;
    botProbe = async () => {
      if (!moved) {
        moved = true;
        // operatorMovesTo runs a nested stubbed command, which resets STUB_LOG.
        gateAttached = readFileSync(join(temp, "log"), "utf8").includes(
          "deploy edge/wrangler.leaderboard-gate.jsonc",
        );
        await operatorMovesTo(2);
      }
      return "";
    };
    const r = await release({ RUNNER_TEMP: temp });
    expect(r.status).toBe(1);
    expect(r.output).toContain("Another command has moved web since");
    expect(switches).toEqual([PROBE, "2@100"]);
    expect(served()).toBe("2@100");
    expect(await openSwitches(fixture.client)).toEqual([]);
    expect(gateAttached).toBe(true);
  }, 60_000);

  it("rolls back the 0% probe step when the bot gate check fails and keeps the leaderboard gate", async () => {
    watch();
    botProbe = () => "";
    const r = await release({ RUNNER_TEMP: temp });
    expect(r.status).toBe(1);
    expect(switches).toEqual([PROBE, "3@100"]);
    expect(served()).toBe("3@100");
    expect(await openSwitches(fixture.client)).toEqual([]);
    expect(r.log).toContain("deploy edge/wrangler.leaderboard-gate.jsonc");
  }, 60_000);

  it.each([
    [5, 1],
    [50, 2],
    [100, 3],
  ])(
    "takes a release that fails at %i percent back while the database is away",
    async (share, steps) => {
      watch();
      failsAt(share);
      const r = await release();
      expect(r.status).toBe(1);
      expect(switches).toEqual([PROBE, ...STEPS.slice(0, steps), "3@100"]);
      expect(served()).toBe("3@100");
      // Back again, the database learns from the deployment list what happened.
      link.returns();
      const again = await recover();
      expect(again.status, again.output).toBe(0);
      expect((await resolve(current())).status).toBe(0);
      expect(await openSwitches(fixture.client)).toEqual([]);
      expect(switches).toHaveLength(steps + 2);
    },
    60_000,
  );

  it("takes a killed release back with what it left behind, without the database", async () => {
    watch();
    healthy = (versions) => {
      if (versions !== STEPS[1]) return true;
      link.leaves();
      return "killed";
    };
    await release({ RUNNER_TEMP: temp });
    expect(served()).toBe(STEPS[1]);
    const back = await afterScript();
    expect(back.status, back.output).toBe(0);
    expect(served()).toBe("3@100");
    link.returns();
    // Nothing stays open, so nothing keeps alerts off later.
    expect((await resolve(current())).status).toBe(0);
    expect(await openSwitches(fixture.client)).toEqual([]);
  }, 60_000);

  it("takes a failed release back when Cloudflare lists no messages", async () => {
    watch(() => {
      const state = current();
      for (const deployment of state.deployments[WEB]!) delete deployment.annotations;
      writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    });
    failsAt(50);
    await release();
    expect(served()).toBe("3@100");
  }, 60_000);

  it.each([
    ["no messages", {}],
    ["empty messages", { "workers/message": "" }],
  ])(
    "takes a failed release back and finishes the next one when Cloudflare lists %s",
    async (_, annotations) => {
      lists = (all, query) => asAsked(all, query).map((made) => ({ ...made, annotations }));
      watch();
      failsAt(50);
      await release();
      expect(switches).toEqual([PROBE, ...STEPS.slice(0, 2), "3@100"]);
      link.returns();
      healthy = () => true;
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it("leaves a newer move alone when an older release fails", async () => {
    watch();
    healthy = (versions) => {
      if (versions !== "3@50 7@50") return true;
      const state = current();
      state.deployments[WEB]!.push({ ...serves(2, 0), created_on: new Date().toISOString() });
      writeFileSync(join(temp, "world.json"), JSON.stringify(state));
      return false;
    };
    const r = await release();
    expect(r.status).toBe(1);
    expect(r.output).toContain("Another command has moved web since");
    expect(switches).toEqual([PROBE, ...STEPS.slice(0, 2)]);
    expect((await recover()).status).toBe(0);
    expect(served()).toBe("2@100");
    expect(await openSwitches(fixture.client)).toEqual([]);
  }, 60_000);

  it("leaves a move alone that was made while its way back started", async () => {
    const moved = (n: number) => JSON.stringify(serves(n, 0));
    watch();
    failsAt(5);
    const r = await release({ STUB_MOVED: moved(2) });
    expect(r.output).toContain("Another command has moved web since");
    expect(switches).toEqual([PROBE, STEPS[0]]);
    expect(served()).toBe("2@100");
    link.returns();
    // The same for a release that died and is taken back later.
    await minutesPass(16);
    healthy = () => "killed";
    const next = { STUB_UPLOAD: JSON.stringify(version(8, "")), ...requestedLast() };
    await release(next, current());
    expect(served()).toBe("2@95 8@5");
    watch();
    const command = ["ci/web-release.mjs", "recover", "production", NEW];
    const late = await run([join(temp, "bin/node"), ...command], current(), {
      STUB_MOVED: moved(6),
    });
    expect(late.output).toContain("Another command has moved web since");
    // That is no failure: the next release runs this first, maybe beside another run of it.
    expect(late.status, late.output).toBe(0);
    expect(switches).toEqual([]);
    expect(served()).toBe("6@100");
  }, 60_000);

  it("does not take the next step over another command's move", async () => {
    watch();
    healthy = (versions) => {
      const state = current();
      state.deployments[WEB]!.push({ ...serves(3, 0), created_on: new Date().toISOString() });
      if (versions === "3@95 7@5") writeFileSync(join(temp, "world.json"), JSON.stringify(state));
      return true;
    };
    expect((await release()).status).toBe(1);
    // The version before serves by a decision of its own, so nothing is sent over it.
    expect(switches).toEqual([PROBE, STEPS[0]]);
    expect(served()).toBe("3@100");
  }, 60_000);

  it("says so when its way back replaced a move made at the same moment", async () => {
    let raced = false;
    watch((versions) => {
      if (versions !== "3@100" || raced) return;
      raced = true;
      const state = current();
      state.deployments[WEB]!.push({ ...serves(2, 0), created_on: new Date().toISOString() });
      writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    });
    failsAt(5);
    const r = await release();
    expect(r.output).toContain(`this switch replaced its deployment 2 0 (${uuid(2)})`);
  }, 60_000);

  it("never sends the claimed way back twice, and recovers when the database returns", async () => {
    watch((versions) => (versions === "3@100" ? 502 : undefined));
    failsAt(5);
    const r = await release();
    expect(r.status).toBe(1);
    expect(switches).toEqual([PROBE, STEPS[0], "3@100 answered 502"]);
    expect(served()).toBe("3@95 7@5");
    // The process is gone. A new one waits for the database, then takes web back once.
    watch();
    const waiting = recover(NEW, "--wait");
    await new Promise((done) => setTimeout(done, 1500));
    expect(switches).toEqual([]);
    link.returns();
    const recovered = await waiting;
    expect(recovered.status, recovered.output).toBe(0);
    expect(switches).toEqual(["3@100"]);
    expect((await recover()).output).toContain("Nothing to take back");
    expect(switches).toEqual(["3@100"]);
    // The first one was accepted for all anybody knows, so it still counts.
    expect(await openSwitches(fixture.client)).toMatchObject([{ version: uuid(3) }]);
  }, 60_000);

  it("notices a way back that Cloudflare made without an answer", async () => {
    watch((versions) => {
      status = versions === "3@100" ? 502 : 200;
    });
    failsAt(50);
    const r = await release();
    expect(r.output).toContain(`web serves ${uuid(3)}`);
    expect(switches).toEqual([PROBE, ...STEPS.slice(0, 2), "3@100"]);
  }, 60_000);

  /** A release that died at 5 percent, for example with its machine. */
  const died = async (state = world(), extra = {}) => {
    watch((versions) => (versions === "3@100" ? 502 : undefined));
    failsAt(5);
    await release(extra, state);
    link.returns();
    watch();
  };

  it("leaves a release alone that may still be running", async () => {
    await died();
    const young = await recover(NEXT);
    expect(young.output).toContain("may still be running");
    expect(switches).toEqual([]);
    await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = now() - interval '16 minutes'`;
    expect((await recover(NEXT)).status).toBe(0);
    expect(switches).toEqual(["3@100"]);
  }, 60_000);

  it("leaves a move alone that was made while a second way back started", async () => {
    // The first one got no answer, so the next step of the job tries again with a claim of its own.
    await died(world(), { RUNNER_TEMP: temp });
    const r = await afterScript({ STUB_MOVED: JSON.stringify(serves(2, 0)) });
    expect(r.output).toContain("Another command has moved web since");
    expect(switches).toEqual([]);
    expect(served()).toBe("2@100");
  }, 60_000);

  it("does not wait for a secret that is missing", async () => {
    const r = await run(
      [join(temp, "bin/node"), "ci/web-release.mjs", "recover", "production", NEW, "--wait"],
      world(),
      { PRODUCTION_DATABASE_URL: "" },
    );
    expect(r.status).toBe(1);
  }, 60_000);

  it("does not let a late recovery touch a newer release", async () => {
    await died();
    expect((await rollback("web", 2, current())).status).toBe(0);
    expect((await recover(NEW, "--wait")).status).toBe(0);
    expect(served()).toBe("2@100");
  }, 60_000);

  it("starts the next release from the version before a dead one", async () => {
    await died();
    healthy = () => true;
    const next = JSON.stringify(version(8, ""));
    const r = await release({ STUB_UPLOAD: next, ...requestedLast() }, current());
    expect(r.status, r.output).toBe(0);
    expect(switches).toEqual(["3@100", "3@100 8@0", "3@95 8@5", "3@50 8@50", "8@100"]);
  }, 60_000);

  it("does not wait for a step that Cloudflare lists although its answer was lost", async () => {
    watch((versions) => {
      status = versions === STEPS[0] ? 502 : 200;
    });
    expect((await release()).status).toBe(1);
    expect(switches).toEqual([PROBE, STEPS[0], "3@100"]);
    const r = await recover(NEW, "--wait");
    expect(r.output).toContain("landed as deployment");
    expect(await openSwitches(fixture.client)).toEqual([]);
    expect(switches).toHaveLength(3);
  }, 60_000);

  it.each([
    ["the way back", 3],
    ["a newer move", 2],
  ])(
    "waits for a step without an answer that may land after %s",
    async (_, last) => {
      watch((versions) => (versions === STEPS[0] ? 502 : undefined));
      expect((await release()).status).toBe(1);
      expect(served()).toBe("3@100");
      const step = lost;
      if (last !== 3) expect((await rollback("web", last, current())).status).toBe(0);
      watch();
      const waiting = recover(NEW, "--wait");
      await new Promise((done) => setTimeout(done, 1500));
      lands(step);
      const r = await waiting;
      expect(r.status, r.output).toBe(0);
      expect(switches).toEqual([`${last}@100`]);
    },
    60_000,
  );

  /** Runs what the repository runs by itself later, when the jobs of a release are long over. */
  const scheduledLook = async () => {
    const commands = readdirSync(".github/workflows")
      .map((file) => readFileSync(join(".github/workflows", file), "utf8"))
      .filter((text) => /^ {2}schedule:$/m.test(text))
      .flatMap((text) => [...text.matchAll(/^ +run: node (ci\/web-release\.mjs recover .+)$/gm)]);
    expect(commands).toHaveLength(1);
    return run([join(temp, "bin/node"), ...commands[0]![1]!.split(" ")], current());
  };
  const minutesPass = (minutes: number) => {
    const state = current();
    for (const made of Object.values(state.deployments).flat())
      made.created_on = new Date(Date.parse(made.created_on) - minutes * 60_000).toISOString();
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    return fixture.client`UPDATE drizzle.worker_switches SET claimed_at = claimed_at - ${minutes} * interval '1 minute'`;
  };
  /** A later release, of version 8. */
  const nextRelease = async () => {
    const r = await release(
      { STUB_UPLOAD: JSON.stringify(version(8, "")), ...requestedLast() },
      current(),
    );
    expect(r.status, r.output).toBe(0);
  };
  const operatorMovesTo = async (n: number) =>
    expect((await rollback("web", n, current())).status).toBe(0);
  /** Two looks. The first may move web to version `n`, the second finds nothing to do. */
  const looksEndAt = async (n: number, moves = [`${n}@100`]) => {
    watch();
    const first = await scheduledLook();
    expect(first.status, first.output).toBe(0);
    expect(served()).toBe(`${n}@100`);
    expect((await scheduledLook()).status).toBe(0);
    expect(switches).toEqual(moves);
  };

  it("migrates after the upload, and moves web only through the traffic gate", async () => {
    watch();
    const r = await release();
    expect(r.status, r.output).toBe(0);
    const at = (what: string) => r.log.indexOf(what);
    expect(at("versions upload")).toBeGreaterThan(-1);
    // If Cloudflare refuses the Jobs version, nothing has changed yet.
    expect(at("versions upload --config wrangler.jobs.jsonc")).toBeGreaterThan(-1);
    expect(r.log.lastIndexOf("versions upload")).toBeLessThan(at("ci/db-migrate.mjs apply"));
    expect(at("ci/db-migrate.mjs apply")).toBeLessThan(at(`--name ${WEB}`));
    expect(at(`--name ${WEB}`)).toBeLessThan(at("\ndeploy wrangler.jobs.jsonc"));
    expect(at("\ndeploy wrangler.jobs.jsonc")).toBeLessThan(at("triggers deploy"));
    expect(r.log.match(/ci\/db-migrate\.mjs apply/g)).toHaveLength(1);
    expect(r.log).not.toMatch(/past the gate: --env/);
    expect(switches).toEqual([PROBE, ...STEPS]);
  }, 60_000);

  it("does not start over a move that was made during the migrations", async () => {
    watch();
    migrating = () => operatorMovesTo(2);
    const r = await release();
    expect(r.status).toBe(1);
    expect(r.output).toContain("Another command has moved web since");
    expect([switches, served()]).toEqual([["2@100"], "2@100"]);
    expect(await openSwitches(fixture.client)).toEqual([]);
  }, 60_000);

  it.each([
    [5, "nothing newer", 3, async () => {}],
    [50, "nothing newer", 3, async () => {}],
    [5, "a newer release", 8, nextRelease],
    [50, "an operator's move", 2, () => operatorMovesTo(2)],
  ])(
    "takes back a %i percent step that lands after the recovery ended, over %s",
    async (share, _, last, move) => {
      watch((versions) => (versions === STEPS[share === 5 ? 0 : 1] ? 502 : undefined));
      expect((await release()).status).toBe(1);
      const step = lost;
      await minutesPass(16);
      const ended = await recover(NEW, "--wait");
      expect(ended.status, ended.output).toBe(0);
      expect(ended.output).toContain("may still land");
      await move();
      await minutesPass(16);
      lands(step);
      await looksEndAt(last);
    },
    60_000,
  );

  it.each([STEPS[0]!, STEPS[1]!])(
    "takes a release back that died at %s when the database returns after the recovery ended",
    async (step) => {
      watch();
      healthy = (versions) => {
        if (versions !== step) return true;
        link.leaves();
        return "killed";
      };
      await release();
      // GitHub ends the recovery job after 6 hours.
      await minutesPass(360);
      expect((await scheduledLook()).status).toBe(1);
      expect(served()).toBe(step);
      link.returns();
      await looksEndAt(3);
    },
    60_000,
  );

  it("takes back a way back that lands over a newer release", async () => {
    watch((versions) => (versions === "3@100" ? 502 : undefined));
    failsAt(5, false);
    await release();
    const wayBack = lost;
    healthy = () => true;
    watch();
    expect((await recover(NEW, "--wait")).status).toBe(0);
    await minutesPass(16);
    await nextRelease();
    await minutesPass(16);
    lands(wayBack);
    await looksEndAt(8);
  }, 60_000);

  it.each([
    ["a newer release", 8, nextRelease],
    ["a newer move by hand", 3, () => operatorMovesTo(3)],
  ])(
    "takes back a rollback that lands over %s",
    async (_, last, move) => {
      watch((versions) => (versions === "2@100" ? 502 : undefined));
      expect((await rollback("web", 2)).status).not.toBe(0);
      const old = lost;
      watch();
      await move();
      await minutesPass(16);
      lands(old);
      await looksEndAt(last);
      // A new decision for the same version stays, also if it was made beside another
      // command and decided first: Cloudflare confirmed it at once, so it was not late.
      await operatorMovesTo(2);
      await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = now() - interval '1 day'
        WHERE version = ${uuid(2)} AND answer = deployment`;
      await looksEndAt(2, []);
    },
    60_000,
  );

  it("keeps a rollback that lands late when only a failed release came after it", async () => {
    watch((versions) => (versions === "2@100" ? 502 : undefined));
    expect((await rollback("web", 2)).status).not.toBe(0);
    const wanted = lost;
    await died(current());
    healthy = () => true;
    expect((await recover()).status).toBe(0);
    expect(served()).toBe("3@100");
    await minutesPass(16);
    lands(wanted);
    await looksEndAt(2, []);
  }, 60_000);

  it("keeps the move that Cloudflare made last when two commands ran side by side", async () => {
    expect((await rollback("web", 2)).status).toBe(0);
    await operatorMovesTo(3);
    // The second one decided first. Cloudflare confirmed both, so neither was late.
    await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = claimed_at - interval '1 hour'
      WHERE version = ${uuid(3)}`;
    await looksEndAt(3, []);
    await died(current());
    await minutesPass(16);
    await looksEndAt(3);
  }, 60_000);

  /** What the settle step makes of an alert that older code saved, one hour before the last three. */
  const settlesSavedAlert = async (hidden: number[] = []) => {
    await minutesPass(180);
    await fixture.client`INSERT INTO users (id, username, member) VALUES ('1', 'a', true)`;
    await fixture.client`INSERT INTO games (igdb_id, slug, name, allowlisted, fetched_at, stale_at)
      VALUES (1, 'g', 'G', true, now(), now() + interval '1 day')`;
    await fixture.client`INSERT INTO member_game_lists
        (member_id, igdb_id, list, added_at, alert_below_cents, alert_discord, alert_set_at)
      VALUES ('1', 1, 'wishlist', now() - interval '5 hours', 500, true, now() - interval '4 hours')`;
    const state = current();
    state.deployments[WEB] = state.deployments[WEB]!.filter(
      ({ versions }) => !hidden.some((n) => shown(versions) === `${n}@100`),
    );
    const command = [
      ...[process.execPath, "--import", join(temp, "offline.mjs")],
      ...["ci/alert-writers.mjs", "settle", "production"],
    ];
    const r = await run(command, state);
    const [row] = await fixture.client`SELECT alert_below_cents AS cents,
      alert_added_at IS NOT DISTINCT FROM added_at AS active FROM member_game_lists`;
    await fixture.reset();
    await fixture.client`DELETE FROM games`;
    expect(r.status, r.output).toBe(0);
    expect(row!.cents).toBe(500);
    expect(r.output).toContain(row!.active ? "active again: 1" : "1 stored alerts stay silent");
    return row!.active;
  };
  /** Web served version 8 with this tag, then maybe other versions. No script recorded that. */
  const servedBefore = (tag: string, ...later: number[]) => {
    const state = world();
    state.versions[WEB]!.push(version(8, tag));
    state.deployments[WEB] = [serves(8, 90), ...later.map((n) => serves(n, 30))];
    return state;
  };

  it.each([
    ["code that empties the save time", MAIN, [], [], true],
    ["code from before price alerts", OLD, [], [], false],
    ["an unknown version", "", [], [], false],
    ["such code, which Cloudflare no longer lists", OLD, [], [8], false],
    ["code before such code, which Cloudflare no longer lists", MAIN, [1], [1], false],
  ])(
    "decides on alerts saved while web served %s",
    async (_, tag, later, hidden, wanted) => {
      expect((await rollback("web", 3, servedBefore(tag, ...later))).status).toBe(0);
      expect(await settlesSavedAlert(hidden)).toBe(wanted);
    },
    60_000,
  );

  it("still knows a saved alert is wanted after a failed release", async () => {
    expect((await rollback("web", 3, servedBefore(MAIN))).status).toBe(0);
    watch();
    failsAt(50, false);
    await release({}, current());
    expect(switches).toEqual([PROBE, ...STEPS.slice(0, 2), "3@100"]);
    expect(await settlesSavedAlert()).toBe(true);
  }, 60_000);

  it("leaves saved alerts silent when another move came right before the recorded one", async () => {
    onSwitch = () => {
      onSwitch = () => {};
      lands(serves(1, 0));
    };
    expect((await rollback("web", 3, servedBefore(MAIN))).status).toBe(0);
    expect(await settlesSavedAlert([1])).toBe(false);
  }, 60_000);

  it("leaves saved alerts silent after a move that no script recorded", async () => {
    writeFileSync(join(temp, "world.json"), JSON.stringify(servedBefore(MAIN, 3)));
    await fixture.client.begin((tx) => claimSwitch(tx, "web", []));
    expect(await settlesSavedAlert()).toBe(false);
  }, 60_000);

  it("never goes to a release that failed after it had all traffic", async () => {
    watch((versions) => (versions === "2@100" ? 502 : undefined));
    expect((await rollback("web", 2)).status).not.toBe(0);
    const wanted = lost;
    watch();
    let bad = false;
    healthy = (versions) => {
      if (versions !== "7@100") return !bad;
      bad = true;
      lands(wanted);
      return false;
    };
    const r = await release({}, current());
    expect(r.output).toContain("Another command has moved web since");
    await minutesPass(16);
    await looksEndAt(2, []);
    expect(await openSwitches(fixture.client)).toEqual([]);
  }, 60_000);

  it("gives way to a move that it replaced at the same moment", async () => {
    await died();
    await minutesPass(16);
    let raced = false;
    watch((versions) => {
      if (versions === "3@100" && !raced) lands(serves(2, 0));
      raced = true;
    });
    const r = await scheduledLook();
    expect(r.status).toBe(1);
    expect(r.output).toContain(`this switch replaced its deployment 2 0 (${uuid(2)})`);
    expect(served()).toBe("3@100");
    await looksEndAt(2);
  }, 60_000);

  it("goes back past several failed releases", async () => {
    watch((versions) => (versions === STEPS[0] ? 502 : undefined));
    await release();
    const step = lost;
    await minutesPass(16);
    watch();
    healthy = (versions) => (versions === "3@95 8@5" ? "killed" : true);
    const next = { STUB_UPLOAD: JSON.stringify(version(8, "")), ...requestedLast() };
    await release(next, current());
    expect(served()).toBe("3@95 8@5");
    lands(step);
    const young = await scheduledLook();
    expect(young.output).toContain("may still be running");
    expect(served()).toBe(STEPS[0]);
    await minutesPass(16);
    await looksEndAt(3);
  }, 60_000);

  it.each([
    ["no message", {}],
    ["an empty message", { "workers/message": "" }],
  ])(
    "takes the first release back that died, over a version listed with %s",
    async (_, made) => {
      // No claim records what served before these scripts.
      const state = world();
      state.deployments[WEB] = [2, 3].map((n) => ({ ...serves(n, 90 - n), annotations: made }));
      watch();
      healthy = (versions) => (versions === STEPS[1] ? "killed" : true);
      await release({}, state);
      expect(served()).toBe(STEPS[1]);
      await minutesPass(16);
      await looksEndAt(3);
    },
    60_000,
  );

  it.each([
    ["did not reach the database", false],
    ["was made, but its answer was lost", true],
  ])(
    "never returns to a release whose end %s",
    async (_, made) => {
      watch();
      healthy = (versions) => {
        if (versions === "7@100") link.leaves();
        return true;
      };
      expect((await release({ RUNNER_TEMP: temp })).status).toBe(1);
      expect(served()).toBe("7@100");
      if (made) await fixture.client`DELETE FROM drizzle.worker_switches WHERE claim = release`;
      link.returns();
      // The next step of the deploy job.
      const back = await afterScript();
      expect(back.status, back.output).toBe(0);
      expect(switches).toEqual([PROBE, ...STEPS, "3@100"]);
      await minutesPass(16);
      await looksEndAt(3, []);
      expect(await openSwitches(fixture.client)).toEqual([]);
    },
    60_000,
  );

  /**
   * A network in front of the database that breaks when `text` is on its way, by default the
   * delete of `finish`. Nobody tells the client. The database gets it when `arrives` is called.
   */
  const breakingNetwork = async (text = "DELETE FROM drizzle.worker_switches") => {
    let late: { server: Socket; statement: Buffer } | undefined;
    const network = createNetwork((client) => {
      const server = connect(Number(database.port || 5432), database.hostname);
      for (const socket of [client, server]) socket.on("error", () => {});
      server.pipe(client);
      let next = false;
      client.on("data", (bytes: Buffer) => {
        // The driver has the text described first. What it sends next runs it.
        if (next && !late) {
          late = { server, statement: bytes };
          link.leaves();
          client.destroy();
        } else server.write(bytes);
        next = bytes.includes(text);
      });
      client.on("close", () => late?.server !== server && server.end());
    });
    await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
    const through = new URL(database);
    through.host = `127.0.0.1:${(network.address() as AddressInfo).port}`;
    return {
      through: { STUB_DATABASE: through.href },
      async arrives() {
        const { server, statement } = late!;
        const done = new Promise((resolve) => server.once("close", resolve));
        server.unpipe().resume().end(statement);
        await done;
        network.close();
      },
    };
  };

  it.each([
    ["keeps", "was recorded, but nobody heard it", 7, []],
    ["takes back", "was not recorded", 3, ["3@100"]],
  ])(
    "%s a release whose end %s, when the database returns after the deploy job",
    async (_, end, last, moves) => {
      const network = end === "was not recorded" ? undefined : await breakingNetwork();
      watch();
      healthy = (versions) => {
        if (!network && versions === "7@100") link.leaves();
        return true;
      };
      expect((await release({ RUNNER_TEMP: temp, ...network?.through })).status).toBe(1);
      await network?.arrives();
      expect((await afterScript()).status).toBe(1);
      expect(switches).toEqual([PROBE, ...STEPS]);
      link.returns();
      await minutesPass(16);
      await looksEndAt(last, moves);
    },
    60_000,
  );

  it.each(["before Cloudflare answers the way back", "after the way back"])(
    "remembers a failed release when the delete of its record arrives %s",
    async (when) => {
      const landsLate = await lostRollback();
      const { through, arrives } = await breakingNetwork();
      expect((await release({ RUNNER_TEMP: temp, ...through }, current())).status).toBe(1);
      expect(served()).toBe("7@100");
      link.returns();
      const makes = onSwitch;
      onSwitch = async (versions) => {
        if (when.startsWith("before")) await arrives();
        return makes(versions);
      };
      expect((await afterScript()).status).toBe(0);
      if (when.startsWith("after")) await arrives();
      expect(switches).toEqual([PROBE, ...STEPS, "3@100"]);
      // Only the failed release came after the rollback was decided.
      await minutesPass(16);
      landsLate();
      await looksEndAt(2, []);
    },
    60_000,
  );

  it.each([
    ["is recorded", "at once"],
    ["reaches the database before the next step of the job", "before"],
    ["reaches the database after that step", "after"],
  ])(
    "never sends a way back that is not needed when its end %s",
    async (_, when) => {
      const network = when === "at once" ? undefined : await breakingNetwork("'never sent'");
      watch();
      healthy = async () => {
        await operatorMovesTo(2);
        return false;
      };
      const r = await release({ RUNNER_TEMP: temp, ...network?.through });
      expect(r.output).toContain("Another command has moved web since");
      link.returns();
      if (when === "before") await network!.arrives();
      // Web serves the version before again, by a decision of its own.
      await operatorMovesTo(3);
      watch(() => 502);
      const back = await afterScript();
      expect(back.status, back.output).toBe(0);
      expect(switches).toEqual([]);
      expect(await openSwitches(fixture.client)).toEqual([]);
      if (when === "after") await network!.arrives();
      watch();
      await operatorMovesTo(2);
      await minutesPass(16);
      await looksEndAt(2, []);
    },
    60_000,
  );

  it("keeps the way back while a step may land after another command's move", async () => {
    switches.length = 0;
    onSwitch = async (versions) => {
      switches.push(versions);
      if (versions !== STEPS[1]) return;
      await operatorMovesTo(2);
      return 502;
    };
    expect((await release({ RUNNER_TEMP: temp })).output).toContain("moved web since");
    expect(served()).toBe("2@100");
    lands(lost);
    link.leaves();
    // Without the database only the recorded way back can take web off the failed release.
    const back = await afterScript();
    expect(back.status, back.output).toBe(0);
    expect(switches).toEqual([PROBE, STEPS[0], STEPS[1], "2@100", "3@100"]);
    link.returns();
    await minutesPass(16);
    await looksEndAt(2);
    expect(await openSwitches(fixture.client)).toEqual([]);
  }, 60_000);

  const MESSAGES: [string, Deployment["annotations"]][] = [
    ["no message", {}],
    ["an empty message", { "workers/message": "" }],
  ];
  /** Somebody moves web past these scripts, in the dashboard or with plain wrangler. */
  const byHand = (shares: Record<number, number>, annotations: Deployment["annotations"]) =>
    lands({
      id: "by hand",
      annotations,
      versions: Object.entries(shares).map(([n, percentage]) => ({
        version_id: uuid(Number(n)),
        percentage,
      })),
    });
  /** The release was stopped by another command's move, and no switch followed that, also not later. */
  const staysStopped = async (r: Awaited<ReturnType<typeof run>>) => {
    expect(r.status).toBe(1);
    expect(r.output).toContain("Another command has moved web since");
    const [before, made] = [served(), [...switches]];
    const back = await afterScript();
    expect(back.status, back.output).toBe(0);
    expect(await openSwitches(fixture.client)).toEqual([]);
    expect([served(), switches]).toEqual([before, made]);
  };

  it.each([5, 50].flatMap((share) => MESSAGES.map(([what, made]) => [share, what, made] as const)))(
    "stops after %i percent when somebody takes the new version off traffic with %s",
    async (share, _, annotations) => {
      watch();
      healthy = (versions) => {
        if (versions.endsWith(` 7@${share}`)) byHand({ 3: 100, 7: 0 }, annotations);
        return true;
      };
      await staysStopped(await release({ RUNNER_TEMP: temp }));
      expect(switches).toEqual([PROBE, ...STEPS.slice(0, share === 5 ? 1 : 2)]);
      await minutesPass(16);
      const look = await scheduledLook();
      expect(look.status, look.output).toBe(0);
      expect(served()).toBe("3@100 7@0");
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it.each(MESSAGES)(
    "does not take a split that somebody made with %s for its own",
    async (_, annotations) => {
      watch();
      healthy = (versions) => {
        if (versions === STEPS[0]) byHand({ 3: 50, 7: 50 }, annotations);
        return true;
      };
      await staysStopped(await release({ RUNNER_TEMP: temp }));
      expect([served(), switches]).toEqual([STEPS[1], [PROBE, STEPS[0]]]);
      await minutesPass(16);
      await refuses("No release is known that did this");
    },
    60_000,
  );

  it.each([
    ["the version before", 3],
    ["another version", 2],
  ])(
    "stops when rollback.sh moves web to %s after the first step",
    async (_, n) => {
      watch();
      healthy = async (versions) => {
        if (versions === STEPS[0]) await operatorMovesTo(n);
        return true;
      };
      await staysStopped(await release({ RUNNER_TEMP: temp }));
      expect(switches).toEqual([PROBE, STEPS[0], `${n}@100`]);
      await minutesPass(16);
      await looksEndAt(n, []);
    },
    60_000,
  );

  /** An operator moves web or Jobs, and Cloudflare does not answer. Returns what makes that move land. */
  const operatorGetsNoAnswer = async (n: number, worker: "web" | "jobs" = "web") => {
    const makes = onSwitch;
    onSwitch = () => 502;
    expect((await rollback(worker, n, current())).output).toContain("did not confirm the switch");
    onSwitch = makes;
    const move = lost;
    return () => lands(move, WORKERS.production[worker]);
  };
  const BY_HAND = "moved web or Jobs by hand after this release was requested";
  const MOMENTS = [
    "when the app is built",
    "during the migrations",
    ...STEPS.map((step) => `at ${step.split("@").at(-1)} percent`),
  ];
  /**
   * Calls `act` once at one of the MOMENTS of a release, and kills that release then if it `dies`
   * there. Returns the switches of a release that stops there. At 100 percent it does not go back.
   */
  const at = (moment: string, act: () => Promise<unknown>, dies = false) => {
    const step = STEPS[MOMENTS.indexOf(moment) - 2];
    let done = false;
    const once = async () => {
      if (done) return;
      done = true;
      await act();
    };
    watch();
    built = moment.includes("built") ? once : () => {};
    migrating = moment.includes("migrations") ? once : () => {};
    healthy = async (versions) => {
      if (versions !== step) return true;
      await once();
      return dies ? "killed" : true;
    };
    if (MOMENTS.indexOf(moment) < 2) return [];
    if (step === "7@100") return [PROBE, ...STEPS];
    return [PROBE, ...STEPS.slice(0, STEPS.indexOf(step!) + 1), "3@100"];
  };

  it.each(MOMENTS)(
    "stops at a rollback without an answer that was made %s, and keeps it when it lands",
    async (moment) => {
      let landsLate = () => {};
      const made = at(moment, async () => (landsLate = await operatorGetsNoAnswer(2)));
      const r = await release({ RUNNER_TEMP: temp });
      expect(r.status).toBe(1);
      expect(r.output).toContain(BY_HAND);
      const back = await afterScript();
      expect(back.status, back.output).toBe(0);
      const look = await recover(NEW, "--wait");
      expect(look.status, look.output).toBe(0);
      expect([served(), switches]).toEqual([made.at(-1) ?? "3@100", made]);
      expect(r.log).not.toContain("deploy wrangler.jobs.jsonc");
      await minutesPass(16);
      await looksEndAt(served() === "7@100" ? 7 : 3, []);
      landsLate();
      await looksEndAt(2, []);
      await minutesPass(16);
      await looksEndAt(2, []);
      healthy = () => true;
      await nextRelease();
      expect(served()).toBe("8@100");
      expect(await openSwitches(fixture.client)).toEqual([]);
    },
    60_000,
  );

  it.each(
    MOMENTS.slice(0, 2).flatMap((moment) => [
      [moment, "with"] as const,
      [moment, "without"] as const,
    ]),
  )(
    "stops at a rollback to the version that already serves, made %s, %s an answer",
    async (moment, answer) => {
      let landsLate = () => {};
      at(moment, async () => {
        if (answer === "with") await operatorMovesTo(3);
        else landsLate = await operatorGetsNoAnswer(3);
      });
      const r = await release();
      expect(r.status).toBe(1);
      expect(r.output).toContain(BY_HAND);
      expect([served(), switches]).toEqual(["3@100", answer === "with" ? ["3@100"] : []]);
      await minutesPass(16);
      await looksEndAt(3, []);
      landsLate();
      await looksEndAt(3, []);
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it.each(["at 5 percent", "at 50 percent", "at 100 percent"])(
    "leaves a rollback alone that was confirmed but is not listed yet, made %s",
    async (moment) => {
      const made = at(moment, async () => {
        lists = (all, query) =>
          asAsked(all, query).filter(({ versions }) => shown(versions) !== "2@100");
        await operatorMovesTo(2);
      });
      const r = await release({ RUNNER_TEMP: temp });
      expect(r.output).toContain(BY_HAND);
      expect((await afterScript()).status).toBe(0);
      const steps = made.filter((step) => step !== "3@100");
      expect([served(), switches]).toEqual(["2@100", [...steps, "2@100"]]);
      lists = asAsked;
      expect((await recover(NEW, "--wait")).status).toBe(0);
      await minutesPass(16);
      await looksEndAt(2, []);
      healthy = () => true;
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it.each([
    ["a step is broken", "at 5 percent"],
    ["the script dies", "at 50 percent"],
  ])(
    "does not go back over a rollback that is not listed yet when %s",
    async (why, moment) => {
      const act = async () => {
        lists = (all, query) =>
          asAsked(all, query).filter(({ versions }) => shown(versions) !== "2@100");
        await operatorMovesTo(2);
      };
      const made = at(moment, act, why.includes("dies"));
      const look = healthy;
      if (why.includes("broken"))
        healthy = async (versions) => {
          await look(versions);
          return false;
        };
      const r = await release({ RUNNER_TEMP: temp });
      expect(r.status).not.toBe(0);
      expect((await afterScript()).status).toBe(0);
      const steps = made.filter((step) => step !== "3@100");
      expect([served(), switches]).toEqual(["2@100", [...steps, "2@100"]]);
      lists = asAsked;
      expect((await recover(NEW, "--wait")).status).toBe(0);
      await minutesPass(16);
      await looksEndAt(2, []);
    },
    60_000,
  );

  it("goes back over such a rollback without the database, and a look returns to it", async () => {
    watch();
    healthy = async () => {
      if (served() !== STEPS[0]) return false;
      lists = (all, query) =>
        asAsked(all, query).filter(({ versions }) => shown(versions) !== "2@100");
      await operatorMovesTo(2);
      link.leaves();
      return false;
    };
    const r = await release({ RUNNER_TEMP: temp });
    expect(r.status).toBe(1);
    expect(r.output).toContain("Nobody can tell whether somebody moved web by hand.");
    expect([served(), switches]).toEqual(["3@100", [PROBE, STEPS[0], "2@100", "3@100"]]);
    link.returns();
    lists = asAsked;
    await minutesPass(16);
    expect((await recover()).status).toBe(0);
    expect(served()).toBe("2@100");
    await looksEndAt(2, []);
  }, 60_000);

  it("starts the next release over a rollback that never landed, and stays there if it does", async () => {
    let landsLate = () => {};
    at("at 50 percent", async () => (landsLate = await operatorGetsNoAnswer(2)));
    expect((await release()).status).toBe(1);
    await minutesPass(16);
    await looksEndAt(3, []);
    healthy = () => true;
    await nextRelease();
    expect([served(), switches]).toEqual([
      "8@100",
      ["3@100 8@0", "3@95 8@5", "3@50 8@50", "8@100"],
    ]);
    expect(await openSwitches(fixture.client)).toMatchObject([{ version: uuid(2) }]);
    await minutesPass(16);
    landsLate();
    await looksEndAt(8);
  }, 60_000);

  const RESTARTS: [string, () => ReturnType<typeof run>][] = [
    ["the next step of the job", () => afterScript()],
    ["another machine", () => recover(NEW, "--wait")],
    ["a scheduled look", () => minutesPass(16).then(scheduledLook)],
  ];
  it.each(
    RESTARTS.flatMap(([who, looks]) => [
      [who, "before", looks, "2@100", []] as const,
      [who, "after", looks, "3@100", ["3@100"]] as const,
    ]),
  )(
    "when a release died, %s respects a rollback that lands %s it looks",
    async (_, when, looks, serving, moves) => {
      let landsLate = () => {};
      const operator = async () => (landsLate = await operatorGetsNoAnswer(2));
      at("at 50 percent", operator, true);
      await release({ RUNNER_TEMP: temp });
      expect(served()).toBe(STEPS[1]);
      watch();
      if (when === "before") landsLate();
      const r = await looks();
      expect(r.status, r.output).toBe(0);
      expect([served(), switches]).toEqual([serving, moves]);
      if (when === "after") landsLate();
      await minutesPass(16);
      await looksEndAt(2, []);
      healthy = () => true;
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it("returns to a rollback that lands while the release goes back", async () => {
    let landsLate = () => {};
    at("at 50 percent", async () => (landsLate = await operatorGetsNoAnswer(2)));
    const makes = onSwitch;
    onSwitch = (versions) => {
      if (versions === "3@100") landsLate();
      return makes(versions);
    };
    // Cloudflare has no switch on a condition, so for a moment web serves the version before.
    const r = await release();
    expect(r.output).toContain(`this switch replaced its deployment`);
    expect(served()).toBe("3@100");
    onSwitch = makes;
    expect((await recover(NEW, "--wait")).status).toBe(0);
    await minutesPass(16);
    await looksEndAt(2, []);
  }, 60_000);

  it.each([
    ["the same version", 2, []],
    ["the version before", 3, ["3@100"]],
  ])(
    "keeps the second try of an operator, for %s, when the first one lands later",
    async (_, n, moves) => {
      let landsLate = () => {};
      at("at 50 percent", async () => {
        landsLate = await operatorGetsNoAnswer(2);
        await operatorMovesTo(n);
      });
      const r = await release({ RUNNER_TEMP: temp });
      expect(r.output).toContain("Another command has moved web since");
      expect((await afterScript()).status).toBe(0);
      expect([served(), switches]).toEqual([`${n}@100`, [PROBE, ...STEPS.slice(0, 2), `${n}@100`]]);
      await minutesPass(16);
      landsLate();
      await looksEndAt(n, moves);
    },
    60_000,
  );

  it("goes on when Cloudflare rejects the move of an operator", async () => {
    at("at 50 percent", async () => {
      const makes = onSwitch;
      onSwitch = () => 400;
      expect((await rollback("web", 2, current())).status).not.toBe(0);
      onSwitch = makes;
    });
    const r = await release();
    expect(r.status, r.output).toBe(0);
    expect(switches).toEqual([PROBE, ...STEPS]);
  }, 60_000);

  it("stops at a rollback of Jobs without an answer", async () => {
    const made = at("at 5 percent", () => operatorGetsNoAnswer(12, "jobs"));
    const r = await release();
    expect(r.status).toBe(1);
    expect(r.output).toContain(BY_HAND);
    expect(switches).toEqual(made);
    expect(r.log).not.toContain("deploy wrangler.jobs.jsonc");
  }, 60_000);

  /** What an operator can decide while web serves version `n`, and what web serves then. */
  const DECISIONS: [string, (n: number) => Promise<unknown>, number?][] = [
    ["moves web to another version", () => operatorMovesTo(2), 2],
    ["moves web to the version that serves", (n) => operatorMovesTo(n)],
    ["moves web and gets no answer", () => operatorGetsNoAnswer(2)],
    ["moves web to the version that serves and gets no answer", (n) => operatorGetsNoAnswer(n)],
    ["moves Jobs", () => rollback("jobs", 12, current())],
    ["moves Jobs and gets no answer", () => operatorGetsNoAnswer(12, "jobs")],
  ];

  it.each(DECISIONS)(
    "stops a release that was requested before an operator %s, also as a re-run",
    async (_, decides, moved = 3) => {
      writeFileSync(join(temp, "world.json"), JSON.stringify(world()));
      await decides(3);
      watch();
      const asked = { ...requested(10), RUNNER_TEMP: temp };
      for (const GITHUB_RUN_ATTEMPT of ["1", "2"]) {
        const r = await release({ ...asked, GITHUB_RUN_ATTEMPT }, current());
        expect(r.status).toBe(1);
        expect(r.output).toContain(BY_HAND);
        // It did not even build.
        expect(r.log).toBe("");
        expect((await afterScript()).output).toContain("Nothing to take back");
        expect((await recover(NEW, "--wait")).status).toBe(0);
      }
      expect([served(), switches]).toEqual([`${moved}@100`, []]);
      await minutesPass(5);
      const upload = { STUB_UPLOAD: JSON.stringify(version(8, "")) };
      const later = await release({ ...upload, ...requested(2) }, current());
      expect(later.status, later.output).toBe(0);
      expect(served()).toBe("8@100");
      expect(later.log).toContain("deploy wrangler.jobs.jsonc");
    },
    60_000,
  );

  it("stops when the clocks cannot tell whether a rollback or the request came first", async () => {
    expect((await rollback("web", 3)).status).toBe(0);
    await minutesPass(0.5);
    const asked = requested(0);
    watch();
    const close = await release(asked, current());
    expect(close.output).toContain(BY_HAND);
    expect([close.log, switches]).toEqual(["", []]);
    await minutesPass(1);
    const clear = await release(asked, current());
    expect(clear.status, clear.output).toBe(0);
  }, 60_000);

  it.each([undefined, "", "yesterday"])(
    "does not start in a workflow when the time of the request is %s",
    async (RELEASE_REQUESTED_AT) => {
      const r = await release({ GITHUB_RUN_ID: "1", RELEASE_REQUESTED_AT, RUNNER_TEMP: temp });
      expect(r.status).toBe(1);
      expect(r.output).toContain("does not say when this release was requested");
      expect(r.log).toBe("");
      expect((await afterScript()).output).toContain("Nothing to take back");
    },
  );

  it("takes the time of the request from GitHub, not that of a machine, a re-run or a commit", async () => {
    const { permissions, steps } = parse(
      readFileSync(".github/workflows/deploy-production.yml", "utf8"),
    ).jobs.deploy_production;
    const at = steps.findIndex(({ name }: { name: string }) => name === "Deploy production");
    const { uses, if: when, with: input } = steps[at - 1];
    expect(uses).toContain("actions/github-script@");
    expect(when).toBe(steps[at].if);
    // What this call needs. The job had it before.
    expect(permissions).toEqual({
      checks: "read",
      contents: "read",
      statuses: "write",
      actions: "read",
    });
    const run = {
      created_at: "2026-01-02T03:04:05Z",
      run_started_at: "2026-01-05T00:00:00Z",
      updated_at: "2026-01-05T00:00:01Z",
      head_commit: { timestamp: "2026-01-01T00:00:00Z" },
    };
    const getWorkflowRun = vi.fn(async () => ({ data: run }));
    const exportVariable = vi.fn();
    await new Function("github", "context", "core", `return (async () => {${input.script}})()`)(
      { rest: { actions: { getWorkflowRun } } },
      { repo: { owner: "o", repo: "r" }, runId: 7 },
      { exportVariable },
    );
    expect(getWorkflowRun).toHaveBeenCalledWith({ owner: "o", repo: "r", run_id: 7 });
    expect(exportVariable.mock.calls).toEqual([["RELEASE_REQUESTED_AT", run.created_at]]);
  });

  it.each(DECISIONS)(
    "does not deploy Jobs when an operator %s after web has finished",
    async (_, decides, moved = 7) => {
      watch();
      webDone = async () => {
        await decides(7);
        watch();
      };
      const r = await release({ ...requested(0, "first"), RUNNER_TEMP: temp });
      expect(r.status).toBe(1);
      expect(r.output).toContain(BY_HAND);
      expect(r.log).not.toContain("deploy wrangler.jobs.jsonc");
      expect((await afterScript()).output).toContain("Nothing to take back");
      expect((await recover(NEW, "--wait")).status).toBe(0);
      await minutesPass(16);
      await looksEndAt(moved, []);
      webDone = () => {};
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it("deploys Jobs when Cloudflare rejected the move of an operator", async () => {
    webDone = async () => {
      onSwitch = () => 400;
      expect((await rollback("jobs", 12, current())).status).not.toBe(0);
      onSwitch = () => {};
    };
    const r = await release(requested(0));
    expect(r.status, r.output).toBe(0);
    expect(r.log).toContain("deploy wrangler.jobs.jsonc");
  }, 60_000);

  /** One Jobs command of a release, with the real wrangler and a small Worker. */
  const wranglerForJobs = (...command: string[]) => {
    const config = join(temp, "jobs.jsonc");
    writeFileSync(
      join(temp, "jobs.js"),
      "export class LiveHub {}\nexport default { scheduled() {} };",
    );
    const worker = { name: JOBS, main: "jobs.js", compatibility_date: "2026-09-29" };
    const reached = { workers_dev: false, preview_urls: false, observability: { enabled: true } };
    writeFileSync(config, JSON.stringify({ ...worker, ...reached, ...jobsWorker }));
    const wrangler = "node_modules/wrangler/bin/wrangler.js";
    return [process.execPath, wrangler, ...command, "--config", config];
  };
  const quiet = { WRANGLER_SEND_METRICS: "false" };
  /** The Jobs switch of a release to version 7, which it uploaded before. */
  const deploysJobs = async (state = world()) => {
    const file = join(temp, "web-release.json");
    const node = join(temp, "bin/node");
    const start = [node, "ci/web-release.mjs", "start", "production", file];
    state.versions[JOBS]!.push(version(7, NEW));
    const started = await run(start, state, requested(0));
    expect(started.status, started.output).toBe(0);
    writes = [];
    return run(
      [node, "ci/web-release.mjs", "jobs", "production", file, "--"].concat(
        wranglerForJobs("versions", "deploy", `${uuid(7)}@100`, "--yes"),
      ),
      current(),
      quiet,
    );
  };
  const jobsServed = () => shown(current().deployments[JOBS]!.at(-1)!.versions);

  it("does not take the Jobs deploy of a release for the move of an operator", async () => {
    const r = await deploysJobs();
    expect(r.status, r.output).toBe(0);
    expect(writes).toEqual([`POST ${JOBS}/deployments`, `PATCH ${JOBS}/script-settings`]);
    expect(jobsServed()).toBe("7@100");
    // This one waited behind it. Nobody decided anything since.
    const waited = await release(requested(10), current());
    expect(waited.status, waited.output).toBe(0);
  }, 60_000);

  it("moves no traffic with the Jobs upload and the crons of a release", async () => {
    const upload = await run(wranglerForJobs("versions", "upload", "--tag", NEW), world(), quiet);
    expect(upload.status, upload.output).toBe(0);
    expect(writes).toEqual([`POST ${JOBS}/versions`]);
    writes = [];
    const crons = await run(wranglerForJobs("triggers", "deploy"), world(), quiet);
    expect(crons.status, crons.output).toBe(0);
    expect(writes).toEqual([`POST ${JOBS}/subdomain`, `PUT ${JOBS}/schedules`]);
    expect(jobsServed()).toBe("13@100");
  }, 60_000);

  it("writes nothing to Jobs when an operator moves it just before the switch", async () => {
    looking = async () => {
      looking = () => {};
      await operatorMovesJobsTo(12);
    };
    const r = await deploysJobs();
    expect(r.status).toBe(1);
    expect(r.output).toContain(BY_HAND);
    expect(writes).toEqual([`POST ${JOBS}/deployments`]);
    expect(jobsServed()).toBe("12@100");
  }, 60_000);

  const operatorMovesJobsTo = async (n: number) =>
    expect((await rollback("jobs", n, current())).status).toBe(0);
  /** The Jobs deploy of a release, and an operator who moves Jobs while its switch is on its way. */
  const deploysJobsAgainst = (n: number, answer?: number) => {
    onSwitch = async (versions) => {
      if (versions !== "7@100") return;
      onSwitch = () => {};
      if (!answer) await operatorMovesJobsTo(n);
      return answer;
    };
    return deploysJobs();
  };
  /** Two looks. The first may move Jobs to version `n`, the second finds nothing to do. */
  const looksLeaveJobsAt = async (n: number, moves: string[]) => {
    watch();
    for (let looks = 0; looks < 2; looks++) {
      const look = await scheduledLook();
      expect(look.status, look.output).toBe(0);
      expect(jobsServed()).toBe(`${n}@100`);
    }
    expect(switches).toEqual(moves);
  };

  it("keeps the last confirmed manual Jobs move even when it started first", async () => {
    onSwitch = async () => {
      onSwitch = () => {};
      await operatorMovesJobsTo(13);
    };
    expect((await rollback("jobs", 12)).status).toBe(0);
    expect(jobsServed()).toBe("12@100");
    await looksLeaveJobsAt(12, []);
  }, 60_000);

  it("takes Jobs back to an operator's move that its own switch landed over, and stops", async () => {
    const r = await deploysJobsAgainst(12);
    expect(r.status).toBe(1);
    expect(r.output).toContain(
      "Jobs was moved by another command while this release was moving it",
    );
    expect(current().deployments[JOBS]!.map(({ versions }) => shown(versions))).toEqual(
      [13, 12, 7, 12].map((n) => `${n}@100`),
    );
    await looksLeaveJobsAt(12, []);
    // The repair is not a move by hand, so it stops no release.
    const byHand = await fixture.client`
      SELECT version FROM drizzle.worker_switches WHERE release IS NULL`;
    expect(byHand).toEqual([{ version: uuid(12) }]);
  }, 60_000);

  it.each([
    ["the job after a failed deploy", () => recover(NEW, "--wait")],
    ["a scheduled look", () => scheduledLook()],
  ])(
    "takes Jobs back in %s when the switch of a release lands late over an operator's move",
    async (_, looks) => {
      expect((await deploysJobsAgainst(12, 502)).status).toBe(1);
      const late = lost;
      await operatorMovesJobsTo(12);
      const before = await looks();
      expect(before.status, before.output).toBe(0);
      expect(before.output).toContain("Switches of Jobs without an answer: 1");
      lands(late, JOBS);
      watch();
      const r = await looks();
      expect(r.status, r.output).toBe(0);
      expect([jobsServed(), switches]).toEqual(["12@100", ["12@100"]]);
      await looksLeaveJobsAt(12, []);
    },
    60_000,
  );

  it("keeps the Jobs of a release when an older rollback lands over it", async () => {
    writeFileSync(join(temp, "world.json"), JSON.stringify(world()));
    const landsLate = await operatorGetsNoAnswer(12, "jobs");
    await minutesPass(5);
    lists = (all, query) => {
      if (shown(all[0]!.versions) === "7@100") {
        lists = asAsked;
        landsLate();
      }
      return asAsked(all, query);
    };
    const r = await deploysJobs();
    expect(r.status, r.output).toBe(0);
    expect(r.output).toContain(`Taking Jobs back to ${uuid(7)}`);
    await looksLeaveJobsAt(7, []);
  }, 60_000);

  it("ends at the move of an operator who decides while Jobs is taken back", async () => {
    expect((await deploysJobsAgainst(12, 502)).status).toBe(1);
    await operatorMovesJobsTo(12);
    lands(lost, JOBS);
    onSwitch = async () => {
      onSwitch = () => {};
      await operatorMovesJobsTo(13);
    };
    const crossed = await scheduledLook();
    expect(crossed.output).toContain("Another command moved jobs at the same moment");
    expect(jobsServed()).toBe("12@100");
    await looksLeaveJobsAt(13, ["13@100"]);
  }, 60_000);

  it("keeps the move of an operator that was on its way while Jobs was taken back", async () => {
    expect((await deploysJobsAgainst(12, 502)).status).toBe(1);
    await operatorMovesJobsTo(12);
    lands(lost, JOBS);
    let said = "";
    onSwitch = async () => {
      onSwitch = () => {};
      said = (await scheduledLook()).output;
    };
    await operatorMovesJobsTo(13);
    expect(said).toContain(`Taking Jobs back to ${uuid(12)}`);
    expect(jobsServed()).toBe("13@100");
    await looksLeaveJobsAt(13, []);
  }, 60_000);

  /** Somebody moves Jobs past these scripts. */
  const jobsByHand = (n: number) => lands({ ...serves(n, 0), id: "by hand" }, JOBS);

  it("keeps a move of Jobs without the scripts, and moves nothing if an older switch follows", async () => {
    expect((await deploysJobsAgainst(12, 502)).status).toBe(1);
    await operatorMovesJobsTo(12);
    jobsByHand(13);
    await looksLeaveJobsAt(13, []);
    lands(lost, JOBS);
    const unclear = await scheduledLook();
    expect(unclear.status).toBe(1);
    expect(unclear.output).toContain("Nobody can tell which version Jobs should serve");
    expect([jobsServed(), switches]).toEqual(["7@100", []]);
    // A release decides anew, so it does not wait for that.
    await minutesPass(5);
    expect((await recover()).status).toBe(0);
    const next = await deploysJobs(current());
    expect(next.status, next.output).toBe(0);
    await looksLeaveJobsAt(7, []);
  }, 60_000);

  it.each([
    ["it has no message and may be an older switch", () => jobsByHand(7)],
    [
      "the last decision is not listed",
      () => {
        lists = (all, query) =>
          asAsked(all, query).filter(({ versions }) => shown(versions) !== "12@100");
      },
    ],
  ])(
    "leaves Jobs as it is when %s",
    async (_, happens) => {
      expect((await deploysJobsAgainst(12, 502)).status).toBe(1);
      await operatorMovesJobsTo(12);
      happens();
      watch();
      const look = await scheduledLook();
      expect(look.status).toBe(1);
      expect(look.output).toContain("Nobody can tell which version Jobs should serve");
      expect(switches).toEqual([]);
      lists = asAsked;
      await operatorMovesJobsTo(13);
      await looksLeaveJobsAt(13, []);
    },
    60_000,
  );

  /**
   * Cloudflare confirms the switch of Jobs to version 7, but does not list it at first. The gate
   * reads the list 10 times and goes on, so the look after the Jobs deploy sees it missing.
   * `meanwhile` runs then.
   */
  const listsJobsLate = (meanwhile: () => unknown = () => {}, reads = 16) => {
    let read = 0;
    lists = async (all, query) => {
      const others = all.filter(({ versions }) => shown(versions) !== "7@100");
      if (others.length === all.length) return asAsked(all, query);
      if (++read === 12) await meanwhile();
      return asAsked(read > reads ? all : others, query);
    };
  };

  it("waits until Cloudflare lists the Jobs switch of a release, so the alerts are settled", async () => {
    expect((await rollback("web", 3, servedBefore(MAIN))).status).toBe(0);
    await minutesPass(5);
    listsJobsLate();
    const r = await deploysJobs(current());
    expect(r.output).toContain("Cloudflare does not list deployment");
    expect(r.status, r.output).toBe(0);
    expect(writes.filter((write) => write === `POST ${JOBS}/deployments`)).toHaveLength(1);
    expect(jobsServed()).toBe("7@100");
    expect(await settlesSavedAlert()).toBe(true);
  }, 60_000);

  it("requires the first Jobs deployment even if recording its reply failed", async () => {
    onSwitch = () => link.leaves();
    lists = (all, query) => {
      link.returns();
      return asAsked(
        all.filter(({ versions }) => shown(versions) !== "7@100"),
        query,
      );
    };
    const r = await deploysJobs();
    expect(r.output).toContain("could not be recorded");
    expect(r.output).toContain("Cloudflare does not list deployment");
    expect(r.status).toBe(1);
    lists = asAsked;
    await looksLeaveJobsAt(7, []);
  }, 60_000);

  it("fails and moves nothing when Cloudflare never lists the Jobs switch of a release", async () => {
    listsJobsLate(undefined, Infinity);
    const r = await deploysJobs();
    expect(r.status).toBe(1);
    expect(r.output.match(/Looking again in/g)).toHaveLength(5);
    expect(writes.filter((write) => write === `POST ${JOBS}/deployments`)).toHaveLength(1);
    watch();
    expect((await scheduledLook()).status).toBe(1);
    expect(switches).toEqual([]);
    lists = asAsked;
    await looksLeaveJobsAt(7, []);
  }, 60_000);

  it("keeps the move of an operator who decides while the list is late", async () => {
    listsJobsLate(() => operatorMovesJobsTo(12));
    const r = await deploysJobs();
    expect(r.status, r.output).toBe(0);
    expect(current().deployments[JOBS]!.map(({ versions }) => shown(versions))).toEqual(
      [13, 7, 12].map((n) => `${n}@100`),
    );
    await looksLeaveJobsAt(12, []);
  }, 60_000);

  it("takes Jobs back also when its own switch over an operator's move is listed late", async () => {
    listsJobsLate();
    const r = await deploysJobsAgainst(12);
    expect(r.status, r.output).toBe(1);
    expect(jobsServed()).toBe("12@100");
    await looksLeaveJobsAt(12, []);
  }, 60_000);

  it("does not take Jobs back again when Cloudflare does not list that it was", async () => {
    expect((await deploysJobsAgainst(12)).status).toBe(1);
    const { id } = current().deployments[JOBS]!.at(-1)!;
    lists = (all, query) => asAsked(all, query).filter((made) => made.id !== id);
    watch();
    const look = await scheduledLook();
    expect(look.status).toBe(1);
    expect(look.output).toContain(`Cloudflare does not list deployment ${id}`);
    expect(switches).toEqual([]);
    lists = asAsked;
    await looksLeaveJobsAt(12, []);
  }, 60_000);

  /** Cloudflare answers the next `reads` looks at Jobs with an empty list, once `serving` was made. */
  const listsNoJobs = (reads: number, serving = "7@100") => {
    lists = (all, query) => {
      const isLook = query.get("per_page") === "100";
      const made = all.some(({ versions }) => shown(versions) === serving);
      return made && isLook && reads-- > 0 ? [] : asAsked(all, query);
    };
  };

  it("takes Jobs back once also when Cloudflare lists no deployments at first", async () => {
    listsNoJobs(1);
    const r = await deploysJobsAgainst(12);
    expect(r.status, r.output).toBe(1);
    expect(r.output.match(/Looking again in/g)).toHaveLength(1);
    expect(current().deployments[JOBS]!.map(({ versions }) => shown(versions))).toEqual(
      [13, 12, 7, 12].map((n) => `${n}@100`),
    );
    await looksLeaveJobsAt(12, []);
  }, 60_000);

  it("fails and moves nothing while Cloudflare lists no deployments of Jobs", async () => {
    listsNoJobs(Infinity);
    const r = await deploysJobsAgainst(12);
    expect(r.status, r.output).toBe(1);
    expect(r.output.match(/Looking again in/g)).toHaveLength(5);
    expect(jobsServed()).toBe("7@100");
    watch();
    const look = await scheduledLook();
    expect(look.status, look.output).toBe(1);
    expect(look.output.match(/Looking again in/g)).toHaveLength(5);
    expect(look.output).toContain("Nobody can tell which version Jobs should serve");
    expect(switches).toEqual([]);
    lists = asAsked;
    await looksLeaveJobsAt(12, ["12@100"]);
  }, 60_000);

  it("needs no list of Jobs while no move of Jobs is confirmed", async () => {
    onSwitch = (versions) => (versions === "7@100" ? 502 : undefined);
    expect((await deploysJobs()).status).toBe(1);
    listsNoJobs(Infinity, "13@100");
    watch();
    const look = await scheduledLook();
    expect(look.status, look.output).toBe(0);
    expect(look.output).toContain("Switches of Jobs without an answer: 1");
    expect([jobsServed(), switches]).toEqual(["13@100", []]);
  }, 60_000);

  it("takes Jobs back also when nobody can tell what web should serve", async () => {
    expect((await deploysJobsAgainst(12, 502)).status).toBe(1);
    await operatorMovesJobsTo(12);
    lands(lost, JOBS);
    lands({
      ...{ id: "by hand", annotations: {} },
      versions: [2, 3].map((n) => ({ version_id: uuid(n), percentage: 50 })),
    });
    const look = await scheduledLook();
    expect(look.status).toBe(1);
    expect(look.output).toContain("Nobody can tell which version web should serve");
    expect([served(), jobsServed()]).toEqual(["2@50 3@50", "12@100"]);
  }, 60_000);

  it("stops at a move that its own step replaced while Cloudflare listed nothing", async () => {
    at("at 100 percent", async () => {});
    const makes = onSwitch;
    let blind = false;
    lists = (all, query) => (blind ? [] : asAsked(all, query));
    onSwitch = async (versions) => {
      if (versions === STEPS[1]) {
        await operatorMovesTo(2);
        blind = true;
      }
      return makes(versions);
    };
    healthy = () => {
      blind = false;
      return true;
    };
    const r = await release();
    expect(r.output).toContain(BY_HAND);
    expect(switches).toEqual([PROBE, STEPS[0], "2@100", STEPS[1], "3@100"]);
    expect((await recover(NEW, "--wait")).status).toBe(0);
    await minutesPass(16);
    await looksEndAt(2, []);
  }, 60_000);

  it.each([
    "empty list",
    "lost rollback reply and missing final step",
    "missing operator deployment",
  ])(
    "restores the operator rollback overwritten by the in-flight 100 percent step (%s)",
    async (scenario) => {
      watch();
      const makes = onSwitch;
      let blind = false;
      lists = (all, query) => {
        const visible = asAsked(all, query);
        if (!blind) return visible;
        return scenario === "empty list"
          ? []
          : visible.filter(
              ({ versions }) =>
                shown(versions) !==
                (scenario === "missing operator deployment" ? "2@100" : STEPS[2]),
            );
      };
      onSwitch = async (versions) => {
        if (versions === STEPS[2]) {
          if (scenario !== "lost rollback reply and missing final step") await operatorMovesTo(2);
          else {
            status = 502;
            const move = await rollback("web", 2, current());
            status = 200;
            expect(move.output).toContain("did not confirm the switch");
          }
          expect(served()).toBe("2@100");
          blind = true;
        }
        return makes(versions);
      };
      healthy = () => {
        blind = false;
        return true;
      };
      const r = await release();
      expect(r.status).toBe(1);
      expect(r.output).toContain(BY_HAND);
      expect(r.log).not.toContain("deploy wrangler.jobs.jsonc");
      expect((await recover(NEW, "--wait")).status).toBe(0);
      expect(served()).toBe("2@100");
      expect(await openSwitches(fixture.client)).toEqual([]);
      await minutesPass(16);
      await looksEndAt(2, []);
    },
    60_000,
  );

  it("keeps a rollback that was made before the delete of the release's record arrived", async () => {
    watch();
    const { through, arrives } = await breakingNetwork();
    expect((await release({ RUNNER_TEMP: temp, ...through })).status).toBe(1);
    expect(served()).toBe("7@100");
    link.returns();
    const landsLate = await operatorGetsNoAnswer(2);
    await arrives();
    await minutesPass(16);
    await looksEndAt(7, []);
    landsLate();
    await looksEndAt(2, []);
  }, 60_000);

  it.each([
    ["the version before", 3],
    ["another version", 2],
  ])(
    "keeps the way back when the first step got no answer and web moved to %s",
    async (_, n) => {
      switches.length = 0;
      onSwitch = async (versions) => {
        if (versions !== STEPS[0]) return void switches.push(versions);
        await operatorMovesTo(n);
        return 502;
      };
      expect((await release({ RUNNER_TEMP: temp })).output).toContain("moved web since");
      const back = await afterScript();
      expect(back.status, back.output).toBe(0);
      expect(switches).toEqual([PROBE, `${n}@100`]);
      // The step has a record for each of its two versions, and one for its way back.
      expect(await openSwitches(fixture.client)).toHaveLength(3);
      expect(JSON.parse(readFileSync(join(temp, "web-release.json"), "utf8")).way).toBe("open");
      await minutesPass(16);
      lands(lost);
      await looksEndAt(n);
    },
    60_000,
  );

  /** Cloudflare lists no message, and does not answer one step. It makes that step at once, or later. */
  const stepGetsNoAnswer = (step: string, when: "now" | "later") => {
    lists = (all, query) => asAsked(all, query).map((made) => ({ ...made, annotations: {} }));
    watch((versions) => {
      if (when === "later" && versions === step) return 502;
      status = versions === step ? 502 : 200;
    });
  };
  it("takes web off a split that its own step without an answer or a message made", async () => {
    stepGetsNoAnswer(STEPS[1]!, "now");
    expect((await release()).status).toBe(1);
    expect([served(), switches]).toEqual(["3@100", [PROBE, ...STEPS.slice(0, 2), "3@100"]]);
    await minutesPass(16);
    await looksEndAt(3, []);
    await nextRelease();
  }, 60_000);

  it("a look takes web off such a split that comes after the release has ended", async () => {
    stepGetsNoAnswer(STEPS[0]!, "later");
    expect((await release()).status).toBe(1);
    const step = lost;
    expect(served()).toBe("3@100");
    await minutesPass(16);
    lands(step);
    expect(served()).toBe(STEPS[0]);
    await looksEndAt(3);
    await nextRelease();
  }, 60_000);

  it("leaves another split alone, which somebody made without these scripts", async () => {
    stepGetsNoAnswer("none", "now");
    healthy = (versions) => {
      if (versions === STEPS[0])
        lands({
          id: "by hand",
          annotations: {},
          versions: [
            { version_id: uuid(3), percentage: 70 },
            { version_id: uuid(7), percentage: 30 },
          ],
        });
      return true;
    };
    expect((await release()).output).toContain("Another command has moved web since");
    await minutesPass(16);
    await refuses("No release is known that did this");
    expect(served()).toBe("3@70 7@30");
    await operatorMovesTo(3);
    await looksEndAt(3, []);
  }, 60_000);

  it("leaves a 100% step alone that may be somebody else's move, and says so", async () => {
    stepGetsNoAnswer(STEPS[2]!, "now");
    const r = await release();
    expect(r.status).toBe(1);
    expect(r.output).toContain("or a move by somebody else");
    expect([served(), switches]).toEqual([STEPS[2], [PROBE, ...STEPS]]);
    await minutesPass(16);
    await refuses("It has no message");
    status = 200;
    await operatorMovesTo(3);
    await looksEndAt(3, []);
  }, 60_000);

  /** Releases of version 7 that failed at 5 percent and went back, as scripts/deploy.sh leaves them. */
  const failedReleases = async (count: number) => {
    await minutesPass(60);
    const state = current();
    const web = state.deployments[WEB]!;
    const [{ version_id: before }] = web.at(-1)!.versions as [{ version_id: string }];
    const next = () => new Date(Date.parse(web.at(-1)!.created_on) + 1000).toISOString();
    const rows = Array.from({ length: count }, () => {
      const [step, back, at] = [randomUUID(), randomUUID(), next()];
      for (const [claim, message, share] of [
        [step, `${step} release ${back}`, 95],
        [back, back, 100],
      ] as const)
        web.push({
          id: `done ${claim}`,
          created_on: next(),
          annotations: { "workers/message": message },
          versions: [
            { version_id: before, percentage: share },
            { version_id: uuid(7), percentage: 100 - share },
          ].filter(({ percentage }) => percentage > 0),
        });
      return { step, back, at };
    });
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    await fixture.client`INSERT INTO drizzle.worker_switches
      (claim, worker, version, claimed_at, commit, alerts, cancel, release, answer, deployment)
      SELECT claim, 'web', version, at, ${NEW}, true, true, back, 'done ' || claim, 'done ' || claim
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS made (step uuid, back uuid, at timestamptz),
        LATERAL (VALUES (step, ${before}::uuid), (step, ${uuid(7)}::uuid), (back, ${before}::uuid))
          AS switch (claim, version)`;
  };
  /** A rollback to version 2 without an answer, and what makes it land. */
  const lostRollback = async (state = world()) => {
    watch((versions) => (versions === "2@100" ? 502 : undefined));
    expect((await rollback("web", 2, state)).status).not.toBe(0);
    const old = lost;
    watch();
    return () => lands(old);
  };
  const refuses = async (why: string) => {
    watch();
    const before = served();
    const r = await scheduledLook();
    expect(r.status, r.output).toBe(1);
    expect(r.output).toContain(why);
    expect([served(), switches]).toEqual([before, []]);
  };

  /**
   * A release of version 7 that passes every check. The connection breaks after `finish` has sent its
   * DELETE, and the database is away until the deploy job is over. Returns what delivers the DELETE.
   */
  const endGetsLost = async () => {
    const { through, arrives } = await breakingNetwork();
    expect((await release({ RUNNER_TEMP: temp, ...through }, current())).status).toBe(1);
    expect((await afterScript()).status).toBe(1);
    expect(served()).toBe("7@100");
    link.returns();
    return arrives;
  };

  /** A release of another commit, of version 8. */
  const laterRelease = () =>
    run(["bash", "scripts/deploy.sh", LATER], current(), {
      STUB_UPLOAD: JSON.stringify(version(8, "")),
      STUB_HEAD: LATER,
      ...requestedLast(),
      GITHUB_RUN_ID: "later",
    });

  it.each<[string, (landsLate: () => void) => Promise<unknown>, string[], number, number]>([
    ["the recovery job took web back", () => recover(NEW, "--wait"), ["3@100"], 3, 2],
    [
      "a scheduled look took web back",
      async () => {
        await minutesPass(16);
        return scheduledLook();
      },
      ["3@100"],
      3,
      2,
    ],
    [
      "an older rollback had landed, so the recovery job had nothing to do",
      async (landsLate) => {
        landsLate();
        return recover(NEW, "--wait");
      },
      [],
      2,
      2,
    ],
    [
      "a later release failed over it, and a look took web back from there",
      async () => {
        healthy = (versions) => !versions.includes("8@");
        const later = await laterRelease();
        expect(later.status, later.output).toBe(1);
        expect(served()).toBe("7@100");
        healthy = () => true;
        await minutesPass(16);
        return scheduledLook();
      },
      ["7@100 8@0", "7@95 8@5", "7@100", "3@100"],
      3,
      2,
    ],
    [
      "web is back and an operator decided again",
      async () => {
        expect((await recover(NEW, "--wait")).status).toBe(0);
        await operatorMovesTo(2);
      },
      ["3@100", "2@100"],
      2,
      2,
    ],
  ])(
    "never returns to a failed release when the delete of its record arrives after %s",
    async (_, comesBack, moves, now, last) => {
      const landsLate = await lostRollback();
      const arrives = await endGetsLost();
      watch();
      await comesBack(landsLate);
      expect([served(), switches]).toEqual([`${now}@100`, moves]);
      await arrives();
      await minutesPass(16);
      await looksEndAt(now, []);
      if (!moves.includes("2@100") && moves.length) landsLate();
      await looksEndAt(last, []);
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it("changes the order of no decision when it makes a failed release final", async () => {
    // A rollback without an answer, a finished release, a rollback, and a release whose end got lost.
    await lostRollback();
    expect((await laterRelease()).status).toBe(0);
    await operatorMovesTo(3);
    const arrives = await endGetsLost();
    const records = () => fixture.client`SELECT * FROM drizzle.worker_switches
      ORDER BY claimed_at, claim, version`;
    const before = await records();
    const isWayBack = ({ claim, release, answer }: (typeof before)[number]) =>
      claim === release && answer === null;
    expect(before.filter(isWayBack).length).toBeGreaterThan(0);
    // Web already serves what it should, so this look moves nothing.
    lands(serves(8, 0));
    await recover(NEW, "--wait");
    const after = await records();
    expect(after).toEqual(
      before.map((record) => (isWayBack(record) ? { ...record, answer: "nothing" } : record)),
    );
    await arrives();
    expect(await records()).toEqual(after);
  }, 60_000);

  it("fails a release that a look has already counted as failed", async () => {
    let slow = true;
    healthy = async (versions) => {
      if (versions === "7@100" && slow) {
        // The last check takes longer than a deploy job may.
        slow = false;
        await minutesPass(16);
        expect((await scheduledLook()).status).toBe(0);
        expect(served()).toBe("3@100");
      }
      return true;
    };
    const r = await release({ RUNNER_TEMP: temp });
    expect(r.status, r.output).toBe(1);
    expect(r.output).toContain("already counts as failed");
    expect(served()).toBe("3@100");
    await minutesPass(16);
    await looksEndAt(3, []);
  }, 60_000);

  it.each([
    ["5 percent", "the list shows the steps again", 0],
    ["50 percent", "the list shows the steps again", 1],
    ["50 percent", "an operator decides", 1],
  ] as const)(
    "does not call a release fine that died at %s when Cloudflare no longer lists its steps, until %s",
    async (_, until, last) => {
      healthy = (versions) => (versions === STEPS[last] ? "killed" : true);
      await release();
      expect(served()).toBe(STEPS[last]);
      await minutesPass(16);
      const split = ({ versions }: Deployment) => versions.length > 1;
      const steps = new Set(
        current()
          .deployments[WEB]!.filter(split)
          .map(({ id }) => id),
      );
      lists = (all, query) => asAsked(all, query).filter(({ id }) => !steps.has(id));
      await refuses("does not list deployment new");
      expect((await recover(NEXT)).status).toBe(1);
      expect(switches).toEqual([]);
      if (until === "an operator decides") {
        await operatorMovesTo(3);
        await looksEndAt(3, []);
      } else {
        lists = asAsked;
        await looksEndAt(3);
      }
      healthy = () => true;
      await nextRelease();
      expect(served()).toBe("8@100");
    },
    60_000,
  );

  it("does not miss the steps of a release that has gone back", async () => {
    failsAt(50, false);
    expect((await release()).status).toBe(1);
    expect(served()).toBe("3@100");
    lists = (all, query) => asAsked(all, query).filter(({ versions }) => versions.length === 1);
    const job = await recover(NEW, "--wait");
    expect(job.status, job.output).toBe(0);
    await minutesPass(16);
    await looksEndAt(3, []);
  }, 60_000);

  it("takes web back once when Cloudflare does not list that move", async () => {
    healthy = (versions) => (versions === STEPS[0] ? "killed" : true);
    await release();
    await minutesPass(16);
    const known = new Set(current().deployments[WEB]!.map(({ id }) => id));
    lists = (all, query) =>
      asAsked(
        all.filter(({ id }) => known.has(id)),
        query,
      );
    // Without an end it would go on for as long as the list is like this.
    watch(() => (switches.length < 3 ? undefined : 400));
    const look = await scheduledLook();
    expect([look.status, served(), switches]).toEqual([1, "3@100", ["3@100"]]);
    expect(look.output).toContain("does not list deployment");
    lists = asAsked;
    await looksEndAt(3, []);
  }, 90_000);

  it.each([50, 120])(
    "finds a newer release behind %i later releases that failed",
    async (count) => {
      const landsLate = await lostRollback();
      await nextRelease();
      await failedReleases(count);
      landsLate();
      await looksEndAt(8);
    },
    60_000,
  );

  it("moves nothing when a late switch, already taken back, is the last deployment that one read returns", async () => {
    const landsLate = await lostRollback();
    await nextRelease();
    landsLate();
    await looksEndAt(8);
    for (const more of [48, 1, 1]) {
      await failedReleases(more);
      await looksEndAt(8, []);
    }
  }, 60_000);

  it("leaves a move by hand alone that stands behind more than 100 deployments", async () => {
    const landsLate = await lostRollback();
    await minutesPass(16);
    lands(serves(6, 0));
    await failedReleases(60);
    // After releases that failed it is what counts.
    await looksEndAt(6, []);
    landsLate();
    await refuses("over a move that was made without these scripts");
    await operatorMovesTo(3);
    await looksEndAt(3, []);
  }, 60_000);

  it("leaves a move by hand alone that follows a rollback at once", async () => {
    expect((await rollback("web", 2)).status).toBe(0);
    lands(serves(6, 0));
    const state = current();
    const [before, byHand] = state.deployments[WEB]!.slice(-2);
    byHand!.created_on = before!.created_on;
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    await looksEndAt(6, []);
    // By the clocks either of the two can be the last one.
    lists = (all, query) => asAsked(all, query).filter(({ id }) => id !== "new");
    await refuses("does not list deployment new, a later decision");
  }, 60_000);

  it("reads on where it was when another command moves web meanwhile", async () => {
    const landsLate = await lostRollback();
    await nextRelease();
    await failedReleases(60);
    landsLate();
    let raced = false;
    lists = (all, query) => {
      if (query.has("until") && !raced) lands(serves(3, 0));
      raced ||= query.has("until");
      return asAsked(all, query);
    };
    watch();
    const r = await scheduledLook();
    expect(r.output).toContain("Another command has moved web since");
    expect([served(), switches]).toEqual(["3@100", []]);
  }, 60_000);

  /** Cloudflare lists the second and the third deployment in the wrong order. */
  const swapped: typeof lists = (all, query) => {
    const [first, second, third, ...older] = asAsked(all, query);
    return [first!, third!, second!, ...older];
  };

  it("does not go back to the older of two decisions that changed places", async () => {
    const landsLate = await lostRollback();
    await operatorMovesTo(2);
    await operatorMovesTo(3);
    await minutesPass(16);
    landsLate();
    lists = swapped;
    await refuses("contradicts itself");
    lists = asAsked;
    await looksEndAt(3);
  }, 60_000);

  it("moves nothing when the list of deployments cannot be trusted", async () => {
    const landsLate = await lostRollback();
    await nextRelease();
    await failedReleases(60);
    landsLate();
    const unreliable: [typeof lists, string][] = [
      // It repeats, because Cloudflare ignores what was asked for.
      [(all) => all.slice(0, 100), "does not reach back far enough"],
      // It ends, although there is more.
      [(all, query) => asAsked(all.slice(0, 100), query), "does not reach back far enough"],
      // It skips what comes after the first read.
      [
        (all, query) => asAsked(query.has("until") ? all.slice(110, 111) : all, query),
        "contradicts itself",
      ],
      // Two deployments have changed places, or one is there twice.
      [swapped, "contradicts itself"],
      [
        (all, query) => asAsked(all, query).flatMap((made, i) => (i === 2 ? [made, made] : made)),
        "contradicts itself",
      ],
      // It leaves the newer release out.
      [
        (all, query) => asAsked(all, query).filter(({ id }) => !id.startsWith("new")),
        "does not list deployment",
      ],
    ];
    for (const [unreliably, why] of unreliable) {
      lists = unreliably;
      await refuses(why);
    }
    lists = asAsked;
    await looksEndAt(8);
    // After a new decision the rest of the list does not matter.
    await operatorMovesTo(8);
    lists = swapped;
    await looksEndAt(8, []);
  }, 120_000);

  /** Cloudflare cannot be read, except for the newest deployments. */
  const unreadable: typeof lists = (all, query) =>
    query.has("until") ? (null as unknown as Deployment[]) : asAsked(all, query);

  it("goes on beside a way back that stays open for good, however Cloudflare lists the past", async () => {
    // The machine died. Web is back, and nothing will ever prove what became of the first way back.
    await died();
    healthy = () => true;
    expect((await recover(NEW, "--wait")).status).toBe(0);
    await nextRelease();
    await failedReleases(60);
    await operatorMovesTo(8);
    watch();
    for (const unreliably of [swapped, unreadable]) {
      lists = unreliably;
      const look = await scheduledLook();
      expect(look.status, look.output).toBe(0);
      // Every release starts with this.
      expect((await recover(NEXT)).status).toBe(0);
    }
    expect(switches).toEqual([]);
    // It stays open, and an operator sees which one it is.
    expect((await resolve(current())).output).toContain(`web to ${uuid(3)}`);
    expect(await openSwitches(fixture.client)).toHaveLength(1);
  }, 60_000);

  it("does not take a late rollback for a decision when the search for its proof fails", async () => {
    const landsLate = await lostRollback();
    await nextRelease();
    landsLate();
    await failedReleases(60);
    let reads = 0;
    lists = (all, query) => (query.has("until") && !reads++ ? unreadable : asAsked)(all, query);
    await looksEndAt(8);
  }, 60_000);

  it("reads on when Cloudflare leaves out what was made at the moment asked for", async () => {
    const landsLate = await lostRollback();
    await nextRelease();
    await failedReleases(60);
    landsLate();
    lists = (all, query) => {
      const until = Date.parse(query.get("until") ?? "");
      return all.filter(({ created_on }) => !(Date.parse(created_on) >= until)).slice(0, 100);
    };
    await looksEndAt(8);
  }, 60_000);

  it("moves nothing when deployments of one moment change places between two reads", async () => {
    // A move by hand is number 101, the first one that the second read has to show.
    expect((await rollback("web", 3)).status).toBe(0);
    lands(serves(2, 0));
    await failedReleases(50);
    const state = current();
    const [hand, step, back] = state.deployments[WEB]!.slice(2);
    step!.created_on = back!.created_on = hand!.created_on;
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    lists = (all, query) => {
      const list = asAsked(all, query);
      if (!query.has("until")) return list;
      const [back, step, move, ...older] = list;
      return [move!, step!, back!, ...older];
    };
    await refuses("contradicts itself");
    lists = asAsked;
    await looksEndAt(2, []);
  }, 60_000);

  it.each([
    ["goes to the later one", "one read", 0, () => operatorMovesTo(3), undefined],
    ["goes to the later one", "two reads", 49, () => operatorMovesTo(3), undefined],
    ["refuses", "one read", 0, async () => lands(serves(3, 0)), "at the same moment"],
    ["refuses", "two reads", 49, async () => lands(serves(3, 0)), "at the same moment"],
  ] as const)(
    "%s when Cloudflare gives two moves one time and the wrong order, in %s",
    async (_, __, count, move, why) => {
      expect((await rollback("web", 2)).status).toBe(0);
      await move();
      await failedReleases(count);
      await died(current());
      await minutesPass(16);
      const state = current();
      const [, first, second] = state.deployments[WEB]!;
      first!.created_on = second!.created_on;
      state.deployments[WEB]!.splice(1, 2, second!, first!);
      writeFileSync(join(temp, "world.json"), JSON.stringify(state));
      if (why) {
        await refuses(why);
        await operatorMovesTo(3);
      }
      await looksEndAt(3, why ? [] : undefined);
    },
    60_000,
  );

  it("refuses when Cloudflare does not list a later decision that it answered", async () => {
    const state = world();
    // The oldest one of a read counts only after the next read, and that fails here.
    state.deployments[WEB]!.unshift(serves(2, 90));
    const landsLate = await lostRollback(state);
    const listed = (all: Deployment[]) => all.filter(({ id }) => id !== "new");
    lists = (all, query) => unreadable(listed(all), query);
    await operatorMovesTo(3);
    await minutesPass(16);
    // Also when nothing speaks against the one that it lists as the newest.
    await refuses("does not list deployment new, a later decision");
    expect((await release({}, current())).status).toBe(1);
    expect(switches).toEqual([]);
    landsLate();
    await refuses("does not list deployment new, a later decision");
    await operatorMovesTo(3);
    await looksEndAt(3, []);
  }, 60_000);

  it("does not take a deployment without a message for the last decision when a later one is missing", async () => {
    // It may be the rollback that was decided first and landed late.
    const landsLate = await lostRollback();
    await operatorMovesTo(3);
    await minutesPass(16);
    landsLate();
    lists = (all, query) =>
      asAsked(all, query).flatMap((made) =>
        made.id === "new" ? [] : { ...made, annotations: { "workers/message": "" } },
      );
    await refuses("does not list deployment new, a later decision");
    await operatorMovesTo(3);
    await looksEndAt(3, []);
  }, 60_000);

  it("does not need an older decision that Cloudflare no longer lists", async () => {
    expect((await rollback("web", 2)).status).toBe(0);
    await operatorMovesTo(3);
    healthy = (versions) => (versions === STEPS[0] ? "killed" : true);
    await release({}, current());
    lists = (all, query) => asAsked(all, query).filter(({ id }) => id !== "new");
    await minutesPass(16);
    await looksEndAt(3);
  }, 60_000);

  it("stops after 10 reads of the list", async () => {
    const landsLate = await lostRollback();
    await nextRelease();
    await failedReleases(510);
    landsLate();
    let reads = 0;
    lists = (all, query) => {
      reads++;
      return asAsked(all, query);
    };
    await refuses("does not reach back far enough");
    expect(reads).toBe(2 * 10);
  }, 60_000);

  it("looks at any moment of a release without disturbing it", async () => {
    watch();
    const seen: string[] = [];
    healthy = async (versions) => {
      const look = await scheduledLook();
      if (look.output.includes("may still be running")) seen.push(versions);
      return look.status === 0;
    };
    const r = await release();
    expect(r.status, r.output).toBe(0);
    expect(switches).toEqual([PROBE, ...STEPS]);
    expect([...new Set(seen)]).toEqual(STEPS);
    await looksEndAt(7, []);
  }, 60_000);

  it("fails and moves nothing when nobody can tell which version should serve", async () => {
    const unclear = async () => {
      watch();
      const before = served();
      const r = await scheduledLook();
      expect(r.status).toBe(1);
      expect(r.output).toContain("scripts/rollback.sh");
      expect([served(), switches]).toEqual([before, []]);
      await operatorMovesTo(3);
      await looksEndAt(3, []);
    };
    // A late rollback over a move that no script recorded.
    watch((versions) => (versions === "2@100" ? 502 : undefined));
    expect((await rollback("web", 2)).status).not.toBe(0);
    const old = lost;
    lands(serves(6, 0));
    lands(old);
    await unclear();
    // Two versions, and no release that put them there.
    const [a, b] = [serves(3, 0), serves(2, 0)].map(({ versions }) => versions[0]!);
    lands({ id: "split", versions: [a, b].map((v) => ({ ...v!, percentage: 50 })) });
    await unclear();
    // A deployment that may be the late rollback or a new move: it has no message.
    watch((versions) => (versions === "2@100" ? 502 : undefined));
    expect((await rollback("web", 2, current())).status).not.toBe(0);
    await operatorMovesTo(3);
    lands(serves(2, 0));
    await unclear();
    lands({ ...serves(2, 0), id: "empty", annotations: { "workers/message": "" } });
    await unclear();
  }, 60_000);

  it("starts no wrangler for a version id that it would read as an option", async () => {
    watch((versions) => (versions === STEPS[1] ? 502 : undefined));
    expect((await release()).status).toBe(1);
    const step = lost;
    await minutesPass(16);
    lands({ id: "odd", versions: [{ version_id: "--name=another-worker", percentage: 100 }] });
    lands(step);
    const r = await scheduledLook();
    expect(r.status, r.output).toBe(1);
    expect(r.log).toBe("");
    expect(served()).toBe(STEPS[1]);
  }, 60_000);

  it("keeps a scheduled look out of the queue of deploys", () => {
    const groups = readdirSync(".github/workflows")
      .map((file) => readFileSync(join(".github/workflows", file), "utf8"))
      .filter((text) => text.includes("ci/web-release.mjs recover"))
      .map((text) => /^concurrency:\n {2}group: (.+)$/m.exec(text)?.[1]);
    expect(groups).toHaveLength(2);
    expect(new Set(groups).size).toBe(2);
  });

  it("allows nothing that an older version coming back would break", async () => {
    // Alerts are off, so a version from before the rules may be the way back.
    const state = world();
    state.versions[JOBS]!.push(version(14, NEW, "false"));
    state.deployments = { [WEB]: [serves(5, 60)], [JOBS]: [serves(14, 60)] };
    const off = { STUB_UPLOAD: JSON.stringify(version(7, "", "false")) };
    // It fails at the end, and the answer to its way back is lost: that may still come.
    watch((versions) => (versions === "5@100" ? 502 : undefined));
    failsAt(100, false);
    await release(off, state);
    expect(served()).toBe("7@100");
    const on = await rollback("web", 3, current());
    expect(on.status).not.toBe(0);
    expect(on.output).toContain("a release may still go back to it");
    expect(served()).toBe("7@100");
  }, 60_000);
});

describe("what the gate looks at", () => {
  const web = "/accounts/a/workers/scripts/two-web-next";
  const jobs = "/accounts/a/workers/scripts/two-web-jobs";
  it.each([
    ["GET", `${web}/domains/records`, null],
    ["POST", `${web}/deployments?force=true`, { worker: "web", part: "deployments" }],
    ["PATCH", `${web}/script-settings`, { worker: "web", part: "script-settings" }],
    ["POST", `${jobs}/deployments`, { worker: "jobs", part: "deployments" }],
    ["PATCH", `${jobs}/script-settings`, { worker: "jobs", part: "script-settings" }],
  ])("passes %s %s", (method, url, write) => {
    expect(allowedWrite("staging", method, url)).toEqual(write);
  });

  it.each([
    // Web: only its traffic, so never an upload, the domain, crons or the whole script.
    ["POST", `${web}/versions`],
    ["POST", `${web}/assets-upload-session`],
    ["POST", `${web}/domains/changeset?replace_state=true`],
    ["PUT", `${web}/domains/records`],
    ["PUT", `${web}/schedules`],
    ["PUT", web],
    ["DELETE", web],
    ["DELETE", `${web}/deployments/d`],
    ["PUT", `${web}/deployments`],
    // Jobs: its traffic too. The whole script would move that without a deployment request.
    ["PUT", `${jobs}?excludeScript=true&bindings_inherit=strict`],
    ["POST", `${jobs}/versions`],
    ["POST", `${jobs}/subdomain`],
    ["PUT", `${jobs}/schedules`],
    ["PUT", "/accounts/a/queues/q-1/consumers/c-1"],
    ["PUT", `${jobs}/domains/records`],
    ["PUT", `${jobs}/secrets`],
    ["POST", `${jobs}/versions/../deployments`],
    ["DELETE", "/accounts/a/queues/q-1/consumers/c-1"],
    ["POST", "/accounts/a/queues/q-1/purge"],
    ["DELETE", "/accounts/a/queues/q-1"],
    // Other Workers and other parts of the account.
    ["POST", "/accounts/a/workers/scripts/two-web-next-production/deployments"],
    ["POST", "/accounts/a/workers/scripts/toString/deployments"],
    ["PUT", "/accounts/a/workers/services/two-web-next/environments/x"],
    ["PUT", "/accounts/a/workers/domains/records/r"],
    ["POST", "/zones/z/workers/routes"],
    ["POST", "/zones/z/dns_records"],
    ["PATCH", "/accounts/a/hyperdrive/configs/h"],
  ])("never passes %s %s", (method, url) => {
    expect(() => allowedWrite("staging", method, url)).toThrow("was not sent");
  });

  it("reads the version a request brings in", () => {
    const body = (...ids: string[]) =>
      JSON.stringify({ versions: ids.map((id) => ({ version_id: id, percentage: 50 })) });
    expect(requestedSwitch(body("new"), undefined).target).toBe("new");
    expect(requestedSwitch(body("old", "new"), "old")).toEqual({
      ids: ["old", "new"],
      target: "new",
    });
    expect(requestedSwitch(body("old"), "old").target).toBe("old");
    expect(() => requestedSwitch(body("a", "b"), undefined)).toThrow("Only a release may split");
    expect(() => requestedSwitch(body(), undefined)).toThrow("Only a release may split");
  });
});

it("recognizes only its own switch in the list of deployments", () => {
  const made = (id: string, versions: string[], claim?: string, message?: string) => ({
    id,
    versions: versions.map((version_id) => ({ version_id, percentage: 100 / versions.length })),
    ...JSON.parse(
      claim
        ? withClaim(JSON.stringify({ annotations: { "workers/message": message } }), claim)
        : "{}",
    ),
  });
  const web = [
    made("1", ["v"], "bare"),
    made("2", ["v", "w"], "split", "a note"),
    made("3", ["v"], "half"),
    made("4", ["v"], "elsewhere"),
    made("5", ["v"]),
  ];
  const row = (claim: string, version: string, worker = "web", answer: string | null = null) => ({
    claim,
    version,
    worker,
    answer,
  });
  const claims = [
    row("bare", "v"),
    row("split", "w"),
    row("split", "v"),
    row("half", "v"),
    row("half", "w"),
    row("elsewhere", "v", "jobs"),
    row("answered", "v", "web", "5"),
    row("never", "v"),
  ];
  expect([...landedClaims(claims, { web, jobs: [] })]).toEqual([
    ["bare", "1"],
    ["split", "2"],
    ["answered", "5"],
  ]);
});

describe("the takeover rules", () => {
  const read = (v: Version, until: number | null = null) => ({
    ...describeVersion(v, (c: string) => (c === NEW ? "1" : c === NEXT ? "2" : null), "1"),
    until,
  });
  const NEW_ON = read(version(3, `${NEW}-3-1`));
  const NEW_OFF = read(version(6, `${NEW}-6-1`, "false"));
  const OLD_ON = read(version(1, `${OLD}-1-1`));
  const OLD_OFF = read(version(5, `${OLD}-5-1`, "false"));
  const JOBS_OFF = read(version(14, NEW, "false"));
  const JOBS_OLD_OFF = read(version(15, OLD, "false"));
  const ENDED = NOW - 60_000;

  it("reads commit, flags and unknown bindings from a version", () => {
    expect(NEW_ON).toMatchObject({ commit: NEW, compatible: true, alerts: true, cancel: true });
    expect(OLD_OFF).toMatchObject({ compatible: false, alerts: false, cancel: false });
    expect(read(version(4, "release-2026"))).toMatchObject({ commit: null, compatible: false });
    const hono = version(8, `${NEW}-8-1`);
    hono.resources.script = HONO;
    expect(read(hono)).toMatchObject({ kit: false, compatible: true, alerts: true, cancel: false });
    const hidden = version(8, `${NEW}-8-1`);
    hidden.resources.bindings = [{ name: "ACCOUNT_PRICE_ALERTS_ENABLED", type: "secret_text" }];
    expect(read(hidden)).toMatchObject({ alerts: true, cancel: false });
  });

  type Read = ReturnType<typeof read>;
  type Pending = Read & { worker: string; pending: true };
  const soon = (worker: string, v: Read): Pending => ({ ...v, worker, pending: true });
  type Takeover = {
    worker: string;
    target: Read;
    web: Read[];
    jobs: Read[];
    pending?: Pending[];
  } & {
    [key in "rows" | "busy"]?: number;
  } & { [key in "complete" | "migrated"]?: boolean };
  const quiet = { web: [NEW_OFF], jobs: [JOBS_OFF] };
  const cases: [string, Takeover, boolean][] = [
    ["older web, alerts never used", { worker: "web", target: OLD_OFF, ...quiet }, true],
    ["older Jobs, alerts never used", { worker: "jobs", target: JOBS_OLD_OFF, ...quiet }, true],
    ["older web with its flag on", { worker: "web", target: OLD_ON, ...quiet }, false],
    ["older web, a row stored", { worker: "web", target: OLD_OFF, ...quiet, rows: 1 }, false],
    ["older web, work in flight", { worker: "web", target: OLD_OFF, ...quiet, busy: 1 }, false],
    [
      "older web, short history",
      { worker: "web", target: OLD_OFF, ...quiet, complete: false },
      false,
    ],
    [
      "older web, alerts on a minute ago",
      {
        worker: "web",
        target: OLD_OFF,
        web: [NEW_OFF, { ...NEW_ON, until: ENDED }],
        jobs: [JOBS_OFF],
      },
      false,
    ],
    ["newer web, alerts stay on", { worker: "web", target: NEW_ON, web: [OLD_ON], jobs: [] }, true],
    [
      "alerts off while members have some",
      { worker: "web", target: NEW_OFF, web: [NEW_ON], jobs: [JOBS_OFF], rows: 1 },
      false,
    ],
    [
      "alerts off while members may save some",
      { worker: "web", target: NEW_OFF, web: [NEW_ON], jobs: [JOBS_OFF] },
      false,
    ],
    [
      "newer web before its migration",
      { worker: "web", target: NEW_ON, web: [OLD_ON], jobs: [], migrated: false },
      false,
    ],
    ["alerts turned on", { worker: "web", target: NEW_ON, ...quiet }, true],
    [
      "the Hono app, alerts never used",
      { worker: "web", target: { ...NEW_OFF, kit: false }, ...quiet },
      false,
    ],
    [
      "alerts turned on, older Jobs still finishing",
      {
        worker: "web",
        target: NEW_ON,
        web: [NEW_OFF],
        jobs: [JOBS_OFF, { ...JOBS_OLD_OFF, until: ENDED }],
      },
      false,
    ],
  ];
  cases.push([
    "compatible Jobs, but web already follows newer rules",
    { worker: "jobs", target: JOBS_OFF, web: [read(version(9, `${NEXT}-9-1`))], jobs: [] },
    false,
  ]);
  // Another command was allowed to switch and Cloudflare has not confirmed it yet.
  cases.push(
    [
      "alerts turned on, web without alerts may still land",
      { worker: "web", target: NEW_ON, ...quiet, pending: [soon("web", NEW_OFF)] },
      false,
    ],
    [
      "alerts stay on, older web may still land",
      { worker: "web", target: NEW_ON, web: [OLD_ON], jobs: [], pending: [soon("web", OLD_OFF)] },
      false,
    ],
    [
      "older web, alerts are about to be turned on",
      { worker: "web", target: OLD_OFF, ...quiet, pending: [soon("web", NEW_ON)] },
      false,
    ],
    [
      "older Jobs, alerts are about to be turned on",
      { worker: "jobs", target: JOBS_OLD_OFF, ...quiet, pending: [soon("web", NEW_ON)] },
      false,
    ],
    [
      "alerts turned on, older web is about to serve",
      { worker: "web", target: NEW_ON, ...quiet, pending: [soon("web", OLD_OFF)] },
      false,
    ],
    [
      "alerts turned on, older Jobs is about to serve",
      { worker: "web", target: NEW_ON, ...quiet, pending: [soon("jobs", JOBS_OLD_OFF)] },
      false,
    ],
    [
      "alerts off, another command is about to turn them on",
      { worker: "web", target: NEW_OFF, ...quiet, pending: [soon("web", NEW_ON)] },
      false,
    ],
    [
      "the same older version again",
      { worker: "web", target: OLD_OFF, ...quiet, pending: [soon("web", OLD_OFF)] },
      true,
    ],
    [
      "newer Jobs while older web is about to serve",
      { worker: "jobs", target: JOBS_OFF, ...quiet, pending: [soon("web", OLD_OFF)] },
      true,
    ],
  );
  it.each(cases)("%s", (_, input, allowed) => {
    expect(refusals(input).length === 0).toBe(allowed);
  });

  it("finds every version that served inside the window", () => {
    const list = [serves(1, 90), serves(2, 40), serves(3, 10), serves(2, 5)];
    const since = NOW - 15 * 60_000;
    expect([...servingSince(list, since).ended]).toEqual([
      [uuid(2), null],
      [uuid(3), NOW - 5 * 60_000],
    ]);
    const busy = Array.from({ length: 10 }, (_, i) => serves(i + 1, i + 1));
    expect(servingSince(busy, since).complete).toBe(false);
    expect(() => servingSince([], since)).toThrow("no deployments");
  });

  it("trusts a save time only after code that may leave it behind has finished", async () => {
    const [first, second, third] = [serves(1, 90), serves(2, 40), serves(3, 10)];
    const all = new Map([
      [third.id, second.id],
      [second.id, first.id],
    ]);
    const proven = (list: object[], replaced = all, ...blind: number[]) =>
      savesProvenSince(list, replaced, async (id: string) => !blind.map(uuid).includes(id));
    const at = (minutes: number) => new Date(NOW - minutes * 60_000);
    const list = [first, second, third];
    // Nobody knows what came before the oldest.
    expect(await proven(list)).toEqual(at(90 - 15));
    expect(await proven(list, all, 1)).toEqual(at(40 - 15));
    expect(await proven(list, all, 2)).toEqual(at(10 - 15));
    expect(await proven(list, all, 3)).toBeNull();
    // Something else may have served in between, whether or not it is listed.
    expect(await proven([first, third])).toEqual(at(10 - 15));
    expect(await proven(list, new Map([[second.id, first.id]]))).toEqual(at(10 - 15));
  });
});

describe("stored rows", () => {
  let fixture: MemberDataFixture;
  useEventReadFixture((created) => void (fixture = created), "Stored alert tests", { max: 3 });
  beforeEach(async () => {
    await fixture.reset();
    await fixture.client`DELETE FROM games`;
    await fixture.client`DROP TABLE IF EXISTS drizzle.worker_switches`;
    await fixture.db.execute(`
      INSERT INTO users (id, username, member) VALUES ('1', 'a', true), ('2', 'b', true), ('3', 'c', true), ('4', 'd', true);
      INSERT INTO games (igdb_id, slug, name, allowlisted, fetched_at, stale_at) VALUES (1, 'g', 'G', true, now(), now() + interval '1 day');
      INSERT INTO member_game_lists (member_id, igdb_id, list, alert_below_cents, alert_email, alert_discord, alert_set_at, alert_added_at) VALUES
        ('1', 1, 'wishlist', 500, true, true, now(), now()),
        ('2', 1, 'wishlist', NULL, false, false, NULL, now()),
        ('3', 1, 'wishlist', 500, true, false, now(), now() - interval '1 day'),
        ('4', 1, 'wishlist', NULL, false, false, NULL, NULL);`);
  });

  it("clears ended alerts and keeps active ones", async () => {
    expect(await alertRows(fixture.client)).toBe(3);
    expect(await clearEndedAlerts(fixture.client)).toBe(2);
    expect(await clearEndedAlerts(fixture.client)).toBe(0);
    const rows = await fixture.client`SELECT member_id FROM member_game_lists
      WHERE alert_below_cents IS NOT NULL OR alert_email OR alert_discord
        OR alert_set_at IS NOT NULL OR alert_added_at IS NOT NULL`;
    expect(rows.map((row) => row.member_id)).toEqual(["1"]);
    expect(await alertRows(fixture.client)).toBe(1);
  });

  /** Member 3 saved again after a list move, member 4 for the first time. Older code took both. */
  const savedByOlderCode = () => fixture.client`UPDATE member_game_lists
    SET alert_below_cents = 500, alert_discord = true, alert_set_at = added_at + interval '1 minute'
    WHERE member_id IN ('3', '4')`;
  const active = async () =>
    (
      await fixture.client`SELECT member_id FROM member_game_lists
        WHERE alert_set_at IS NOT NULL AND alert_added_at = added_at ORDER BY 1`
    ).map((row) => row.member_id);

  it("never deletes an alert that a member saved after the list date", async () => {
    await savedByOlderCode();
    expect(await clearEndedAlerts(fixture.client)).toBe(1);
    expect(await silentAlerts(fixture.client)).toBe(2);
    expect(await active()).toEqual(["1"]);
  });

  it("makes only alerts active that were saved after the given time", async () => {
    await savedByOlderCode();
    await fixture.client`UPDATE member_game_lists SET alert_set_at = alert_set_at + interval '1 hour'
      WHERE member_id = '4'`;
    expect(await reviveAlerts(fixture.client, new Date(Date.now() + 30 * 60_000))).toBe(1);
    expect(await active()).toEqual(["1", "4"]);
    expect(await silentAlerts(fixture.client)).toBe(1);
  });

  it("does not take a game off the wishlist for a wanted alert", async () => {
    await savedByOlderCode();
    await fixture.client`UPDATE member_game_lists SET list = 'ignored' WHERE member_id = '3'`;
    expect(await clearEndedAlerts(fixture.client)).toBe(2);
    expect(await silentAlerts(fixture.client)).toBe(1);
  });

  it("lets one command decide at a time, and never waits forever", async () => {
    await fixture.client.begin(async (first) => {
      await lockSwitches(first);
      await fixture.client.begin(async (second) => {
        await expect(lockSwitches(second, 0)).rejects.toThrow("Another release or rollback");
      });
    });
    await fixture.client.begin((next) => lockSwitches(next, 0));
  });

  it("keeps a claim until it is rejected or proven", async () => {
    await fixture.client`CREATE SCHEMA IF NOT EXISTS drizzle`;
    const claim = (n: number) =>
      fixture.client.begin((tx) =>
        claimSwitch(tx, "web", [{ id: uuid(n), commit: OLD, alerts: false, cancel: false }]),
      ) as Promise<string>;
    const first = await claim(1);
    await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = now() - interval '1 year'`;
    const second = await claim(2);
    const open = async () =>
      (await openSwitches(fixture.client)).map((row: { claim: string }) => row.claim);
    expect(await open()).toEqual([first, second]);
    await dropSwitch(fixture.client, first);
    expect(await open()).toEqual([second]);
    await recordLanded(fixture.client, new Map([[second, "a deployment"]]));
    expect(await open()).toEqual([]);
  });

  it("counts other open transactions on the game lists", async () => {
    expect(await openTransactions(fixture.client)).toBe(0);
    await fixture.client.begin(async (tx) => {
      await tx`SELECT 1 FROM member_game_lists`;
      expect(await openTransactions(fixture.client)).toBe(1);
    });
  });
});

it("documents no command that moves a Worker version past the gate", () => {
  const raw = readdirSync("docs", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .filter((file) =>
      /^npx (?:--no-install )?wrangler (?:rollback|deploy --config wrangler\.jobs)|wrangler deploy --config web\/wrangler\.staging/m.test(
        readFileSync(`docs/${file}`, "utf8")
          // Only the isolated preview drill, never a command with additional arguments.
          .replace("`npx wrangler rollback <first-version-id> --name <preview-worker> --yes`", "")
          .replaceAll(/`(?=npx)/g, "\n"),
      ),
    );
  expect(raw).toEqual([]);
});

it("offers no package script that moves a Worker version past the gate", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as {
    scripts: Record<string, string>;
  };
  const raw = Object.entries(scripts).filter(
    ([, command]) =>
      /wrangler (?:rollback|deploy|versions deploy)\b/.test(command) &&
      !command.startsWith("node ci/traffic-gate.mjs "),
  );
  expect(raw).toEqual([]);
});
