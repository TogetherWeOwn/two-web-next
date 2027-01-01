import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import { rawMemberOwner } from "../src/db/read-classification";
import { parseSeasonParam } from "../src/hotzones/season";
import { loadMemberRanking } from "../src/leaderboards/members";

const VIEWER = "100000000000000415";
type Query = { sql: string; params: unknown[] };

function capturingDb() {
  const dialect = new PgDialect();
  const queries: Query[] = [];
  const execute = vi.fn(async (statement: SQL) => {
    queries.push(dialect.sqlToQuery(statement));
    return [{ user_id: VIEWER, username: "viewer", count: 3, rank: 17 }];
  });
  return { db: { execute } as unknown as Db, queries, execute };
}

async function captureRelative(season: string, game: string | null) {
  const { db, queries, execute } = capturingDb();
  await loadMemberRanking(db, [], parseSeasonParam(season)!, game, "relative", VIEWER);
  expect(execute).toHaveBeenCalledTimes(1);
  return queries[0]!;
}

function expectBinding(query: Query, predicate: RegExp, value: string) {
  const match = predicate.exec(query.sql);
  expect(match, `Missing ${predicate} in ${query.sql}`).not.toBeNull();
  expect(query.params[Number(match![1]) - 1]).toBe(value);
}

describe("relative ranking filters", () => {
  it("keeps both season bounds and their bound values", async () => {
    const query = await captureRelative("2026-09", "go");
    expectBinding(query, /events\.starts_at\s*>=\s*\$(\d+)\b/, "2026-09-01T00:00:00.000Z");
    expectBinding(query, /events\.starts_at\s*<\s*\$(\d+)\b/, "2026-10-01T00:00:00.000Z");
  });

  it("keeps the game predicate and its bound value", async () => {
    const query = await captureRelative("2026-09", "go");
    expectBinding(query, /lower\(trim\(events\.game\)\)\s*=\s*\$(\d+)\b/, "go");
  });

  it("binds the viewer ID in the same statement as the ranking filters", async () => {
    const query = await captureRelative("2026-09", "go");
    expectBinding(query, /grouped\.user_id\s*=\s*\$(\d+)\b/, VIEWER);
  });
});

describe("relative viewer contract", () => {
  it("rejects a missing viewer before executing any statement on a non-null database", async () => {
    const { db, execute } = capturingDb();
    await expect(
      loadMemberRanking(db, [], parseSeasonParam("2026-09")!, "go", "relative"),
    ).rejects.toThrow(new Error("loadMemberRanking: the relative scope needs a viewer id"));
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves the empty no-database result even without a viewer", async () => {
    await expect(
      loadMemberRanking(null, [], parseSeasonParam("2026-09")!, "go", "relative"),
    ).resolves.toEqual([]);
  });
});

it.each([
  { name: "bare", season: "all", game: null },
  { name: "season-only", season: "2026-09", game: null },
  { name: "game-only", season: "all", game: "go" },
  { name: "full-filter", season: "2026-09", game: "go" },
])("attributes the real $name relative statement to user_id", async ({ season, game }) => {
  const query = await captureRelative(season, game);
  expect(rawMemberOwner(query.sql)).toBe("user_id");
});
