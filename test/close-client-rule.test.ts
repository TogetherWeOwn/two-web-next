import { expect, it } from "vitest";
import { rejectedIn } from "./helpers/lint-rule";

it("rejects a direct close, however its options are passed", () => {
  const closes = [
    "await sql.end();",
    "await sql?.end();",
    "await sql.end({ timeout: 1 });",
    "await sql.end(options);",
    "await sql.end({ ...options });",
    "waitUntil(sql?.end(options));",
  ];
  expect(rejectedIn("src/games/new-job.ts", closes)).toEqual(closes);
});

it("allows the helper, and a direct close in the module that defines it", () => {
  expect(rejectedIn("src/games/new-job.ts", ["await closeClient(sql, 1);"])).toEqual([]);
  expect(rejectedIn("src/db/connection.ts", ["await client?.end({ timeout });"])).toEqual([]);
});
