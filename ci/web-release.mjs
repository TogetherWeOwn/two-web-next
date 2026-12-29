import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
  recordAnswer,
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
// Jobs has no steps and no way back of its own. `recoverJobs` only takes it back
// when an older switch landed over a newer one.
// docs/jobs-handoff.md, "When a release fails".

const PAUSE_MS = 10_000;
/** How often `back` tries before it leaves the rest to `recover`, and how often a look at Jobs reads. */
const TRIES = 6;
/** The deploy job may take 15 minutes. A release that made no step for that long has ended. */
const RELEASE_MINUTES = 15;
/** How far the clocks of GitHub, Cloudflare and the database may be apart. */
const CLOCKS_MS = 60_000;

/**
 * What a release knows about itself, in a file, because each step is a process
 * of its own. `byHand` has the moves by hand from before it was requested. The rest comes with
 * the first step: `id` names the release and is the claim of its way back, `to` the
 * version before, and `before` the deployment that the first step replaced. `steps`
 * has what each step asked for (`traffic`) and the `deployment` that Cloudflare
 * answered. `way` says what became of the way back:
 * "open" (recorded, never sent), "sent", "withdrawn" (never sent, never will be) or
 * "given up". Only `byHand` is left once web has finished, for the Jobs deploy. Without the
 * file no release has begun.
 */
const readRelease = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const writeRelease = (file, release) => writeFileSync(file, JSON.stringify(release));

const messageOf = (deployment) => deployment.annotations?.["workers/message"];
const serves = (deployment, ...ids) => servedBy(deployment.versions).join() === ids.join();
/** The release whose step this deployment is, by its message, or undefined. */
const releaseOf = (deployment) => /^\S+ release (\S+)/.exec(messageOf(deployment) ?? "")?.[1];

/** Who gets traffic, and how much. Cloudflare may or may not list a version that gets none. */
const trafficOf = (versions) =>
  versions
    .filter(({ percentage }) => percentage > 0)
    .map(({ version_id, percentage }) => `${version_id}@${percentage}`)
    .sort()
    .join();

/**
 * Whether web still has what the last step put there. Only the deployment that
 * Cloudflare answered to that step proves it: anybody can deploy the same versions,
 * and the list may show no message.
 */
function isLastStep({ steps }, { id, versions }) {
  const { deployment, traffic } = steps.at(-1);
  return deployment === id && traffic === trafficOf(versions);
}

/**
 * Whose deployment this is, as far as a release can tell without the database: made by
 * the "release", there "before" it, or by any "other" command. "unknown" has no message
 * and may be a step that got no answer. A split that the release asked for is its own:
 * the gate refuses a split to everybody else.
 */
function ownerOf({ id, before, steps }, { id: deployment, versions, ...rest }) {
  if (steps.some((step) => step.deployment === deployment) || releaseOf(rest) === id)
    return "release";
  if (deployment === before) return "before";
  const lost = steps.some((step) => !step.deployment && step.traffic === trafficOf(versions));
  if (!lost || messageOf(rest)) return "other";
  return servedBy(versions).length > 1 ? "release" : "unknown";
}

const movedSince = (name) => `Another command has moved ${name} since. It stays as it is.`;
const MOVED = movedSince("web");

/** Every move of web or Jobs by hand so far. Only one that Cloudflare rejected is gone. */
async function movesByHand(sql, { byHand } = { byHand: [] }) {
  if (!(await anySwitches(sql))) return [];
  const moves = await sql`SELECT DISTINCT claim, worker, answer, deployment, claimed_at
    FROM drizzle.worker_switches WHERE release IS NULL`;
  return moves.filter(({ claim }) => !byHand.includes(claim));
}

const stopped = ({ claim }) =>
  new Refusal(
    `Somebody moved web or Jobs by hand after this release was requested, or less than a minute before (claim ${claim}). The release stops, also if Cloudflare did not confirm that move. To release all the same, start a new run of "Deploy production". A re-run is still the old request.`,
  );

async function refuseMoved(sql, known) {
  const [move] = await movesByHand(sql, known);
  if (move) throw stopped(move);
}

/**
 * When somebody asked for this release, by GitHub's clock. It may have waited for the release
 * before it and for a machine since, and a re-run comes even later. That makes it no newer
 * decision. Outside a workflow the request is the start itself, so every move so far is older.
 */
function requestedAt({ GITHUB_RUN_ID: run, RELEASE_REQUESTED_AT: at } = process.env) {
  if (!run) return Infinity;
  const requested = Date.parse(at);
  if (Number.isNaN(requested))
    throw new Refusal(
      "RELEASE_REQUESTED_AT does not say when this release was requested, so nobody can tell whether web or Jobs was moved by hand since. Nothing was changed.",
    );
  return requested;
}

/**
 * Notes the moves by hand from before the release was requested. A later one is the decision
 * of an operator, and the release stops there. If the clocks cannot tell, it counts as later.
 * It does not matter what became of that move: Cloudflare can make it at any time, and lists
 * it only then. Those from before may land at any time too, but this release was decided
 * after them.
 */
async function start(environment, file) {
  const requested = requestedAt();
  await withDatabase(databaseConfig(environment), async (sql) => {
    const moves = await movesByHand(sql);
    const later = moves.find(({ claimed_at }) => claimed_at.getTime() > requested - CLOCKS_MS);
    if (later) throw stopped(later);
    writeRelease(file, { byHand: moves.map(({ claim }) => claim) });
  });
}

/** What the release knows. Refuses one that never noted the moves by hand. */
function begun(file) {
  const known = readRelease(file);
  if (!known) throw new Refusal("This release has not begun: web-release.mjs start comes first.");
  return known;
}

/** One step: only from the version before, or from the last step of the same release. */
const step = (environment, file, fallback) => ({
  async admit(worker, body) {
    if (worker !== "web") throw new Refusal("A release moves web only.");
    const known = begun(file);
    const admitted = await admit(environment, worker, body, fallback, async (tx, _, to, read) => {
      const [current] = await webDeployments(environment);
      if (known.id ? !isLastStep(known, current) : !serves(current, fallback))
        throw new Refusal(MOVED);
      await refuseMoved(tx, known);
      const release = { id: randomUUID(), to: fallback, before: current.id, steps: [], ...known };
      const claim = await claimSwitch(tx, worker, to, release.id);
      if (!known.id) {
        const before = read.filter((version) => version.id === fallback);
        await claimSwitch(tx, worker, before, release.id, release.id);
      }
      return { claim, after: current.id, release };
    });
    const { claim, after, release } = admitted;
    const steps = [...release.steps, { traffic: trafficOf(JSON.parse(body).versions) }];
    writeRelease(file, { ...release, steps, way: "open" });
    return { claim, after, label: `${claim} release ${release.id}` };
  },
  accepted(deployment) {
    const release = readRelease(file);
    release.steps.at(-1).deployment = deployment;
    writeRelease(file, release);
  },
  async confirmed(sql, id) {
    // Even an apparently adjacent pair can hide an operator deployment that
    // Cloudflare has not listed yet. Its claim predates the request it sent.
    const release = readRelease(file);
    const last = release.steps.at(-1);
    if (last.deployment !== id || !last.traffic.endsWith("@100")) return;
    if ((await movesByHand(sql, release)).some((move) => move.worker === "web")) return;
    last.uncontested = true;
    writeRelease(file, release);
  },
  rejected: (claim) => reject(environment, claim),
});

/** The way back with the claim of the first step. Asks Cloudflare what serves, and the database nothing. */
const byClaim = (environment, file, release) => ({
  async admit(worker, body) {
    const { ids } = requestedSwitch(body, release.to);
    if (worker !== "web" || ids.join() !== release.to) throw new Refusal("Not the way back.");
    const [current] = await webDeployments(environment);
    if (!["release", "before"].includes(ownerOf(release, current))) throw new Refusal(MOVED);
    // Before it is sent: a claim that may be under way is never sent again.
    writeRelease(file, { ...release, way: "sent" });
    return { claim: release.id, after: current.id };
  },
  rejected: () => writeRelease(file, release),
});

/**
 * The way back with a claim of its own, for when the one of the first step cannot be
 * used, and for Jobs. `replaces` asks again, under the lock, for the deployment that it replaces.
 */
const byDatabase = (environment, replaces, name = "web") => ({
  admit: (worker, body) =>
    admit(environment, worker, body, undefined, async (tx, _, versions) => {
      const current = await replaces(tx);
      if (worker !== name || !current) throw new Refusal(movedSince(name));
      const id = randomUUID();
      return { claim: await claimSwitch(tx, worker, versions, id, id), after: current.id };
    }),
  rejected: (claim) => reject(environment, claim),
});

function goTo(environment, version, move, name = "web") {
  // It can come from Cloudflare's list, and wrangler would read "--name=..." as an option.
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(version))
    throw new Refusal(`"${version}" is not a version id.`);
  return runGated(environment, move, [
    ...["timeout", "120", "npx", "--no-install", "wrangler", "rollback", version],
    ...["--name", WORKERS[environment][name], "--yes"],
  ]);
}

/**
 * Gives up the way back. The missing record is what tells a finished release from a failed
 * one. The connection can break and a network can still deliver this much later, so it only
 * deletes a way back without an answer. `reopen` and every look at a release that is over
 * record one, and from then on that release has failed.
 *
 * A manual move after a confirmed promotion stops Jobs but leaves web alone. If the
 * last step may have overwritten that move, keep the way back so recovery can tell
 * that this release never finished, even after a retry or a lost rollback reply.
 */
async function finish(environment, file) {
  const release = readRelease(file);
  // First: if the answer gets lost, nobody knows whether the claim is still recorded.
  if (release.id) writeRelease(file, { ...release, way: "given up" });
  await withDatabase(databaseConfig(environment), async (sql) => {
    if (release.id) {
      if (!release.steps.at(-1).uncontested) {
        const web = (await movesByHand(sql, release)).find((move) => move.worker === "web");
        if (web) {
          // Leave reconciliation to recovery. Do not send the old fallback over
          // an operator decision, or erase the record on a retry of finish.
          writeRelease(file, { ...release, way: "withdrawn" });
          throw stopped(web);
        }
      }
      await sql`DELETE FROM drizzle.worker_switches WHERE claim = ${release.id} AND answer IS NULL`;
      const kept = await sql`SELECT 1 FROM drizzle.worker_switches WHERE claim = ${release.id}`;
      if (kept.length)
        throw new Refusal("This release took too long and already counts as failed.");
      // From here on there is no way back, also when this runs again.
      writeRelease(file, { byHand: release.byHand });
    }
    await refuseMoved(sql, release);
  });
}

/**
 * The Jobs deploy, the last move of a release. A move by hand stops it too: before wrangler
 * starts, and again under the lock before Jobs gets the traffic. Its claim names a release
 * without a way back. As a move by hand it would stop every release that waits behind this one.
 *
 * A move by hand can still be decided while the switch of the release is on its way, and
 * Cloudflare can make that one last. Then Jobs goes to the version of the operator again.
 */
async function deployJobs(environment, file, command) {
  const known = begun(file);
  await withDatabase(databaseConfig(environment), (sql) => refuseMoved(sql, known));
  let mine;
  let accepted;
  const move = {
    async admit(worker, body) {
      if (worker !== "jobs") throw new Refusal("The Jobs deploy moves Jobs only.");
      return admit(environment, worker, body, undefined, async (tx, _, versions) => {
        await refuseMoved(tx, known);
        mine = await claimSwitch(tx, worker, versions, randomUUID());
        return { claim: mine };
      });
    },
    accepted(id) {
      accepted = { claim: mine, id };
    },
    rejected: (claim) => reject(environment, claim),
  };
  const code = await runGated(environment, move, command);
  const back = mine && (await recoverJobs(environment, accepted));
  if (back && back !== mine)
    throw new Refusal(
      "Jobs was moved by another command while this release was moving it. It serves that version again, and the release stops.",
    );
  return code;
}

/**
 * The deployment of Jobs that serves, and the `wanted` decision if an older switch landed
 * over it. The newest one that Cloudflare made is wanted: decisions are recorded in their
 * order, under the lock, but Cloudflare can make an older one last. A way back decides
 * nothing. Nothing ends a release of Jobs, so every other switch is a decision. `open`
 * counts those that may still land. Overlapping confirmed manual moves are the
 * exception to decision order. Their order in the deployment list wins.
 *
 * Cloudflare can list a switch later than it confirmed it. Until it lists the last decision,
 * and all that it can have made after that one, the list does not say what serves.
 */
async function surveyJobs(environment, sql, accepted) {
  if (!accepted && !(await anySwitches(sql))) return { open: 0 };
  await endProven(environment, sql);
  const claims = await sql`
    SELECT claim, release, version, claimed_at, answer, deployment, claim = release AS back
    FROM drizzle.worker_switches WHERE worker = 'jobs' ORDER BY claimed_at DESC`;
  // The gate can lose the database after Cloudflare answers. Keep the reply
  // across retries and require this deployment in the list even on the first release.
  if (accepted) {
    const own = claims.find(({ claim }) => claim === accepted.claim);
    if (!own || !accepted.id || (landedAs(own) && landedAs(own) !== accepted.id))
      throw new Refusal("Cannot verify the Jobs switch of this release.");
    if (!landedAs(own)) {
      await recordAnswer(sql, own.claim, accepted.id);
      own.answer = accepted.id;
    }
  }
  const unanswered = claims.filter((claim) => !landedAs(claim));
  const open = unanswered.length;
  let wanted = claims.find((claim) => !claim.back && landedAs(claim));
  if (!wanted) return { open };
  const since = wanted.claimed_at.getTime() - CLOCKS_MS;
  const needed = claims.filter(
    (claim) =>
      landedAs(claim) && (claim.claimed_at.getTime() > since || claim.claim === accepted?.claim),
  );
  const deployments = [];
  let missing = wanted; // An empty list does not show it either.
  for await (const part of deploymentHistory(WORKERS[environment].jobs)) {
    deployments.push(...part);
    missing = needed.find((claim) => !deployments.some(({ id }) => id === landedAs(claim)));
    if (!missing || Date.parse(part.at(-1).created_on) < since - CLOCKS_MS) break;
  }
  const unclearJobs = (why) =>
    new Refusal(
      `Nobody can tell which version Jobs should serve. ${why} Jobs stays as it is. Move it to the right version with scripts/rollback.sh.`,
    );
  if (missing)
    throw unclearJobs(
      `Cloudflare does not list deployment ${landedAs(missing)}, ${missing === wanted ? "the last decision" : "which it can have made after the last decision"}.`,
    );
  const later = deployments.slice(
    0,
    deployments.findIndex(({ id }) => id === landedAs(wanted)),
  );
  // Two overlapping manual moves confirmed by Cloudflare stand in landing order.
  // Repairs, releases and switches proved only later still follow decision order.
  const confirmedMove = (claim) => !claim.release && claim.answer === landedAs(claim);
  if (confirmedMove(wanted)) {
    const manual = new Map(claims.filter(confirmedMove).map((claim) => [claim.answer, claim]));
    const last = later.find(({ id }) => manual.has(id));
    if (last) wanted = manual.get(last.id);
  }
  const [current] = later;
  if (!current || serves(current, wanted.version)) return { open };
  const isRecorded = ({ id }) => claims.some((claim) => landedAs(claim) === id);
  if (later.every(isRecorded)) return { open, current, wanted };
  // Somebody moved Jobs without these scripts, and that is a decision too. Without a message
  // it can also be a switch that got no answer.
  if (!isRecorded(current) && !unanswered.some(({ version }) => serves(current, version)))
    return { open };
  throw unclearJobs(`Deployment ${current.id} serves, and Jobs was moved without these scripts.`);
}

/**
 * Takes Jobs back to the last decision if an older switch landed over it. Returns its claim then.
 * It looks again while nobody can tell, because the list can be late, but it moves Jobs once at most.
 */
async function recoverJobs(environment, accepted) {
  const config = databaseConfig(environment);
  const look = async () => {
    for (let tries = 1; ; tries++)
      try {
        return await withDatabase(config, (sql) => surveyJobs(environment, sql, accepted));
      } catch (error) {
        if (tries >= TRIES) throw error;
        console.error(`${explain(error)} Looking again in ${PAUSE_MS / 1000}s...`);
        await sleep(PAUSE_MS);
      }
  };
  const { wanted, open } = await look();
  if (!wanted) {
    if (open)
      console.log(
        `Switches of Jobs without an answer: ${open}. They may still land, so look again later.`,
      );
    return undefined;
  }
  console.log(
    `An older switch of Jobs landed over a newer one. Taking Jobs back to ${wanted.version}.`,
  );
  const replaces = async (tx) => {
    const now = await surveyJobs(environment, tx);
    return now.wanted?.claim === wanted.claim && now.current;
  };
  const move = byDatabase(environment, replaces, "jobs");
  // It also fails when another run of this did the same first. Then all is well.
  if ((await goTo(environment, wanted.version, move, "jobs")) !== 0 && (await look()).wanted)
    throw new Refusal("The way back of Jobs did not go through.");
  return wanted.claim;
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
      await recordAnswer(tx, id, "nothing");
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
    // A contested finish already gave up sending this fallback. The last step
    // may still be missing from the list, but the fallback itself cannot land.
    if (step && release.way !== "withdrawn") return;
    // First: once it is recorded as never sent, nobody expects it to land.
    writeRelease(file, { ...release, way: "withdrawn" });
    await sql`UPDATE drizzle.worker_switches SET deployment = 'never sent' WHERE claim = ${release.id}`;
    console.log("The release does not need its way back any more. It is closed.");
  });

/**
 * Whether Cloudflare confirmed a move of web by hand after the release began that it does not
 * list yet. A way back would replace that move. Without the database nobody can tell, and web
 * goes back all the same, because it may serve a broken version.
 */
async function isMovedUnlisted(environment, release, deployments) {
  const isListed = (move) => deployments.some(({ id }) => id === landedAs(move));
  try {
    const moves = await withDatabase(databaseConfig(environment), (sql) =>
      movesByHand(sql, release),
    );
    return moves.some((move) => move.worker === "web" && landedAs(move) && !isListed(move));
  } catch (error) {
    console.error(`${explain(error)} Nobody can tell whether somebody moved web by hand.`);
    return false;
  }
}

/** Takes a failed release back. Safe to run again. */
async function back(environment, file) {
  for (let tries = 1; ; tries++) {
    const release = readRelease(file);
    if (!release?.id) return console.log("Nothing to take back.");
    let problem;
    try {
      if (release.way === "given up") {
        await reopen(environment, release);
        writeRelease(file, { ...release, way: "open" });
        continue;
      }
      // The write may have failed the last time.
      if (release.way === "withdrawn") return await withdraw(environment, file, release);
      const deployments = await webDeployments(environment);
      const [current] = deployments;
      const owner = ownerOf(release, current);
      const open = release.way === "open";
      const returned = serves(current, release.to);
      if (owner !== "release" && returned && !open) return console.log(`web serves ${release.to}.`);
      if (owner === "unknown" && !returned)
        throw unclear(
          `Deployment ${current.id} has no message. It may be a step of this release that got no answer, or a move by somebody else.`,
        );
      if (
        owner === "unknown" ||
        owner === "other" ||
        (await isMovedUnlisted(environment, release, deployments))
      ) {
        console.log(MOVED);
        return open ? await withdraw(environment, file, release) : undefined;
      }
      // An open way back is also used over the deployment from before: a step may not be listed yet.
      const move = open
        ? byClaim(environment, file, release)
        : byDatabase(environment, async () => {
            const [current] = await webDeployments(environment);
            return ownerOf(release, current) === "release" && current;
          });
      if ((await goTo(environment, release.to, move)) === 0) continue;
      problem = "The way back did not go through.";
    } catch (error) {
      problem = explain(error);
    }
    if (tries >= TRIES) throw new Refusal(problem);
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
 * Whether a split that is listed without a message is this step of a failed release, which
 * got no answer. An unconfirmed rotation trial with the same pair is ambiguous:
 * do not attribute that split to the failed release and restore a leaked version.
 */
function isLostStep(claim, { versions, created_on, ...rest }, claims) {
  const ids = servedBy(versions);
  const made = claim.claimed_at.getTime() - CLOCKS_MS < Date.parse(created_on);
  const split = ids.length > 1 && !messageOf(rest);
  return (
    split &&
    made &&
    Boolean(claim.back) &&
    !landedAs(claim) &&
    sameIds(claim.versions, ids) &&
    !claims.some((other) => !other.release && !landedAs(other) && sameIds(other.versions, ids))
  );
}

/**
 * Whether a confirmed way back, or step of a release that failed, may have come after the
 * deployment that Cloudflare lists as serving. If it is not listed, nobody knows what serves.
 */
function follows({ claim, release, deployment, claimed_at }, { claim: listed, created_on }) {
  if (deployment === "never sent") return false;
  // Claimed with the first step, a way back comes after every step of its release.
  if (release === listed?.release && [claim, listed.claim].includes(release))
    return claim === release;
  const since = Date.parse(created_on) - CLOCKS_MS;
  return claimed_at.getTime() > Math.max(since, listed?.claimed_at.getTime() ?? 0);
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
    SELECT step.release, step.commit, step.deployment IS NULL AS open,
      step.claimed_at > ${since.toISOString()} AS recent
    FROM drizzle.worker_switches step
    JOIN drizzle.worker_switches back ON back.claim = step.release
    WHERE step.version <> back.version
      AND (step.claimed_at > ${since.toISOString()} OR back.answer IS NULL)`;
  const recent = steps.filter((step) => step.recent);
  const late = recent.some((step) => step.open && step.commit === commit);
  const running = recent.find((step) => step.commit !== commit)?.release;
  if (running) return { running, late };
  // All of these are over and have failed. A late delete of `finish` must not change that,
  // also if this look moves nothing.
  if (steps.length)
    await sql`UPDATE drizzle.worker_switches SET answer = 'nothing'
      WHERE claim IN ${sql(steps.map(({ release }) => release))} AND answer IS NULL`;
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
      claim:
        claims.find((claim) => claim.deployment === deployment.id) ??
        claims.find((claim) => isLostStep(claim, deployment, claims)),
    }));
    const [current] = explained;
    const right = rightful(explained, claims);
    if (!right) continue;
    missing = claims.find(
      (claim) =>
        (claim.back ? follows(claim, current) : claim.claimed_at > right.decided) &&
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
      ? `Cloudflare does not list deployment ${landedAs(missing)}, a later ${missing.back ? "switch" : "decision"}.`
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
        "Usage: web-release.mjs step <production|staging> <release-file> <version-before> -- <wrangler command>\n       web-release.mjs jobs <production|staging> <release-file> -- <wrangler command>\n       web-release.mjs <start|finish|back> <production|staging> <release-file>\n       web-release.mjs recover <production|staging> [<commit> [--wait]]",
      );
    if (command === "step" && option && separator === "--" && rest.length)
      process.exitCode = await runGated(environment, step(environment, subject, option), rest);
    else if (command === "jobs" && option === "--" && separator)
      process.exitCode = await deployJobs(environment, subject, [separator, ...rest]);
    else if (command === "start" && !option) await start(environment, subject);
    else if (command === "finish" && !option) await finish(environment, subject);
    else if (command === "back" && !option) await back(environment, subject);
    else if (command === "recover" && taggedCommit(subject) && !option)
      // The look of a release before it starts. Its Jobs deploy is the next decision about Jobs.
      await recover(environment, subject);
    else if (command === "recover" && (!subject || (taggedCommit(subject) && option === "--wait")))
      for (const look of [
        () => recover(environment, subject, option === "--wait"),
        () => recoverJobs(environment),
      ])
        await look().catch((error) => {
          console.error(explain(error));
          process.exitCode = 1;
        });
    else throw new Refusal("Unknown web-release.mjs arguments.");
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
