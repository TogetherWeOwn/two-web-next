#!/usr/bin/env node
import { parseDatabaseUrl, runDbPing } from "./db-ping-core.mjs";

const USAGE = `Usage: node bin/db-ping.mjs [--help]

Retained direct-postgres operator probe. Connection settings come from env
only, never argv.

Environment:
  DATABASE_URL  postgres URL with an explicit host, user and database
                (required). Default port 5432 and empty password are pinned,
                not inherited. Optional parameters: sslmode=disable|require|
                verify-ca|verify-full, sslrootcert=system. Other or duplicate
                parameters are refused.

Output: one JSON line ({ok, code}) on stdout when the probe succeeds, on
stderr otherwise. No driver details, no rows.

Exit codes:
  exit 0  probe succeeded (DB_PING_OK)
  exit 1  driver, deadline or cleanup failure (DB_PING_FAILED, DB_PING_TIMEOUT,
          DB_PING_CLEANUP_FAILED, DB_PING_CLEANUP_TIMEOUT)
  exit 2  configuration refusal: any CLI argument except --help, or a
          missing/invalid DATABASE_URL`;

async function main() {
  try {
    if (process.argv.length !== 2) throw new Error();
    parseDatabaseUrl(process.env.DATABASE_URL);
  } catch {
    return { ok: false, code: "DB_PING_CONFIG", exitCode: 2 };
  }
  for (const key of Object.keys(process.env)) if (key.startsWith("PG")) delete process.env[key];
  // The driver prints some protocol errors (e.g. "Unknown Auth") straight to
  // the console; the only permitted output is the one JSON result below.
  for (const method of ["log", "info", "warn", "error", "debug", "trace"])
    console[method] = () => {};
  try {
    const { default: postgres } = await import("postgres");
    return await runDbPing({ databaseUrl: process.env.DATABASE_URL, createClient: postgres });
  } catch {
    return { ok: false, code: "DB_PING_FAILED", exitCode: 1 };
  }
}
if (process.argv.slice(2).includes("--help")) {
  process.stdout.write(`${USAGE}\n`, () => process.exit(0));
} else {
  const { exitCode, ...output } = await main();
  const stream = output.ok ? process.stdout : process.stderr;
  stream.write(`${JSON.stringify(output)}\n`, () => process.exit(exitCode));
}
