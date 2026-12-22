import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Refusal,
  WORKERS,
  anySwitches,
  claimSwitch,
  databaseConfig,
  dropSwitch,
  endProven,
  explain,
  servedBy,
  taggedCommit,
  webDeployments,
  withDatabase,
} from "./alert-writers.mjs";
import { admit, reject, requestedSwitch, runGated } from "./traffic-gate.mjs";

// Moves web in steps, and back to the version before when the release fails.
//
// A failed release often fails because the database is away, and then nobody can
// decide or record anything. So the first step also claims the way back, in the
// same transaction. From then on every other command counts the old version as
// one that may return at any time, and allows nothing that this would break. The
// release may use that claim once, without the database. Everything after that
// needs the database again: `recover` then finds the release in the claims and
// takes web back, from another process or machine. docs/jobs-handoff.md, "When a
// release fails".

const PAUSE_MS = 10_000;
/** How often `back` tries before it leaves the rest to `recover`. */
const BACK_TRIES = 6;
/** The deploy job may take 15 minutes. A release that made no step for that long has ended. */
const RELEASE_MINUTES = 15;

/**
 * What a release knows about itself, in a file, because each step is a process
 * of its own. `id` names the release and is the claim of its way back, `from`
 * the new version, `to` the one before. `way` says what became of that claim:
 * "open" (recorded, never sent), "sent" or "given up". Without the file no step
 * was sent, or the release has finished.
 */
const readRelease = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const writeRelease = (file, release) => writeFileSync(file, JSON.stringify(release));

const messageOf = (deployment) => deployment.annotations?.["workers/message"];
const serves = (deployment, ...ids) => servedBy(deployment.versions).join() === ids.join();
/** The release whose step this deployment is, by its message, or undefined. */
const releaseOf = (deployment) => /^\S+ release (\S+)/.exec(messageOf(deployment) ?? "")?.[1];

/** Whether web still serves what this release put there. Cloudflare may leave out the message. */
function isStep({ id, from }, deployment) {
  const known = messageOf(deployment) === undefined || releaseOf(deployment) === id;
  return known && servedBy(deployment.versions).includes(from);
}

const MOVED = "Another command has moved web since. It stays as it is.";

/** One step: only from the version before, or from the step before of the same release. */
const step = (environment, file, fallback) => ({
  async admit(worker, body) {
    if (worker !== "web") throw new Refusal("A release moves web only.");
    const known = readRelease(file);
    const { target } = requestedSwitch(body, fallback);
    const release = known ?? { id: randomUUID(), from: target, to: fallback };
    const current = await admit(environment, worker, body, fallback, async (tx, _, to, read) => {
      const [current] = await webDeployments(environment);
      if (known ? !isStep(release, current) : !serves(current, fallback)) throw new Refusal(MOVED);
      const claim = await claimSwitch(tx, worker, to, release.id);
      if (!known) {
        const before = read.filter((version) => version.id === fallback);
        await claimSwitch(tx, worker, before, release.id, release.id);
      }
      return { claim, after: current.id };
    });
    writeRelease(file, { ...release, way: "open" });
    return { ...current, label: `${current.claim} release ${release.id}` };
  },
  rejected: (claim) => reject(environment, claim),
});

/** The way back with the claim of the first step. Asks Cloudflare what serves, and the database nothing. */
const byClaim = (environment, file, release) => ({
  async admit(worker, body) {
    const { ids } = requestedSwitch(body, release.to);
    if (worker !== "web" || ids.join() !== release.to) throw new Refusal("Not the way back.");
    const [current] = await webDeployments(environment);
    if (!isStep(release, current) && !serves(current, release.to)) throw new Refusal(MOVED);
    // Before it is sent: a claim that may be under way is never sent again.
    writeRelease(file, { ...release, way: "sent" });
    return { claim: release.id, after: current.id };
  },
  rejected: () => writeRelease(file, release),
});

/** The way back as a new decision, for when the claim of the first step cannot be used. */
const byDatabase = (environment, release) => ({
  admit: (worker, body) =>
    admit(environment, worker, body, undefined, async (tx, _, versions) => {
      const [current] = await webDeployments(environment);
      if (worker !== "web" || !isStep(release, current)) throw new Refusal(MOVED);
      return { claim: await claimSwitch(tx, worker, versions), after: current.id };
    }),
  rejected: (claim) => reject(environment, claim),
});

const goTo = (environment, version, move) =>
  runGated(environment, move, [
    ...["timeout", "120", "npx", "--no-install", "wrangler", "rollback", version],
    ...["--name", WORKERS[environment].web, "--yes"],
  ]);

/** Gives up the way back. Without this record nobody can tell a finished release from a dead one. */
async function finish(environment, file) {
  const release = readRelease(file);
  // First: if the answer gets lost, nobody knows whether the claim is still recorded.
  writeRelease(file, { ...release, way: "given up" });
  await forget(environment, release);
  rmSync(file);
}

const forget = (environment, release) =>
  withDatabase(databaseConfig(environment), (sql) => dropSwitch(sql, release.id));

/** Forgets a way back that will not be needed, unless a step without an answer may still land. */
const withdraw = (environment, { id }) =>
  withDatabase(
    databaseConfig(environment),
    (sql) => sql`DELETE FROM drizzle.worker_switches WHERE claim = ${id} AND NOT EXISTS (
      SELECT 1 FROM drizzle.worker_switches WHERE release = ${id} AND claim <> ${id} AND deployment IS NULL)`,
  );

/** Takes a failed release back. Safe to run again. */
async function back(environment, file) {
  for (let tries = 1; ; tries++) {
    const release = readRelease(file);
    if (!release) return console.log("Nothing to take back.");
    let problem;
    try {
      const [current] = await webDeployments(environment);
      const mine = isStep(release, current);
      const open = release.way === "open";
      if (!mine && !serves(current, release.to)) {
        console.log(MOVED);
        return open ? await withdraw(environment, release) : undefined;
      }
      // An open way back is used even if web already serves the old version: a step may not be listed yet.
      if (!mine && !open) return console.log(`web serves ${release.to}.`);
      const move = open ? byClaim(environment, file, release) : byDatabase(environment, release);
      if ((await goTo(environment, release.to, move)) === 0) {
        if (release.way === "given up") await forget(environment, release);
        continue;
      }
      problem = "The way back did not go through.";
    } catch (error) {
      problem = explain(error);
    }
    if (tries >= BACK_TRIES) throw new Refusal(problem);
    console.error(`${problem} Again in ${PAUSE_MS / 1000}s...`);
    await sleep(PAUSE_MS);
  }
}

/**
 * Where a dead release goes back to: the version that its last step replaced. That
 * is the one before the release, or a newer one if the step landed late.
 */
function replacedBy(release, earlier) {
  const replaced = earlier.find(
    (deployment) =>
      releaseOf(deployment) !== release.id && !messageOf(deployment)?.startsWith(release.id),
  );
  const ids = replaced ? servedBy(replaced.versions) : [];
  return ids.length === 1 ? ids[0] : release.to;
}

/**
 * The release that web serves, unless it finished or may still be running.
 * `late`: a step of `commit` got no answer less than 15 minutes ago, is not
 * listed, and may still land.
 */
async function unfinished(environment, commit) {
  return withDatabase(databaseConfig(environment), async (sql) => {
    if (!(await anySwitches(sql))) return {};
    // Before asking what serves: a step that lands in between is seen by one of the two.
    const open = await endProven(environment, sql);
    const [current, ...earlier] = await webDeployments(environment);
    const since = new Date(Date.now() - RELEASE_MINUTES * 60_000);
    const [release] = await sql`
      SELECT back.claim AS id, back.version AS to, step.version AS from, step.commit = ${commit}
        OR NOT EXISTS (SELECT 1 FROM drizzle.worker_switches
          WHERE release = back.claim AND claimed_at > ${since.toISOString()}) AS ended
      FROM drizzle.worker_switches step
      JOIN drizzle.worker_switches back ON back.claim = step.release
      WHERE step.version <> back.version
        AND (step.release::text = ${releaseOf(current) ?? null} OR step.answer = ${current.id})`;
    if (release && !release.ended)
      console.log(`Release ${release.id} may still be running. It stays as it is.`);
    const late = open.some(
      (step) =>
        step.release !== null &&
        step.release !== step.claim &&
        step.commit === commit &&
        step.claimed_at > since,
    );
    if (!release?.ended) return { late };
    return { release: { ...release, to: replacedBy(release, earlier) }, late };
  });
}

/**
 * Takes web back if it serves a release that never finished: its process died,
 * or could not reach the database. `commit` is the one being released: a release
 * of it from before is over, because the deploy workflow runs one at a time. With
 * `wait`, goes on until it is done and no step can come late.
 */
async function recover(environment, commit, wait) {
  databaseConfig(environment); // Missing settings do not come back by waiting.
  let said;
  const again = async (problem) => {
    if (problem !== said) console.error(`${problem} Looking again every ${PAUSE_MS / 1000}s.`);
    said = problem;
    await sleep(PAUSE_MS);
  };
  while (true) {
    try {
      const { release, late } = await unfinished(environment, commit);
      if (release) {
        console.log(`Release ${release.id} did not finish. Taking web back to ${release.to}.`);
        const code = await goTo(environment, release.to, byDatabase(environment, release));
        if (code !== 0) throw new Refusal("The way back did not go through.");
      } else if (wait && late) await again("A step without an answer may still land.");
      else return console.log("Nothing to take back.");
    } catch (error) {
      if (!wait) throw error;
      await again(explain(error));
    }
  }
}

if (import.meta.main) {
  const [command, environment, subject, option, separator, ...rest] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(WORKERS, environment ?? "") || !subject)
      throw new Refusal(
        "Usage: web-release.mjs step <production|staging> <release-file> <version-before> -- <wrangler command>\n       web-release.mjs <finish|back> <production|staging> <release-file>\n       web-release.mjs recover <production|staging> <commit> [--wait]",
      );
    if (command === "step" && option && separator === "--" && rest.length)
      process.exitCode = await runGated(environment, step(environment, subject, option), rest);
    else if (command === "finish" && !option) await finish(environment, subject);
    else if (command === "back" && !option) await back(environment, subject);
    else if (command === "recover" && taggedCommit(subject) && (!option || option === "--wait"))
      await recover(environment, subject, option === "--wait");
    else throw new Refusal("Unknown web-release.mjs arguments.");
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
