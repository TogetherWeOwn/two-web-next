import { sql } from "drizzle-orm";
import { bigint, check, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { games } from "./catalog-schema";

const instant = (name: string) => timestamp(name, { withTimezone: true });

// Public Steam store fields per app (system requirements, languages, feature
// flags, DLC ids, Steam Deck rating, Metacritic). Prices and review summaries
// live elsewhere. `refresh_after` doubles as the single-writer refresh claim.
export const gameSteamStoreDetails = pgTable(
  "game_steam_store_details",
  {
    appId: bigint("app_id", { mode: "number" }).primaryKey(),
    details: jsonb("details"),
    fetchedAt: instant("fetched_at"),
    refreshAfter: instant("refresh_after").notNull().defaultNow(),
  },
  (t) => [check("game_steam_store_details_valid_id", sql`${t.appId} BETWEEN 1 AND 4294967295`)],
);

// The top live Twitch streams for a catalog game, matched through the IGDB id.
export const gameTwitchStreams = pgTable(
  "game_twitch_streams",
  {
    igdbId: integer("igdb_id")
      .primaryKey()
      .references(() => games.igdbId, { onDelete: "cascade" }),
    twitchGameId: text("twitch_game_id"),
    streams: jsonb("streams"),
    fetchedAt: instant("fetched_at"),
    refreshAfter: instant("refresh_after").notNull().defaultNow(),
  },
  (t) => [check("game_twitch_streams_game_id_valid", sql`${t.twitchGameId} ~ '^[0-9]{1,20}$'`)],
);
