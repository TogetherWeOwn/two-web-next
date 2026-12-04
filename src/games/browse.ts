import { sql } from "drizzle-orm";
import type { Db } from "../db";
import {
  criticScore,
  GAMES_FILTER_SORTS,
  type GamesFilters,
  gamesFilterSql,
} from "./browse-filters";
import { liveOffer } from "./catalog";
import { type CommunityCounts, communityCounts } from "./community-counts";
import { cachedIgdbCover } from "./igdb-images";
import { COMMUNITY_TIERS, rankText } from "./rank-display";

export const GAMES_INDEX_PAGE_SIZE = 24;
export const GAMES_INDEX_SORTS = ["popular", "release", "name"] as const;
// Community sorts order by the published tier, so the order shows no more than the tag.
const communityTierSql = sql`CASE ${sql.raw(
  COMMUNITY_TIERS.map((tier) => `WHEN min(stat.value) <= ${tier} THEN ${tier}`).join(" "),
)} END`;

// Each rank sort orders by one batch-computed rank of its scope.
export const GAMES_RANK_SORTS = {
  "most-played": { label: "Most played", scope: "global", metric: "rank_steam_peak_players" },
  "most-wanted": { label: "Most wanted", scope: "community", metric: "rank_community_most_wanted" },
} as const;
export type GamesRankSort = keyof typeof GAMES_RANK_SORTS;
export type GamesIndexSort =
  | (typeof GAMES_INDEX_SORTS)[number]
  | (typeof GAMES_FILTER_SORTS)[number]
  | GamesRankSort;

// Popularity orders by the published, rounded count only, so ranks never
// reveal a count below the small-count threshold.
const orderBy = {
  popular: sql`(community->>'owned')::bigint DESC NULLS LAST, game.name, game.slug`,
  release: sql`game.release_date DESC NULLS LAST, game.name, game.slug`,
  name: sql`game.name, game.slug`,
  critic: sql`${criticScore} DESC NULLS LAST, game.name, game.slug`,
  // Upcoming releases first, soonest first, then past releases, newest first.
  soonest: sql`game.release_date <= current_date, abs(game.release_date - current_date), game.name, game.slug`,
  price: sql`offer.usd_price ASC NULLS LAST, game.name, game.slug`,
  "most-played": sql`ranked.rank ASC NULLS LAST, game.name, game.slug`,
  "most-wanted": sql`ranked.rank ASC NULLS LAST, game.name, game.slug`,
} satisfies Record<GamesIndexSort, unknown>;

type GamesIndexOptions = {
  sort: GamesIndexSort;
  page: number;
  community: boolean;
  filters?: GamesFilters;
  deals?: boolean;
};

function gamesIndexMatch(filters: GamesFilters, deals: boolean, sortByPrice = false) {
  // Prices are live USD offers from enabled stores at any price, not only the hub's discounts.
  // With low=1 the price is the cheapest offer that is itself at its historical low.
  const { priceMinCents, priceMaxCents, historicalLow, preorder } = filters;
  const priced = [priceMinCents, priceMaxCents, historicalLow, preorder].some(
    (v) => v !== undefined,
  );
  const offer =
    deals && (priced || sortByPrice)
      ? sql`(SELECT min(d.price_minor) FILTER (WHERE d.currency = 'USD'
          AND (d.is_historical_low OR ${!historicalLow})) AS usd_price,
        coalesce(bool_or(d.price_minor > 0), false) AS paid
      FROM game_deals d JOIN store_affiliate_configs s USING (store_key)
      WHERE d.igdb_id = game.igdb_id AND ${liveOffer})`
      : sql`(SELECT NULL::int AS usd_price, false AS paid)`;
  const where = sql.join(
    [sql`allowlisted AND fetched_at IS NOT NULL`, ...gamesFilterSql(filters)],
    sql` AND `,
  );
  return { offer, where };
}

export async function hasGamesIndexMatch(db: Db, filters: GamesFilters, deals: boolean) {
  const { offer, where } = gamesIndexMatch(filters, deals);
  const rows = await db.execute(sql`
    SELECT 1 FROM games game, LATERAL ${offer} offer
    WHERE ${where}
    LIMIT 1`);
  return rows.length > 0;
}

export async function listGamesIndex(db: Db, options: GamesIndexOptions) {
  const { sort, page, community, filters = {}, deals = false } = options;
  const { offer, where } = gamesIndexMatch(filters, deals, sort === "price");
  const rankSort = Object.hasOwn(GAMES_RANK_SORTS, sort)
    ? GAMES_RANK_SORTS[sort as GamesRankSort]
    : null;
  // Community ranks stay unread where members cannot manage their opt-out.
  const ranked =
    rankSort && (rankSort.scope === "global" || community)
      ? sql`(SELECT ${rankSort.scope === "community" ? communityTierSql : sql`min(stat.value)`} AS rank
      FROM game_member_stats stat
      WHERE stat.igdb_id = game.igdb_id AND stat.scope = ${rankSort.scope}
        AND stat.metric = ${rankSort.metric} AND stat.valid_until > now()
        AND (stat.source_app_id IS NULL OR stat.source_app_id = game.steam_app_id))`
      : sql`(SELECT NULL::bigint AS rank)`;
  const rows = await db.execute<{
    slug: string;
    name: string;
    cover_url: string | null;
    genres: string[];
    platforms: string[];
    release_date: string | null;
    community: CommunityCounts | null;
    rank: string | null;
  }>(sql`
    SELECT slug, name, cover_url, genres, platforms,
      to_char(release_date, 'YYYY-MM-DD') AS release_date, community, ranked.rank::text AS rank
    FROM games game,
      LATERAL (SELECT ${community ? communityCounts : sql`NULL::json`} AS community) counts,
      LATERAL ${offer} offer,
      LATERAL ${ranked} ranked
    WHERE ${where}
    ORDER BY ${orderBy[sort]}
    LIMIT ${GAMES_INDEX_PAGE_SIZE + 1} OFFSET ${(page - 1) * GAMES_INDEX_PAGE_SIZE}`);
  return {
    games: rows.slice(0, GAMES_INDEX_PAGE_SIZE).map((row) => ({
      slug: row.slug,
      name: row.name,
      coverUrl: cachedIgdbCover(row.cover_url),
      genres: row.genres,
      platforms: row.platforms,
      releaseDate: row.release_date,
      community: community ? (row.community ?? null) : null,
      ...(rankSort && {
        rank: rankText(rankSort.scope, row.rank == null ? null : Number(row.rank)),
      }),
    })),
    hasNext: rows.length > GAMES_INDEX_PAGE_SIZE,
  };
}
