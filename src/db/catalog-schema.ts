import { sql } from "drizzle-orm";
import {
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
    fetchedAt: instant("fetched_at"),
    staleAt: instant("stale_at"),
  },
  (t) => [
    check("games_igdb_id_positive", sql`${t.igdbId} > 0`),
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

export const affiliateNetwork = pgEnum("affiliate_network", [
  "humble",
  "2game",
  "impact",
  "cj",
  "awin",
  "direct",
  "steam",
]);

export const storeAffiliateConfigs = pgTable("store_affiliate_configs", {
  storeKey: text("store_key").primaryKey(),
  name: text("name").notNull(),
  network: affiliateNetwork("network").notNull(),
  affiliateTag: text("affiliate_tag"),
  utmTemplate: jsonb("utm_template").$type<Record<string, string>>(),
  enabled: boolean("enabled").notNull().default(false),
  updatedAt: instant("updated_at").notNull().defaultNow(),
});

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
