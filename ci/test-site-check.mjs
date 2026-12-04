import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { verifyRevision } from "../bin/revision-check.mjs";
import { applySeed, buildSeed } from "../bin/seed-staging.mjs";
import { smoke } from "../bin/smoke.mjs";
const [mode, artifact] = process.argv.slice(2);
const payload = readFileSync(0, "utf8");
const { host, port, user, password, database, origin, key, sha } = JSON.parse(payload);
if (mode === "migrate") {
  const db = postgres({ host, port, user, password, database, ssl: { rejectUnauthorized: true } });
  try {
    const shared = await db`select datname from pg_database
        where datallowconn and not datistemplate
        and datname not in (current_database(), 'pscale_admin', 'pscale_exporter', 'pscale_pgbouncer')
        and has_database_privilege(datname, 'CONNECT')`;
    if (shared.length) throw new Error("Runtime role can connect to a shared database");
    await migrate(drizzle(db), { migrationsFolder: join(artifact, "drizzle") });
    const seed = buildSeed();
    for (const card of seed.featured) card.url = new URL(new URL(card.url).pathname, origin).href;
    await applySeed(db, seed);
  } finally {
    await db.end();
  }
} else {
  const fetchImpl = (url, options) => {
    if (new URL(url).origin !== origin) throw new Error("Test-site request escaped its origin");
    const headers = new Headers(options.headers);
    headers.set("x-two-test-site-key", key);
    return fetch(url, { ...options, headers, redirect: "manual" });
  };
  await verifyRevision(origin, sha, { fetchImpl });
  for (const path of ["/up", "/", "/favicon.ico"]) {
    const signal = AbortSignal.timeout(10000);
    const denied = await fetch(origin + path, { redirect: "manual", signal });
    if (denied.status !== 404) throw new Error(`Test-site key gate is missing on ${path}`);
  }
  if (!(await smoke(origin, { fetchImpl, failOnReadyWaitCritical: true })))
    throw new Error("Test-site smoke failed");
}
