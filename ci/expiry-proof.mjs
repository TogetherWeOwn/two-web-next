// Proves that a commit still deletes overdue unconfirmed alert addresses with
// account cleanup off, and that a Worker version is that commit with the same
// settings. The source text cannot show this. docs/jobs-handoff.md says when to
// run each command.
//
//   node --import tsx ci/expiry-proof.mjs prove <worker> <commit> <proof file> [version]
//   node ci/expiry-proof.mjs check <worker> <version> <commit> <proof file>
//   node ci/expiry-proof.mjs serving <worker> <version> <commit> <proof file>
//
// prove runs the commit's own daily pass on synthetic members in new databases
// beside the disposable DATABASE_URL. check reads one version with Wrangler.
// serving also requires that version to hold all traffic. None changes a Worker.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { dailyPasses, EXPECTED } from "./expiry-pass.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

const FLAG = "ACCOUNT_GAME_RETENTION_ENABLED";
const COMMIT = /^[0-9a-f]{40}$/;
const VERSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// A web build that takes the queues and crons runs the Jobs handlers.
const CONFIGS = {
  "two-web-jobs-production": ["wrangler.jobs.jsonc", "production"],
  "two-web-jobs": ["wrangler.jobs.jsonc"],
  "two-web-next-production": ["web/wrangler.production.jsonc"],
  "two-web-next": ["web/wrangler.staging.jsonc"],
};

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });

// The commit's reviewed settings for one Worker, with cleanup off.
function settingsOf(worker, commit) {
  const [file, environment] = CONFIGS[worker];
  const config = readWranglerConfig(git("show", `${commit}:${file}`));
  const { vars, hyperdrive } = environment ? config.env[environment] : config;
  return {
    vars: { ...vars, [FLAG]: "false" },
    database: hyperdrive.find(({ binding }) => binding === "DB").id,
  };
}

// A proof holds only for the checkout that made it: the same test and migrations.
const proofOf = (worker, commit, version) => ({
  worker,
  version,
  commit,
  checkedFrom: git("rev-parse", "HEAD").trim(),
  settings: settingsOf(worker, commit),
  left: EXPECTED,
});

async function prove(worker, commit, file, version = null) {
  if (
    !Object.hasOwn(CONFIGS, worker ?? "") ||
    !COMMIT.test(commit ?? "") ||
    !file ||
    (version !== null && !VERSION.test(version))
  )
    throw new Error("use a known Worker, a full commit, a proof file and a full version ID");
  if (existsSync(file)) throw new Error("the proof file already exists");
  if (git("diff", "--name-only", "HEAD")) throw new Error("this checkout has local changes");
  const proof = proofOf(worker, commit, version);
  const root = mkdtempSync(join(tmpdir(), "expiry-proof-"));
  try {
    const archive = join(root, "source.tar");
    git("archive", `--output=${archive}`, commit);
    execFileSync("tar", ["-xf", archive, "-C", root]);
    const build = { cwd: root, stdio: ["ignore", "ignore", "inherit"] };
    execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], build);
    execFileSync("npm", ["run", "generate:first-party"], build);
    const { default: jobs } = await import(pathToFileURL(join(root, "src/jobs-worker.ts")).href);
    const left = await dailyPasses(jobs, process.env.DATABASE_URL ?? "", proof.settings.vars);
    if (JSON.stringify(left) !== JSON.stringify(EXPECTED))
      throw new Error(`the daily pass left ${JSON.stringify(left)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  writeFileSync(file, `${JSON.stringify(proof)}\n`, { flag: "wx", mode: 0o600 });
}

function wrangler(...args) {
  const command = ["--no-install", "wrangler", ...args, "--json"];
  try {
    return JSON.parse(execFileSync("npx", command, { encoding: "utf8" }));
  } catch {
    throw new Error(`Wrangler cannot read ${args.slice(0, 2).join(" ")}`);
  }
}

function check(worker, version, commit, file) {
  if (
    !Object.hasOwn(CONFIGS, worker ?? "") ||
    !VERSION.test(version ?? "") ||
    !COMMIT.test(commit ?? "") ||
    !file
  )
    throw new Error("use a known Worker, a full version ID, a full commit and a proof file");
  let proof;
  try {
    proof = JSON.stringify(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new Error("there is no readable proof");
  }
  const expected = proofOf(worker, commit, version);
  if (proof !== JSON.stringify(expected))
    throw new Error("the proof is for another Worker, version, commit or checkout");
  const live = wrangler("versions", "view", version, "--name", worker);
  if (live.id !== version || !live.annotations?.["workers/tag"]?.startsWith(commit))
    throw new Error("the version is not tagged with that commit");
  for (const handler of ["queue", "scheduled"])
    if (!live.resources?.script?.handlers?.includes(handler))
      throw new Error(`the version has no ${handler} handler`);
  const bindings = live.resources.bindings ?? [];
  const { vars, database } = expected.settings;
  const isHeld = (name, type, key, value) => {
    const found = bindings.filter((binding) => binding.name === name);
    return found.length === 1 && found[0].type === type && found[0][key] === value;
  };
  const names = bindings.filter(({ type }) => type === "plain_text" || type === "json");
  const wrong = [...new Set([...Object.keys(vars), ...names.map(({ name }) => name)])].filter(
    (name) => !isHeld(name, "plain_text", "text", vars[name]),
  );
  if (!isHeld("DB", "hyperdrive", "id", database)) wrong.push("DB");
  if (wrong.length)
    throw new Error(`the version and the commit differ in ${wrong.sort().join(", ")}`);
}

function serving(worker, version, commit, file) {
  check(worker, version, commit, file);
  const { versions } = wrangler("deployments", "status", "--name", worker);
  if (
    versions?.length !== 1 ||
    versions[0].version_id !== version ||
    versions[0].percentage !== 100
  )
    throw new Error("another version serves or traffic is split");
}

const COMMANDS = {
  prove: [prove, "expiry proof written"],
  check: [check, "expiry proven, cleanup off"],
  serving: [serving, "serving, expiry proven, cleanup off"],
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(COMMANDS, command ?? "")) throw new Error("use prove, check or serving");
    const [run, done] = COMMANDS[command];
    await run(...args);
    console.log(done);
  } catch (error) {
    console.error(`NOT PROVEN: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
