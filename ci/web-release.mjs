import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Refusal,
  WORKERS,
  anySwitches,
  claimSwitch,
  databaseConfig,
  deploymentHistory,
  dropSwitch,
  endProven,
  endProvenBy,
  explain,
  judge,
  landedAs,
  lockSwitches,
  sameIds,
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
// takes web back, from another process or machine. It runs after a failed deploy
// and on a schedule, because a switch without an answer can land at any time.
// docs/jobs-handoff.md, "When a release fails".

const PAUSE_MS = 10_000;
/** How often `back` tries before it leaves the rest to `recover`. */
const BACK_TRIES = 6;
/** The deploy job may take 15 minutes. A release that made no step for that long has ended. */
const RELEASE_MINUTES = 15;
/** How far the clocks of Cloudflare and the database may be apart. */
const CLOCKS_MS = 60_000;

/**
 * What a release knows about itself, in a file, because each step is a process
 * of its own. `id` names the release and is the claim of its way back, `from`
 * the new version, `to` the one before. `way` says what became of that claim:
 * "open" (recorded, never sent), "sent", "withdrawn" (never sent, never will be) or
 * "given up". Without the file no step was sent, or the release has finished.
 */
const readRelease = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const writeRelease = (file, release) => writeFileSync(file, JSON.stringify(release));

const messageOf = (deployment) => deployment.annotations?.["workers/message"];
const serves = (deployment, ...ids) => servedBy(deployment.versions).join() === ids.join();
/** The release whose step this deployment is, by its message, or undefined. */
const releaseOf = (deployment) => /^\S+ release (\S+)/.exec(messageOf(deployment) ?? "")?.[1];

/** Whether web still serves what this release put there. Cloudflare may list no message, or an empty one. */
function isStep({ id, from }, deployment) {
  const known = !messageOf(deployment) || releaseOf(deployment) === id;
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

/**
 * The way back with a claim of its own, for when the one of the first step cannot be
 * used. `replaces` asks again, under the lock, for the deployment that it replaces.
 */
const byDatabase = (environment, replaces) => ({
  admit: (worker, body) =>
    admit(environment, worker, body, undefined, async (tx, _, versions) => {
      const current = await replaces(tx);
      if (worker !== "web" || !current) throw new Refusal(MOVED);
      const id = randomUUID();
      return { claim: await claimSwitch(tx, worker, versions, id, id), after: current.id };
    }),
  rejected: (claim) => reject(environment, claim),
});

function goTo(environment, version, move) {
  // It can come from Cloudflare's list, and wrangler would read "--name=..." as an option.
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(version))
    throw new Refusal(`"${version}" is not a version id.`);
  return runGated(environment, move, [
    ...["timeout", "120", "npx", "--no-install", "wrangler", "rollback", version],
    ...["--name", WORKERS[environment].web, "--yes"],
  ]);
}

/** Gives up the way back. The missing record is what tells a finished release from a failed one. */
async function finish(environment, file) {
  const release = readRelease(file);
  // First: if the answer gets lost, nobody knows whether the claim is still recorded.
  writeRelease(file, { ...release, way: "given up" });
  // Only a way back from before the last step. When the connection breaks, this can still
  // arrive after `reopen`, and what that recorded has to stay.
  await withDatabase(
    databaseConfig(environment),
    (sql) => sql`DELETE FROM drizzle.worker_switches back
      WHERE claim = ${release.id} AND EXISTS (SELECT 1 FROM drizzle.worker_switches step
        WHERE step.release = back.claim AND step.claimed_at > back.claimed_at)`,
  );
  rmSync(file);
}

/**
 * Records the way back again when `finish` failed, whether or not it is still recorded.
 * Without the record the release would count as finished. Another command may have decided
 * something meanwhile, so this checks again that the version before may return.
 */
const reopen = (environment, { id, to }) =>
  withDatabase(databaseConfig(environment), (sql) =>
    sql.begin(async (tx) => {
      await lockSwitches(tx);
      const versions = await judge(environment, "web", to, undefined, tx);
      await dropSwitch(tx, id);
      await claimSwitch(tx, "web", versions, id, id);
    }),
  );

/**
 * Closes a way back that will not be needed, unless a step without an answer may
 * still land. The record stays, because it says that the release never finished.
 */
const withdraw = (environment, file, release) =>
  withDatabase(databaseConfig(environment), async (sql) => {
    const [step] = await sql`SELECT 1 FROM drizzle.worker_switches
      WHERE release = ${release.id} AND claim <> ${release.id} AND deployment IS NULL LIMIT 1`;
    if (step) return;
    // First: once it is recorded as never sent, nobody expects it to land.
    writeRelease(file, { ...release, way: "withdrawn" });
    await sql`UPDATE drizzle.worker_switches SET deployment = 'never sent' WHERE claim = ${release.id}`;
    console.log("The release does not need its way back any more. It is closed.");
  });

/** Takes a failed release back. Safe to run again. */
async function back(environment, file) {
  for (let tries = 1; ; tries++) {
    const release = readRelease(file);
    if (!release) return console.log("Nothing to take back.");
    let problem;
    try {
      if (release.way === "given up") {
        await reopen(environment, release);
        writeRelease(file, { ...release, way: "open" });
        continue;
      }
      // The write may have failed the last time.
      if (release.way === "withdrawn") return await withdraw(environment, file, release);
      const [current] = await webDeployments(environment);
      const mine = isStep(release, current);
      const open = release.way === "open";
      if (!mine && !serves(current, release.to)) {
        console.log(MOVED);
        return open ? await withdraw(environment, file, release) : undefined;
      }
      // An open way back is used even if web already serves the old version: a step may not be listed yet.
      if (!mine && !open) return console.log(`web serves ${release.to}.`);
      const move = open
        ? byClaim(environment, file, release)
        : byDatabase(environment, async () => {
            const [current] = await webDeployments(environment);
            return isStep(release, current) && current;
          });
      if ((await goTo(environment, release.to, move)) === 0) continue;
      problem = "The way back did not go through.";
    } catch (error) {
      problem = explain(error);
    }
    if (tries >= BACK_TRIES) throw new Refusal(problem);
    console.error(`${problem} Again in ${PAUSE_MS / 1000}s...`);
    await sleep(PAUSE_MS);
  }
}

const unclear = (why) =>
  new Refusal(
    `Nobody can tell which version web should serve. ${why} Web stays as it is. Move it to the right version with scripts/rollback.sh.`,
  );

/**
 * The deployment that web should serve: what it would serve if every switch had
 * landed in the order in which it was decided, and if no release that did not
 * finish had been made. Cloudflare lists switches in the order in which they
 * landed, newest first, and one without an answer can land over a newer decision.
 * Of those with the same time only the first of the whole list is known to be the
 * latest, the one that is `serving`.
 *
 * Each deployment has the `claim` that explains it, and `claims` holds the open
 * ones too. A claim with `back` decided nothing: it is a way back, or a step of a
 * release that did not finish.
 *
 * Undefined if the list is too short to tell. That it ends proves nothing. `decided`
 * says when this was decided at the earliest, so that a caller can look for a later
 * decision that Cloudflare does not list.
 */
function rightful([deployment, ...older], claims, serving = true) {
  if (!deployment) return undefined;
  const { claim, id, created_on } = deployment;
  if (claim?.back) return rightful(older, claims, false);
  const ids = servedBy(deployment.versions);
  const about = `Deployment ${id} brought in ${ids.join(" and ")}.`;
  const late = claim && claim.answer !== id;
  // Only the first of the list is promised to be the latest one.
  const tied = serving ? [] : older.filter((other) => other.created_on === created_on);
  const newer = ({ claim: other }) => other?.claimed_at > claim?.claimed_at && !other.back;
  if ((late ? older : tied).some(newer)) return rightful(older, claims, false);
  if (late) {
    const since = claim.claimed_at.getTime() - CLOCKS_MS;
    const later = older.filter((other) => Date.parse(other.created_on) > since);
    // A newer decision can stand anywhere after this one, so the list has to reach back that far.
    if (later.length === older.length) return undefined;
    if (later.some((other) => !other.claim))
      throw unclear(`${about} It landed late, over a move that was made without these scripts.`);
  }
  if (ids.length > 1) throw unclear(`${about} No release is known that did this.`);
  if (tied.some((other) => !(claim && other.claim) && !other.claim?.back && !serves(other, ...ids)))
    throw unclear(
      `${about} Another move was made at the same moment, and one of them without these scripts.`,
    );
  let decided = claim?.claimed_at ?? new Date(Date.parse(deployment.created_on) - CLOCKS_MS);
  // Cloudflare may leave the message out or list it empty.
  if (!claim && !messageOf(deployment))
    for (const open of claims) {
      const made = open.claimed_at.getTime() - CLOCKS_MS < Date.parse(deployment.created_on);
      if (open.deployment || !made || !sameIds(open.versions, ids)) continue;
      const other = rightful([{ ...deployment, claim: open }, ...older], claims, serving);
      if (!other) return undefined;
      if (!serves(other, ...ids))
        throw unclear(
          `${about} It has no message, so it may be a new move or an old one that landed late.`,
        );
      if (other.decided < decided) decided = other.decided;
    }
  return { ...deployment, decided };
}

/**
 * What web serves and what it should serve. `running`: a release that may still go
 * on, so nothing is decided. One of `commit` is over. `late`: a step of `commit`
 * got no answer less than 15 minutes ago and may still land.
 */
async function survey(environment, sql, commit) {
  if (!(await anySwitches(sql))) return {};
  // First: a step that lands during this look still counts as late, and is seen by the next one.
  const since = new Date(Date.now() - RELEASE_MINUTES * 60_000);
  const steps = await sql`
    SELECT step.release, step.commit, step.deployment IS NULL AS open
    FROM drizzle.worker_switches step
    JOIN drizzle.worker_switches back ON back.claim = step.release
    WHERE step.version <> back.version AND step.claimed_at > ${since.toISOString()}`;
  const late = steps.some((step) => step.open && step.commit === commit);
  const running = steps.find((step) => step.commit !== commit)?.release;
  if (running) return { running, late };
  const deployments = [];
  let missing;
  for await (const part of deploymentHistory(WORKERS[environment].web)) {
    // Once. It may end early, so what this look decides on is proven from its own reads.
    if (!deployments.length) await endProven(environment, sql);
    await endProvenBy(sql, { web: part });
    deployments.push(...part);
    const ids = deployments.map(({ id }) => id);
    const reached = Date.parse(part.at(-1).created_on);
    const claims = await sql`
      SELECT made.claim, made.release, made.answer, made.deployment, back.version AS back,
        min(made.claimed_at) AS claimed_at, array_agg(made.version::text) AS versions
      FROM drizzle.worker_switches made
      LEFT JOIN drizzle.worker_switches back ON back.claim = made.release
      WHERE made.worker = 'web' AND (made.deployment IS NULL OR made.deployment IN ${sql(ids)}
        OR made.claimed_at > ${new Date(reached - CLOCKS_MS).toISOString()})
      GROUP BY made.claim, made.release, made.answer, made.deployment, back.version`;
    const explained = deployments.map((deployment) => ({
      ...deployment,
      claim: claims.find((claim) => claim.deployment === deployment.id),
    }));
    const [current] = explained;
    const right = rightful(explained, claims);
    if (!right) continue;
    missing = claims.find(
      (claim) =>
        !claim.back &&
        claim.claimed_at > right.decided &&
        landedAs(claim) &&
        !ids.includes(landedAs(claim)),
    );
    if (!missing) {
      const [wanted] = servedBy(right.versions);
      const open = claims.filter((claim) => !claim.deployment).length;
      return { late, current, wanted, open, moved: !serves(current, wanted) };
    }
    // The next read may show it: two commands at the same moment can land in the other order.
    if (missing.claimed_at.getTime() - CLOCKS_MS > reached) break;
  }
  throw unclear(
    missing
      ? `Cloudflare does not list deployment ${landedAs(missing)}, a later decision.`
      : `Cloudflare's list does not reach back far enough: ${deployments.length} deployments were read.`,
  );
}

/**
 * Takes web back if it serves a release that never finished, because its process
 * died or could not reach the database, or a switch that landed over a newer one.
 * `commit` is the one being released: a release of it from before is over, because
 * the deploy workflow runs one at a time. With `wait`, goes on until it is done and
 * no step of `commit` can be expected. One that lands even later is for a new run.
 */
async function recover(environment, commit, wait) {
  const config = databaseConfig(environment); // Missing settings do not come back by waiting.
  let said;
  const again = async (problem) => {
    if (problem !== said) console.error(`${problem} Looking again every ${PAUSE_MS / 1000}s.`);
    said = problem;
    await sleep(PAUSE_MS);
  };
  const look = (sql) => survey(environment, sql, commit);
  while (true) {
    try {
      const { running, late, current, wanted, open, moved } = await withDatabase(config, look);
      if (moved) {
        const { claim, release } = current.claim;
        console.log(
          `${(release ?? claim) === claim ? `Switch ${claim} landed over a newer one.` : `Release ${release} did not finish.`} Taking web back to ${wanted}.`,
        );
        const move = byDatabase(environment, async (tx) => {
          const now = await look(tx);
          return now.moved && now.wanted === wanted && now.current;
        });
        // It also fails when another run of this did the same first. Then all is well.
        if (
          (await goTo(environment, wanted, move)) !== 0 &&
          (await withDatabase(config, look)).moved
        )
          throw new Refusal("The way back did not go through.");
      } else if (wait && late) await again("A step without an answer may still land.");
      else if (running)
        return console.log(`Release ${running} may still be running. It stays as it is.`);
      else
        return console.log(
          `Nothing to take back.${open ? ` Switches of web without an answer: ${open}. They may still land, so look again later.` : ""}`,
        );
    } catch (error) {
      if (!wait) throw error;
      await again(explain(error));
    }
  }
}

if (import.meta.main) {
  const [command, environment, subject, option, separator, ...rest] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(WORKERS, environment ?? "") || !(subject || command === "recover"))
      throw new Refusal(
        "Usage: web-release.mjs step <production|staging> <release-file> <version-before> -- <wrangler command>\n       web-release.mjs <finish|back> <production|staging> <release-file>\n       web-release.mjs recover <production|staging> [<commit> [--wait]]",
      );
    if (command === "step" && option && separator === "--" && rest.length)
      process.exitCode = await runGated(environment, step(environment, subject, option), rest);
    else if (command === "finish" && !option) await finish(environment, subject);
    else if (command === "back" && !option) await back(environment, subject);
    else if (command === "recover" && !subject) await recover(environment);
    else if (command === "recover" && taggedCommit(subject) && (!option || option === "--wait"))
      await recover(environment, subject, option === "--wait");
    else throw new Refusal("Unknown web-release.mjs arguments.");
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
