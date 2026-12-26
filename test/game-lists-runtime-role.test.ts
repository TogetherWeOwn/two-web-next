import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { games } from "../src/db/catalog-schema";
import { memberGameLists, users } from "../src/db/schema";
import { accountGameLists } from "../src/games/account-lists";
import {
  createMemberDataFixture,
  type MemberDataFixture,
  testDatabaseUrl,
} from "./helpers/member-data-db";

const memberId = "100000000000000199";
const igdbId = 990_001;

describe.skipIf(!process.env.DATABASE_URL)("game lists under the database roles", () => {
  let fixture: MemberDataFixture;
  let app: postgres.Sql;

  beforeAll(async () => {
    const url = testDatabaseUrl(process.env.DATABASE_URL!);
    fixture = await createMemberDataFixture(url.href);
    const { client, db, schemaName } = fixture;
    await client`grant usage on schema ${client(schemaName)} to two_web_app`;
    // The role's rights on users predate the migrations, so the fixture lacks them.
    await client`grant select, insert, update, delete on users to two_web_app`;
    await db.insert(users).values({ id: memberId, username: "runtime-role", member: true });
    await db.insert(games).values({
      igdbId,
      slug: "alpha",
      name: "Alpha",
      allowlisted: true,
      fetchedAt: new Date("2026-12-01T00:00:00Z"),
      staleAt: new Date("2026-12-08T00:00:00Z"),
    });
    app = postgres(url.href, {
      max: 1,
      port: 5432,
      connect_timeout: 5,
      password: () => url.password,
      connection: { role: "two_web_app", search_path: schemaName },
    });
  });

  afterAll(async () => {
    await app?.end({ timeout: 1 });
    await fixture?.dispose();
  });

  it("adds and moves a game with only the migrated two_web_app grants", async () => {
    const store = accountGameLists(drizzle(app) as never);
    for (const list of ["wishlist", "ignored"] as const) {
      expect(await store.set(memberId, igdbId, list)).toBe(true);
      expect(await fixture.db.select().from(memberGameLists)).toMatchObject([
        { memberId, igdbId, list },
      ]);
    }
  });

  it("denies the bot_v1 reader the game lists table", async () => {
    const { client, schemaName } = fixture;
    // Every path throws, so the rollback always removes the reader and its contract.
    const contract = readFileSync(new URL("../sql/bot_v1.sql", import.meta.url), "utf8")
      .replaceAll(/^(BEGIN|COMMIT);$/gm, "")
      .replaceAll(/\bpublic\b/g, schemaName);
    const read = client.begin(async (tx) => {
      await tx.unsafe(contract);
      // Everyone can enter the real public schema, so only the table's rights may refuse.
      await tx`grant usage on schema ${tx(schemaName)} to two_bot_reader`;
      await tx`set local role two_bot_reader`;
      expect(await tx`select version from bot_v1.contract_meta`).toEqual([{ version: "bot_v1" }]);
      await tx`select 1 from ${tx(schemaName)}.member_game_lists`;
      throw new Error("two_bot_reader can read member_game_lists");
    });
    await expect(read).rejects.toMatchObject({
      code: "42501",
      message: "permission denied for table member_game_lists",
    });
  });
});
