import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  alertRows,
  claimSwitch,
  clearEndedAlerts,
  describeVersion,
  landedClaims,
  lockSwitches,
  openTransactions,
  refusals,
  releaseSwitches,
  servingSince,
} from "../ci/alert-writers.mjs";
import { requestedSwitch, scriptWrite, withClaim } from "../ci/traffic-gate.mjs";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

const WEB = "two-web-next-production";
const JOBS = "two-web-jobs-production";
const NEW = "a".repeat(40);
const OLD = "b".repeat(40);
const NEXT = "c".repeat(40);
const NOW = Date.now();
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Version = {
  id: string;
  annotations: Record<string, string>;
  resources: { bindings: object[] };
};
type World = {
  versions: Record<string, Version[]>;
  deployments: Record<
    string,
    { created_on: string; versions: object[]; annotations?: Record<string, string> }[]
  >;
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
  annotations: tag ? { "workers/tag": tag } : {},
  resources: { bindings: flags(alerts) },
});
const serves = (n: number, minutes: number) => ({
  created_on: minutesAgo(minutes),
  versions: [{ version_id: uuid(n), percentage: 100 }],
});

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

const stub = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [, , ...argv] = process.argv;
const log = (line) => appendFileSync(process.env.STUB_LOG, line + "\\n");
const tool = import.meta.filename.split("/").at(-1);
if (tool === "npm") process.exit(0);
if (tool === "git") {
  if (argv[0] === "rev-parse") console.log(argv[1] === "HEAD" ? "${NEW}" : "true");
  if (argv[0] === "show") { if (argv[1].startsWith("${NEW}:")) console.log(process.env.STUB_CONTRACT); else process.exit(128); }
  process.exit(0);
}
const file = process.env.STUB_WORLD;
const world = JSON.parse(readFileSync(file, "utf8"));
const args = argv.filter((arg) => arg !== "--no-install" && arg !== "wrangler");
const option = (name) => args[args.indexOf(name) + 1];
const name = option("--name");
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
if (command === "deployments list") console.log(JSON.stringify(world.deployments[name] ?? []));
else if (command === "versions list") console.log(JSON.stringify(world.versions[name]));
else if (command === "versions view") console.log(JSON.stringify(world.versions[name].find((v) => v.id === args[2])));
else if (command === "versions upload") {
  world.versions["${WEB}"].push({ ...JSON.parse(process.env.STUB_UPLOAD), annotations: { "workers/tag": option("--tag") } });
  writeFileSync(file, JSON.stringify(world));
} else if (args[0] === "rollback") { log(past + "rollback " + name + " " + args[1]); await deploy(name, [{ version_id: args[1], percentage: 100 }]); }
else { log(past + command); process.exit(1); }
`;

describe.runIf(process.env.DATABASE_URL)("the scripts that move a Worker version", () => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://none/none");
  let fixture: MemberDataFixture;
  let temp = "";
  let cloudflare: Server;
  let posts: string[] = [];
  let status = 200;
  /** Cloudflare accepts a switch, but does not make it yet. */
  let held: (() => World) | null = null;
  let holding = false;
  beforeAll(async () => {
    fixture = await createMemberDataFixture(database.href);
    await fixture.client`CREATE SCHEMA IF NOT EXISTS drizzle`;
  });
  afterAll(() => fixture?.dispose());
  beforeEach(async () => {
    await fixture.client`DROP TABLE IF EXISTS drizzle.worker_switches`;
    posts = [];
    status = 200;
    held = null;
    holding = false;
    cloudflare = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const file = join(temp, "world.json");
      const state: World = JSON.parse(readFileSync(file, "utf8"));
      const list = state.deployments[request.url!.split("/").at(-2)!]!;
      if (request.method === "POST") {
        const { versions, annotations } = JSON.parse(Buffer.concat(chunks).toString());
        posts.push(`${request.headers.authorization} ${versions[0].version_id}`);
        const made = { id: "new", created_on: new Date().toISOString(), versions, annotations };
        list.push(made);
        if (holding) held = () => state;
        else writeFileSync(file, JSON.stringify(state));
      }
      const result = request.method === "POST" ? { id: "new" } : { deployments: list };
      response.writeHead(request.method === "POST" ? status : 200);
      response.end(JSON.stringify({ success: true, result }));
    });
    await new Promise<void>((resolve) => cloudflare.listen(0, "127.0.0.1", resolve));
    temp = mkdtempSync(join(tmpdir(), "alert-writers-"));
    mkdirSync(join(temp, "bin"));
    writeFileSync(join(temp, "bin/package.json"), '{"type":"module"}');
    for (const tool of ["npx", "npm", "git"])
      writeFileSync(join(temp, "bin", tool), stub, { mode: 0o755 });
    // No test may reach the pinned database host. The scripts get the test database instead.
    writeFileSync(
      join(temp, "database.mjs"),
      `import real from ${JSON.stringify(import.meta.resolve("postgres"))};
const url = new URL(process.env.STUB_DATABASE);
export default (_url, { max, onnotice, connection }) =>
  real(url.href, { max, onnotice, connect_timeout: 5, password: () => url.password,
    connection: { ...connection, search_path: "${fixture.schemaName}" } });
`,
    );
    writeFileSync(
      join(temp, "offline.mjs"),
      `import { registerHooks } from "node:module";
registerHooks({ resolve: (id, context, next) => id === "postgres"
  ? { url: ${JSON.stringify(pathToFileURL(join(temp, "database.mjs")).href)}, shortCircuit: true }
  : next(id, context) });
`,
    );
    // Everything node runs is real except the steps that would reach a network.
    writeFileSync(
      join(temp, "bin/node"),
      `#!/bin/sh\ncase "$1" in\n  ci/alert-writers.mjs|ci/traffic-gate.mjs|ci/gradual-promote/gradual-promote.mjs)\n    [ "$2" = settle ] || exec ${process.execPath} --import ${temp}/offline.mjs "$@";;\nesac\necho "node $1 $2" >> "$STUB_LOG"\n`,
      { mode: 0o755 },
    );
  });
  afterEach(() => {
    cloudflare.close();
    rmSync(temp, { recursive: true, force: true });
  });

  const run = async (command: string[], state = world(), extra = {}) => {
    const log = join(temp, "log");
    writeFileSync(log, "");
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    const child = spawn(command[0]!, command.slice(1), {
      env: {
        PATH: `${temp}/bin:/usr/bin:/bin`,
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
  const gate = (...command: string[]) =>
    run([join(temp, "bin/node"), "ci/traffic-gate.mjs", "production", "--", "npx", ...command]);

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
    expect(await fixture.client`SELECT claim FROM drizzle.worker_switches`).toHaveLength(0);
  });

  it("switches nothing when it cannot record the switch", async () => {
    const missing = new URL(database);
    missing.pathname = "/two_web_missing";
    const r = await rollback("web", 2, world(), { STUB_DATABASE: missing.href });
    expect(r.status).not.toBe(0);
    expect(posts).toEqual([]);
  });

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

  it("takes a failed release back through the same check", async () => {
    // The stubbed `versions deploy` fails, so the first traffic step triggers the way back.
    const r = await run(["bash", "scripts/deploy.sh", NEW], world(), {
      STUB_UPLOAD: JSON.stringify(version(7, "")),
    });
    expect(r.status).not.toBe(0);
    expect(r.log).toMatch(
      new RegExp(
        `\\nversions deploy\\nrollback ${WEB} ${uuid(3)}\\nnode ci/alert-writers.mjs settle\\n$`,
      ),
    );
  });
});

describe("what the gate looks at", () => {
  const base = "/accounts/a/workers/scripts/w";
  it("finds every write to a Worker script", () => {
    expect(scriptWrite("GET", `${base}/deployments`)).toBeNull();
    expect(scriptWrite("POST", "/accounts/a/queues/q/consumers")).toBeNull();
    expect(scriptWrite("POST", `${base}/deployments?force=true`)).toEqual({
      name: "w",
      part: "deployments",
    });
    expect(scriptWrite("PUT", `${base}?excludeScript=true`)).toEqual({ name: "w", part: "" });
    expect(scriptWrite("PUT", "/accounts/a/workers/services/w/environments/x")?.name).not.toBe("w");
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
    expect(() => requestedSwitch(body("a", "b"), undefined)).toThrow("--fallback");
    expect(() => requestedSwitch(body(), undefined)).toThrow("--fallback");
  });
});

it("recognizes its own switch in the list of deployments", () => {
  const list = [undefined, "a note"].map((message) => ({
    annotations: JSON.parse(
      withClaim(
        JSON.stringify({ annotations: { "workers/message": message } }),
        message ? "b" : "a",
      ),
    ).annotations,
  }));
  expect(landedClaims([...list, {}, { annotations: {} }], ["a", "b", "c"])).toEqual(["a", "b"]);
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
});

describe.runIf(process.env.DATABASE_URL)("stored rows", () => {
  let fixture: MemberDataFixture;
  beforeAll(async () => {
    fixture = await createMemberDataFixture(process.env.DATABASE_URL!, { max: 3 });
    await fixture.reset();
    await fixture.db.execute(`
      INSERT INTO users (id, username, member) VALUES ('1', 'a', true), ('2', 'b', true), ('3', 'c', true), ('4', 'd', true);
      INSERT INTO games (igdb_id, slug, name, allowlisted, fetched_at, stale_at) VALUES (1, 'g', 'G', true, now(), now() + interval '1 day');
      INSERT INTO member_game_lists (member_id, igdb_id, list, alert_below_cents, alert_email, alert_discord, alert_set_at, alert_added_at) VALUES
        ('1', 1, 'wishlist', 500, true, true, now(), now()),
        ('2', 1, 'wishlist', NULL, false, false, NULL, now()),
        ('3', 1, 'wishlist', 500, true, false, now(), now() - interval '1 day'),
        ('4', 1, 'wishlist', NULL, false, false, NULL, NULL);`);
  });
  afterAll(() => fixture?.dispose());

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

  it("lets one command decide at a time, and never waits forever", async () => {
    await fixture.client.begin(async (first) => {
      await lockSwitches(first);
      await fixture.client.begin(async (second) => {
        await expect(lockSwitches(second, 0)).rejects.toThrow("Another release or rollback");
      });
    });
    await fixture.client.begin((next) => lockSwitches(next, 0));
  });

  it("keeps a claim until it is released", async () => {
    await fixture.client`CREATE SCHEMA IF NOT EXISTS drizzle`;
    const ids = [uuid(1), uuid(2)];
    const claim = (id: string) =>
      fixture.client.begin((tx) => claimSwitch(tx, "web", [id])) as Promise<string>;
    const first = await claim(ids[0]!);
    await fixture.client`UPDATE drizzle.worker_switches SET claimed_at = now() - interval '1 year'`;
    const second = await claim(ids[1]!);
    const open = async () =>
      (await fixture.client`SELECT claim FROM drizzle.worker_switches`).map((row) => row.claim);
    expect((await open()).sort()).toEqual([first, second].sort());
    await releaseSwitches(fixture.client, [first]);
    expect(await open()).toEqual([second]);
    await releaseSwitches(fixture.client, [second]);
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
      /^npx (?:--no-install )?wrangler (?:rollback|deploy --config (?:web\/wrangler\.staging|wrangler\.jobs))/m.test(
        readFileSync(`docs/${file}`, "utf8").replaceAll(/`(?=npx)/g, "\n"),
      ),
    );
  expect(raw).toEqual([]);
});
