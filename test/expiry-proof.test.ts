import { execFileSync, spawnSync } from "node:child_process";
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
import { join, resolve } from "node:path";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { dailyPasses, EXPECTED } from "../ci/expiry-pass.mjs";
import { readWranglerConfig } from "../ci/wrangler-config.mjs";
import type { JobsEnv } from "../src/env";
import worker from "../src/jobs-worker";

const scratch = mkdtempSync(join(tmpdir(), "expiry-proof-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const executable = (dir: string, name: string, script: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), script);
  chmodSync(join(dir, name), 0o700);
};

const name = "two-web-jobs-production";
const config = readWranglerConfig(readFileSync("wrangler.jobs.jsonc", "utf8")).env.production;
const settings = { ...config.vars, ACCOUNT_GAME_RETENTION_ENABLED: "false" };

describe.skipIf(!process.env.DATABASE_URL)("the daily pass with cleanup off", () => {
  const url = process.env.DATABASE_URL!;
  type Scheduled = typeof worker.scheduled;
  const passes = (scheduled: Scheduled) => dailyPasses({ scheduled }, url, settings);
  const kept = { ...EXPECTED.none, overdue: 3 };

  it("deletes only the overdue unconfirmed addresses, whatever the start", async () => {
    expect(await passes(worker.scheduled)).toEqual(EXPECTED);
  });

  it("shows when one production setting stops the expiry", async () => {
    const stopped: Scheduled = async (controller, env, ctx) =>
      env.IGDB_GAMES_ENABLED === "true" ? undefined : worker.scheduled(controller, env, ctx);
    expect(await passes(stopped)).toEqual({ none: kept, running: kept, interrupted: kept });
  });

  it.each(["none", "running", "interrupted"])(
    "shows when only the state %s stops it",
    async (state) => {
      const stopped: Scheduled = async (controller, env: JobsEnv, ctx) => {
        const sql = postgres(env.DATABASE_URL!, { max: 1 });
        const [start] = await sql`select interrupted_at from account_retention_start`;
        await sql.end();
        const found = !start ? "none" : start.interrupted_at ? "interrupted" : "running";
        if (found !== state) await worker.scheduled(controller, env, ctx);
      };
      expect(await passes(stopped)).toEqual({ ...EXPECTED, [state]: kept });
    },
  );
});

describe("the check before a version takes over", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const database = config.hyperdrive[0].id;
  const db = { name: "DB", type: "hyperdrive", id: database };
  const vars = Object.entries(settings).map(([key, text]) => ({
    name: key,
    type: "plain_text",
    text,
  }));
  const flag = vars.find((binding) => binding.name === "ACCOUNT_GAME_RETENTION_ENABLED")!;
  const rest = [db, ...vars.filter((binding) => binding !== flag)];
  const secret = { name: "BOT_SHARED_SECRET", type: "secret_text" };
  const version = {
    id,
    annotations: { "workers/tag": commit },
    resources: {
      bindings: [flag, ...rest, secret],
      script: { handlers: ["queue", "scheduled"] },
    },
  };
  const proof = {
    worker: name,
    version: id,
    commit,
    checkedFrom: commit,
    settings: { vars: settings, database },
    left: EXPECTED,
  };
  const all = [{ version_id: id, percentage: 100 }];
  const stubs = join(scratch, "check");
  executable(
    stubs,
    "npx",
    '#!/bin/sh\ncase "$3" in versions) printf %s "$LIVE" ;; *) printf %s "$SERVES" ;; esac\n',
  );
  const run = (command: string, live: unknown, proven: unknown, versions: unknown = all) => {
    const file = join(scratch, "proof.json");
    writeFileSync(file, typeof proven === "string" ? proven : JSON.stringify(proven));
    const env = {
      ...process.env,
      PATH: `${stubs}:${process.env.PATH}`,
      LIVE: JSON.stringify(live),
      SERVES: JSON.stringify({ versions }),
    };
    const args = ["ci/expiry-proof.mjs", command, name, id, commit, file];
    return spawnSync(process.execPath, args, { env, encoding: "utf8" }).status;
  };
  const bound = (bindings: unknown[]) => ({
    ...version,
    resources: { ...version.resources, bindings },
  });
  const handled = (handlers?: string[]) => ({
    ...version,
    resources: { ...version.resources, script: { handlers } },
  });

  it("accepts the proven version that serves alone", () => {
    expect(run("check", version, proof)).toBe(0);
    expect(run("serving", version, proof)).toBe(0);
  });

  it.each([
    ["another version", [{ version_id: other, percentage: 100 }]],
    ["split traffic", [...all, { version_id: other, percentage: 0 }]],
    ["part of the traffic", [{ version_id: id, percentage: 99 }]],
    ["nothing", []],
  ])("refuses to call it serving with %s", (_, versions) => {
    expect(run("serving", version, proof, versions)).toBe(1);
  });

  it("refuses a serving version that cannot take the queues", () => {
    expect(run("serving", handled(["fetch"]), proof)).toBe(1);
  });

  it.each([
    ["empty", ""],
    ["for another Worker", { ...proof, worker: "two-web-jobs" }],
    ["for another version", { ...proof, version: other }],
    ["without a version", { ...proof, version: null }],
    ["for another commit", { ...proof, commit: "d".repeat(40) }],
    ["from another checkout", { ...proof, checkedFrom: "d".repeat(40) }],
    ["with other settings", { ...proof, settings: { vars: {}, database } }],
    ["of a failed pass", { ...proof, left: { ...EXPECTED, interrupted: { overdue: 1 } } }],
  ])("refuses a proof %s", (_, proven) => {
    expect(run("check", version, proven)).toBe(1);
  });

  it.each([
    ["is unreadable", null],
    ["is another version", { ...version, id: other }],
    ["has another commit's tag", { ...version, annotations: { "workers/tag": "d".repeat(40) } }],
    ["has no tag", { ...version, annotations: {} }],
    ["has no scheduled handler", handled(["queue"])],
    ["has no queue handler", handled(["fetch", "scheduled"])],
    ["reports no handlers", handled()],
    ["enables cleanup", bound([{ ...flag, text: "true" }, ...rest])],
    ["does not set cleanup", bound(rest)],
    ["sets cleanup off and on", bound([flag, ...rest, { ...flag, text: "true" }])],
    ["sets cleanup off twice", bound([flag, ...rest, flag])],
    ["hides the setting", bound([{ ...flag, type: "secret_text" }, ...rest])],
    ["has another setting", bound([flag, ...rest, { ...flag, name: "EXTRA" }])],
    ["lacks a setting", bound([flag, db])],
    ["uses another database", bound([flag, ...rest.slice(1), { ...db, id: "other" }])],
  ])("refuses a version that %s", (_, live) => {
    expect(run("check", live, proof)).toBe(1);
  });

  it("refuses to prove anything from a checkout with local changes", () => {
    const repo = join(scratch, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(repo, "file"), "committed");
    git("add", "file");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "synthetic");
    const file = join(scratch, "never.json");
    const prove = () => {
      const script = resolve("ci/expiry-proof.mjs");
      const args = [script, "prove", name, git("rev-parse", "HEAD").trim(), file];
      return spawnSync(process.execPath, args, { cwd: repo, encoding: "utf8" }).stderr;
    };
    expect(prove()).not.toContain("local changes");
    writeFileSync(join(repo, "file"), "edited");
    expect(prove()).toContain("this checkout has local changes");
    git("add", "file");
    expect(prove()).toContain("this checkout has local changes");
    expect(existsSync(file)).toBe(false);
  });
});

describe("the production handoff rollback block", () => {
  const guide = readFileSync("docs/production-jobs-handoff.md", "utf8");
  const section = guide.split("\n## Rollback (restores ownership once)\n")[1]!.split("\n## ")[0]!;
  const block = section.match(/ {3}```bash\n([\s\S]*?)\n {3}```/)![1]!;
  const web = "two-web-next-production";
  const queues = ["two-web-next-production-sync-event", "two-web-next-production-internal-action"];

  // The proof passes until call failAt. Consumers and schedules are files.
  const move = (failAt: number, to = web, from = name, go = "yes") => {
    const dir = mkdtempSync(join(scratch, "move-"));
    mkdirSync(join(dir, "ci"));
    writeFileSync(
      join(dir, "ci/expiry-proof.mjs"),
      `import { appendFileSync, readFileSync } from "node:fs";
       appendFileSync("checks", "x");
       process.exit(readFileSync("checks", "utf8").length === ${failAt} ? 1 : 0);`,
    );
    for (const queue of queues) writeFileSync(join(dir, queue), from);
    executable(
      join(dir, "bin"),
      "npx",
      `#!/bin/bash
       shift 2
       case "$1 $2 $3" in
         "queues consumer list") s=$(cat "$4"); [ -z "$s" ] && echo "[]" || echo "[{\\"script\\":\\"$s\\"}]" ;;
         "queues consumer remove") echo "remove $4 $5" >> moves; : > "$4" ;;
         "queues consumer add") echo "add $4 $5" >> moves; echo "$5" > "$4" ;;
         *) echo "$2 $3" >> moves ;;
       esac`,
    );
    executable(
      join(dir, "bin"),
      "curl",
      `#!/bin/bash
       worker=$(basename "$(dirname "\${!#}")")
       while [ $# -gt 0 ]; do [ "$1" = --data ] && { echo "crons $worker $2" >> moves; echo "$2" > "crons-$worker"; }; shift; done
       echo "{\\"success\\":true,\\"result\\":{\\"schedules\\":$(cat "crons-$worker")}}"`,
    );
    const status = spawnSync("bash", ["-c", block], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        WORKER: to,
        TARGET_VERSION: "version",
        TARGET_COMMIT: "commit",
        PROOF: "proof",
        CF_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "synthetic",
        MOVE: go,
      },
    }).status;
    const log = join(dir, "moves");
    return { status, moves: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
  };
  const both = '[{"cron":"*/10 * * * *"},{"cron":"0 0 * * *"}]';
  const all = (to: string, from: string) => [
    ...queues.map((queue) => `pause-delivery ${queue}`),
    ...queues.flatMap((queue) => [`remove ${queue} ${from}`, `add ${queue} ${to}`]),
    `crons ${to} ${both}`,
    `crons ${from} []`,
  ];

  it("moves nothing when the serving web version is not proven", () => {
    expect(move(1)).toEqual({ status: 1, moves: [] });
  });

  it("only checks until it is told to move", () => {
    expect(move(0, web, name, "")).toEqual({ status: 0, moves: [] });
  });

  it("stops before the next move when the serving version changes", () => {
    for (const [failAt, done] of [
      [2, 2],
      [3, 4],
      [4, 6],
      [5, 7],
      [6, 8],
    ] as const)
      expect(move(failAt)).toEqual({ status: 1, moves: all(web, name).slice(0, done) });
  });

  it("moves both queues and both crons to a proven owner, and back", () => {
    expect(move(0)).toEqual({ status: 0, moves: all(web, name) });
    expect(move(0, name, web)).toEqual({ status: 0, moves: all(name, web) });
  });
});
