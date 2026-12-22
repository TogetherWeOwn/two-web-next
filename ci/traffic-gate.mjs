import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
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
  silentAlerts,
  taggedCommit,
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

const usage =
  "Usage: traffic-gate.mjs <production|staging> [--fallback <version-id>] -- <wrangler command>";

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
  const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  const metadata = JSON.parse(await new Response(form.get("metadata")).text());
  const commit = taggedCommit(metadata.annotations?.["workers/tag"]);
  if (!commit) throw new Refusal('Name the commit: --tag "$(git rev-parse HEAD)"');
  const problem = checkoutProblem(commit);
  if (problem) throw new Refusal(problem);
}

/** The one version a deployment request brings in, next to the fallback in a split. */
export function requestedSwitch(body, fallback) {
  const ids = (JSON.parse(body).versions ?? [])
    .filter((version) => version.percentage !== 0)
    .map((version) => version.version_id);
  const targets = ids.filter((id) => id !== fallback);
  if (ids.length === 0 || targets.length > 1)
    throw new Refusal("A split must be the new version and the --fallback version.");
  return { ids, target: targets[0] ?? fallback };
}

async function admit(environment, worker, { ids, target }, fallback) {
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
      return claimSwitch(tx, worker, versions);
    }),
  );
}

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

export async function runGated(environment, fallback, command) {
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
        .then((response) => response.json())
        .catch(() => null);
      if (list?.result?.deployments?.some((deployment) => deployment.id === id)) return true;
      await sleep(1000);
    }
    return false;
  };

  const passSwitch = async (request, body, worker) => {
    const wanted = requestedSwitch(body, fallback);
    const claim = await admit(environment, worker, wanted, fallback);
    let response;
    let text;
    try {
      const signal = AbortSignal.timeout(ANSWER_MS);
      response = await forward(request, withClaim(body, claim), signal);
      text = await response.text();
    } catch {
      response = null;
    }
    // 408 and 5xx leave open whether Cloudflare will still make the switch.
    if (response && response.status < 500 && response.status !== 408) {
      if (!response.ok) await record(environment, (sql) => dropSwitch(sql, claim));
      else {
        const { id } = JSON.parse(text).result;
        // At once: the id proves the switch even if this process dies or the message is not listed.
        await record(environment, (sql) => recordAnswer(sql, claim, id));
        if (await confirmed(request.url.split("?")[0], id))
          await record(environment, (sql) => recordLanded(sql, [[claim, id]]));
      }
      return { status: response.status, text };
    }
    const answer = response
      ? `HTTP ${response.status}, Ray ID ${response.headers.get("cf-ray") ?? "not given"}`
      : "nothing";
    await record(environment, (sql) => recordAnswer(sql, claim, answer));
    throw new Refusal(
      `Cloudflare did not confirm the switch of ${worker} to ${wanted.target} (claim ${claim}, answer: ${answer}). It may still happen at any time, so other commands count that version as serving until a deployment proves it. Run this again.`,
    );
  };

  const handle = async (request, body) => {
    if (request.headers.authorization !== local) throw new Refusal("Not the command of this gate.");
    const write = allowedWrite(environment, request.method, request.url);
    if (write?.part === "deployments") return passSwitch(request, body, write.worker);
    if (write?.part === "versions") await assertUpload(request.headers["content-type"], body);
    const response = await forward(request, body);
    return { status: response.status, text: await response.text() };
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
  const [environment, ...rest] = process.argv.slice(2);
  const split = rest.indexOf("--");
  const options = rest.slice(0, split);
  try {
    if (
      !Object.hasOwn(WORKERS, environment ?? "") ||
      split < 0 ||
      rest.length === split + 1 ||
      !(options.length === 0 || (options.length === 2 && options[0] === "--fallback"))
    )
      throw new Refusal(usage);
    process.exitCode = await runGated(environment, options[1], rest.slice(split + 1));
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
}
