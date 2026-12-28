import { expect, it } from "vitest";
import { rejectedIn } from "./helpers/lint-rule";

it("rejects transaction-start clocks in SQL fragments, queries and raw strings", () => {
  const frozen = [
    "const fresh = sql`d.valid_until > now()`;",
    "await tx`SELECT ${id}, NoW ( )`;",
    "await tx`CREATE TABLE hits (at timestamp DEFAULT now()); SELECT NOW()`;",
    "await client<Row[]>`select CURRENT_TIMESTAMP`;",
    "const today = sql`CURRENT_DATE`;",
    "const stamp = sql<Date>`current_timestamp(3)`;",
    'sql.raw("select LocalTimestamp");',
    "const query = 'UPDATE games SET fetched_at = LOCALTIMESTAMP(6)';",
  ];
  expect(rejectedIn("src/games/query.ts", frozen)).toEqual(frozen);
  expect(rejectedIn("test/fixture.ts", frozen)).toEqual([]);
});

it("allows explicit SQL clocks, column defaults, and JavaScript clocks", () => {
  const allowed = [
    "const fresh = sql`valid_until > statement_timestamp()`;",
    "await tx`select transaction_timestamp(), clock_timestamp()`;",
    "const schema = `create table hits (at timestamptz default now())`;",
    "await client`CREATE TABLE log (stamp timestamp DEFAULT CURRENT_TIMESTAMP)`;",
    'const ddl = "CREATE TABLE jobs (at timestamp DEFAULT (localtimestamp));";',
    "const read = (now: () => Date) => sql`select ${now()}`;",
    "const start = Date.now(), elapsed = performance.now();",
    "const field = sql`select current_timestamp_ms, snow()`;",
  ];
  expect(rejectedIn("src/query.ts", allowed)).toEqual([]);
});
