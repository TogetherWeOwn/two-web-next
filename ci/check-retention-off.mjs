// Runs after the production Jobs deploy and proves from Cloudflare's own
// metadata that account game cleanup cannot start on the live Jobs Worker:
//   - one Jobs version serves 100% and carries this commit's tag,
//   - that version binds ACCOUNT_GAME_RETENTION_ENABLED to the plain string "false"
//     (src/jobs/worker.ts enables cleanup only for the exact string "true";
//     wrangler.jobs.jsonc keeps dashboard vars, so the config alone proves nothing),
//   - Jobs owns exactly the reviewed crons and the web Worker owns none.
// Read-only GETs with the deploy step's existing token. Output names only the
// script, version, tag and UTC time. Provider bodies and binding values are
// never printed. It does not show that a prune started by an earlier version
// has finished.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JOBS_SCRIPT, WEB_SCRIPT, readExpectedTopology } from "./check-production-triggers.mjs";
import { liveVersion } from "./rollback-target.mjs";
import { readWranglerConfig } from "./wrangler-config.mjs";

export const RETENTION_FLAG = "ACCOUNT_GAME_RETENTION_ENABLED";
const API = "https://api.cloudflare.com/client/v4/accounts";
const MAX_BODY_CHARS = 1024 * 1024;

export class Refusal extends Error {}

/** @param {string} reason @returns {never} */
const refuse = (reason) => {
  throw new Refusal(reason);
};

/**
 * @param {string} path
 * @param {{ accountId: string, token: string, fetchImpl: typeof fetch }} access
 * @param {{ allowMissing?: boolean }} [options]
 */
export async function read(path, { accountId, token, fetchImpl }, { allowMissing = false } = {}) {
  let status;
  let body;
  try {
    const response = await fetchImpl(`${API}/${accountId}/workers/scripts/${path}`, {
      headers: { authorization: `Bearer ${token}`, "cache-control": "no-cache" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    status = response.status;
    const text = await response.text();
    if (text.length > MAX_BODY_CHARS) refuse("oversized");
    body = JSON.parse(text);
  } catch {
    refuse(`cannot read ${path.split("/")[0]} ${path.split("/")[1]}`);
  }
  if (status === 404 && allowMissing) return null;
  if (status !== 200 || body?.success !== true || !body.result) {
    refuse(`access error reading ${path.split("/")[0]} ${path.split("/")[1]} (HTTP ${status})`);
  }
  return body.result;
}

/** @param {unknown} result @param {string} script */
function crons(result, script) {
  if (result === null) refuse(`${script} has no readable schedules (missing script)`);
  const schedules = /** @type {{ schedules?: unknown }} */ (result).schedules;
  if (!Array.isArray(schedules) || !schedules.every((entry) => typeof entry?.cron === "string")) {
    refuse(`${script} schedules are malformed`);
  }
  return schedules.map((entry) => entry.cron).sort();
}

/** @param {unknown} version */
export function retentionBinding(version) {
  const bindings = /** @type {{ resources?: { bindings?: unknown } }} */ (version)?.resources
    ?.bindings;
  if (!Array.isArray(bindings)) refuse("live Jobs version bindings are malformed");
  const matches = bindings.filter((entry) => entry?.name === RETENTION_FLAG);
  if (matches.length === 0) refuse(`live Jobs version does not bind ${RETENTION_FLAG}`);
  if (matches.length > 1) refuse(`live Jobs version binds ${RETENTION_FLAG} more than once`);
  const [binding] = matches;
  if (binding.type !== "plain_text" || typeof binding.text !== "string") {
    refuse(`live Jobs version hides ${RETENTION_FLAG} (not a plain text binding)`);
  }
  if (binding.text === "true") refuse(`live Jobs version enables ${RETENTION_FLAG}`);
  if (binding.text !== "false")
    refuse(`live Jobs version binds ${RETENTION_FLAG} to a value other than "false"`);
}

/**
 * @param {{ expectTag: string, accountId: string | undefined, token: string | undefined,
 *   expected: ReturnType<typeof readExpectedTopology>, fetchImpl?: typeof fetch }} options
 */
export async function readRetentionOff({
  expectTag,
  accountId,
  token,
  expected,
  fetchImpl = fetch,
}) {
  if (!/^[0-9a-f]{40}$/.test(expectTag ?? "")) refuse("expected tag must be a full commit SHA");
  if (!/^[0-9a-f]{32}$/.test(accountId ?? "") || !token) refuse("missing provider read inputs");
  const access = { accountId: /** @type {string} */ (accountId), token, fetchImpl };

  const webCrons = crons(
    await read(`${WEB_SCRIPT}/schedules`, access, { allowMissing: true }),
    WEB_SCRIPT,
  );
  if (webCrons.length > 0) refuse(`${WEB_SCRIPT} owns cron schedules`);
  const jobsCrons = crons(
    await read(`${JOBS_SCRIPT}/schedules`, access, { allowMissing: true }),
    JOBS_SCRIPT,
  );
  if (JSON.stringify(jobsCrons) !== JSON.stringify(expected.scripts[JOBS_SCRIPT].crons)) {
    refuse(`${JOBS_SCRIPT} does not own exactly the reviewed cron schedules`);
  }

  const active = async () => {
    const deployments = (await read(`${JOBS_SCRIPT}/deployments`, access))?.deployments;
    try {
      return liveVersion(deployments);
    } catch {
      return refuse(`${JOBS_SCRIPT} is not served by one version at 100%`);
    }
  };
  const id = await active();
  const version = await read(`${JOBS_SCRIPT}/versions/${id}`, access);
  if (version.id !== id) refuse("live Jobs version metadata does not match the deployment");
  if (version.annotations?.["workers/tag"] !== expectTag) {
    refuse(
      `live Jobs version ${id} is not tagged with the expected commit (stale or failed deploy)`,
    );
  }
  retentionBinding(version);
  if ((await active()) !== id) refuse(`${JOBS_SCRIPT} deployment changed during the readback`);
  return { id, tag: expectTag, jobsCrons };
}

function repoRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

/**
 * @param {{ argv?: string[], env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch,
 *   now?: () => Date, root?: string, log?: (line: string) => void }} [options]
 */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  now = () => new Date(),
  root = repoRoot(),
  log = console.log,
} = {}) {
  const config = (name) => readWranglerConfig(readFileSync(join(root, name), "utf8"));
  try {
    const { id, tag, jobsCrons } = await readRetentionOff({
      expectTag: argv[0],
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      token: env.CLOUDFLARE_API_TOKEN,
      expected: readExpectedTopology({
        webConfig: config("wrangler.jsonc"),
        jobsConfig: config("wrangler.jobs.jsonc"),
      }),
      fetchImpl,
    });
    log(
      `Retention readback ${now().toISOString()}: ${JOBS_SCRIPT} version ${id} (tag ${tag}) serves 100% ` +
        `and binds ${RETENTION_FLAG}="false"; it owns [${jobsCrons.join(", ")}] and ${WEB_SCRIPT} owns none. ` +
        "This does not show that prunes started by earlier versions have finished.",
    );
    return 0;
  } catch (error) {
    const reason =
      error instanceof Refusal ? error.message : "unexpected error while reading metadata";
    log(`::error::Retention readback ${now().toISOString()} refused: ${reason}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
