import { type SQL, sql } from "drizzle-orm";
import { dbFor } from "../admin/db";
import type { Db } from "../db";
import type { Env } from "../env";
import { type AffiliateConfig, affiliateProductUrl, HUMBLE_STORE_KEY } from "./affiliate";
import { isGamesFilterLabel } from "./browse-filters";
import { type CommunityCounts, communityCountsAt } from "./community-counts";
import { type GameDetails, igdbSlug } from "./igdb-details";
import { cachedIgdbCover } from "./igdb-images";
import { gameRankDisplay, gameRankSnapshot, type ScopedRankRow } from "./rank-display";
import { breakSqlVerbs } from "./sql-verbs";
import { logFailure, type SteamStoreExtras } from "./store-extras";
import { type SteamPopularity, steamPopularityAt } from "./worldwide-popularity";

export const CATALOG_SITEMAP_SIZE = 1000;
export const CATALOG_DIRECTORY_SIZE = 100;
export const CATALOG_OFFER_LIMIT = 100;
const offerLimit = sql.raw(String(CATALOG_OFFER_LIMIT));

export async function catalogDb(env: Env): Promise<Db> {
  const db = await dbFor({ env });
  if (!db) throw new Error("Game catalog DB unavailable");
  return db;
}

type CatalogGameOptions = {
  includeCommunityCounts?: boolean;
  includeOffers?: boolean;
  countView?: boolean;
  includeSteamStore?: boolean;
  rankScope?: "global" | "community";
  enqueueHydration?: boolean;
};

function igdbGameUrl(value: unknown): string | undefined {
  const { data: slug } = igdbSlug.safeParse(value);
  return slug ? `https://www.igdb.com/games/${slug}` : undefined;
}

// The events read can start this transaction before the catalog sees a newly committed price.
const catalogTime = sql`statement_timestamp()`;
const communityCounts = communityCountsAt(catalogTime);
const steamPopularity = steamPopularityAt(catalogTime);

export async function loadCatalogGame(
  db: Pick<Db, "execute">,
  slug: string,
  background: (work: Promise<unknown>) => void,
  {
    includeCommunityCounts = true,
    includeOffers,
    countView,
    includeSteamStore = false,
    rankScope,
    enqueueHydration = true,
  }: CatalogGameOptions = {},
) {
  const read = async (steam: boolean) =>
    db.execute<{
      igdb_id: number;
      name: string | null;
      summary: string | null;
      cover_url: string | null;
      platforms: string[];
      genres: string[];
      release_date: string | null;
      stale: boolean;
      offers: Offer[] | null;
      details: GameDetails | null;
      community: CommunityCounts | null;
      steam_popularity: SteamPopularity | null;
      steam_app_id: number | null;
      related: RelatedGame[];
      steam_store: SteamStoreExtras | null;
      ranks: ScopedRankRow[] | null;
    }>(sql`
    SELECT igdb_id, name, summary, cover_url, platforms, genres, release_date::text, details, steam_app_id,
      (details IS NULL OR stale_at <= ${catalogTime}) AS stale,
      ${includeCommunityCounts ? communityCounts : sql`NULL`} AS community,
      ${steamPopularity} AS steam_popularity,
      ${includeOffers ? catalogOffers : sql`NULL`} AS offers,
      ${relatedGames} AS related,
      ${rankScope ? gameRankSnapshot(rankScope === "community", catalogTime) : sql`NULL`} AS ranks,
      ${steam ? steamStoreDetails : sql`NULL`} AS steam_store
    FROM games game WHERE slug = ${slug} AND allowlisted`);
  const [game] = await read(includeSteamStore).catch((failure) => {
    if (!includeSteamStore) throw failure;
    logFailure("steam_read", failure);
    return read(false);
  });
  if (!game) return null;
  if (enqueueHydration && game.stale) {
    background(
      db.execute(sql`INSERT INTO igdb_sync_queue (igdb_id)
      SELECT igdb_id FROM games WHERE igdb_id = ${game.igdb_id}
      AND allowlisted AND (details IS NULL OR stale_at <= statement_timestamp())
      ON CONFLICT DO NOTHING`),
    );
  }
  if (!game.name) return null;
  if (countView) {
    background(
      db.execute(sql`
      INSERT INTO game_page_views (igdb_id, views)
      SELECT igdb_id, 1 FROM games WHERE igdb_id = ${game.igdb_id} AND allowlisted AND name IS NOT NULL
      ON CONFLICT (igdb_id) DO UPDATE SET views = game_page_views.views + 1`),
    );
  }
  const igdbUrl = igdbGameUrl(game.details?.igdbSlug);
  const steamAppId = game.steam_app_id == null ? null : Number(game.steam_app_id);
  return {
    igdbId: game.igdb_id,
    name: game.name,
    ...(igdbUrl ? { igdbUrl } : {}),
    summary: game.summary && breakSqlVerbs(game.summary),
    coverUrl: cachedIgdbCover(game.cover_url),
    platforms: game.platforms,
    genres: game.genres,
    releaseDate: game.release_date,
    details: game.details ?? null,
    community: game.community ?? null,
    steamPopularity: game.steam_popularity ?? null,
    steamAppId,
    deals: (game.offers ?? []).flatMap(renderOffer),
    related: game.related,
    ...(rankScope && { ranks: gameRankDisplay(game.ranks ?? []) }),
    ...(game.steam_store &&
      steamAppId && { steamStore: { appId: steamAppId, ...game.steam_store } }),
  };
}

const steamStoreDetails = sql`(SELECT details FROM game_steam_store_details
  WHERE app_id = game.steam_app_id AND game.name IS NOT NULL)`;

type RelatedGame = { slug: string; name: string };

export const CATALOG_RELATED_SIZE = 6;

const relatedCandidate = sql`other.allowlisted AND other.fetched_at IS NOT NULL AND other.igdb_id <> game.igdb_id`;
const sharedGenres = sql`cardinality(ARRAY(SELECT unnest(other.genres) INTERSECT SELECT unnest(game.genres)))`;
const hasNullGenre = sql`EXISTS (SELECT 1 FROM unnest(game.genres) AS genre(value) WHERE value IS NULL)`;
export const relatedGames = sql`(
  WITH matches AS MATERIALIZED (
    SELECT other.igdb_id, other.slug, other.name, ${sharedGenres} AS score, md5(game.slug || '/' || other.slug) AS tie
    FROM games other
    WHERE ${relatedCandidate}
      AND cardinality(game.genres) > 0 AND NOT ${hasNullGenre}
      AND other.genres && game.genres
    ORDER BY score DESC, tie LIMIT ${CATALOG_RELATED_SIZE}
  )
  SELECT coalesce(json_agg(json_build_object('slug', r.slug, 'name', r.name) ORDER BY r.score DESC, r.tie), '[]'::json)
  FROM (
    SELECT slug, name, score, tie FROM matches
    UNION ALL
    (SELECT other.slug, other.name,
        CASE WHEN ${hasNullGenre} THEN ${sharedGenres} ELSE 0 END AS score,
        md5(game.slug || '/' || other.slug) AS tie
      FROM games other
      WHERE ${relatedCandidate} AND other.igdb_id NOT IN (SELECT igdb_id FROM matches)
      ORDER BY score DESC, tie
      LIMIT (${CATALOG_RELATED_SIZE} - (SELECT count(*) FROM matches)))
  ) r)`;

export type CardOffer = AffiliateConfig & {
  price_minor: number;
  currency: string;
  product_url: string;
  affiliate_url: string | null;
};

type Offer = CardOffer & {
  name: string;
  id: string;
  game: string;
  slug: string;
  cover_url: string | null;
  historical_low_cents: number | null;
  is_historical_low: boolean;
  observed_at: Date | string;
  valid_until: Date | string;
};

function offerLink(offer: CardOffer) {
  const href = affiliateProductUrl(offer.product_url, offer, offer.affiliate_url);
  const sponsored = offer.storeKey === HUMBLE_STORE_KEY || offer.linkMethod !== "none";
  return href ? { href, sponsored } : null;
}

const liveStore = sql`s.enabled
  AND (s.store_key, s.network) IN ((${HUMBLE_STORE_KEY}, 'humble'), ('steam', 'steam'), ('2game', '2game'), ('indiegala', 'direct'))
  AND (s.store_key <> 'indiegala' OR (s.link_method = 'param' AND s.param_name = 'ref'
    AND s.affiliate_tag IS NOT NULL))`;

const currentOfferAt = (at: SQL) => sql`d.observed_at <= ${at} AND d.valid_until > ${at}
  AND (s.store_key <> ${HUMBLE_STORE_KEY} OR d.affiliate_url IS NOT NULL OR s.affiliate_tag IS NOT NULL
    OR s.link_method = 'network_template')`;

const liveOfferAt = (at: SQL) => sql`${liveStore} AND ${currentOfferAt(at)}`;
export const liveOffer = liveOfferAt(sql`statement_timestamp()`);

const publishedOfferGame = sql`g.allowlisted AND g.fetched_at IS NOT NULL`;

const cardOfferFields = sql`d.price_minor, d.currency, d.product_url, d.affiliate_url,
  s.store_key AS "storeKey", s.network, s.enabled,
  s.affiliate_tag AS "affiliateTag", s.utm_template AS "utmTemplate",
  s.link_method AS "linkMethod", s.param_name AS "paramName",
  s.link_template AS "linkTemplate", s.product_hosts AS "productHosts"`;

const offerColumns = sql`d.id, g.name AS game, g.slug, g.cover_url, s.name,
  d.historical_low_cents, d.is_historical_low, d.observed_at, d.valid_until, ${cardOfferFields}`;

const saleOffer = sql`(d.is_discounted OR d.price_minor = 0)`;
const storeOfferOrder = sql`g.name, d.id`;

function offerQuery(
  filter: SQL,
  {
    at = sql`statement_timestamp()`,
    order = sql`row_number() OVER (PARTITION BY s.store_key ORDER BY ${storeOfferOrder}), s.store_key`,
    fields = offerColumns,
    offset = 0,
  } = {},
) {
  return sql`
    SELECT ${fields}
    FROM game_deals d JOIN games g USING (igdb_id) JOIN store_affiliate_configs s USING (store_key)
    WHERE ${publishedOfferGame} AND ${liveOfferAt(at)} AND ${filter}
    ORDER BY ${order}
    LIMIT ${offerLimit}${offset ? sql` OFFSET ${offset}` : sql.empty()}`;
}

const catalogOffers = sql`(SELECT json_agg(offer)
  FROM (${offerQuery(sql`g.igdb_id = game.igdb_id`, { at: catalogTime })}) offer)`;

function hubOfferQuery(filter: SQL, offset: number, at: SQL, fields: SQL) {
  // Each store can contribute every row through the end of the requested hub page.
  const storeLimit = offset ? sql`${offset + CATALOG_OFFER_LIMIT}` : offerLimit;
  return sql`
    SELECT offer.*
    FROM store_affiliate_configs s
    CROSS JOIN LATERAL (
      SELECT ${fields}
      FROM game_deals d JOIN games g USING (igdb_id)
      WHERE d.store_key = s.store_key AND ${publishedOfferGame} AND ${currentOfferAt(at)} AND ${filter}
      ORDER BY ${storeOfferOrder}
      LIMIT ${storeLimit}
    ) offer
    WHERE ${liveStore}
    ORDER BY row_number() OVER (PARTITION BY offer."storeKey" ORDER BY offer.game, offer.id), offer."storeKey"
    LIMIT ${offerLimit}${offset ? sql` OFFSET ${offset}` : sql.empty()}`;
}

export function gameCardOffers(gameId: ReturnType<typeof sql>) {
  return sql`(SELECT json_agg(offer)
    FROM (${offerQuery(sql`g.igdb_id = ${gameId}`, { fields: cardOfferFields })}) offer WHERE currency = 'USD')`;
}

export function lowestVerifiedUsdPrice(offers: readonly CardOffer[] | null) {
  let price: number | null = null;
  for (const offer of offers ?? []) {
    if ((price === null || offer.price_minor < price) && offerLink(offer)) {
      price = offer.price_minor;
    }
  }
  return price;
}

function renderOffer(offer: Offer) {
  const link = offerLink(offer);
  if (!link) return [];
  const format = new Intl.NumberFormat("en", {
    style: "currency",
    currency: offer.currency,
    currencyDisplay: "code",
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  const amount = offer.price_minor / 10 ** digits;
  return [
    {
      id: offer.id,
      game: offer.game,
      slug: offer.slug,
      coverUrl: cachedIgdbCover(offer.cover_url),
      store: offer.name,
      ...link,
      price: format.format(amount),
      amount,
      currency: offer.currency,
      historicalLow:
        offer.historical_low_cents === null
          ? null
          : format.format(offer.historical_low_cents / 10 ** digits),
      isHistoricalLow: offer.is_historical_low,
      observedAt: new Date(offer.observed_at).toISOString(),
      validUntil: new Date(offer.valid_until).toISOString(),
    },
  ];
}

export const DEAL_STORES = {
  humble: { key: HUMBLE_STORE_KEY, name: "Humble Bundle" },
  steam: { key: "steam", name: "Steam" },
} as const;
export type DealStoreSlug = keyof typeof DEAL_STORES;

export function dealStoreSlug(value: string): DealStoreSlug | undefined {
  return Object.hasOwn(DEAL_STORES, value) ? (value as DealStoreSlug) : undefined;
}

function storeDealsQuery(
  storeKey: SQL,
  deals = saleOffer,
  options: Parameters<typeof offerQuery>[1] = {},
) {
  return offerQuery(sql`s.store_key = ${storeKey} AND ${deals}`, {
    ...options,
    order: storeOfferOrder,
  });
}

export type DealsCursor = { offset: number; at: string };

export async function loadCatalogDealsPage(
  db: Db,
  slug?: string,
  store?: DealStoreSlug,
  freeOnly = false,
  maxUsdCents?: number,
  lowOnly = false,
  cursor?: DealsCursor,
) {
  if (maxUsdCents !== undefined && (slug !== undefined || store !== undefined)) {
    throw new TypeError("A USD price ceiling requires an all-store deals query");
  }
  const price = freeOnly ? sql`d.price_minor = 0` : saleOffer;
  const deals = lowOnly ? sql`${price} AND d.is_historical_low` : price;
  // Keep the first statement's cutoff (including PostgreSQL microseconds) so expiry
  // between quote batches cannot move an unseen offer ahead of the offset.
  const offset = cursor?.offset ?? 0;
  const at = cursor ? sql`${cursor.at}::timestamptz` : catalogTime;
  const fields = sql`${offerColumns}, ${at}::text AS "pageAt"`;
  const options = { at, fields, offset };
  const query = slug
    ? offerQuery(sql`g.slug = ${slug}`, options)
    : store
      ? storeDealsQuery(sql`${DEAL_STORES[store].key}`, deals, options)
      : hubOfferQuery(
          maxUsdCents === undefined
            ? deals
            : sql`${deals} AND d.currency = 'USD' AND d.price_minor <= ${maxUsdCents}`,
          offset,
          at,
          fields,
        );
  const rows = await db.execute<Offer & { pageAt: string }>(query);
  return {
    deals: rows.flatMap(renderOffer),
    next:
      rows.length === CATALOG_OFFER_LIMIT
        ? { offset: offset + CATALOG_OFFER_LIMIT, at: rows[0]!.pageAt }
        : null,
  };
}

export async function loadCatalogDeals(
  db: Db,
  slug?: string,
  store?: DealStoreSlug,
  freeOnly = false,
  maxUsdCents?: number,
  lowOnly = false,
) {
  const page = await loadCatalogDealsPage(db, slug, store, freeOnly, maxUsdCents, lowOnly);
  return page.deals;
}

/**
 * Steam sales for the /games shelves. `historicalLowMinor` is the lowest US price we recorded for the
 * game on Steam, shared by all its Steam apps.
 */
export async function loadDiscoveryOffers(db: Db) {
  const rows = await db.execute<Offer>(storeDealsQuery(sql`${DEAL_STORES.steam.key}`));
  return rows.flatMap((row) =>
    renderOffer(row).map((deal) => ({ ...deal, historicalLowMinor: row.historical_low_cents })),
  );
}

export type DiscoveryOffer = Awaited<ReturnType<typeof loadDiscoveryOffers>>[number];

export async function loadCatalogStoreDeals(db: Db) {
  const stores = Object.entries(DEAL_STORES);
  const keys = sql.join(
    stores.map(([, { key }]) => sql`(${key}::text)`),
    sql`, `,
  );
  const rows = await db.execute<Offer>(sql`
    SELECT offer.* FROM (VALUES ${keys}) AS stores(key)
    CROSS JOIN LATERAL (${storeDealsQuery(sql`stores.key`)}) offer
    ORDER BY offer."storeKey", offer.game, offer.id`);
  return stores.map(([store, { key }]) => ({
    store,
    deals: rows.filter((offer) => offer.storeKey === key).flatMap(renderOffer),
  }));
}

export async function loadSponsoredDeal(db: Db, id: string) {
  const [offer] = await db.execute<Offer>(offerQuery(sql`d.id = ${id}`));
  if (!offer) return null;
  const link = offerLink(offer);
  return link?.sponsored ? { href: link.href, slug: offer.slug, store: offer.storeKey } : null;
}

export type CatalogDeal = Awaited<ReturnType<typeof loadCatalogDeals>>[number] & {
  regularPrice?: string | null;
  percentOff?: number | null;
  /** When a discount added from an older quote expires, at or before `validUntil`. */
  discountUntil?: string;
};

const publishedGames = sql`allowlisted AND fetched_at IS NOT NULL`;

export async function publishedGameTitle(db: Db, slug: string): Promise<string | null> {
  const [game] = await db.execute<{ name: string }>(
    sql`SELECT name FROM games WHERE slug = ${slug} AND ${publishedGames}`,
  );
  return game?.name ?? null;
}

export async function readCatalogGameFacts(db: Db, slug: string) {
  const [game] = await db.execute<{
    name: string;
    summary: string | null;
    platforms: string[];
    genres: string[];
    release_date: string | null;
    developers: GameDetails["developers"] | null;
    publishers: GameDetails["publishers"] | null;
    igdb_slug: unknown;
  }>(sql`
    SELECT name, summary, platforms, genres, release_date::text,
      details->'developers' AS developers, details->'publishers' AS publishers,
      details->'igdbSlug' AS igdb_slug
    FROM games WHERE slug = ${slug} AND ${publishedGames}`);
  if (!game?.name) return null;
  return {
    name: game.name,
    summary: game.summary && breakSqlVerbs(game.summary),
    platforms: game.platforms,
    genres: game.genres,
    releaseDate: game.release_date,
    developers: game.developers ?? [],
    publishers: game.publishers ?? [],
    igdbUrl: igdbGameUrl(game.igdb_slug),
  };
}

export async function countCatalogGames(db: Db) {
  const [result] = await db.execute<{ total: number }>(
    sql`SELECT count(*)::int AS total FROM games WHERE ${publishedGames}`,
  );
  return result?.total ?? 0;
}

export async function listVerifiedGameSlugs(db: Db, page: number) {
  return await db.execute<{ slug: string }>(sql`
    SELECT slug FROM games WHERE ${publishedGames}
    ORDER BY slug LIMIT ${CATALOG_SITEMAP_SIZE} OFFSET ${(page - 1) * CATALOG_SITEMAP_SIZE}`);
}

export async function listPublishedGameGenres(db: Db, genres: readonly string[]) {
  if (!genres.length) return [];
  const allowed = sql.join(
    genres.map((genre) => sql`${genre}`),
    sql`, `,
  );
  return await db.execute<{ genre: string }>(sql`
    SELECT DISTINCT tag.genre FROM games
    CROSS JOIN LATERAL unnest(games.genres) AS tag(genre)
    WHERE ${publishedGames} AND tag.genre IN (${allowed})`);
}

export async function listPublishedGameThemes(db: Db) {
  const rows = await db.execute<{ theme: string }>(sql`
    SELECT DISTINCT value #>> '{}' AS theme FROM games
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(details->'themes') = 'array'
        THEN details->'themes' ELSE '[]'::jsonb END
    ) AS themes(value)
    WHERE ${publishedGames} AND jsonb_typeof(value) = 'string'`);
  return rows.map(({ theme }) => theme).filter(isGamesFilterLabel);
}

export async function listCatalogGames(db: Db, page: number) {
  return await db.execute<{ slug: string; name: string }>(sql`
    SELECT slug, name FROM games WHERE ${publishedGames}
    ORDER BY slug LIMIT ${CATALOG_DIRECTORY_SIZE + 1} OFFSET ${(page - 1) * CATALOG_DIRECTORY_SIZE}`);
}
