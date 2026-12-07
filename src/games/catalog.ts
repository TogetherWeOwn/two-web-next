import { sql } from "drizzle-orm";
import { dbFor } from "../admin/db";
import type { Db } from "../db";
import type { Env } from "../env";
import { type AffiliateConfig, affiliateProductUrl, HUMBLE_STORE_KEY } from "./affiliate";
import { isGamesFilterLabel } from "./browse-filters";
import { type CommunityCounts, communityCounts } from "./community-counts";
import { type GameDetails, igdbSlug } from "./igdb-details";
import { cachedIgdbCover } from "./igdb-images";
import { gameRankDisplay, gameRankSnapshot, type ScopedRankRow } from "./rank-display";
import { breakSqlVerbs } from "./sql-verbs";
import { logFailure, type SteamStoreExtras } from "./store-extras";
import { type SteamPopularity, steamPopularity } from "./worldwide-popularity";

export const CATALOG_SITEMAP_SIZE = 1000;
export const CATALOG_DIRECTORY_SIZE = 100;
// Rendered as a literal so the planner sees the bound, not a bind parameter.
const CATALOG_OFFER_LIMIT = sql.raw("100");

export async function catalogDb(env: Env): Promise<Db> {
  const db = await dbFor({ env });
  if (!db) throw new Error("Game catalog DB unavailable");
  return db;
}

type CatalogGameOptions = {
  includeOffers?: boolean;
  countView?: boolean;
  includeSteamStore?: boolean;
  rankScope?: "global" | "community";
  enqueueHydration?: boolean;
};

export async function loadCatalogGame(
  db: Db,
  slug: string,
  background: (work: Promise<unknown>) => void,
  {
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
      (details IS NULL OR stale_at <= now()) AS stale, ${communityCounts} AS community,
      ${steamPopularity} AS steam_popularity,
      ${includeOffers ? sql`(SELECT json_agg(offer) FROM (${offerQuery(sql`g.igdb_id = game.igdb_id`)}) offer)` : sql`NULL`} AS offers,
      ${relatedGames} AS related,
      ${rankScope ? gameRankSnapshot(rankScope === "community") : sql`NULL`} AS ranks,
      ${steam ? steamStoreDetails : sql`NULL`} AS steam_store
    FROM games game WHERE slug = ${slug} AND allowlisted`);
  const [game] = await read(includeSteamStore).catch((failure) => {
    if (!includeSteamStore) throw failure;
    // Steam is optional. Retry the required read without it before any writes.
    logFailure("steam_read", failure);
    return read(false);
  });
  if (!game) return null;
  if (enqueueHydration && game.stale) {
    // Recheck eligibility in the write so revocation and refresh can race safely.
    background(
      db.execute(sql`INSERT INTO igdb_sync_queue (igdb_id)
      SELECT igdb_id FROM games WHERE igdb_id = ${game.igdb_id}
      AND allowlisted AND (details IS NULL OR stale_at <= now())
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
  const { data: providerSlug } = igdbSlug.safeParse(game.details?.igdbSlug);
  const steamAppId = game.steam_app_id == null ? null : Number(game.steam_app_id);
  return {
    igdbId: game.igdb_id,
    name: game.name,
    ...(providerSlug ? { igdbUrl: `https://www.igdb.com/games/${providerSlug}` } : {}),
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

// Published games that share the most genres, then a per-page hash order so
// ties spread links across the catalog instead of favouring the alphabet.
const relatedCandidate = sql`other.allowlisted AND other.fetched_at IS NOT NULL AND other.igdb_id <> game.igdb_id`;
const sharedGenres = sql`cardinality(ARRAY(SELECT unnest(other.genres) INTERSECT SELECT unnest(game.genres)))`;
// INTERSECT counts a shared NULL, while the GIN-backed overlap operator ignores it.
const hasNullGenre = sql`EXISTS (SELECT 1 FROM unnest(game.genres) AS genre(value) WHERE value IS NULL)`;
// The fill runs only when matches contains fewer than six rows. It then
// contains every positive match, or none when NULLs require exact scoring.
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

type Offer = AffiliateConfig & {
  name: string;
  id: string;
  game: string;
  slug: string;
  cover_url: string | null;
  price_minor: number;
  currency: string;
  product_url: string;
  affiliate_url: string | null;
  historical_low_cents: number | null;
  is_historical_low: boolean;
  observed_at: Date | string;
  valid_until: Date | string;
};

function offerLink(offer: Offer) {
  const href = affiliateProductUrl(offer.product_url, offer, offer.affiliate_url);
  // Any configured affiliate method is disclosed and routed as sponsored.
  const sponsored = offer.storeKey === HUMBLE_STORE_KEY || offer.linkMethod !== "none";
  return href ? { href, sponsored } : null;
}

const liveStore = sql`s.enabled
  AND (s.store_key, s.network) IN ((${HUMBLE_STORE_KEY}, 'humble'), ('steam', 'steam'), ('2game', '2game'), ('indiegala', 'direct'))
  AND (s.store_key <> 'indiegala' OR (s.link_method = 'param' AND s.param_name = 'ref'
    AND s.affiliate_tag IS NOT NULL))`;

const currentOffer = sql`d.observed_at <= now() AND d.valid_until > now()
  AND (s.store_key <> ${HUMBLE_STORE_KEY} OR d.affiliate_url IS NOT NULL OR s.affiliate_tag IS NOT NULL
    OR s.link_method = 'network_template')`;

// An offer from game_deals d and store_affiliate_configs s that the site may show now.
export const liveOffer = sql`${liveStore} AND ${currentOffer}`;

const offerColumns = sql`d.id, g.name AS game, g.slug, g.cover_url, d.price_minor, d.currency, d.product_url,
      d.affiliate_url,
      d.historical_low_cents, d.is_historical_low, d.observed_at, d.valid_until,
      s.name, s.store_key AS "storeKey", s.network, s.enabled,
      s.affiliate_tag AS "affiliateTag", s.utm_template AS "utmTemplate",
      s.link_method AS "linkMethod", s.param_name AS "paramName",
      s.link_template AS "linkTemplate", s.product_hosts AS "productHosts"`;

const publishedOfferGame = sql`g.allowlisted AND g.fetched_at IS NOT NULL`;

const saleOffer = sql`(d.is_discounted OR d.price_minor = 0)`;
const storeOfferOrder = sql`g.name, d.id`;

function offerQuery(
  filter: ReturnType<typeof sql>,
  order = sql`row_number() OVER (PARTITION BY s.store_key ORDER BY ${storeOfferOrder}), s.store_key`,
) {
  return sql`
    SELECT ${offerColumns}
    FROM game_deals d JOIN games g USING (igdb_id) JOIN store_affiliate_configs s USING (store_key)
    WHERE ${publishedOfferGame} AND ${liveOffer} AND ${filter}
    ORDER BY ${order}
    LIMIT ${CATALOG_OFFER_LIMIT}`;
}

function hubOfferQuery(filter: ReturnType<typeof sql>) {
  // An offer past a store's first 100 already has 100 offers ahead of it in
  // the interleave. Apply the same eligibility and ordering before both limits.
  return sql`
    SELECT offer.*
    FROM store_affiliate_configs s
    CROSS JOIN LATERAL (
      SELECT ${offerColumns}
      FROM game_deals d JOIN games g USING (igdb_id)
      WHERE d.store_key = s.store_key AND ${publishedOfferGame} AND ${currentOffer} AND ${filter}
      ORDER BY ${storeOfferOrder}
      LIMIT ${CATALOG_OFFER_LIMIT}
    ) offer
    WHERE ${liveStore}
    ORDER BY row_number() OVER (PARTITION BY offer."storeKey" ORDER BY offer.game, offer.id), offer."storeKey"
    LIMIT ${CATALOG_OFFER_LIMIT}`;
}

/** Lowest USD price among the verified offers on each requested game detail page. */
export async function lowestGamePrices(db: Db, slugs: readonly string[]) {
  const prices = new Map<string, number>();
  if (!slugs.length) return prices;

  // Use the detail page's bounded candidate set so a card only advertises an
  // offer its destination can show. Currency is applied after that bound.
  const offers = await db.execute<Offer>(sql`
    SELECT offer.* FROM games page_game
    CROSS JOIN LATERAL (${offerQuery(sql`g.igdb_id = page_game.igdb_id`)}) offer
    WHERE page_game.slug IN (${sql.join(
      slugs.map((slug) => sql`${slug}`),
      sql`, `,
    )})
      AND offer.currency = 'USD'`);
  for (const offer of offers) {
    const previous = prices.get(offer.slug);
    if ((previous === undefined || offer.price_minor < previous) && offerLink(offer)) {
      prices.set(offer.slug, offer.price_minor);
    }
  }
  return prices;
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

/** Store landing pages under /deals?store=<slug>; only stores the launch seed enables. */
export const DEAL_STORES = {
  humble: { key: HUMBLE_STORE_KEY, name: "Humble Bundle" },
  steam: { key: "steam", name: "Steam" },
} as const;
export type DealStoreSlug = keyof typeof DEAL_STORES;

export function dealStoreSlug(value: string): DealStoreSlug | undefined {
  return Object.hasOwn(DEAL_STORES, value) ? (value as DealStoreSlug) : undefined;
}

function storeDealsQuery(storeKey: ReturnType<typeof sql>, deals = saleOffer) {
  return offerQuery(sql`s.store_key = ${storeKey} AND ${deals}`, storeOfferOrder);
}

export async function loadCatalogDeals(
  db: Db,
  slug?: string,
  store?: DealStoreSlug,
  freeOnly = false,
) {
  const deals = freeOnly ? sql`d.price_minor = 0` : saleOffer;
  const query = slug
    ? offerQuery(sql`g.slug = ${slug}`)
    : store
      ? storeDealsQuery(sql`${DEAL_STORES[store].key}`, deals)
      : hubOfferQuery(deals);
  return (await db.execute<Offer>(query)).flatMap(renderOffer);
}

export async function loadCatalogStoreDeals(db: Db) {
  const stores = Object.entries(DEAL_STORES);
  const keys = sql.join(
    stores.map(([, { key }]) => sql`(${key}::text)`),
    sql`, `,
  );
  // Give each store the same ordered candidate limit as its public page.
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

export type CatalogDeal = Awaited<ReturnType<typeof loadCatalogDeals>>[number];

const publishedGames = sql`allowlisted AND fetched_at IS NOT NULL`;

export async function publishedGameTitle(db: Db, slug: string): Promise<string | null> {
  const [game] = await db.execute<{ name: string }>(
    sql`SELECT name FROM games WHERE slug = ${slug} AND ${publishedGames}`,
  );
  return game?.name ?? null;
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
