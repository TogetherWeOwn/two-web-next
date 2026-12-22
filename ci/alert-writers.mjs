import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertProductionIdentity,
  migrationClient,
  migrationConnectionConfig,
  safeMigrationError,
} from "./db-migrate.mjs";
import { assertRollbackVersionId } from "./gradual-promote/gradual-promote.mjs";
import { orderedDeploymentTime } from "./rollback-target.mjs";

// An ended price alert must lose its copied list date at once. Only code that
// knows `alert_added_at` does that. This file decides which version may serve,
// and ci/traffic-gate.mjs applies that decision to every switch.
// docs/jobs-handoff.md explains the rules ("Rolling back with stored alerts").

// Holds the number of the alert storage rules a commit follows. Raise it when
// code with the old number would mishandle rows that the new code writes.
export const ALERT_CONTRACT = "src/games/alert-contract.txt";
// The longest a scheduled or queue run of a replaced version may still write.
export const DRAIN_MS = 15 * 60_000;
const HISTORY_LIMIT = 10;
const IDLE_WAIT_MS = 60_000;

export const WORKERS = {
  production: { web: "two-web-next-production", jobs: "two-web-jobs-production" },
  staging: { web: "two-web-next", jobs: "two-web-jobs" },
};
const LIST_FLAGS = [
  "ACCOUNT_GAME_LISTS_ENABLED",
  "IGDB_GAMES_ENABLED",
  "STEAM_LINKING_ENABLED",
  "ACCOUNT_PRICE_ALERTS_ENABLED",
];

export class Refusal extends Error {}
const NEEDS_DATABASE = new Refusal("This move needs the database.");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * Reads one Cloudflare version. A version carries its own recorded variables, so
 * a rollback brings its old flags back. `alerts`: it may save or send alerts
 * (anything but a readable non-"true" flag counts). `cancel`: a member can turn
 * an alert off in the profile.
 */
export function describeVersion(version, contractAt, contract) {
  const tag = version.annotations?.["workers/tag"] ?? "";
  const commit = /^([0-9a-f]{40})(?:-|$)/.exec(tag)?.[1] ?? null;
  const bindings = version.resources?.bindings;
  const flag = (name) => bindings?.find((binding) => binding.name === name);
  const on = flag("ACCOUNT_PRICE_ALERTS_ENABLED");
  const rules = commit === null ? null : contractAt(commit);
  return {
    id: version.id,
    commit,
    compatible: rules !== null && rules === contract,
    newer: Number(rules) > Number(contract),
    alerts: !Array.isArray(bindings) || (!!on && !(on.type === "plain_text" && on.text !== "true")),
    cancel: LIST_FLAGS.every((name) => flag(name)?.text === "true"),
  };
}

/** Version id to the time it stopped serving, or null while it serves. Older entries are dropped. */
export function servingSince(deployments, since) {
  if (!Array.isArray(deployments) || deployments.length === 0)
    throw new Refusal("Cloudflare returned no deployments.");
  const newestFirst = deployments
    .map(({ created_on, versions }) => ({
      from: Date.parse(orderedDeploymentTime(created_on, "alert")),
      ids: versions.filter(({ percentage }) => percentage > 0).map((v) => v.version_id),
    }))
    .sort((a, b) => b.from - a.from);
  const ended = new Map();
  let until = null;
  for (const { from, ids } of newestFirst) {
    if (until === null || until > since)
      for (const id of ids) if (!ended.has(id)) ended.set(id, until);
    until = from;
  }
  return { ended, complete: deployments.length < HISTORY_LIMIT || until <= since };
}

const named = (version) =>
  `${version.id} (${version.commit ? `commit ${version.commit.slice(0, 12)}` : "no commit tag"}${version.pending ? ", another command may still be switching to it" : ""})`;

/**
 * Why `target` may not take over, or an empty list. `web` and `jobs` hold every
 * version that serves or stopped less than DRAIN_MS ago, `pending` those that
 * other commands may still switch to. `saving`: members may store more alerts
 * before it takes over.
 */
export function refusals({
  worker,
  target,
  web,
  jobs,
  pending = /** @type {any[]} */ ([]),
  complete = true,
  rows = 0,
  busy = 0,
  migrated = true,
  saving = false,
}) {
  const others = [...web, ...jobs, ...pending].filter((version) => version.id !== target.id);
  // This checkout cannot know what newer rules need, not even for its own version.
  const newer = [target, ...others].find((version) => version.newer);
  if (newer) return [`${named(newer)} follows newer alert rules; use the scripts of that commit`];
  const live = web.filter((version) => version.until === null);
  const nextWeb = pending.filter((version) => version.worker === "web");
  if (!target.compatible) {
    const on = [target, ...others].filter((version) => version.alerts);
    return [
      ...on.map((version) => `price alerts are on in ${named(version)}`),
      ...(rows ? [`${rows} stored rows hold an alert or a copied list date`] : []),
      ...(busy ? [`${busy} open transactions use the game lists`] : []),
      ...(complete ? [] : ["the last 10 deployments do not reach back 15 minutes; wait"]),
    ];
  }
  if (!migrated) return ["migration 1060 is not applied, so list saves would fail"];
  if (worker !== "web") return [];
  const willSave = saving || nextWeb.some((version) => version.alerts);
  if (!target.cancel && (rows || willSave) && [...live, ...nextWeb].some((v) => v.cancel))
    return ["members can have stored alerts, and could not turn them off in this version"];
  if (!target.alerts || live.some((version) => version.alerts)) return [];
  const older = others.filter((version) => !version.compatible);
  return [
    ...older.map(
      (version) =>
        `it turns alerts on, and ${named(version)} ${version.pending ? "is not compatible" : version.until === null ? "still serves" : "may still be finishing work"}`,
    ),
    ...(complete
      ? []
      : ["it turns alerts on, and the last 10 deployments do not reach back 15 minutes; wait"]),
  ];
}

const wrangler = (...args) =>
  new Promise((resolve, reject) => {
    execFile(
      "npx",
      ["--no-install", "wrangler", ...args, "--json"],
      { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        try {
          if (error) throw error;
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Refusal(`Could not read Cloudflare: wrangler ${args.join(" ")}`));
        }
      },
    );
  });

function contractAt(commit) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: repoRoot, stdio: ["ignore", "pipe", "ignore"] }).toString();
  try {
    git("cat-file", "-e", `${commit}^{commit}`);
  } catch {
    try {
      // The deploy checkout holds one commit. A full clone must not become shallow.
      const shallow = git("rev-parse", "--is-shallow-repository").trim() === "true";
      git("fetch", "--quiet", ...(shallow ? ["--depth=1"] : []), "origin", commit);
    } catch {
      return null;
    }
  }
  try {
    return git("show", `${commit}:${ALERT_CONTRACT}`).trim();
  } catch {
    return null;
  }
}

function ownContract() {
  const contract = readFileSync(`${repoRoot}/${ALERT_CONTRACT}`, "utf8").trim();
  if (!/^[1-9]\d*$/.test(contract)) throw new Refusal(`${ALERT_CONTRACT} holds no number.`);
  return contract;
}

function reader(environment) {
  const names = WORKERS[environment];
  const contract = ownContract();
  const describe = (version) => describeVersion(version, contractAt, contract);
  const view = async (worker, id) =>
    describe(await wrangler("versions", "view", id, "--name", names[worker]));
  const serving = async (worker) => {
    const deployments = await wrangler("deployments", "list", "--name", names[worker]);
    const { ended, complete } = servingSince(deployments, Date.now() - DRAIN_MS);
    const versions = await Promise.all(
      [...ended].map(async ([id, until]) => ({ ...(await view(worker, id)), until })),
    );
    return { versions, complete };
  };
  return {
    view,
    async serving() {
      const [web, jobs] = await Promise.all([serving("web"), serving("jobs")]);
      return {
        web: web.versions,
        jobs: jobs.versions,
        complete: web.complete && jobs.complete,
      };
    },
    async compatible(worker) {
      const versions = await wrangler("versions", "list", "--name", names[worker]);
      return versions.map(describe).filter((version) => version.compatible);
    },
    contract,
  };
}

export function databaseConfig(environment) {
  return migrationConnectionConfig(
    process.env,
    environment,
    process.env.PRODUCTION_MIGRATION_IDENTITY_SHA256,
  );
}

async function withDatabase(config, work) {
  const sql = migrationClient(config);
  try {
    await assertProductionIdentity(sql, config);
    return await work(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * Runs `work(sql)`. If the database cannot be used it runs `work(null)`, so a
 * move that needs nothing from the database still works while it is down.
 */
export async function withStoredState(config, work) {
  let failure;
  try {
    return await withDatabase(config, work);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    failure = error;
  }
  try {
    return await work(null);
  } catch (error) {
    throw error === NEEDS_DATABASE ? failure : error;
  }
}

/** Transactions other than ours that have touched the game lists and are still open. */
export async function openTransactions(sql) {
  const [{ busy }] = await sql`
    SELECT count(DISTINCT pid)::int AS busy FROM pg_locks
    WHERE relation = 'member_game_lists'::regclass
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND pid <> pg_backend_pid() AND mode <> 'ShareUpdateExclusiveLock'`;
  return busy;
}

/** Rows with an alert or a copied list date. Works before migration 1060 too. */
export async function alertRows(sql) {
  const [{ rows }] = await sql`
    SELECT count(*)::int AS rows FROM member_game_lists l
    WHERE to_jsonb(l) ->> 'alert_set_at' IS NOT NULL
      OR to_jsonb(l) ->> 'alert_added_at' IS NOT NULL`;
  return rows;
}

/** Clears what older code left of an ended alert; returns how many rows. Active alerts keep everything. */
export async function clearEndedAlerts(sql) {
  const cleared = await sql`
    UPDATE member_game_lists SET alert_below_cents = NULL, alert_email = false,
      alert_discord = false, alert_set_at = NULL, alert_added_at = NULL
    WHERE alert_added_at IS NOT NULL
      AND (alert_set_at IS NULL OR alert_added_at <> added_at)`;
  return cleared.count;
}

async function migrationApplied(sql) {
  const [{ migrated }] = await sql`
    SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'member_game_lists'::regclass
      AND attname = 'alert_added_at' AND NOT attisdropped) AS migrated`;
  return migrated;
}

async function storedState(sql) {
  // Open transactions first: one that commits in between is then counted as rows.
  const busy = await openTransactions(sql);
  return { busy, rows: await alertRows(sql), migrated: await migrationApplied(sql) };
}

const CLAIM_LOCK_KEY = 11161060;
const CLAIM_WAIT_MS = 60_000;

/** Takes the lock that lets one command at a time decide on a switch, until `tx` ends. */
export async function lockSwitches(tx, waitMs = CLAIM_WAIT_MS) {
  const giveUp = Date.now() + waitMs;
  while (true) {
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(${CLAIM_LOCK_KEY}) AS held`;
    if (lock.held) return;
    if (Date.now() > giveUp)
      throw new Refusal("Another release or rollback is switching now. Run this again.");
    await sleep(500);
  }
}

/**
 * Records, under the lock, the versions a command is about to switch to. The
 * claim outlives its command: until Cloudflare confirms the switch, or
 * DRAIN_MS has passed, every other command counts these versions as serving.
 */
export async function claimSwitch(tx, worker, ids) {
  await tx`CREATE TABLE IF NOT EXISTS drizzle.worker_switches (
    claim uuid NOT NULL, worker text NOT NULL, version uuid NOT NULL,
    claimed_at timestamptz NOT NULL DEFAULT clock_timestamp())`;
  await tx`DELETE FROM drizzle.worker_switches
    WHERE claimed_at < clock_timestamp() - ${DRAIN_MS} * interval '1 millisecond'`;
  const claim = randomUUID();
  const claimedAt = Date.now();
  await tx`INSERT INTO drizzle.worker_switches (claim, worker, version)
    SELECT ${claim}, ${worker}, unnest(${ids}::uuid[])`;
  return { claim, claimedAt };
}

export async function releaseSwitch(sql, claim) {
  await sql`DELETE FROM drizzle.worker_switches WHERE claim = ${claim}`;
}

async function openClaims(sql) {
  const [{ exists }] =
    await sql`SELECT to_regclass('drizzle.worker_switches') IS NOT NULL AS exists`;
  if (!exists) return [];
  return sql`SELECT DISTINCT worker, version FROM drizzle.worker_switches
    WHERE claimed_at >= clock_timestamp() - ${DRAIN_MS} * interval '1 millisecond'`;
}

/**
 * Refuses a version that may not take over. With `fallbackId`, also refuses
 * when the version a failed release returns to could not take over from `id`.
 * The answer holds for a switch only while the caller holds the lock.
 */
export async function judge(environment, worker, id, fallbackId, sql) {
  const cloudflare = reader(environment);
  // Claims first: one that is gone by now has landed, so the deployments show it.
  const claims = sql ? await openClaims(sql) : [];
  const [target, fallback, serving, pending] = await Promise.all([
    cloudflare.view(worker, id),
    fallbackId ? cloudflare.view(worker, fallbackId) : null,
    cloudflare.serving(),
    Promise.all(
      claims.map(async (claim) => ({
        ...(await cloudflare.view(claim.worker, claim.version)),
        worker: claim.worker,
        until: null,
        pending: true,
      })),
    ),
  ]);
  const now = { ...serving, pending };
  const live = (versions) => versions.filter((version) => version.until === null);
  if (!sql) {
    // Safe without a claim: an older version is refused for 15 minutes after
    // alerts were on, and the gate sends this switch within SEND_WITHIN_MS.
    const targets = [target, fallback].filter(Boolean);
    const steady =
      targets.every((v) => v.compatible && (worker === "jobs" || v.cancel)) &&
      (worker === "jobs" || live(now.web).some((v) => v.alerts)) &&
      live([...now.web, ...now.jobs]).some((v) => v.compatible);
    if (!steady) throw NEEDS_DATABASE;
  }
  const stored = sql ? await storedState(sql) : { busy: 0, rows: 0, migrated: true };
  const refuse = async (version, reasons, heading) => {
    if (reasons.length === 0) return;
    const hints = [];
    if (!version.compatible) {
      const others = await cloudflare.compatible(worker);
      const usable = others.filter(
        (other) => refusals({ worker, target: other, ...now, ...stored }).length === 0,
      );
      hints.push(
        `Needed: a ${worker} version tagged with a commit whose ${ALERT_CONTRACT} is ${cloudflare.contract}.`,
        usable.length
          ? `These may take over now with scripts/rollback.sh: ${usable.map(named).join(", ")}.`
          : "None may take over now. Upload one with `wrangler versions upload --tag <commit>`.",
      );
    } else if (version === fallback) {
      hints.push(
        `Turn alerts on by itself first: scripts/rollback.sh ${environment} ${worker} ${id}`,
      );
    }
    throw new Refusal(
      [`${heading} ${named(version)}:`, ...reasons.map((reason) => `- ${reason}`), ...hints].join(
        "\n",
      ),
    );
  };
  await refuse(
    target,
    // A release applies its migrations after this check.
    refusals({ worker, target, ...now, ...stored, migrated: stored.migrated || !!fallback }),
    `Refusing to move ${worker} to`,
  );
  if (!fallback) return;
  const others = now[worker].filter((version) => version.id !== target.id);
  const after = { ...now, [worker]: [...others, { ...target, until: null }] };
  await refuse(
    fallback,
    refusals({ worker, target: fallback, ...after, ...stored, saving: target.alerts }),
    "Refusing the release. If it fails, web cannot go back to",
  );
}

/** Answers early, before a command starts. Only ci/traffic-gate.mjs decides on the switch itself. */
export function check(environment, worker, id, fallbackId) {
  return withStoredState(databaseConfig(environment), (sql) =>
    judge(environment, worker, id, fallbackId, sql),
  );
}

/**
 * After a change: confirms what serves, clears what older code left, and does
 * both again once every replaced older version must have finished.
 */
export async function settle(environment, worker, id, log = console.log) {
  const config = databaseConfig(environment);
  const cloudflare = reader(environment);
  const now = await cloudflare.serving();
  if (worker) {
    const live = now[worker].filter((version) => version.until === null);
    if (live.length !== 1 || live[0].id !== id)
      throw new Refusal(`${worker} does not serve only ${id}: ${live.map(named).join(", ")}`);
  }
  await withDatabase(config, async (sql) => {
    if (!(await migrationApplied(sql))) return;
    const clean = async (when) => {
      const cleared = await clearEndedAlerts(sql);
      log(`Ended price alerts cleared ${when}: ${cleared}`);
      return alertRows(sql);
    };
    const rows = await clean("at the switch");
    const older = [...now.web, ...now.jobs].filter((version) => !version.compatible);
    if (rows === 0 && !older.some((version) => version.alerts)) return;
    const stuck = older.filter((version) => version.until === null);
    if (stuck.length)
      throw new Refusal(
        `Alerts are in use while an incompatible version serves: ${stuck.map(named).join(", ")}`,
      );
    if (rows && !now.web.some((version) => version.until === null && version.cancel))
      throw new Refusal(
        "Members have stored alerts, and the live web version cannot turn them off.",
      );
    if (older.length === 0) return;
    const drained = Math.max(...older.map((version) => version.until)) + DRAIN_MS;
    log(`Older versions may still finish work until ${new Date(drained).toISOString()}. Waiting.`);
    await sleep(Math.max(0, drained - Date.now()));
    const giveUp = Date.now() + IDLE_WAIT_MS;
    while (await openTransactions(sql)) {
      if (Date.now() > giveUp)
        throw new Refusal("Transactions on the game lists are still open. Run this again.");
      await sleep(1000);
    }
    await clean("after older versions finished");
  });
}

/** Driver errors can hold connection details, so only our own text is printed. */
export const explain = (error) =>
  error instanceof Refusal
    ? error.message
    : `The price alert check could not finish. ${safeMigrationError(error)}`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, environment, worker, id, flag, fallback] = process.argv.slice(2);
  try {
    for (const version of [id, fallback].filter(Boolean)) {
      try {
        assertRollbackVersionId(version);
      } catch (error) {
        throw new Refusal(error.message);
      }
    }
    if (!Object.hasOwn(WORKERS, environment ?? "") || (worker && !["web", "jobs"].includes(worker)))
      throw new Refusal(
        "Usage: alert-writers.mjs check <production|staging> <web|jobs> <version-id> [--fallback <version-id>]\n       alert-writers.mjs settle <production|staging> [<web|jobs> <version-id>]",
      );
    if (command === "check" && id && (!flag || (flag === "--fallback" && fallback)))
      await check(environment, worker, id, fallback);
    else if (command === "settle" && !flag && !worker === !id)
      await settle(environment, worker, id);
    else throw new Refusal("Unknown alert-writers.mjs arguments.");
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
