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
import { readResponseJson } from "../lib/response-body.mjs";
import { assertRollbackVersionId } from "./gradual-promote/gradual-promote.mjs";
import { orderedDeploymentTime } from "./rollback-target.mjs";

// An ended price alert must lose its copied list date at once. Only code that
// knows `alert_added_at` does that. This file decides which version may serve,
// and ci/traffic-gate.mjs applies that decision to every switch.
// docs/jobs-handoff.md explains the rules ("Rolling back with stored alerts").

// Holds the number of the alert storage rules a commit follows. Raise it when
// code with the old number would mishandle rows that the new code writes.
export const ALERT_CONTRACT = "src/games/alert-contract.txt";
const LIST_CODE = "src/games/account-lists.ts";
// The longest a scheduled or queue run of a replaced version may still write.
export const DRAIN_MS = 15 * 60_000;
const HISTORY_LIMIT = 10;
/** How often one look asks Cloudflare for older deployments, 100 at a time. */
const HISTORY_READS = 10;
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
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The commit a version tag names, or null. */
export const taggedCommit = (tag) => /^([0-9a-f]{40})(?:-|$)/.exec(tag ?? "")?.[1] ?? null;

/**
 * Reads one Cloudflare version. A version carries its own recorded variables, so
 * a rollback brings its old flags back. `alerts`: it may save or send alerts
 * (anything but a readable non-"true" flag counts). `kit`: it is the Kit app.
 * A build of the root wrangler.jsonc has the same Worker names and can have the same
 * variables, but handles queues and crons too, as Cloudflare lists. Those are for
 * Jobs, and while it was the Hono app it had no page to turn an alert off.
 * `cancel`: a member can turn an alert off in the profile.
 */
export function describeVersion(version, contractAt, contract) {
  const bindings = version.resources?.bindings;
  const handlers = version.resources?.script?.handlers;
  const kit = handlers?.join() === "fetch";
  const flag = (name) => bindings?.find((binding) => binding.name === name);
  const on = flag("ACCOUNT_PRICE_ALERTS_ENABLED");
  const facts = {
    id: version.id,
    commit: taggedCommit(version.annotations?.["workers/tag"]),
    alerts: !Array.isArray(bindings) || (!!on && !(on.type === "plain_text" && on.text !== "true")),
    kit,
    cancel: (kit || !handlers) && LIST_FLAGS.every((name) => flag(name)?.text === "true"),
  };
  return withRules(facts, contractAt, contract);
}

function withRules(facts, contractAt, contract) {
  const rules = facts.commit === null ? null : contractAt(facts.commit);
  return {
    ...facts,
    compatible: rules !== null && rules === contract,
    newer: Number(rules) > Number(contract),
  };
}

/**
 * The open claims that Cloudflare has carried out, each with the id of the
 * deployment that proves it. That deployment is of the claimed Worker, brings in
 * exactly the claimed versions, and either starts its message with the claim
 * (ci/traffic-gate.mjs puts it there) or has the id that Cloudflare answered.
 */
export function landedClaims(claims, deployments) {
  const landed = new Map();
  for (const { claim, worker, answer } of claims) {
    const claimed = claims.filter((row) => row.claim === claim).map((row) => row.version);
    const proof = deployments[worker]?.find(
      ({ id, annotations, versions }) =>
        (annotations?.["workers/message"]?.split(" ")[0] === claim || id === answer) &&
        sameIds(claimed, servedBy(versions)),
    );
    if (proof) landed.set(claim, proof.id);
  }
  return landed;
}

export const servedBy = (versions) =>
  versions.filter(({ percentage }) => percentage > 0).map((version) => version.version_id);
export const sameIds = (a, b) => [...a].sort().join() === [...b].sort().join();

/** Newest first: what served, from when, and until when. The newest has no end. */
function timeline(deployments) {
  if (!Array.isArray(deployments) || deployments.length === 0)
    throw new Refusal("Cloudflare returned no deployments.");
  return deployments
    .map(({ id, created_on, versions }) => ({
      id,
      from: Date.parse(orderedDeploymentTime(created_on, "alert")),
      ids: servedBy(versions),
    }))
    .sort((a, b) => b.from - a.from)
    .map((step, i, steps) => ({ ...step, until: steps[i - 1]?.from ?? null }));
}

/** Version id to the time it stopped serving, or null while it serves. Older entries are dropped. */
export function servingSince(deployments, since) {
  const steps = timeline(deployments);
  const ended = new Map();
  for (const { ids, until } of steps)
    if (until === null || until > since)
      for (const id of ids) if (!ended.has(id)) ended.set(id, until);
  return { ended, complete: steps.length < HISTORY_LIMIT || steps.at(-1).from <= since };
}

/**
 * Since when a stored save time proves that the member still wants the alert, or
 * null. Code with price alerts empties that time when an alert ends. Older code
 * moves a game and leaves it, and a move that waited behind the save even keeps
 * the older list date (#3256). `endsAlerts` tells the two apart.
 *
 * Cloudflare promises only that the first deployment serves now, so its list does not
 * show that nothing is missing. `replaced` does: it has the id of the deployment that
 * each recorded switch replaced. The proof ends where that is not the next one.
 */
export async function savesProvenSince(deployments, replaced, endsAlerts) {
  let since = null;
  let newer;
  for (const { id, ids, from } of timeline(deployments)) {
    if (newer && replaced.get(newer) !== id) break;
    if (!(await Promise.all(ids.map(endsAlerts))).every(Boolean)) break;
    since = from;
    newer = id;
  }
  return since === null ? null : new Date(since + DRAIN_MS);
}

const named = (version) =>
  `${version.id} (${version.commit ? `commit ${version.commit.slice(0, 12)}` : "no commit tag"}${version.back ? ", a release may still go back to it" : version.pending ? ", an unanswered request may still switch to it" : ""})`;

/**
 * Why `target` may not take over, or an empty list. `web` and `jobs` hold every
 * version that serves or stopped less than DRAIN_MS ago, `pending` those that an
 * unanswered request may still bring in, at any time.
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
  if (!migrated) return ["migration 1061 is not applied, so list saves would fail"];
  if (worker !== "web") return [];
  // A recorded version has no `kit`: a compatible one passed this before it was recorded.
  if (target.kit === false)
    return [
      "Cloudflare does not show it as the Kit app, whose only handler is fetch. In another app members may not be able to cancel alerts or use their stop links",
    ];
  // Members can save an alert until this version serves, and it may land late.
  if (!target.cancel && [...live, ...nextWeb].some((version) => version.cancel))
    return ["members can store alerts, and could not turn them off in this version"];
  if (!target.alerts) return [];
  const on = live.some((version) => version.alerts);
  const older = others.filter((version) => !version.compatible && (version.pending || !on));
  const mute = nextWeb.filter((version) => version.compatible && !version.cancel);
  return [
    ...older.map(
      (version) =>
        `it turns alerts on, and ${named(version)} ${version.pending ? "is not compatible" : version.until === null ? "still serves" : "may still be finishing work"}`,
    ),
    ...mute.map(
      (version) => `members could not turn alerts off in ${named(version)}, which may still serve`,
    ),
    ...(complete || on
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

/** A file of a commit, or null. */
function fileAt(commit, path) {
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
    return git("show", `${commit}:${path}`).trim();
  } catch {
    return null;
  }
}

const contractAt = (commit) => fileAt(commit, ALERT_CONTRACT);

function ownContract() {
  const contract = readFileSync(`${repoRoot}/${ALERT_CONTRACT}`, "utf8").trim();
  if (!/^[1-9]\d*$/.test(contract)) throw new Refusal(`${ALERT_CONTRACT} holds no number.`);
  return contract;
}

function reader(environment, sql) {
  const names = WORKERS[environment];
  const contract = ownContract();
  const describe = (version) => describeVersion(version, contractAt, contract);
  const view = async (worker, id) => {
    try {
      return describe(await wrangler("versions", "view", id, "--name", names[worker]));
    } catch (error) {
      // Cloudflare deletes old versions. A version never changes, so what the
      // gate read before it switched to this one still holds.
      const facts = await recordedVersion(sql, worker, id);
      if (!facts) throw error;
      return withRules(facts, contractAt, contract);
    }
  };
  const serving = async (worker) => {
    const deployments = await wrangler("deployments", "list", "--name", names[worker]);
    const { ended, complete } = servingSince(deployments, Date.now() - DRAIN_MS);
    const versions = await Promise.all(
      [...ended].map(async ([id, until]) => ({ ...(await view(worker, id)), until })),
    );
    return { versions, complete, deployments };
  };
  return {
    view,
    async serving() {
      const [web, jobs] = await Promise.all([serving("web"), serving("jobs")]);
      return {
        web: web.versions,
        jobs: jobs.versions,
        complete: web.complete && jobs.complete,
        deployments: { web: web.deployments, jobs: jobs.deployments },
      };
    },
    recorded: (facts) => withRules(facts, contractAt, contract),
    async endsAlerts(id) {
      const { commit } = await view("web", id).catch(() => ({ commit: null }));
      if (commit === null) return false;
      return contractAt(commit) !== null || !!fileAt(commit, LIST_CODE)?.includes("alert_set_at");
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

export async function withDatabase(config, work) {
  const sql = migrationClient(config);
  try {
    await assertProductionIdentity(sql, config);
    return await work(sql);
  } finally {
    await sql.end({ timeout: 5 });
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

/** Rows with an alert or a copied list date. Works before migration 1061 too. */
export async function alertRows(sql) {
  const [{ rows }] = await sql`
    SELECT count(*)::int AS rows FROM member_game_lists l
    WHERE to_jsonb(l) ->> 'alert_set_at' IS NOT NULL
      OR to_jsonb(l) ->> 'alert_added_at' IS NOT NULL`;
  return rows;
}

/**
 * Clears what older code left of an alert that surely ended: it was canceled, or
 * its game changed lists after the save. Returns how many rows.
 */
export async function clearEndedAlerts(sql) {
  const cleared = await sql`
    UPDATE member_game_lists SET alert_below_cents = NULL, alert_email = false,
      alert_discord = false, alert_set_at = NULL, alert_added_at = NULL
    WHERE (alert_set_at IS NULL AND alert_added_at IS NOT NULL)
      OR (alert_set_at IS NOT NULL AND alert_added_at IS DISTINCT FROM added_at
        AND (list <> 'wishlist' OR alert_set_at <= added_at))`;
  return cleared.count;
}

/**
 * Alerts that were saved after the list date but without copying it. Older code
 * saves them so. They send nothing. Works before migration 1061 too.
 */
export async function silentAlerts(sql) {
  const [{ silent }] = await sql`
    SELECT count(*)::int AS silent FROM member_game_lists l
    WHERE list = 'wishlist' AND alert_set_at > added_at
      AND (to_jsonb(l) ->> 'alert_added_at')::timestamptz IS DISTINCT FROM added_at`;
  return silent;
}

/** Makes silent alerts active that were saved after `since`; returns how many. See `savesProvenSince`. */
export async function reviveAlerts(sql, since) {
  const revived = await sql`
    UPDATE member_game_lists SET alert_added_at = added_at
    WHERE list = 'wishlist' AND alert_set_at > added_at AND alert_set_at > ${since.toISOString()}
      AND alert_added_at IS DISTINCT FROM added_at`;
  return revived.count;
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
 * Records, under the lock, the versions a command is about to switch to and what
 * was read about them. Every other command counts them as serving until there is
 * proof of what became of the request: Cloudflare rejected it, or lists the
 * deployment. A claim never expires, because an accepted request can be carried
 * out at any later time. `release` ties the steps of one release to its way back,
 * which is the claim with the same id (ci/web-release.mjs). A way back that repairs
 * something else has no steps. `replaced` is for `savesProvenSince`.
 */
export async function claimSwitch(tx, worker, versions, release = null, claim = randomUUID()) {
  await tx`CREATE TABLE IF NOT EXISTS drizzle.worker_switches (
    claim uuid NOT NULL, worker text NOT NULL, version uuid NOT NULL,
    claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    commit text, alerts boolean NOT NULL, cancel boolean NOT NULL,
    release uuid, answer text, deployment text, replaced text)`;
  for (const { id, commit, alerts, cancel } of versions)
    await tx`INSERT INTO drizzle.worker_switches (claim, worker, version, commit, alerts, cancel, release)
      VALUES (${claim}, ${worker}, ${id}, ${commit}, ${alerts}, ${cancel}, ${release})`;
  return claim;
}

/** Forgets a switch that Cloudflare rejected, or that was never sent and never will be. */
export async function dropSwitch(sql, claim) {
  await sql`DELETE FROM drizzle.worker_switches WHERE claim = ${claim}`;
}

/** Keeps what Cloudflare said: the id of the new deployment, or the error that leaves the switch open. */
export async function recordAnswer(sql, claim, answer) {
  await sql`UPDATE drizzle.worker_switches SET answer = ${answer} WHERE claim = ${claim}`;
}

/** Ends claims by the deployments that prove them. The rows stay, for `recordedVersion`. */
export async function recordLanded(sql, landed) {
  for (const [claim, deployment] of landed)
    await sql`UPDATE drizzle.worker_switches SET deployment = ${deployment} WHERE claim = ${claim}`;
}

/** Keeps which deployment a switch replaced. Only if nothing came in between. */
export async function recordReplaced(sql, claim, replaced) {
  await sql`UPDATE drizzle.worker_switches SET replaced = ${replaced} WHERE claim = ${claim}`;
}

/** The deployment that each switch replaced, by the id of the deployment it became. */
async function replacedDeployments(sql) {
  if (!(await anySwitches(sql))) return new Map();
  const switches = await sql`SELECT DISTINCT deployment, replaced
    FROM drizzle.worker_switches WHERE replaced IS NOT NULL`;
  return new Map(switches.map(({ deployment, replaced }) => [deployment, replaced]));
}

/**
 * The deployment that a switch became, by the list or by Cloudflare's answer. Undefined
 * while nobody knows: the gate then wrote no answer, `nothing` or `HTTP <status>`.
 */
export const landedAs = ({ deployment, answer }) =>
  deployment ?? (/^(?:HTTP |nothing$)/.test(answer ?? "nothing") ? undefined : answer);

export async function anySwitches(sql) {
  const [{ exists }] =
    await sql`SELECT to_regclass('drizzle.worker_switches') IS NOT NULL AS exists`;
  return exists;
}

export async function openSwitches(sql) {
  if (!(await anySwitches(sql))) return [];
  return sql`SELECT claim, release, worker, version, commit, alerts, cancel, claimed_at, answer
    FROM drizzle.worker_switches WHERE deployment IS NULL ORDER BY claimed_at`;
}

async function recordedVersion(sql, worker, id) {
  if (!(await anySwitches(sql))) return undefined;
  const [facts] = await sql`SELECT version AS id, commit, alerts, cancel
    FROM drizzle.worker_switches WHERE worker = ${worker} AND version = ${id} LIMIT 1`;
  return facts;
}

/**
 * Refuses a version that may not take over. With `fallbackId`, also refuses
 * when the version a failed release returns to could not take over from `id`.
 * Returns what it read about both. The answer holds for a switch only while the
 * caller holds the lock.
 */
export async function judge(environment, worker, id, fallbackId, sql) {
  const cloudflare = reader(environment, sql);
  // Claims first: one that ended by now has landed, so the deployments show it.
  const claims = await openSwitches(sql);
  const [target, fallback, serving] = await Promise.all([
    cloudflare.view(worker, id),
    fallbackId ? cloudflare.view(worker, fallbackId) : null,
    cloudflare.serving(),
  ]);
  const { deployments, ...now } = serving;
  // Wrangler lists only the last 10, so a claim that landed ends when it is seen.
  const landed = landedClaims(claims, deployments);
  await recordLanded(sql, landed);
  // From the record alone: whether Cloudflare can still show the version decides nothing.
  now.pending = claims
    .filter(({ claim }) => !landed.has(claim))
    .map(({ claim, release, worker, version, commit, alerts, cancel }) => ({
      ...cloudflare.recorded({ id: version, commit, alerts, cancel }),
      worker,
      until: null,
      pending: true,
      back: claim === release,
    }));
  const stored = await storedState(sql);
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
        `Move to the new version by itself first: scripts/rollback.sh ${environment} ${worker} ${id}`,
      );
    }
    if (now.pending.length)
      hints.push(
        `To look for proof of unanswered switches: node ci/alert-writers.mjs resolve ${environment}`,
      );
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
  if (!fallback) return [target];
  const others = now[worker].filter((version) => version.id !== target.id);
  const after = { ...now, [worker]: [...others, { ...target, until: null }] };
  await refuse(
    fallback,
    refusals({ worker, target: fallback, ...after, ...stored }),
    "Refusing the release. If it fails, web cannot go back to",
  );
  return [target, fallback];
}

/** Answers early, before a command starts. Only ci/traffic-gate.mjs decides on the switch itself. */
export function check(environment, worker, id, fallbackId) {
  return withDatabase(databaseConfig(environment), (sql) =>
    judge(environment, worker, id, fallbackId, sql),
  );
}

/** Up to 100 deployments of a Worker. Cloudflare promises only that the first one serves now. */
async function listDeployments(name, query = {}) {
  const { CLOUDFLARE_API_BASE_URL, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env;
  const base = CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4";
  const list = await fetch(
    `${base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${name}/deployments?${new URLSearchParams(query)}`,
    {
      headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    },
  )
    .then(async (response) => response.ok && (await readResponseJson(response)).result.deployments)
    .catch(() => null);
  if (!Array.isArray(list)) throw new Refusal(`Could not read the deployments of ${name}.`);
  return list;
}

/** The newest deployments of web. The first one serves now. */
export async function webDeployments(environment) {
  const list = await listDeployments(WORKERS[environment].web, { per_page: "100" });
  if (list.length === 0) throw new Refusal("Cloudflare returned no deployments.");
  return list;
}

/**
 * The deployments of a Worker, newest first: the one that serves by itself, then the
 * older ones in parts. Each read asks for what is not newer than the last known one and
 * has to start there. That shows that nothing is missing in between, also when the list
 * changes meanwhile. A list that repeats, skips or mixes deployments is refused. No
 * part ends within a moment, because deployments of one moment can be in any order.
 *
 * It ends when Cloudflare lists nothing older, or after `HISTORY_READS`. Neither proves
 * that there is nothing older, so a caller has to know what it still needs.
 */
export async function* deploymentHistory(name) {
  let list = await listDeployments(name, { per_page: "100" });
  let last = list[0];
  if (!last) return;
  yield [last];
  const seen = new Set([last.id]);
  let held = [];
  for (let reads = 1; ; reads++) {
    const at = list.findIndex(({ id }) => id === last.id);
    const older = list.slice(at + 1);
    const skipped = at < 0 || list.slice(0, at).some(({ id }) => !seen.has(id));
    const known = seen.size;
    for (const { id } of older) seen.add(id);
    const times = [last, ...older].map(({ created_on }) => Date.parse(created_on));
    const sorted = times.every((time, i) => time <= (times[i - 1] ?? time));
    if (skipped || seen.size !== known + older.length || !sorted)
      throw new Refusal(
        `Cloudflare's list of the deployments of ${name} contradicts itself, so it decides nothing. Run this again.`,
      );
    // The next read can show more of the last moment, so that waits for it.
    const part = [...held, ...older];
    const moment = older.at(-1)?.created_on;
    held = part.filter(({ created_on }) => created_on === moment);
    if (part.length > held.length) yield part.slice(0, part.length - held.length);
    if (!older.length || reads === HISTORY_READS) return;
    last = older.at(-1);
    // A second more: Cloudflare may cut the time short or leave that moment out.
    const until = new Date(Date.parse(last.created_on) + 1000).toISOString();
    list = await listDeployments(name, { per_page: "100", until });
  }
}

/** Ends the unanswered switches that these deployments prove. */
export async function endProvenBy(sql, deployments, log = console.log) {
  const landed = landedClaims(await openSwitches(sql), deployments);
  await recordLanded(sql, landed);
  for (const [claim, deployment] of landed)
    log(`Claim ${claim} landed as deployment ${deployment}.`);
}

/**
 * Looks for proof of every unanswered switch, and returns those that stay open. It
 * never ends one because nothing was found: a request can still be carried out, and a
 * deployment can be deleted or listed without its message. A list that cannot be read
 * to its end is no failure here, because a deployment proves its switch by itself.
 */
export async function endProven(environment, sql, log = console.log) {
  const claims = await openSwitches(sql);
  // The database and Cloudflare each have their own clock.
  const since = claims[0]?.claimed_at.getTime() - 60 * 60_000;
  for (const worker of new Set(claims.map((claim) => claim.worker)))
    try {
      for await (const part of deploymentHistory(WORKERS[environment][worker])) {
        await endProvenBy(sql, { [worker]: part }, log);
        if (Date.parse(part.at(-1).created_on) < since) break;
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      log(`The search for unanswered switches of ${worker} ended early. ${error.message}`);
    }
  return openSwitches(sql);
}

/** `endProven` for an operator: names every switch that stays open, and fails if there is one. */
export async function resolveSwitches(environment, log = console.log) {
  await withDatabase(databaseConfig(environment), async (sql) => {
    const open = await endProven(environment, sql, log);
    if (open.length === 0) return log("No switch is unanswered.");
    throw new Refusal(
      [
        "No deployment proves these switches, so each may still happen at any time:",
        ...open.map(
          ({ claim, release, worker, version, commit, claimed_at, answer }) =>
            `- ${worker} to ${named({ id: version, commit, back: claim === release })}, claim ${claim} of ${claimed_at.toISOString()}, Cloudflare's answer: ${answer ?? "none recorded"}`,
        ),
        'docs/jobs-handoff.md says what is still possible and what proof is needed ("When nothing proves a switch").',
      ].join("\n"),
    );
  });
}

/**
 * After a change: confirms what serves, clears what older code left, and does
 * both again once every replaced older version must have finished. Then it makes
 * the alerts active that older code saved and members surely still want, and
 * says how many stay silent.
 */
export async function settle(environment, worker, id, log = console.log) {
  await withDatabase(databaseConfig(environment), async (sql) => {
    const cloudflare = reader(environment, sql);
    const now = await cloudflare.serving();
    if (worker) {
      const live = now[worker].filter((version) => version.until === null);
      if (live.length !== 1 || live[0].id !== id)
        throw new Refusal(`${worker} does not serve only ${id}: ${live.map(named).join(", ")}`);
    }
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
    if (older.length) {
      const drained = Math.max(...older.map((version) => version.until)) + DRAIN_MS;
      log(
        `Older versions may still finish work until ${new Date(drained).toISOString()}. Waiting.`,
      );
      await sleep(Math.max(0, drained - Date.now()));
      const giveUp = Date.now() + IDLE_WAIT_MS;
      while (await openTransactions(sql)) {
        if (Date.now() > giveUp)
          throw new Refusal("Transactions on the game lists are still open. Run this again.");
        await sleep(1000);
      }
      await clean("after older versions finished");
    }
    if (!(await silentAlerts(sql))) return;
    const { deployments } = await cloudflare.serving();
    const since = await savesProvenSince(
      deployments.web,
      await replacedDeployments(sql),
      cloudflare.endsAlerts,
    );
    log(`Alerts saved by older code, active again: ${since ? await reviveAlerts(sql, since) : 0}`);
    const silent = await silentAlerts(sql);
    if (silent)
      log(
        `${silent} stored alerts stay silent: nothing proves that only code with price alerts served since they were saved, so they may have ended. A member who still wants one has to save it again.`,
      );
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
        "Usage: alert-writers.mjs check <production|staging> <web|jobs> <version-id> [--fallback <version-id>]\n       alert-writers.mjs settle <production|staging> [<web|jobs> <version-id>]\n       alert-writers.mjs resolve <production|staging>",
      );
    if (command === "check" && id && (!flag || (flag === "--fallback" && fallback)))
      await check(environment, worker, id, fallback);
    else if (command === "settle" && !flag && !worker === !id)
      await settle(environment, worker, id);
    else if (command === "resolve" && !worker) await resolveSwitches(environment);
    else throw new Refusal("Unknown alert-writers.mjs arguments.");
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
