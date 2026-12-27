import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

// The dedicated runner maps agent-testdb to this loopback address. No URL input.
const host = "127.0.0.2";
export function connect(database) {
  return postgres({
    host,
    port: 5432,
    database,
    user: "agent_test",
    password: () => "",
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });
}

export async function initialize(sql) {
  await migrate(drizzle(sql), { migrationsFolder: "drizzle" });
  // These tables predate per-migration grants. Retain the candidate grants on account tables.
  await sql
    .unsafe(`
    grant select, delete on agent_event_audits, member_data_access_logs,
      agent_event_idempotency_keys, event_search_logs, board_view_logs to two_web_app;
    grant select, delete, update on join_attempts, web_sessions, web_session_grace, job_unique_locks to two_web_app;
    grant select, update on users to two_web_app;
  `)
    .simple();
}

export async function snapshot(database, exact = false) {
  const sql = connect(database);
  try {
    const result = {};
    const tables = await sql`select schemaname, tablename from pg_tables
      where schemaname in ('public','drizzle') order by 1,2`;
    for (const { schemaname, tablename } of tables) {
      const [row] =
        await sql`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"),'[]')::text as data
        from ${sql(schemaname)}.${sql(tablename)} t`;
      // Keep PostgreSQL's exact text for the restore comparison, including large integers.
      result[exact ? `${schemaname}.${tablename}` : tablename] = exact
        ? row.data
        : JSON.parse(row.data);
    }
    const sequences = await sql`select schemaname, sequencename from pg_sequences
      where schemaname in ('public','drizzle') order by 1,2`;
    for (const { schemaname, sequencename } of sequences) {
      const [state] =
        await sql`select last_value::text, is_called from ${sql(schemaname)}.${sql(sequencename)}`;
      result[`${schemaname}.${sequencename}`] = state;
    }
    return result;
  } finally {
    await sql.end();
  }
}

function pg(tool, database, ...args) {
  execFileSync(
    tool,
    [
      "--no-password",
      "--host",
      host,
      "--port",
      "5432",
      "--username",
      "agent_test",
      "--dbname",
      database,
      ...args,
    ],
    { stdio: "ignore", env: { PATH: process.env.PATH, PGPASSFILE: "/dev/null" } },
  );
}

export function backup(source, file) {
  pg("pg_dump", source, "-Fc", "--file", file);
  const digest = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  const original = digest();
  return (fresh) => {
    assert.equal(digest(), original);
    pg("pg_restore", fresh, "--single-transaction", "--exit-on-error", file);
  };
}
