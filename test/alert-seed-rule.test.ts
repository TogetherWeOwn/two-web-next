import { expect, it } from "vitest";
import { rejectedIn } from "./helpers/lint-rule";

// The rule also reads this file, so the fixtures get their table name here.
const lines = (fixtures: string[]) =>
  fixtures.map((line) =>
    line.replace("SQL_TABLE", "member_alert_emails").replace("ORM_TABLE", "memberAlertEmails"),
  );

it("rejects a test that seeds alert addresses itself, through Drizzle or SQL", () => {
  const seeds = lines([
    "await db.insert(ORM_TABLE).values(row);",
    "await db.insert(schema.ORM_TABLE).values(row);",
    'await db.insert(schema["ORM_TABLE"]).values(row);',
    "await tx?.insert(schema.ORM_TABLE).values(rows);",
    "await sql`insert into SQL_TABLE (member_id) values (${id})`;",
    'await sql.unsafe("INSERT INTO public.SQL_TABLE (member_id) VALUES (1)");',
    `await sql.unsafe('insert into "public"."SQL_TABLE" (member_id) values (1)');`,
    'await sql`insert into ${sql("SQL_TABLE")} ${sql(rows)}`;',
    "await db.execute(sql`insert into ${schema.ORM_TABLE} (member_id) values (${id})`);",
  ]);
  expect(rejectedIn("test/example.test.ts", seeds)).toEqual(seeds);
  expect(rejectedIn("ci/retention/fixture.mjs", seeds)).toEqual(seeds);
});

it("allows the shared helper, other tables, and reads or deletes of the addresses", () => {
  const allowed = lines([
    "await seedAlertEmails(sql, { confirmed: [row], unconfirmed: [other] });",
    'await db.insert(schema.users).values({ note: "ORM_TABLE" });',
    "await db.select().from(schema.ORM_TABLE);",
    "await db.update(ORM_TABLE).set({ confirmedAt: null });",
    "await sql`delete from SQL_TABLE where member_id = ${id}`;",
    "await sql`insert into member_game_lists (member_id) values (${id})`;",
  ]);
  expect(rejectedIn("test/example.test.ts", allowed)).toEqual([]);
  const helper = lines(["await sql`insert into SQL_TABLE (member_id) values (${id})`;"]);
  expect(rejectedIn("test/helpers/alert-emails.ts", helper)).toEqual([]);
});
