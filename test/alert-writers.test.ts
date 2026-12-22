import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  alertRows,
  clearEndedAlerts,
  describeVersion,
  openTransactions,
  refusals,
  servingSince,
} from "../ci/alert-writers.mjs";
import { createMemberDataFixture, type MemberDataFixture } from "./helpers/member-data-db";

const WEB = "two-web-next-production";
const JOBS = "two-web-jobs-production";
const NEW = "a".repeat(40);
const OLD = "b".repeat(40);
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
  deployments: Record<string, { created_on: string; versions: object[] }[]>;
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
const deploy = (versions) => {
  world.deployments[name].push({ created_on: new Date().toISOString(), versions });
  writeFileSync(file, JSON.stringify(world));
};
const command = args.slice(0, 2).join(" ");
if (command === "deployments list") console.log(JSON.stringify(world.deployments[name] ?? []));
else if (command === "versions list") console.log(JSON.stringify(world.versions[name]));
else if (command === "versions view") console.log(JSON.stringify(world.versions[name].find((v) => v.id === args[2])));
else if (command === "versions upload") {
  world.versions["${WEB}"].push({ ...JSON.parse(process.env.STUB_UPLOAD), annotations: { "workers/tag": option("--tag") } });
  writeFileSync(file, JSON.stringify(world));
} else if (args[0] === "rollback") { log("rollback " + name + " " + args[1]); deploy([{ version_id: args[1], percentage: 100 }]); }
else { log(args.slice(0, 2).join(" ")); process.exit(1); }
`;

describe("the scripts that move a Worker version", () => {
  let temp = "";
  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "alert-writers-"));
    mkdirSync(join(temp, "bin"));
    writeFileSync(join(temp, "bin/package.json"), '{"type":"module"}');
    for (const tool of ["npx", "npm", "git"])
      writeFileSync(join(temp, "bin", tool), stub, { mode: 0o755 });
    // Everything node runs is real except the steps that would reach a network.
    writeFileSync(
      join(temp, "bin/node"),
      `#!/bin/sh\ncase "$1" in\n  ci/alert-writers.mjs|ci/gradual-promote/gradual-promote.mjs)\n    [ "$2" = settle ] || exec ${process.execPath} "$@";;\nesac\necho "node $1 $2" >> "$STUB_LOG"\n`,
      { mode: 0o755 },
    );
  });
  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  const run = (script: string, args: string[], state = world(), extra = {}) => {
    const log = join(temp, "log");
    writeFileSync(log, "");
    writeFileSync(join(temp, "world.json"), JSON.stringify(state));
    const result = spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${temp}/bin:/usr/bin:/bin`,
        HOME: temp,
        STUB_LOG: log,
        STUB_WORLD: join(temp, "world.json"),
        STUB_CONTRACT: readFileSync("src/games/alert-contract.txt", "utf8").trim(),
        CLOUDFLARE_API_TOKEN: "synthetic",
        CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
        PRODUCTION_DATABASE_URL:
          "postgres://r.mmzi498bs6m5:x@aws-us-east-1-1.pg.psdb.cloud/d?sslmode=require",
        PRODUCTION_MIGRATION_IDENTITY_SHA256: "0".repeat(64),
        ...extra,
      },
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      log: readFileSync(log, "utf8"),
    };
  };
  const rollback = (worker: string, n: number, ...rest: [World?, object?]) =>
    run("scripts/rollback.sh", ["production", worker, uuid(n)], ...rest);

  it("moves web or Jobs to another compatible version, then cleans up", () => {
    for (const [worker, name, n] of [
      ["web", WEB, 2],
      ["jobs", JOBS, 12],
    ] as const) {
      const r = rollback(worker, n);
      expect(r.status, r.output).toBe(0);
      expect(r.log).toBe(`rollback ${name} ${uuid(n)}\nnode ci/alert-writers.mjs settle\n`);
    }
  });

  it.each([
    ["web version from before the rules", "web", 1],
    ["web version without a commit tag", "web", 4],
    ["Jobs version from before the rules", "jobs", 11],
  ])("refuses a %s before anything changes", (_, worker, n) => {
    const r = rollback(worker, n);
    expect(r.status).not.toBe(0);
    expect(r.log).toBe("");
  });

  it("stops a release before the migration when the live version is no safe fallback", () => {
    const upload = { STUB_UPLOAD: JSON.stringify(version(7, "")) };
    const safe = run("scripts/deploy.sh", [NEW], world(), upload);
    expect(safe.log).toContain("node ci/db-migrate.mjs apply");
    const state = world();
    state.deployments[WEB] = [serves(1, 60)];
    const refused = run("scripts/deploy.sh", [NEW], state, upload);
    expect(refused.status).not.toBe(0);
    expect(refused.log).not.toMatch(/db-migrate|versions deploy|rollback/);
  });

  it("takes a failed release back through the same check", () => {
    // The stubbed `versions deploy` fails, so the first traffic step triggers the way back.
    const r = run("scripts/deploy.sh", [NEW], world(), {
      STUB_UPLOAD: JSON.stringify(version(7, "")),
    });
    expect(r.status).not.toBe(0);
    expect(r.log).toMatch(
      new RegExp(
        `versions deploy\\nrollback ${WEB} ${uuid(3)}\\nnode ci/alert-writers.mjs settle\\n$`,
      ),
    );
  });
});

describe("the takeover rules", () => {
  const read = (v: Version, until: number | null = null) => ({
    ...describeVersion(v, (commit: string) => (commit === NEW ? "1" : null), "1"),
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
  type Takeover = { worker: string; target: Read; web: Read[]; jobs: Read[] } & {
    [key in "rows" | "busy"]?: number;
  } & { [key in "complete" | "migrated" | "saving"]?: boolean };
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
      { worker: "web", target: NEW_OFF, web: [NEW_ON], jobs: [JOBS_OFF], saving: true },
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

  it("counts other open transactions on the game lists", async () => {
    expect(await openTransactions(fixture.client)).toBe(0);
    await fixture.client.begin(async (tx) => {
      await tx`SELECT 1 FROM member_game_lists`;
      expect(await openTransactions(fixture.client)).toBe(1);
    });
  });
});

it("documents only the checked script for moving a Worker version", () => {
  const raw = readdirSync("docs", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .filter((file) =>
      /npx (?:--no-install )?wrangler rollback/.test(readFileSync(`docs/${file}`, "utf8")),
    );
  expect(raw).toEqual([]);
});
