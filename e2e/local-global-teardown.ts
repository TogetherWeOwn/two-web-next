import postgres from "postgres";
import { requireGithubRunner, requireTestDatabase } from "./ci-only.mjs";
import { sweepLocalFixturesDb } from "./local-fixture-sweep.mjs";

export default async function globalTeardown(): Promise<void> {
  requireGithubRunner();
  const url = requireTestDatabase(process.env.DATABASE_URL);
  const sql = postgres(url, { max: 1 });
  try {
    const swept = await sweepLocalFixturesDb(sql);
    if (swept.length > 0)
      console.log(`local fixture sweep cancelled ${swept.length} orphaned RSVP fixture(s)`);
  } finally {
    await sql.end();
  }
}
