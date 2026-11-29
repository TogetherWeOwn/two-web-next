import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  affiliateNetwork,
  gameDeals,
  gamePriceHistory,
  games,
  igdbSyncQueue,
} from "../src/db/catalog-schema";

describe("game catalog schema", () => {
  it("pins approved game identity, the queue's parent and comparable price observations", () => {
    const catalog = getTableConfig(games);
    expect(catalog.columns.find(({ name }) => name === "allowlisted")?.default).toBe(false);
    expect(catalog.columns.find(({ name }) => name === "slug")?.isUnique).toBe(true);
    expect(catalog.checks.map(({ name }) => name)).toContain("games_cache_state");
    expect(getTableConfig(igdbSyncQueue).foreignKeys[0]?.onDelete).toBe("cascade");
    expect(getTableConfig(gameDeals).uniqueConstraints[0]?.columns.map(({ name }) => name)).toEqual(
      ["store_key", "offer_key", "currency"],
    );
    expect(
      getTableConfig(gamePriceHistory).primaryKeys[0]?.columns.map(({ name }) => name),
    ).toEqual(["deal_id", "observed_at"]);
    expect(affiliateNetwork.enumValues).toEqual([
      "humble",
      "2game",
      "impact",
      "cj",
      "awin",
      "direct",
      "steam",
    ]);
  });
});
