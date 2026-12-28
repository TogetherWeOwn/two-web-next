import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readWranglerConfig } from "./wrangler-config.mjs";

export const REQUIRED_JOBS_SECRETS = ["BOT_ENDPOINT_URL", "BOT_KEY_ID", "BOT_SHARED_SECRET"];
export const IGDB_JOBS_SECRETS = ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"];

export function requiredJobsSecrets(vars = {}) {
  return vars?.IGDB_GAMES_ENABLED === "true"
    ? [...REQUIRED_JOBS_SECRETS, ...IGDB_JOBS_SECRETS]
    : [...REQUIRED_JOBS_SECRETS];
}

// Parse `wrangler secret list --format json` output into the set of secret
// names. The listing is a JSON array whose entries carry a string `name`
// (extra fields, if any, are ignored and never returned). Anything else
// fails closed.
export function parseSecretNames(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("Could not verify jobs Worker secrets: wrangler did not return valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      "Could not verify jobs Worker secrets: expected a JSON array of secret entries",
    );
  }
  const names = new Set();
  for (const entry of parsed) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.name !== "string" ||
      entry.name.length === 0
    ) {
      throw new Error(
        "Could not verify jobs Worker secrets: every entry must be an object with a string name",
      );
    }
    names.add(entry.name);
  }
  return names;
}

export function missingRequiredSecrets(names, vars = {}) {
  return requiredJobsSecrets(vars).filter((name) => !names.has(name));
}

export function checkJobsSecrets(stdout, vars = {}) {
  const missing = missingRequiredSecrets(parseSecretNames(stdout), vars);
  if (missing.length > 0) {
    throw new Error(`Missing jobs Worker secret(s): ${missing.join(", ")}`);
  }
  return requiredJobsSecrets(vars);
}

export function jobsSecretVars(
  envName,
  readConfig = () => readFileSync("wrangler.jobs.jsonc", "utf8"),
) {
  if (envName !== "production") return {};
  const vars = readWranglerConfig(readConfig()).env?.production?.vars;
  if (!vars) throw new Error("Could not verify jobs Worker secrets: env.production has no vars");
  return vars;
}

export function secretListArgs(envName = "") {
  const args = [
    "wrangler",
    "secret",
    "list",
    "--config",
    "wrangler.jobs.jsonc",
    "--format",
    "json",
  ];
  // An empty --env selects top-level staging even when CLOUDFLARE_ENV is set.
  if (envName === "" || envName === "production") return [...args, "--env", envName];
  throw new Error(
    `Could not verify jobs Worker secrets: unknown environment ${JSON.stringify(envName)}`,
  );
}

export function parseEnv(argv) {
  if (argv.length === 0) return "";
  if (argv.length === 1 && argv[0] === "--env=production") return "production";
  throw new Error(
    "Could not verify jobs Worker secrets: usage: check-jobs-secrets.mjs [--env=production]",
  );
}

function listJobsSecretJson(envName) {
  try {
    return execFileSync("npx", secretListArgs(envName), {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const status = Number.isSafeInteger(error.status) ? ` (exit ${error.status})` : "";
    throw new Error(`Could not verify jobs Worker secrets: wrangler secret list failed${status}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let envName;
  let usageError = null;
  try {
    envName = parseEnv(process.argv.slice(2));
  } catch (error) {
    usageError = error;
  }
  if (usageError) {
    console.error(`::error::${usageError.message}`);
    process.exitCode = 2;
  } else {
    try {
      const vars = jobsSecretVars(envName);
      const present = checkJobsSecrets(listJobsSecretJson(envName), vars);
      console.log(`Jobs Worker secrets present: ${present.join(", ")}`);
    } catch (error) {
      console.error(`::error::${error.message}`);
      process.exitCode = 1;
    }
  }
}
