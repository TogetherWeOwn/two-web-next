// Test entry only. Never mount this on the application or the scheduled Jobs service.
import { timingSafeEqual } from "node:crypto";
import postgres from "postgres";
import jobs from "../../src/jobs-worker.ts";

async function run(request, env, ctx) {
  const { DB, RUN, REVISION, CF_VERSION_METADATA, TOKEN, EXPIRES } = env;
  const auth = new TextEncoder().encode(request.headers.get("authorization") ?? "");
  const expected = new TextEncoder().encode(`Bearer ${TOKEN}`);
  const url = new URL(request.url);
  const step = url.pathname.slice(1);
  const denied = () => new Response(null, { status: 403 });
  if (
    !/^[1-9]\d{0,15}-[1-9]\d{0,4}$/.test(RUN) ||
    !/^[a-f0-9]{40}$/.test(REVISION) ||
    request.method !== "POST" ||
    !/^[a-f0-9]{64}$/.test(TOKEN) ||
    auth.length !== expected.length ||
    !timingSafeEqual(auth, expected) ||
    request.headers.get("if-match") !== CF_VERSION_METADATA.id ||
    request.headers.get("x-candidate") !== REVISION ||
    request.headers.get("x-run") !== RUN ||
    !(Date.now() < Number(EXPIRES)) ||
    !["ready", "off", "on", "again", "boundary"].includes(step) ||
    DB.database !== `two_web_next_tog${RUN.replace("-", "0")}` ||
    DB.user !== `drill_${RUN.replace("-", "_")}`
  )
    return denied();

  const sql = postgres(DB.connectionString, { max: 1, prepare: false, fetch_types: false });
  try {
    const [row] = await sql`select current_database() as db, current_user as role,
        session_user as login, current_setting('retention.run', true) as run`;
    if (
      row.db !== DB.database ||
      row.role !== "two_web_app" ||
      row.login !== DB.user ||
      row.run !== RUN
    )
      return denied();
  } finally {
    await sql.end();
  }
  if (step !== "ready") {
    const bindings = { DB };
    if (step !== "off")
      bindings.ACCOUNT_GAME_RETENTION_ENABLED = step === "again" ? "false" : "true";
    const Clock = Date;
    try {
      if (step === "boundary") {
        globalThis.Date = class extends Clock {
          constructor(...args) {
            super(...(args.length ? args : ["2024-02-29T00:00:00Z"]));
          }
        };
      }
      await jobs.scheduled({ cron: "0 0 * * *", scheduledTime: Date.now() }, bindings, ctx);
    } finally {
      globalThis.Date = Clock;
    }
  }
  return Response.json({ version: CF_VERSION_METADATA.id, sha: REVISION, run: RUN, step });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await run(request, env, ctx);
    } catch {
      return new Response(null, { status: 500 });
    }
  },
};
