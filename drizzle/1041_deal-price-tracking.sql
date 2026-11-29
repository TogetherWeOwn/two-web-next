ALTER TABLE "game_deals" ADD COLUMN "affiliate_url" text;--> statement-breakpoint
ALTER TABLE "game_deals" ADD COLUMN "is_discounted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "game_deals" ADD COLUMN "historical_low_cents" integer;--> statement-breakpoint
ALTER TABLE "game_deals" ADD COLUMN "is_historical_low" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "game_deals" ADD CONSTRAINT "game_deals_low_valid" CHECK (("game_deals"."historical_low_cents" IS NULL AND NOT "game_deals"."is_historical_low") OR
        ("game_deals"."historical_low_cents" IS NOT NULL
         AND "game_deals"."historical_low_cents" BETWEEN 0 AND "game_deals"."price_minor"
         AND "game_deals"."is_historical_low" = ("game_deals"."price_minor" = "game_deals"."historical_low_cents")));--> statement-breakpoint
WITH lows AS (
  SELECT d.igdb_id, d.store_key, d.currency, min(least(d.price_minor, h.price_minor)) AS cents
  FROM game_deals AS d LEFT JOIN game_price_history AS h ON h.deal_id = d.id
  GROUP BY d.igdb_id, d.store_key, d.currency
)
UPDATE game_deals AS d
SET historical_low_cents = lows.cents, is_historical_low = d.price_minor = lows.cents
FROM lows
WHERE (d.igdb_id, d.store_key, d.currency) = (lows.igdb_id, lows.store_key, lows.currency);--> statement-breakpoint
INSERT INTO store_affiliate_configs (store_key, name, network, enabled)
VALUES ('steam', 'Steam', 'steam', true);--> statement-breakpoint
GRANT UPDATE (enabled) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (affiliate_tag) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (utm_template) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (updated_at) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT INSERT ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (price_minor) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (product_url) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (affiliate_url) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (is_discounted) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (observed_at) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (valid_until) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (historical_low_cents) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT UPDATE (is_historical_low) ON TABLE public.game_deals TO two_web_app;--> statement-breakpoint
GRANT INSERT ON TABLE public.game_price_history TO two_web_app;
