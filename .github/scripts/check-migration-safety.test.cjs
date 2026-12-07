const assert = require("node:assert/strict");
const { test } = require("node:test");
const { violations } = require("./check-migration-safety.cjs");

test("expand-only migrations pass", () => {
  assert.deepEqual(
    violations(`CREATE TABLE "t" ("id" text NOT NULL);
--> statement-breakpoint
ALTER TABLE "t" ADD COLUMN "a" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "t" ADD COLUMN "b" text;
--> statement-breakpoint
-- DROP TABLE "x" in a comment is ignored
CREATE INDEX "i" ON "t" ("a");`),
    [],
  );
  assert.deepEqual(
    violations('ALTER TABLE "t" ADD COLUMN "a" numeric(10, 2) DEFAULT 0 NOT NULL, ADD COLUMN "b" text, DROP CONSTRAINT "c";'),
    [],
  );
});

test("drop, rename and NOT NULL without default fail", () => {
  for (const sql of [
    'ALTER TABLE "t" DROP COLUMN "a";',
    'DROP TABLE "t";',
    'ALTER TABLE "t" RENAME COLUMN "a" TO "b";',
    'ALTER TABLE "t" RENAME TO "u";',
    'ALTER TABLE "t" ADD COLUMN "a" text NOT NULL;',
    'ALTER TABLE "t" ALTER COLUMN "a" SET NOT NULL;',
    'ALTER TABLE "t" DROP "a";',
    'ALTER TABLE "t" ALTER COLUMN "a" SET DATA TYPE bigint;',
    'ALTER TABLE "t" ADD COLUMN "a" numeric(10, 2) NOT NULL;',
  ])
    assert.equal(violations(sql).length, 1, sql);
});

test("a contract marker with a reason allows the contracting migration", () => {
  assert.deepEqual(violations('-- contract: nothing reads "a" since the last release\nDROP TABLE "t";'), []);
  assert.equal(violations('-- contract:\nDROP TABLE "t";').length, 1);
});
