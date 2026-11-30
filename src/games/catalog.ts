import { sql } from "drizzle-orm";
import { dbFor } from "../admin/db";
import type { Db } from "../db";
import type { Env } from "../env";
import { type AffiliateConfig, affiliateProductUrl, HUMBLE_STORE_KEY } from "./affiliate";
import { merchantProductUrl } from "./deal-links";

const igdbCover =
  /^https:\/\/images\.igdb\.com\/igdb\/image\/upload\/t_cover_big\/[a-z0-9]{1,32}\.jpg$/;

function coverUrl(value: string | null): string | null {
  return value && igdbCover.test(value) ? value : null;
}

export async function catalogDb(env: Env): Promise<Db> {
  const db = await dbFor({ env });
  if (!db) throw new Error("Game catalog DB unavailable");
  return db;
}

export async function loadCatalogGame(
  db: Db,
  slug: string,
  background: (work: Promise<unknown>) => void,
) {
  const [game] = await db.execute<{
    igdb_id: number;
    name: string | null;
    summary: string | null;
    cover_url: string | null;
    platforms: string[];
    genres: string[];
    release_date: string | null;
    stale: boolean;
  }>(sql`
    SELECT igdb_id, name, summary, cover_url, platforms, genres, release_date::text,
      coalesce(stale_at <= now(), true) AS stale
    FROM games WHERE slug = ${slug} AND allowlisted`);
  if (!game) return null;
  if (game.stale) {
    // Recheck eligibility in the write so revocation and refresh can race safely.
    background(
      db.execute(sql`INSERT INTO igdb_sync_queue (igdb_id)
      SELECT igdb_id FROM games WHERE igdb_id = ${game.igdb_id}
      AND allowlisted AND (stale_at IS NULL OR stale_at <= now())
      ON CONFLICT DO NOTHING`),
    );
  }
  if (!game.name) return null;
  return {
    name: game.name,
    summary: game.summary,
    coverUrl: coverUrl(game.cover_url),
    platforms: game.platforms,
    genres: game.genres,
    releaseDate: game.release_date,
  };
}

type Offer = AffiliateConfig & {
  name: string;
  id: string;
  game: string;
  slug: string;
  cover_url: string | null;
  price_minor: number;
  currency: string;
  product_url: string;
  historical_low_cents: number | null;
  is_historical_low: boolean;
  observed_at: Date | string;
  valid_until: Date | string;
};

function offerLink(offer: Offer) {
  if (
    (offer.storeKey === "steam" && offer.network === "steam") ||
    (offer.storeKey === "2game" && offer.network === "2game")
  ) {
    const url = merchantProductUrl(offer.storeKey, offer.product_url);
    return url ? { href: url.href, sponsored: false } : null;
  }
  const href = affiliateProductUrl(offer.product_url, offer);
  return href ? { href, sponsored: true } : null;
}

export async function loadCatalogDeals(db: Db, slug?: string) {
  const rows = await db.execute<Offer>(sql`
    SELECT d.id, g.name AS game, g.slug, g.cover_url, d.price_minor, d.currency, d.product_url,
      d.historical_low_cents, d.is_historical_low, d.observed_at, d.valid_until,
      s.name, s.store_key AS "storeKey", s.network, s.enabled,
      s.affiliate_tag AS "affiliateTag", s.utm_template AS "utmTemplate"
    FROM game_deals d JOIN games g USING (igdb_id) JOIN store_affiliate_configs s USING (store_key)
    WHERE g.allowlisted AND g.fetched_at IS NOT NULL AND s.enabled
      AND (s.store_key, s.network) IN ((${HUMBLE_STORE_KEY}, 'humble'), ('steam', 'steam'), ('2game', '2game'))
      AND (s.store_key <> ${HUMBLE_STORE_KEY} OR s.affiliate_tag IS NOT NULL)
      AND d.observed_at <= now() AND d.valid_until > now()
      AND ${slug ? sql`g.slug = ${slug}` : sql`true`}
    ORDER BY row_number() OVER (PARTITION BY s.store_key ORDER BY g.name, d.id), s.store_key
    LIMIT 100`);

  return rows.flatMap((offer) => {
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
        coverUrl: coverUrl(offer.cover_url),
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
  });
}

export type CatalogDeal = Awaited<ReturnType<typeof loadCatalogDeals>>[number];

export async function listVerifiedGameSlugs(db: Db) {
  return await db.execute<{ slug: string }>(sql`
    SELECT slug FROM games WHERE allowlisted AND fetched_at IS NOT NULL
    ORDER BY slug LIMIT 1000`);
}
