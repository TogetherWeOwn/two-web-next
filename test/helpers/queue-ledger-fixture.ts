import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { testDatabaseUrl } from "./member-data-db";

export async function createLedgerFixture(raw: string) {
  const url = testDatabaseUrl(raw);
  const schemaName = `qledger_${randomUUID().replaceAll("-", "")}`;
  // postgres.js treats password: "" as absent and falls back to PGPASSWORD.
  // A callback pins the authorized empty test password without that fallback.
  const options = {
    max: 1,
    port: 5432,
    connect_timeout: 5,
    password: () => url.password,
    onnotice: () => {},
  };
  const admin = postgres(url.href, options);
  const sql = postgres(url.href, { ...options, connection: { search_path: schemaName } });
  let created = false;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await sql.end();
      if (created) await admin.unsafe(`DROP SCHEMA "${schemaName}" CASCADE`);
    } finally {
      await admin.end();
    }
  };
  try {
    await admin.unsafe(`CREATE SCHEMA "${schemaName}"`);
    created = true;
    await sql`create table queue_jobs (like public.queue_jobs including all)`;
    await sql`create table queue_failed_jobs (like public.queue_failed_jobs including all)`;
  } catch (error) {
    await dispose();
    throw error;
  }
  const reset = async () => {
    if (disposed) throw new Error("queue-ledger fixture is disposed");
    await sql`delete from queue_jobs`;
    await sql`delete from queue_failed_jobs`;
  };
  return { sql, schemaName, reset, dispose };
}
