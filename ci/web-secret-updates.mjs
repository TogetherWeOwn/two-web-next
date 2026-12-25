// Checks the change that `operation=rotate-web-secrets` ships, and prints it as the JSON
// that `wrangler versions upload --secrets-file` reads. WEB_SECRET_UPDATES holds the names
// and new values, WEB_SECRET_NAMES the names the operator typed to start the run. They must
// match, so an update that an earlier run left behind cannot ship again.
// Errors never quote WEB_SECRET_UPDATES: it can hold a value where a name belongs.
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

export function webSecretUpdates(updates, typedNames) {
  const names = [...new Set((typedNames ?? "").split(/[\s,]+/).filter(Boolean))].sort();
  if (names.length === 0) throw new Error("secret_names is empty");
  for (const name of names) {
    if (!WEB_SECRETS.has(name)) throw new Error(`secret_names: ${name} cannot be changed here`);
  }
  if (!updates) throw new Error("PRODUCTION_WORKER_SECRET_UPDATES is not set");
  let secrets;
  try {
    secrets = JSON.parse(updates);
  } catch {
    throw new Error("PRODUCTION_WORKER_SECRET_UPDATES is not valid JSON");
  }
  if (secrets === null || typeof secrets !== "object" || Array.isArray(secrets)) {
    throw new Error("PRODUCTION_WORKER_SECRET_UPDATES is not a JSON object");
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
    const { WEB_SECRET_UPDATES, WEB_SECRET_NAMES } = process.env;
    process.stdout.write(JSON.stringify(webSecretUpdates(WEB_SECRET_UPDATES, WEB_SECRET_NAMES)));
  } catch (error) {
    console.error(`::error::Refusing to change web Worker secrets: ${error.message}`);
    process.exitCode = 1;
  }
}
