// Stops a deploy from putting the seven-day expiry live over an older Jobs
// version before every earlier 00:00 UTC pass is accounted for. Once a version
// with the expiry serves, nothing here can pause its next pass, so this runs
// before it serves (docs/operations/03_release.md).
//
//   node ci/jobs-handover.mjs start   before the deploy changes anything
//   node ci/jobs-handover.mjs jobs    again right before Jobs is deployed
//   node ci/jobs-handover.mjs saves <date of a pass> [version that may serve again ...]
//                                     for an operator, read-only
//
// Nothing is needed if every Jobs version that served since the last pass carries
// deploy.sh's MESSAGE and has cleanup off. Otherwise JOBS_HANDOVER_CLEARED is "<date of
// the last 00:00 UTC> <addresses that may be deleted> <last merge time, UTC> <date of the
// first pass that is not accounted for>", for example "2026-12-15 0 22:00 2026-12-13".
//
// A pass can start late and cleanup deletes for good. So every version that served from
// just before that first pass until now must have cleanup exactly "false".

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { read, Refusal, retentionBinding } from "./check-retention-off.mjs";
import { newestFirst } from "./rollback-target.mjs";

const WORKER = "two-web-jobs-production";
const MESSAGE = "seven-day-expiry";
const PASS_ENDED = "00:20:00.000";
// Jobs has five minutes to deploy. Ten more keep it clear of the pass at 00:00.
const LAST_JOBS_DEPLOY = "23:45";
const CLEAR_OF_PASS_MS = 10 * 60 * 1000;

const countOverdue = () =>
  execFileSync("node", ["ci/overdue-addresses.mjs"], { encoding: "utf8", timeout: 60_000 });

/** Every Jobs version that served from just before that 00:00 UTC pass until now, newest first. */
async function servedSince(access, pass) {
  const list = async () =>
    newestFirst((await read(`${WORKER}/deployments?per_page=100`, access)).deployments);
  const served = await list();
  const atPass = served.findIndex(({ time }) => Date.parse(time) <= pass - CLEAR_OF_PASS_MS);
  if (atPass === -1) throw new Refusal("the Jobs history does not reach back far enough");
  const shares = served.slice(0, atPass + 1).flatMap(({ deployment, time }) => {
    const total = deployment.versions.reduce((sum, { percentage }) => sum + percentage, 0);
    if (total !== 100) throw new Refusal("the Jobs history is incomplete");
    return deployment.versions.map(({ version_id: id, percentage }) => ({ id, percentage, time }));
  });
  const versions = new Map();
  for (const { id } of shares) {
    if (versions.has(id)) continue;
    const version = await read(`${WORKER}/versions/${id}`, access);
    if (version.id !== id) throw new Refusal(`Jobs version ${id} cannot be read`);
    versions.set(id, version);
  }
  if (JSON.stringify(await list()) !== JSON.stringify(served))
    throw new Refusal("Jobs changed during the check");
  return shares.map((share) => ({ ...share, version: versions.get(share.id) }));
}

const lastPass = (now) => Date.parse(new Date(now).toISOString().slice(0, 10));

function cleanupIsOff(version) {
  try {
    retentionBinding(version);
    return true;
  } catch {
    return false;
  }
}

async function expiryServed(access, now) {
  const served = await servedSince(access, lastPass(now));
  return served.every(
    ({ version }) => version.annotations?.["workers/message"] === MESSAGE && cleanupIsOff(version),
  );
}

async function assertCleanupOff(access, date, now) {
  const pass = Date.parse(date);
  if (!(pass <= lastPass(now)) || new Date(pass).toISOString().slice(0, 10) !== date)
    throw new Refusal("the first pass that is not accounted for needs a UTC date, up to today");
  const served = await servedSince(access, pass);
  const on = served.find(({ version }) => !cleanupIsOff(version));
  if (on)
    throw new Refusal(
      `saves may be deleted, Jobs version ${on.id} does not show cleanup as exactly "false"`,
    );
  return served;
}

async function assertCleared({ access, phase, cleared, now, count }) {
  const [, midnight, allowed, lastMerge, firstPass] =
    /^(\d{4}-\d{2}-\d{2}) (\d{1,6}) ((?:[01]\d|2[0-3]):[0-5]\d) (\S+)$/.exec(cleared ?? "") ?? [];
  if (!midnight) throw new Refusal("JOBS_HANDOVER_CLEARED is not set or malformed");
  const [today, time] = new Date(now).toISOString().slice(0, -1).split("T");
  if (midnight !== today)
    throw new Refusal(`the pass at ${today} 00:00 UTC is not accounted for, only ${midnight}`);
  if (time <= PASS_ENDED) throw new Refusal("it is not after 00:20 UTC yet");
  const limit = phase === "start" && lastMerge < LAST_JOBS_DEPLOY ? lastMerge : LAST_JOBS_DEPLOY;
  if (time >= `${limit}:00.000`) throw new Refusal(`it is ${limit} UTC or later`);
  await assertCleanupOff(access, firstPass, now);
  let overdue;
  try {
    overdue = /^\d+$/.exec(String(count()).trim())?.[0];
  } catch {}
  if (overdue === undefined) throw new Refusal("the overdue addresses cannot be counted");
  if (Number(overdue) > Number(allowed)) {
    throw new Refusal(
      `${overdue} addresses were overdue at 00:00 UTC and ${allowed} may be deleted`,
    );
  }
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  count = countOverdue,
  log = console.log,
} = {}) {
  const access = {
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    token: env.CLOUDFLARE_API_TOKEN,
    fetchImpl,
  };
  try {
    const [phase, date, ...fallbacks] = argv;
    if (phase === "saves") {
      const served = await assertCleanupOff(access, date, now());
      for (const { time, percentage, id, version } of served)
        log(
          `${time} ${percentage}% ${id} ${version.annotations?.["workers/tag"] ?? "no tag"} cleanup off`,
        );
      for (const id of fallbacks) {
        const version = await read(`${WORKER}/versions/${id}`, access);
        if (version.id !== id || !cleanupIsOff(version))
          throw new Refusal(`Jobs version ${id} does not show cleanup as exactly "false"`);
        log(`may serve again: ${id} cleanup off`);
      }
      log(`Cleanup was off from 23:50 UTC before ${date} until ${new Date(now()).toISOString()}.`);
      return 0;
    }
    if (phase !== "start" && phase !== "jobs") throw new Refusal("unknown command");
    if (!(await expiryServed(access, now())))
      await assertCleared({
        access,
        phase,
        cleared: env.JOBS_HANDOVER_CLEARED,
        now: now(),
        count,
      });
    log("Jobs handover: every earlier 00:00 UTC pass is accounted for.");
    return 0;
  } catch (error) {
    const reason =
      error instanceof Refusal ? error.message : "cannot tell which Jobs version served";
    log(
      `::error::Jobs handover: ${reason}. Jobs was not changed. ` +
        'See "Account for every earlier daily pass" in docs/operations/03_release.md.',
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
