// Checks the change that `operation=rotate-web-secrets` ships, and prints it as the JSON
// that `wrangler versions upload --secrets-file` reads. WEB_SECRET_UPDATES holds an
// UPDATE_ID and the names and new values. The operator types the same ID and names to start
// the run. Names alone cannot tell an old update from a new one for the same secret.
// With `--history <worker>`, reads the JSON of `wrangler deployments list` and asks Cloudflare for
// the versions. An upload keeps every secret that it does not set from the upload before it, live
// or not. So a rotation must replace what an earlier one uploaded after the live version, and any
// other deploy must wait for that. A rotation with an ID that a version used is refused too.
// Errors never quote WEB_SECRET_UPDATES: it can hold a value where a name belongs.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readResponseJson } from "../lib/response-body.mjs";
import { latestDeployment } from "./gradual-promote/gradual-promote.mjs";

export const WEB_SECRETS = new Set([
  "ALERT_STOP_SECRET",
  "DISCORD_BOT_TOKEN",
  "DISCORD_CLIENT_SECRET",
  "GDA_API_KEY",
  "GDA_API_URL",
  "GDA_ENABLED",
  "SESSION_SECRET",
  "STEAM_WEB_API_KEY",
  "TWITCH_CLIENT_ID",
  "TWITCH_CLIENT_SECRET",
]);
// `/up` refuses a shorter SESSION_SECRET, and price alerts a shorter ALERT_STOP_SECRET.
const MIN_LENGTH = { SESSION_SECRET: 32, ALERT_STOP_SECRET: 32 };
const GDA_ORIGIN = "https://game-data-api-production.5150.workers.dev";

const ID_LIFETIME_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

// A UTC time, `date -u +%Y%m%dT%H%M%SZ`. The strict form also keeps a pasted value out of
// the public log, which shows the ID.
function assertUpdateId(id, now) {
  const [, ...part] = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(id ?? "") ?? [];
  const [year, month, day, hour, minute, second] = part;
  const made = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  // `Date.parse` turns February 30 into March 2, so the time must give the same ID back.
  if (Number.isNaN(made) || new Date(made).toISOString().replace(/[-:]|\.000/g, "") !== id) {
    throw new Error("update_id must be a real UTC time that looks like 20260131T235959Z");
  }
  if (now - made > ID_LIFETIME_MS || made - now > CLOCK_SKEW_MS) {
    throw new Error(
      "update_id is not from the last 24 hours. Store the update again with a new one",
    );
  }
}

const splitNames = (text) => [...new Set((text ?? "").split(/[\s,]+/).filter(Boolean))].sort();

// scripts/deploy.sh writes the message `rotate-web-secrets <id> <names>`. Without names it can
// be about any secret.
function rotation(version) {
  const message = version?.annotations?.["workers/message"] ?? "";
  const [, id, names] = /^rotate-web-secrets (\S+)([^]*)$/.exec(message) ?? [];
  return id && { id, names: names.trim() ? splitNames(names) : [...WEB_SECRETS] };
}

// Every version that can still go live, the oldest first. Cloudflare answers with the newest first,
// up to 100 and without pages. `wrangler versions list` asks for the same list and shows only the
// last 10, but a rollback can go back 100.
async function deployableVersions(worker, { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN }) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${worker}/versions?deployable=true`,
    {
      headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) throw new Error(`the list of Worker versions answers ${response.status}`);
  const { result } = await readResponseJson(response);
  return result.items.sort((a, b) => a.number - b.number);
}

export function assertHistory([versions, deployments], rotating, typedNames, typedId) {
  if (!Array.isArray(versions)) throw new Error("the list of Worker versions is not readable");
  if (rotating && versions.some((version) => rotation(version)?.id === typedId)) {
    throw new Error("a version with this update_id exists. Store the new values with a new one");
  }
  const live = latestDeployment(deployments)
    .versions.filter(({ percentage }) => percentage !== 0)
    .map(({ version_id }) => version_id);
  if (live.length === 0) throw new Error("the live version is not readable");
  // In a split, count from the older live version.
  const oldest = Math.min(...live.map((id) => versions.findIndex((version) => version.id === id)));
  if (oldest === -1) {
    throw new Error(
      "the live version is not in Cloudflare's list, so an earlier rotation can be hidden. Put a version from the list live first",
    );
  }
  const later = versions.slice(oldest + 1);
  const pending = splitNames(later.flatMap((version) => rotation(version)?.names ?? []).join());
  const missing = rotating
    ? pending.filter((name) => !splitNames(typedNames).includes(name))
    : pending;
  if (missing.length === 0) return;
  const why = `an earlier rotation of ${missing} is not live at 100%, and this run would ship its value`;
  throw new Error(
    rotating
      ? `${why}. Store ${missing} as well, with the value that it must have now`
      : `${why}. Start a rotation instead. It deploys main too`,
  );
}

export function webSecretUpdates(updates, typedNames, typedId, now = Date.now()) {
  assertUpdateId(typedId, now);
  const names = splitNames(typedNames);
  if (names.length === 0) throw new Error("secret_names is empty");
  for (const name of names) {
    if (!WEB_SECRETS.has(name)) throw new Error(`secret_names: ${name} cannot be changed here`);
  }
  if (!updates) throw new Error("PRODUCTION_WORKER_SECRET_UPDATES is not set");
  let stored;
  try {
    stored = JSON.parse(updates);
  } catch {
    throw new Error("PRODUCTION_WORKER_SECRET_UPDATES is not valid JSON");
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
    throw new Error("PRODUCTION_WORKER_SECRET_UPDATES is not a JSON object");
  }
  const { UPDATE_ID, ...secrets } = stored;
  if (UPDATE_ID !== typedId) {
    throw new Error("PRODUCTION_WORKER_SECRET_UPDATES has another UPDATE_ID than the one typed");
  }
  if (Object.keys(secrets).sort().join() !== names.join()) {
    throw new Error("PRODUCTION_WORKER_SECRET_UPDATES does not hold exactly the names typed");
  }
  for (const name of names) {
    const value = secrets[name];
    if (typeof value !== "string" || value === "" || value !== value.trim()) {
      throw new Error(`${name} must be text with no spaces or line breaks around it`);
    }
    if (value.length < (MIN_LENGTH[name] ?? 1)) {
      throw new Error(`${name} must have at least ${MIN_LENGTH[name]} characters`);
    }
  }
  const { GDA_API_KEY: key, GDA_API_URL: url, GDA_ENABLED: enabled } = secrets;
  if (enabled !== undefined && enabled !== "true" && enabled !== "false") {
    throw new Error("GDA_ENABLED must be true or false");
  }
  // The key goes to whatever this URL names, so nobody sets one without the other.
  if ((key !== undefined || url !== undefined || enabled === "true") && url !== GDA_ORIGIN) {
    throw new Error("GDA_API_URL must be set to the production Game Data API origin as well");
  }
  return secrets;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { WEB_SECRET_UPDATES, WEB_SECRET_NAMES, WEB_SECRET_UPDATE_ID } = process.env;
    if (process.argv[2] === "--history") {
      const rotating = process.env.ROTATE_WEB_SECRETS === "true";
      const deployments = JSON.parse(readFileSync(0, "utf8"));
      const versions = await deployableVersions(process.argv[3], process.env);
      assertHistory([versions, deployments], rotating, WEB_SECRET_NAMES, WEB_SECRET_UPDATE_ID);
    } else {
      const secrets = webSecretUpdates(WEB_SECRET_UPDATES, WEB_SECRET_NAMES, WEB_SECRET_UPDATE_ID);
      process.stdout.write(JSON.stringify(secrets));
    }
  } catch (error) {
    const task = process.argv[2] === "--history" ? "deploy" : "change web Worker secrets";
    console.error(`::error::Refusing to ${task}: ${error.message}`);
    process.exitCode = 1;
  }
}
