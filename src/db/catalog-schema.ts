import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { GameDetails } from "../games/igdb-details";

const instant = (name: string) => timestamp(name, { withTimezone: true });

export const games = pgTable(
  "games",
  {
    igdbId: integer("igdb_id").primaryKey(),
    slug: varchar("slug", { length: 55 }).notNull().unique(),
    allowlisted: boolean("allowlisted").notNull().default(false),
    name: text("name"),
    coverUrl: text("cover_url"),
    platforms: text("platforms").array().notNull().default(sql`'{}'`),
    genres: text("genres").array().notNull().default(sql`'{}'`),
    releaseDate: date("release_date"),
    summary: text("summary"),
    details: jsonb("details").$type<GameDetails>(),
    publicSignals: jsonb("public_signals"), // Reserved for chart and stream providers.
    steamAppId: bigint("steam_app_id", { mode: "number" }),
    fetchedAt: instant("fetched_at"),
    staleAt: instant("stale_at"),
  },
  (t) => [
    index("games_published_genres_idx")
      .using("gin", t.genres)
      .where(sql`${t.allowlisted} AND ${t.fetchedAt} IS NOT NULL`),
    index("games_verified_slug_idx")
      .on(t.slug)
      .where(sql`${t.allowlisted} AND ${t.fetchedAt} IS NOT NULL`),
    check("games_igdb_id_positive", sql`${t.igdbId} > 0`),
    check("games_steam_app_id_valid", sql`${t.steamAppId} BETWEEN 1 AND 4294967295`),
    check("games_slug_valid", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    // NULL timestamps represent an approved identifier awaiting hydration.
    check(
      "games_cache_state",
      sql`(
    ${t.fetchedAt} IS NULL AND ${t.staleAt} IS NULL AND ${t.name} IS NULL
  ) OR (
    ${t.fetchedAt} IS NOT NULL AND ${t.staleAt} IS NOT NULL
    AND ${t.name} IS NOT NULL AND btrim(${t.name}) <> ''
    AND ${t.staleAt} >= ${t.fetchedAt} + interval '24 hours'
  )`,
    ),
  ],
);

export const igdbSyncQueue = pgTable(
  "igdb_sync_queue",
  {
    igdbId: integer("igdb_id")
      .primaryKey()
      .references(() => games.igdbId, { onDelete: "cascade" }),
    availableAt: instant("available_at").notNull().defaultNow(),
  },
  (t) => [index("igdb_sync_queue_ready").on(t.availableAt, t.igdbId)],
);

export const igdbSyncState = pgTable(
  "igdb_sync_state",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    requestAfter: instant("request_after").notNull().defaultNow(),
    consecutiveLimits: integer("consecutive_limits").notNull().default(0),
  },
  (t) => [check("igdb_sync_state_singleton", sql`${t.singleton}`)],
);

export const gameStatScope = pgEnum("game_stat_scope", ["global", "community"]);

// Public Steam metrics have their own cadence and never contain account data.
export const gameSteamApps = pgTable(
  "game_steam_apps",
  {
    appId: bigint("app_id", { mode: "number" }).primaryKey(),
    nextPlayersAt: instant("next_players_at").notNull().defaultNow(),
    nextReviewsAt: instant("next_reviews_at").notNull().defaultNow(),
    reviewTotal: integer("review_total"),
    reviewPositive: integer("review_positive"),
    reviewsFetchedAt: instant("reviews_fetched_at"),
  },
  (t) => [
    check("game_steam_apps_valid_id", sql`${t.appId} BETWEEN 1 AND 4294967295`),
    check("game_steam_apps_reviews_valid", sql`${t.reviewPositive} BETWEEN 0 AND ${t.reviewTotal}`),
  ],
);

export const gameSteamPlayerSamples = pgTable(
  "game_steam_player_samples",
  {
    appId: bigint("app_id", { mode: "number" })
      .notNull()
      .references(() => gameSteamApps.appId, { onDelete: "cascade" }),
    observedAt: instant("observed_at").notNull(),
    players: integer("players").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.observedAt] }),
    index("game_steam_player_samples_retention").on(t.observedAt),
    check("game_steam_players_nonnegative", sql`${t.players} >= 0`),
  ],
);

// Each metric has its own freshness window. Producers publish aggregate values only.
export const gameMemberStats = pgTable(
  "game_member_stats",
  {
    igdbId: integer("igdb_id")
      .notNull()
      .references(() => games.igdbId, { onDelete: "cascade" }),
    scope: gameStatScope("scope").notNull(),
    metric: text("metric").notNull(),
    value: bigint("value", { mode: "bigint" }),
    sourceAppId: bigint("source_app_id", { mode: "number" }),
    observedAt: instant("observed_at").notNull(),
    validUntil: instant("valid_until").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.igdbId, t.scope, t.metric] }),
    check("game_member_stats_nonnegative", sql`${t.value} >= 0`),
  ],
);

// Latest successful request per chart, even when no catalog games are eligible.
export const gameSteamChartState = pgTable("game_steam_chart_state", {
  metric: text("metric").primaryKey(),
  requestedAt: instant("requested_at").notNull(),
});

export const gamePageViews = pgTable(
  "game_page_views",
  {
    igdbId: integer("igdb_id")
      .primaryKey()
      .references(() => games.igdbId, { onDelete: "cascade" }),
    views: bigint("views", { mode: "bigint" }).notNull(),
  },
  (t) => [check("game_page_views_nonnegative", sql`${t.views} >= 0`)],
);

export const affiliateNetwork = pgEnum("affiliate_network", [
  "humble",
  "2game",
  "impact",
  "cj",
  "awin",
  "direct",
  "steam",
]);

export const affiliateLinkMethods = ["none", "param", "network_template"] as const;

// One row per store. The link method, parameter name, template and product
// hosts are data, so enabling a program needs no code change.
export const storeAffiliateConfigs = pgTable(
  "store_affiliate_configs",
  {
    storeKey: text("store_key").primaryKey(),
    name: text("name").notNull(),
    network: affiliateNetwork("network").notNull(),
    affiliateTag: text("affiliate_tag"),
    utmTemplate: jsonb("utm_template").$type<Record<string, string>>(),
    enabled: boolean("enabled").notNull().default(false),
    updatedAt: instant("updated_at").notNull().defaultNow(),
    linkMethod: text("link_method", { enum: affiliateLinkMethods }).notNull().default("none"),
    paramName: text("param_name"),
    linkTemplate: text("link_template"),
    productHosts: text("product_hosts").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    check(
      "store_affiliate_configs_link_valid",
      sql`coalesce(CASE ${t.linkMethod} WHEN 'none' THEN true
        WHEN 'param' THEN ${t.paramName} ~ '^[A-Za-z][A-Za-z0-9_-]{0,31}$' AND ${t.paramName} !~* '^utm_'
        WHEN 'network_template' THEN char_length(${t.linkTemplate}) BETWEEN 1 AND 1024
        ELSE false END, false)`,
    ),
    check("store_affiliate_configs_hosts_bounded", sql`cardinality(${t.productHosts}) <= 16`),
  ],
);

export const gameDeals = pgTable(
  "game_deals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    igdbId: integer("igdb_id")
      .notNull()
      .references(() => games.igdbId),
    storeKey: text("store_key")
      .notNull()
      .references(() => storeAffiliateConfigs.storeKey),
    offerKey: text("offer_key").notNull(),
    currency: varchar("currency", { length: 3 }).notNull(),
    priceMinor: integer("price_minor").notNull(),
    productUrl: text("product_url").notNull(),
    affiliateUrl: text("affiliate_url"),
    isDiscounted: boolean("is_discounted").notNull().default(false),
    historicalLowCents: integer("historical_low_cents"),
    isHistoricalLow: boolean("is_historical_low").notNull().default(false),
    observedAt: instant("observed_at").notNull(),
    validUntil: instant("valid_until").notNull(),
  },
  (t) => [
    unique("game_deals_store_offer_currency").on(t.storeKey, t.offerKey, t.currency),
    index("game_deals_igdb_id").on(t.igdbId),
    index("game_deals_valid_until").on(t.validUntil),
    check("game_deals_money", sql`${t.priceMinor} >= 0 AND ${t.currency} ~ '^[A-Z]{3}$'`),
    check("game_deals_valid_window", sql`${t.validUntil} > ${t.observedAt}`),
    check(
      "game_deals_low_valid",
      sql`(${t.historicalLowCents} IS NULL AND NOT ${t.isHistoricalLow}) OR
        (${t.historicalLowCents} IS NOT NULL
         AND ${t.historicalLowCents} BETWEEN 0 AND ${t.priceMinor}
         AND ${t.isHistoricalLow} = (${t.priceMinor} = ${t.historicalLowCents}))`,
    ),
  ],
);

// A store offer's identity includes its currency, so observations are comparable.
export const gamePriceHistory = pgTable(
  "game_price_history",
  {
    dealId: uuid("deal_id")
      .notNull()
      .references(() => gameDeals.id),
    observedAt: instant("observed_at").notNull(),
    priceMinor: integer("price_minor").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.dealId, t.observedAt] }),
    check("game_price_history_nonnegative", sql`${t.priceMinor} >= 0`),
  ],
);
