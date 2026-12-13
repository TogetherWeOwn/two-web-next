import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/index";

describe.skipIf(!process.env.DATABASE_URL)("hot-path indexes (agent-testdb)", () => {
  const db = createDb(process.env.DATABASE_URL!);

  const indexes = async (table: string) =>
    (await db.execute(
      sql`select indexname, indexdef from pg_indexes where schemaname = 'public' and tablename = ${table}`,
    )) as unknown as { indexname: string; indexdef: string }[];

  it("keeps the feed and archive read-path indexes on events", async () => {
    const rows = await indexes("events");
    const byName = new Map(rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get("events_status_starts_at_idx")).toContain("(status, starts_at)");
    expect(byName.get("events_parent_event_id_idx")).toContain("parent_event_id");
  });

  it("keeps the RSVP roster and idempotency indexes on rsvps", async () => {
    const rows = await indexes("rsvps");
    const byName = new Map(rows.map((r) => [r.indexname, r.indexdef]));
    expect(byName.get("rsvps_user_id_idx")).toContain("(user_id)");
    expect(byName.get("rsvps_event_user_unique")).toMatch(/UNIQUE.*\(event_id, user_id\)/);
  });
});
