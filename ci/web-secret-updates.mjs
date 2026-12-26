// Checks the change that `operation=rotate-web-secrets` ships, and prints it as the JSON
// that `wrangler versions upload --secrets-file` reads. WEB_SECRET_UPDATES holds an
// UPDATE_ID and the names and new values. The operator types the same ID and names to start
// the run. Names alone cannot tell an old update from a new one for the same secret.
// With `--unused`, reads `wrangler versions list --json` and refuses an ID that a listed
// version already used. That list has only the last 10 versions, so an ID also expires.
// With `--last-upload`, prints the ID of the last version in that list if a rotation made it.
// Errors never quote WEB_SECRET_UPDATES: it can hold a value where a name belongs.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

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
  if (Number.isNaN(made)) throw new Error("update_id must look like 20260131T235959Z");
  if (now - made > ID_LIFETIME_MS || made - now > CLOCK_SKEW_MS) {
    throw new Error(
      "update_id is not from the last 24 hours. Store the update again with a new one",
    );
  }
}

export const updateMessage = (id) => `rotate-web-secrets ${id}`;

export function assertUnusedUpdate(versions, id) {
  if (!Array.isArray(versions)) throw new Error("the list of Worker versions is not readable");
  if (versions.some((v) => v?.annotations?.["workers/message"] === updateMessage(id))) {
    throw new Error("a version with this update_id exists. Store the new values with a new one");
  }
}

// Wrangler lists the oldest version first.
export function lastUploadIfRotation(versions) {
  if (!Array.isArray(versions)) throw new Error("the list of Worker versions is not readable");
  const last = versions.at(-1);
  return last?.annotations?.["workers/message"]?.startsWith(updateMessage("")) ? last.id : "";
}

export function webSecretUpdates(updates, typedNames, typedId, now = Date.now()) {
  assertUpdateId(typedId, now);
  const names = [...new Set((typedNames ?? "").split(/[\s,]+/).filter(Boolean))].sort();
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
    if (process.argv[2] === "--unused") {
      assertUnusedUpdate(JSON.parse(readFileSync(0, "utf8")), WEB_SECRET_UPDATE_ID);
    } else if (process.argv[2] === "--last-upload") {
      process.stdout.write(lastUploadIfRotation(JSON.parse(readFileSync(0, "utf8"))));
    } else {
      const secrets = webSecretUpdates(WEB_SECRET_UPDATES, WEB_SECRET_NAMES, WEB_SECRET_UPDATE_ID);
      process.stdout.write(JSON.stringify(secrets));
    }
  } catch (error) {
    console.error(`::error::Refusing to change web Worker secrets: ${error.message}`);
    process.exitCode = 1;
  }
}
