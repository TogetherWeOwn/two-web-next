import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { readResponseJson, readResponseText } from "../lib/response-body.mjs";
import {
  Refusal,
  WORKERS,
  claimSwitch,
  databaseConfig,
  dropSwitch,
  explain,
  judge,
  lockSwitches,
  recordAnswer,
  recordLanded,
  recordReplaced,
  servedBy,
  silentAlerts,
  webDeployments,
  withDatabase,
} from "./alert-writers.mjs";

// Runs one wrangler command and stands between it and Cloudflare. Only this
// process holds the API token, so a switch cannot reach Cloudflare without it.
// When wrangler asks to move web or Jobs traffic, the gate takes a database
// lock, decides, and records a claim before it passes the request on. The claim
// stays until there is proof of what became of the request. A check that ran
// earlier decides nothing, and a wrangler that outlives the gate can no longer
// switch. docs/jobs-handoff.md, "Rolling back with stored alerts".

// Only how long the gate waits for an answer. Without one the claim stays.
const ANSWER_MS = 30_000;
const CONFIRM_TRIES = 10;
const CONFIRM_MS = 3_000;

const usage =
  "Usage: traffic-gate.mjs <production|staging> [--rotation-from <version>] -- <wrangler command>";

/**
 * The Worker of this environment that a request writes to, and the part of it: its traffic
 * or the settings that `wrangler versions deploy` sends after that. Null for reads. Refuses
 * every other write. A full `wrangler deploy` of web would take the custom domain from
 * another Worker without asking, and one of Jobs would move the traffic in its upload.
 */
export function allowedWrite(environment, method, url) {
  if (method === "GET" || method === "HEAD") return null;
  const path = url.split("?")[0];
  const [, name, part] = /^\/accounts\/\w+\/workers\/scripts\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
  const names = WORKERS[environment];
  const worker = Object.keys(names).find((key) => names[key] === name);
  if (worker && ["POST deployments", "PATCH script-settings"].includes(`${method} ${part}`))
    return { worker, part };
  throw new Refusal(
    `${method} ${path} is not part of moving ${environment} web or Jobs, so it was not sent. Release with ${environment === "staging" ? "scripts/deploy-staging.sh" : "scripts/deploy.sh"}, not with wrangler deploy.`,
  );
}

/** The one version a deployment request brings in, next to the version a release would go back to. */
export function requestedSwitch(body, fallback) {
  const ids = (JSON.parse(body).versions ?? [])
    .filter((version) => version.percentage !== 0)
    .map((version) => version.version_id);
  const targets = ids.filter((id) => id !== fallback);
  if (ids.length === 0 || targets.length > 1)
    throw new Refusal("Only a release may split traffic, and only with the version before it.");
  return { ids, target: targets[0] ?? fallback };
}

/** Decides on a switch under the lock and lets `claim` record it. Returns what `claim` returns. */
export async function admit(environment, worker, body, fallback, claim) {
  const { ids, target } = requestedSwitch(body, fallback);
  const back = target === fallback ? undefined : fallback;
  return withDatabase(databaseConfig(environment), (sql) =>
    sql.begin(async (tx) => {
      await lockSwitches(tx);
      const read = await judge(environment, worker, target, back, tx);
      const versions = ids.map((id) => read.find((version) => version.id === id));
      if (versions.includes(undefined)) throw new Refusal("Cloudflare shows another version id.");
      const silent = await silentAlerts(tx);
      if (silent)
        console.log(
          `${silent} stored alerts were saved by older code and send nothing yet. After the move this makes those active that are surely wanted: node ci/alert-writers.mjs settle ${environment}`,
        );
      return claim(tx, worker, versions, read);
    }),
  );
}

/** Records in the database that Cloudflare rejected a switch. */
export const reject = (environment, claim) => record(environment, (sql) => dropSwitch(sql, claim));

/** A move by hand: every switch is a decision of its own. */
const byHand = (environment, leaked) => ({
  admit: (worker, body) =>
    admit(environment, worker, body, leaked, async (tx, _, versions) => {
      const [current] = worker === "web" ? await webDeployments(environment) : [];
      if (leaked) {
        // A rotation trial may only keep or reduce the exposed share. Record both writers.
        const share = (list) => list.find((v) => v.version_id === leaked)?.percentage;
        const next = share(JSON.parse(body).versions);
        if (
          environment !== "production" ||
          !current ||
          versions.length !== 2 ||
          !(next > 0 && next < 100 && next <= share(current.versions))
        )
          throw new Refusal("A rotation trial must not increase the leaked version's traffic.");
      }
      return { claim: await claimSwitch(tx, worker, versions), replaces: current?.id };
    }),
  rejected: (claim) => reject(environment, claim),
});

async function record(environment, work) {
  try {
    await withDatabase(databaseConfig(environment), work);
  } catch {
    console.error("What became of the switch could not be recorded. It counts as unanswered.");
  }
}

/** Starts the deployment message with the claim, so that any later command recognizes the switch. */
export function withClaim(body, claim) {
  const request = JSON.parse(body);
  const message = request.annotations?.["workers/message"];
  const annotations = {
    ...request.annotations,
    "workers/message": message ? `${claim} ${message}` : claim,
  };
  return JSON.stringify({ ...request, annotations });
}

/**
 * Runs `command` behind the gate. `move.admit` decides on a switch and returns
 * its recorded claim, `move.accepted` hears which deployment Cloudflare made of it,
 * `move.rejected` that Cloudflare did not make it. `move.confirmed` runs only
 * when the list also shows the expected predecessor immediately before it.
 * With `after`, the id of the deployment the decision was based on, it fails if
 * another one came in between: Cloudflare has no switch on a condition. `replaces`
 * is that id for a move that does not fail then. It is recorded if none came between.
 */
export async function runGated(environment, move, command) {
  const upstream = process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4";
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Refusal("CLOUDFLARE_API_TOKEN is required.");
  databaseConfig(environment);
  const local = `Bearer ${randomBytes(32).toString("hex")}`;
  let failed = false;

  const forward = (request, body, signal) =>
    fetch(upstream + request.url, {
      method: request.method,
      headers: {
        ...(request.headers["content-type"] && { "content-type": request.headers["content-type"] }),
        authorization: `Bearer ${token}`,
      },
      ...(body.length && { body }),
      signal,
    });

  const confirmed = async (path, id) => {
    for (let i = 0; i < CONFIRM_TRIES; i++) {
      const list = await fetch(upstream + path, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(CONFIRM_MS),
      })
        .then((response) => readResponseJson(response))
        .catch(() => null);
      const at = list?.result?.deployments?.findIndex((deployment) => deployment.id === id) ?? -1;
      if (at >= 0) return { before: list.result.deployments[at + 1] };
      await sleep(1000);
    }
    return null;
  };

  const passSwitch = async (request, body, worker) => {
    const { claim, label = claim, after, replaces = after } = await move.admit(worker, body);
    let response;
    let text;
    try {
      const signal = AbortSignal.timeout(ANSWER_MS);
      response = await forward(request, withClaim(body, label), signal);
      text = await readResponseText(response);
    } catch {
      response = null;
    }
    // 408 and 5xx leave open whether Cloudflare will still make the switch.
    if (response && response.status < 500 && response.status !== 408) {
      if (!response.ok) await move.rejected(claim);
      else {
        const { id } = JSON.parse(text).result;
        // At once: the id proves the switch even if this process dies or the message is not listed.
        move.accepted?.(id);
        await record(environment, (sql) => recordAnswer(sql, claim, id));
        const listed = await confirmed(request.url.split("?")[0], id);
        if (listed)
          await record(environment, async (sql) => {
            await recordLanded(sql, [[claim, id]]);
            if (replaces && listed.before?.id === replaces) {
              await recordReplaced(sql, claim, replaces);
              await move.confirmed?.(sql, id);
            }
          });
        if (after && listed?.before && listed.before.id !== after) {
          failed = true;
          console.error(
            `Another command moved ${worker} at the same moment, and this switch replaced its deployment ${listed.before.id} (${servedBy(listed.before.versions).join(", ")}). If that one should serve, move to it again.`,
          );
        }
      }
      return { status: response.status, text };
    }
    const answer = response
      ? `HTTP ${response.status}, Ray ID ${response.headers.get("cf-ray") ?? "not given"}`
      : "nothing";
    await record(environment, (sql) => recordAnswer(sql, claim, answer));
    throw new Refusal(
      `Cloudflare did not confirm the switch of ${worker} to ${servedBy(JSON.parse(body).versions).join(" and ")} (claim ${claim}, answer: ${answer}). It may still happen at any time, so other commands count its version as serving until a deployment proves it. Run this again.`,
    );
  };

  const handle = async (request, body) => {
    if (request.headers.authorization !== local) throw new Refusal("Not the command of this gate.");
    const write = allowedWrite(environment, request.method, request.url);
    if (write?.part === "deployments") return passSwitch(request, body, write.worker);
    const response = await forward(request, body);
    return { status: response.status, text: await readResponseText(response) };
  };

  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let answer;
    try {
      answer = await handle(request, Buffer.concat(chunks));
    } catch (error) {
      failed = true;
      const message = explain(error);
      console.error(message);
      // 409: wrangler repeats a request only after 429 or 5xx.
      const errors = [{ code: 409, message: "Stopped by ci/traffic-gate.mjs, see above." }];
      answer = {
        status: 409,
        text: JSON.stringify({ success: false, errors, messages: [], result: null }),
      };
    }
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(answer.text);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (/^(CF|CLOUDFLARE)_(API_|EMAIL)|DATABASE_URL$/.test(name)) delete env[name];
  env.CLOUDFLARE_API_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  env.CLOUDFLARE_API_TOKEN = local.slice("Bearer ".length);
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(command[0], command.slice(1), { stdio: "inherit", env });
      child.once("error", reject);
      child.once("close", (status) => resolve(status ?? 1));
    });
    return code || (failed ? 1 : 0);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

if (import.meta.main) {
  const [environment, ...args] = process.argv.slice(2);
  const trial = args[0] === "--rotation-from";
  const leaked = trial ? args[1] : undefined;
  const [separator, ...command] = args.slice(trial ? 2 : 0);
  try {
    if (
      (trial && !leaked) ||
      !Object.hasOwn(WORKERS, environment ?? "") ||
      separator !== "--" ||
      !command.length
    )
      throw new Refusal(usage);
    process.exitCode = await runGated(environment, byHand(environment, leaked), command);
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
