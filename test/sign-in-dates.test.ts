import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { signInDates, versionDates } from "../ci/gradual-promote/sign-in-dates.mjs";

// Runs the real scripts/deploy.sh. Cloudflare, migrations, smoke and the error check are fake.
const NEW = "b".repeat(40);
const OLD = "a".repeat(40);
const SERVING = "11111111-1111-4111-8111-111111111111";
const BY_HAND = "22222222-2222-4222-8222-222222222222";
const DEPLOYMENT = "33333333-3333-4333-8333-333333333333";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const WRITE = "sql`insert into account_retention (user_id) values (${id})`";

const scratch = mkdtempSync(join(tmpdir(), "sign-in-dates-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Dates = "recorded" | "not-recorded";
type Run = {
  build: Dates;
  serving: Dates | "unmarked" | "split";
  fault?: string;
  cleared?: string;
  minutes?: number;
  olderJobs?: { handover: string; overdue: number; stepMs?: number };
};

async function deploy({ build, serving, fault = "", cleared = "", minutes = 600, olderJobs }: Run) {
  const root = mkdtempSync(join(scratch, "run-"));
  const shims = join(root, "shims");
  for (const dir of ["shims", "src", "web/src", "scripts"])
    mkdirSync(join(root, dir), { recursive: true });
  for (const dir of ["bin", "ci"]) cpSync(dir, join(root, dir), { recursive: true });
  cpSync("scripts/deploy.sh", join(root, "scripts/deploy.sh"));
  cpSync("web/wrangler.production.jsonc", join(root, "web/wrangler.production.jsonc"));
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "src/sessions.ts"), build === "recorded" ? WRITE : "");
  const fake = join(process.cwd(), "test/fixtures/fake-production-cloudflare.mjs");
  const commands = {
    npx: `exec "${process.execPath}" "${fake}" npx "$@"`,
    node: `exec "${process.execPath}" "${fake}" node "$@"`,
    git: `echo ${NEW}`,
    npm: "",
    sleep: "",
    timeout: 'LIMIT=$1 exec "${@:2}"',
  };
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(shims, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(shims, name), 0o755);
  }
  const marker = serving === "unmarked" ? {} : { SIGN_IN_DATES: `${serving}@${OLD}` };
  const file = join(root, "state.json");
  const share = serving === "split" ? 50 : 100;
  const versions = [
    { version_id: SERVING, percentage: share },
    { version_id: BY_HAND, percentage: 100 - share },
  ].filter((entry) => entry.percentage > 0);
  const created_on = new Date(NOW - minutes * 60_000).toISOString();
  const state = {
    now: NOW,
    byHand: BY_HAND,
    versions: {
      [SERVING]: { tag: serving === "unmarked" ? undefined : `${OLD}-1-1`, vars: marker },
      [BY_HAND]: { tag: `${OLD}-2-1`, vars: {} },
    },
    deployments: [{ id: DEPLOYMENT, created_on, versions }],
    overdue: olderJobs?.overdue,
    stepMs: olderJobs?.stepMs,
    jobs: {
      messages: { [SERVING]: olderJobs ? undefined : "seven-day-expiry" } as Record<
        string,
        string | undefined
      >,
      deployments: [
        {
          id: DEPLOYMENT,
          created_on: "2026-12-01T12:00:00Z",
          versions: [{ version_id: SERVING, percentage: 100 }],
        },
      ],
    },
  };
  writeFileSync(file, JSON.stringify(state));
  const child = spawn("bash", [join(root, "scripts/deploy.sh"), NEW], {
    env: {
      PATH: `${shims}:${process.env.PATH}`,
      FAKE_STATE: file,
      FAULT: fault,
      SIGN_IN_DATES_CLEARED_DEPLOYMENT: cleared,
      JOBS_HANDOVER_CLEARED: olderJobs?.handover,
      CLOUDFLARE_API_TOKEN: "fixture",
      CLOUDFLARE_ACCOUNT_ID: "f".repeat(32),
      PRODUCTION_DATABASE_URL: "fixture",
      PRODUCTION_MIGRATION_IDENTITY_SHA256: "fixture",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  const after = JSON.parse(readFileSync(file, "utf8")) as typeof state & {
    uploaded?: string;
    jobsSeconds?: string;
  };
  const { deployments, jobs } = after;
  const uploaded = after.versions as Record<string, { vars: { SIGN_IN_DATES?: string } }>;
  const names: Record<string, string> = { [SERVING]: "old", [BY_HAND]: "by hand" };
  const moves = deployments
    .slice(1)
    .map((entry) =>
      entry.versions.map((v) => `${names[v.version_id] ?? "new"} ${v.percentage}`).join(" + "),
    );
  return {
    code,
    moves,
    output,
    marker: uploaded[after.uploaded ?? ""]?.vars.SIGN_IN_DATES,
    jobsMessage: jobs.messages[jobs.deployments.at(-1)?.versions[0]?.version_id ?? ""],
    jobsSeconds: after.jobsSeconds,
  };
}

const FULL = ["old 95 + new 5", "old 50 + new 50", "new 100"];

describe.concurrent("production deploy and sign-in dates", { timeout: 60_000 }, () => {
  it.each<[string, Run, string]>([
    [
      "stops recording",
      { build: "not-recorded", serving: "recorded" },
      "Stop recording sign-in dates",
    ],
    [
      "stops recording over an unidentified version",
      { build: "not-recorded", serving: "unmarked" },
      "Stop recording sign-in dates",
    ],
    ["starts recording uncleared", { build: "recorded", serving: "not-recorded" }, "not cleared"],
    [
      "starts recording on another deployment's clearance",
      { build: "recorded", serving: "not-recorded", cleared: SERVING },
      "not cleared",
    ],
    [
      "starts recording over an unidentified version",
      { build: "recorded", serving: "unmarked" },
      "not cleared",
    ],
    [
      "starts recording within the hour",
      { build: "recorded", serving: "not-recorded", cleared: DEPLOYMENT, minutes: 60 },
      "more than an hour",
    ],
    [
      "meets split traffic",
      { build: "recorded", serving: "split", cleared: DEPLOYMENT },
      "traffic is split",
    ],
  ])("moves no traffic when the build %s", async (_name, run, reason) => {
    const { code, moves, output } = await deploy(run);
    expect(output).toContain(reason);
    expect({ code, moves }).toEqual({ code: 1, moves: [] });
  });

  it("starts recording on the cleared deployment", async () => {
    const run = { build: "recorded", serving: "not-recorded", cleared: DEPLOYMENT } as const;
    expect(await deploy({ ...run, minutes: 61 })).toMatchObject({ code: 0, moves: FULL });
  });

  it.each<Dates>(["recorded", "not-recorded"])(
    "still restores the old version when both are %s and the last check fails",
    async (dates) => {
      const run = { build: dates, serving: dates, fault: "error-rate@100" };
      expect(await deploy(run)).toMatchObject({
        code: 1,
        moves: [...FULL, "old 100"],
        marker: `${dates}@${NEW}`,
      });
    },
  );

  it("leaves a version alone that an operator put live during the run", async () => {
    const run = { build: "recorded", serving: "recorded", fault: "by-hand@50" } as const;
    expect(await deploy(run)).toMatchObject({
      code: 1,
      moves: [...FULL.slice(0, 2), "by hand 100"],
    });
  });
});

describe.concurrent("production deploy over an older Jobs version", { timeout: 60_000 }, () => {
  const web = { build: "recorded", serving: "recorded" } as const;
  const handover = "2026-12-15 0 12:30 2026-12-15";

  it("deploys Jobs once the last pass is accounted for", async () => {
    const run = { ...web, olderJobs: { handover, overdue: 0 } };
    const jobs = { jobsMessage: "seven-day-expiry", jobsSeconds: "300" };
    expect(await deploy(run)).toMatchObject({ code: 0, moves: FULL, ...jobs });
  });

  it("changes nothing while a backlog is not cleared for deletion", async () => {
    const run = { ...web, olderJobs: { handover, overdue: 1 } };
    expect(await deploy(run)).toMatchObject({ code: 1, moves: [], jobsMessage: undefined });
  });

  it("leaves the older Jobs version serving when the deploy runs past midnight", async () => {
    const run = { ...web, olderJobs: { handover, overdue: 0, stepMs: 5 * 3_600_000 } };
    expect(await deploy(run)).toMatchObject({ code: 1, moves: FULL, jobsMessage: undefined });
  });
});

it("reads from the source whether this build records", () => {
  const writes = readFileSync("src/sessions.ts", "utf8").includes("account_retention");
  expect(signInDates()).toBe(writes ? "recorded" : "not-recorded");
});

it("does not trust a marker that keep_vars handed to another build", () => {
  const version = (tag: string | undefined) => ({
    annotations: { "workers/tag": tag },
    resources: {
      bindings: [{ name: "SIGN_IN_DATES", type: "plain_text", text: `recorded@${OLD}` }],
    },
  });
  expect(versionDates(version(`${OLD}-1-1`))).toBe("recorded");
  expect(versionDates(version(undefined))).toBe("recorded");
  expect(versionDates(version(`${NEW}-1-1`))).toBe("unknown");
});
