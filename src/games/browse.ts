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
  COMMUNITY_TIERS.map((tier) => `WHEN stat.value <= ${tier} THEN ${tier}`).join(" "),
)} END`;

// Each rank sort orders by one precomputed rank of its scope.
export const GAMES_RANK_SORTS = {
  "most-played": { label: "Most played", scope: "global", metric: "rank_steam_peak_players" },
  // Steam's own daily chart position, read from the jobs Worker's snapshot.
  "top-sellers": { label: "Top sellers", scope: "global", metric: "rank_steam_top_sellers" },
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
  "top-sellers": sql`ranked.rank ASC NULLS LAST, game.name, game.slug`,
  "most-wanted": sql`ranked.rank ASC NULLS LAST, game.name, game.slug`,
} satisfies Record<GamesIndexSort, unknown>;

type GamesIndexOptions = {
  sort: GamesIndexSort;
  page: number;
  community: boolean;
  filters?: GamesFilters;
  deals?: boolean;
};

function gamesIndexMatch(filters: GamesFilters, deals: boolean, sort?: GamesIndexSort) {
  const { priceMinCents, priceMaxCents, historicalLow, preorder } = filters;
  const gameFilters = gamesFilterSql(filters);
  const where = [sql`allowlisted AND fetched_at IS NOT NULL`, ...gameFilters];
  const needsUsdPrice =
    sort === "price" || priceMinCents !== undefined || priceMaxCents !== undefined || historicalLow;
  if (priceMinCents !== undefined) where.push(sql`offer.usd_price >= ${priceMinCents}`);
  if (priceMaxCents !== undefined || historicalLow) where.push(sql`offer.usd_price IS NOT NULL`);
  // A pre-order can be in any currency and can be a different offer from the USD minimum.
  if (preorder) {
    where.push(
      deals
        ? sql`(SELECT true FROM game_deals d JOIN store_affiliate_configs s USING (store_key)
            WHERE d.igdb_id = game.igdb_id AND d.price_minor > 0 AND ${liveOffer} LIMIT 1)`
        : sql`false`,
    );
  }
  // The maximum can narrow the offer scan before taking the minimum. The
  // floor needs the true minimum, including any cheaper offer that disqualifies the game.
  const usdOffers = sql`FROM game_deals d JOIN store_affiliate_configs s USING (store_key)
    WHERE d.currency = 'USD' AND ${liveOffer}
      ${historicalLow ? sql`AND d.is_historical_low` : sql``}
      ${priceMaxCents !== undefined ? sql`AND d.price_minor <= ${priceMaxCents}` : sql``}`;
  // Browse the full catalog with one grouped scan. Keep the lookup keyed by
  // game for filtered browse and unsorted existence probes.
  const offer =
    !deals || !needsUsdPrice
      ? sql`CROSS JOIN LATERAL (SELECT NULL::int AS usd_price) offer`
      : sort === undefined || gameFilters.length > 0
        ? sql`CROSS JOIN LATERAL (SELECT min(d.price_minor) AS usd_price
          ${usdOffers} AND d.igdb_id = game.igdb_id) offer`
        : sql`LEFT JOIN (SELECT d.igdb_id, min(d.price_minor) AS usd_price
          ${usdOffers} GROUP BY d.igdb_id) offer ON offer.igdb_id = game.igdb_id`;
  return { offer, where: sql.join(where, sql` AND `) };
}

export async function hasGamesIndexMatch(
  db: Pick<Db, "execute">,
  filters: GamesFilters,
  deals: boolean,
) {
  const { offer, where } = gamesIndexMatch(filters, deals);
  const rows = await db.execute(sql`
    SELECT 1 FROM games game
      ${offer}
    WHERE ${where}
    LIMIT 1`);
  return rows.length > 0;
}

export async function listGamesIndex(db: Pick<Db, "execute">, options: GamesIndexOptions) {
  const { sort, page, community, filters = {}, deals = false } = options;
  const { offer, where } = gamesIndexMatch(filters, deals, sort);
  const rankSort = Object.hasOwn(GAMES_RANK_SORTS, sort)
    ? GAMES_RANK_SORTS[sort as GamesRankSort]
    : null;
  // The stats primary key gives each game at most one row for this scope and metric.
  // Community ranks stay unread where members cannot manage their opt-out.
  const rankJoin =
    rankSort && (rankSort.scope === "global" || community)
      ? sql`LEFT JOIN (
        SELECT stat.igdb_id, stat.source_app_id,
          ${rankSort.scope === "community" ? communityTierSql : sql`stat.value`} AS rank
        FROM game_member_stats stat
        WHERE stat.scope = ${rankSort.scope} AND stat.metric = ${rankSort.metric}
          AND stat.value IS NOT NULL AND stat.valid_until > now()
      ) ranked ON ranked.igdb_id = game.igdb_id
        AND (ranked.source_app_id IS NULL OR ranked.source_app_id = game.steam_app_id)`
      : sql`CROSS JOIN (SELECT NULL::bigint AS rank) ranked`;
  const whereClause = sql`WHERE ${where}`;
  const order = sql`ORDER BY ${orderBy[sort]}`;
  const pagination = sql`${order}
    LIMIT ${GAMES_INDEX_PAGE_SIZE + 1} OFFSET ${(page - 1) * GAMES_INDEX_PAGE_SIZE}`;
  const card = sql`slug, name, cover_url, genres, platforms`;
  const releaseDate = sql`to_char(game.release_date, 'YYYY-MM-DD') AS release_date`;
  // These sorts can page before reading counts. The extra row only signals the next page.
  const pageCounts = community && (sort === "name" || sort === "release");
  const query = pageCounts
    ? sql`
      WITH page_candidates AS MATERIALIZED (
        SELECT ${card}, game.release_date, game.igdb_id, game.steam_app_id
        FROM games game
        ${offer}
        ${whereClause}
        ${pagination}
      )
      SELECT ${card}, ${releaseDate},
        CASE WHEN row_number() OVER (${order}) <= ${GAMES_INDEX_PAGE_SIZE}
          THEN ${communityCounts} END AS community,
        NULL::text AS rank
      FROM page_candidates game
      ${order}`
    : sql`
      SELECT ${card}, ${releaseDate}, community, ranked.rank::text AS rank
      FROM games game
      ${offer}
      CROSS JOIN LATERAL (SELECT ${community ? communityCounts : sql`NULL::json`} AS community) counts
      ${rankJoin}
      ${whereClause}
      ${pagination}`;
  const rows = await db.execute<{
    slug: string;
    name: string;
    cover_url: string | null;
    genres: string[];
    platforms: string[];
    release_date: string | null;
    community: CommunityCounts | null;
    rank: string | null;
  }>(query);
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
