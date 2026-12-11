import type postgres from "postgres";
import { PER_REQUEST_STATEMENT_TIMEOUT_LOCAL } from "../db/connection";

export const DEAL_STORES = ["humble-bundle", "steam", "2game", "indiegala"] as const;
export type DealStore = (typeof DEAL_STORES)[number];

export type StorePrice = {
  offerKey: string;
  igdbId: number;
  priceMinor: number;
  productUrl: string;
  affiliateUrl?: string;
  discounted: boolean;
  validUntil: Date;
};

export async function recordStorePrices(
  sql: postgres.Sql,
  store: DealStore,
  observedAt: Date,
  prices: readonly StorePrice[],
): Promise<number> {
  if (!prices.length) return 0;
  return sql.begin(async (tx) => {
    await tx.unsafe(PER_REQUEST_STATEMENT_TIMEOUT_LOCAL);
    // Serialize one store's writes and discard work started before a config change.
    const [config] = await tx`select store_key from store_affiliate_configs
      where store_key = ${store} and enabled and updated_at <= ${observedAt}
        and ${observedAt}::timestamptz <= now() + interval '5 minutes'
      for update`;
    if (!config) return 0;

    const rows = prices.map((price) => ({
      offer_key: price.offerKey,
      igdb_id: price.igdbId,
      price_minor: price.priceMinor,
      product_url: price.productUrl,
      affiliate_url: price.affiliateUrl ?? null,
      is_discounted: price.discounted,
      valid_until: price.validUntil.toISOString(),
    }));
    const accepted = await tx<{ igdb_id: number }[]>`
      with accepted as (
        insert into game_deals
          (igdb_id, store_key, offer_key, currency, price_minor, product_url, affiliate_url,
           is_discounted, observed_at, valid_until, historical_low_cents, is_historical_low)
        select p.igdb_id, ${store}, p.offer_key, 'USD', p.price_minor, p.product_url, p.affiliate_url,
               p.is_discounted, ${observedAt}, p.valid_until, p.price_minor, true
        from jsonb_to_recordset(${tx.json(rows)}) as p
          (offer_key text, igdb_id int, price_minor int, product_url text, affiliate_url text,
           is_discounted boolean, valid_until timestamptz)
        join games as g on g.igdb_id = p.igdb_id and g.allowlisted
        on conflict (store_key, offer_key, currency) do update
        set price_minor = excluded.price_minor, product_url = excluded.product_url,
            affiliate_url = excluded.affiliate_url, is_discounted = excluded.is_discounted,
            observed_at = excluded.observed_at, valid_until = excluded.valid_until,
            historical_low_cents = least(game_deals.historical_low_cents, excluded.price_minor),
            is_historical_low = excluded.price_minor <= coalesce(
              game_deals.historical_low_cents, excluded.price_minor)
        where game_deals.observed_at < excluded.observed_at and game_deals.igdb_id = excluded.igdb_id
        returning id, igdb_id, observed_at, price_minor
      ), recorded as (
        insert into game_price_history (deal_id, observed_at, price_minor)
        select a.id, a.observed_at, a.price_minor from accepted as a
        -- The statement snapshot sees the deal before the upsert, under the store lock.
        left join game_deals as previous on previous.id = a.id
        where previous.price_minor is distinct from a.price_minor
      )
      select igdb_id from accepted`;
    if (!accepted.length) return 0;

    // Carry the low across replacement SKUs for the same game, store and currency.
    await tx`with lows as (
        select igdb_id, min(historical_low_cents) as cents
        from game_deals
        where store_key = ${store} and currency = 'USD'
          and igdb_id in ${tx(accepted.map(({ igdb_id }) => igdb_id))}
        group by igdb_id
      )
      update game_deals as d
      set historical_low_cents = lows.cents, is_historical_low = d.price_minor = lows.cents
      from lows where d.store_key = ${store} and d.currency = 'USD' and d.igdb_id = lows.igdb_id
        and d.historical_low_cents is distinct from lows.cents`;
    return accepted.length;
  });
}
