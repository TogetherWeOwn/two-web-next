import { expect, it, vi } from "vitest";
import { loadCatalogGame } from "../src/games/catalog";
import { createJobsFixture } from "./helpers/jobs-db";

it.skipIf(!process.env.DATABASE_URL)(
  "a later catalog read in the same transaction sees the replacement price and drops expired offers and reviews",
  async () => {
    const { db, client: writer, dispose } = await createJobsFixture(process.env.DATABASE_URL!);
    try {
      await writer`insert into games
        (igdb_id, slug, name, allowlisted, steam_app_id, fetched_at, stale_at, details)
        values (1, 'alpha', 'Alpha', true, 440, now(), now() + interval '1 day', '{}')`;
      await writer`insert into game_steam_apps (app_id, review_total, review_positive, reviews_fetched_at)
        values (440, 10, 9, now())`;
      await writer`insert into game_deals
        (igdb_id, store_key, offer_key, currency, price_minor, product_url, observed_at, valid_until)
        select 1, 'steam', offer, 'USD', cents, 'https://store.steampowered.com/app/440',
          now() - interval '1 hour', now() + interval '1 hour'
        from (values ('base', 2000), ('promo', 0)) as prices(offer, cents)`;

      await db.transaction(async (tx) => {
        const read = () => loadCatalogGame(tx, "alpha", vi.fn(), { includeOffers: true });
        const before = await read();
        expect(before?.deals.map((deal) => deal.amount).sort()).toEqual([0, 20]);
        expect(before?.steamPopularity?.reviews).toMatchObject({ total: 10, positive: 9 });

        // Put both cutoffs between the reads using the database clock, without a timed sleep.
        await writer`update game_deals set price_minor = 1500, observed_at = statement_timestamp()
          where offer_key = 'base'`;
        await writer`update game_deals set valid_until = statement_timestamp() where offer_key = 'promo'`;
        await writer`update game_steam_apps set reviews_fetched_at = statement_timestamp() - interval '24 hours'
          where app_id = 440`;

        const after = await read();
        expect.soft(after?.deals.map((deal) => deal.amount)).toEqual([15]);
        expect(after?.steamPopularity?.reviews).toBeNull();
      });
    } finally {
      await dispose();
    }
  },
);
