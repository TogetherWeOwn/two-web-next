import { sql } from "drizzle-orm";
import { dbFor } from "../admin/db";
import type { Db } from "../db";
import type { storeAffiliateConfigs } from "../db/catalog-schema";
import type { Env } from "../env";
import { affiliateProductUrl } from "./affiliate";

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
    stale: boolean;
  }>(sql`
    SELECT igdb_id, name, summary, coalesce(stale_at <= now(), true) AS stale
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
  return game.name ? { name: game.name, summary: game.summary } : null;
}

type Offer = Pick<
  typeof storeAffiliateConfigs.$inferSelect,
  "storeKey" | "network" | "name" | "enabled" | "affiliateTag" | "utmTemplate"
> & {
  id: string;
  game: string;
  price_minor: number;
  currency: string;
  product_url: string;
};

export async function loadCatalogDeals(db: Db) {
  const rows = await db.execute<Offer>(sql`
    SELECT d.id, g.name AS game, d.price_minor, d.currency, d.product_url,
      s.name, s.store_key AS "storeKey", s.network, s.enabled,
      s.affiliate_tag AS "affiliateTag", s.utm_template AS "utmTemplate"
    FROM game_deals d JOIN games g USING (igdb_id) JOIN store_affiliate_configs s USING (store_key)
    WHERE g.allowlisted AND g.fetched_at IS NOT NULL AND s.enabled
      AND d.observed_at <= now() AND d.valid_until > now()
    ORDER BY g.name, d.id LIMIT 100`);

  return rows.flatMap((offer) => {
    const href = affiliateProductUrl(offer.product_url, offer);
    if (!href) return [];
    const format = new Intl.NumberFormat("en", {
      style: "currency",
      currency: offer.currency,
      currencyDisplay: "code",
    });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    const price = format.format(offer.price_minor / 10 ** digits);
    return [{ id: offer.id, game: offer.game, store: offer.name, href, price }];
  });
}
