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
  taggedCommit,
  webDeployments,
  withDatabase,
} from "./alert-writers.mjs";
import { checkoutProblem } from "./clean-checkout.mjs";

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
// What a command may write besides traffic. Web gets next to nothing: a full
// `wrangler deploy` moves traffic before it touches the custom domain, and takes
// that domain from another Worker without asking. It stops at its first write.
const WRITES = {
  web: ["PATCH script-settings"],
  jobs: ["PATCH script-settings", "POST subdomain", "POST versions", "PUT schedules"],
};
const QUEUE_WRITE = /^(?:POST|PUT) \/accounts\/\w+\/queues(?:\/[\w-]+\/consumers(?:\/[\w-]+)?)?$/;

const usage = "Usage: traffic-gate.mjs <production|staging> -- <wrangler command>";

/**
 * The Worker of this environment that a request writes to, and the part of it.
 * Null for reads and for the queues of the Jobs deploy. Refuses every other write.
 */
export function allowedWrite(environment, method, url) {
  if (method === "GET" || method === "HEAD") return null;
  const path = url.split("?")[0];
  if (QUEUE_WRITE.test(`${method} ${path}`)) return null;
  const [, name, part] = /^\/accounts\/\w+\/workers\/scripts\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
  const names = WORKERS[environment];
  const worker = Object.keys(names).find((key) => names[key] === name);
  const write = `${method} ${part}`;
  if (worker && (write === "POST deployments" || WRITES[worker].includes(write)))
    return { worker, part };
  throw new Refusal(
    `${method} ${path} is not part of moving ${environment} web or Jobs, so it was not sent. Release web with ${environment === "staging" ? "npm run deploy" : "scripts/deploy.sh"}, not with wrangler deploy.`,
  );
}

/** Refuses an upload whose tag does not name exactly the code it was built from. */
async function assertUpload(contentType, body) {
  const request = new Request("http://localhost", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  const form = await request.formData();
  const metadata = await readResponseJson(new Response(form.get("metadata")));
  const commit = taggedCommit(metadata.annotations?.["workers/tag"]);
  if (!commit) throw new Refusal('Name the commit: --tag "$(git rev-parse HEAD)"');
  const problem = checkoutProblem(commit);
  if (problem) throw new Refusal(problem);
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
const byHand = (environment) => ({
  admit: (worker, body) =>
    admit(environment, worker, body, undefined, async (tx, _, versions) => {
      const [current] = worker === "web" ? await webDeployments(environment) : [];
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
 * `move.rejected` that Cloudflare did not make it.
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
      const list = await fetch(upstream + path, { headers: { authorization: `Bearer ${token}` } })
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
            if (replaces && listed.before?.id === replaces)
              await recordReplaced(sql, claim, replaces);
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
    if (write?.part === "versions") await assertUpload(request.headers["content-type"], body);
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
  const code = await new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { stdio: "inherit", env });
    child.once("error", reject);
    child.once("close", (status) => resolve(status ?? 1));
  });
  server.closeAllConnections();
  server.close();
  return code || (failed ? 1 : 0);
}

if (import.meta.main) {
  const [environment, separator, ...command] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(WORKERS, environment ?? "") || separator !== "--" || !command.length)
      throw new Refusal(usage);
    process.exitCode = await runGated(environment, byHand(environment), command);
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
