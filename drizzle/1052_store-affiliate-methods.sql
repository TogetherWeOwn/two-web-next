ALTER TABLE "store_affiliate_configs" ADD COLUMN "link_method" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "store_affiliate_configs" ADD COLUMN "param_name" text;--> statement-breakpoint
ALTER TABLE "store_affiliate_configs" ADD COLUMN "link_template" text;--> statement-breakpoint
ALTER TABLE "store_affiliate_configs" ADD COLUMN "product_hosts" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "store_affiliate_configs" ADD CONSTRAINT "store_affiliate_configs_link_valid" CHECK (coalesce(CASE "store_affiliate_configs"."link_method" WHEN 'none' THEN true
        WHEN 'param' THEN "store_affiliate_configs"."param_name" ~ '^[A-Za-z][A-Za-z0-9_-]{0,31}$' AND "store_affiliate_configs"."param_name" !~* '^utm_'
        WHEN 'network_template' THEN char_length("store_affiliate_configs"."link_template") BETWEEN 1 AND 1024
        ELSE false END, false));--> statement-breakpoint
ALTER TABLE "store_affiliate_configs" ADD CONSTRAINT "store_affiliate_configs_hosts_bounded" CHECK (cardinality("store_affiliate_configs"."product_hosts") <= 16);--> statement-breakpoint
UPDATE store_affiliate_configs SET link_method = 'param', param_name = 'partner',
  product_hosts = '{humblebundle.com,www.humblebundle.com}' WHERE store_key = 'humble-bundle';--> statement-breakpoint
UPDATE store_affiliate_configs SET product_hosts = '{store.steampowered.com}' WHERE store_key = 'steam';--> statement-breakpoint
UPDATE store_affiliate_configs SET product_hosts = '{2game.com,www.2game.com}' WHERE store_key = '2game';--> statement-breakpoint
INSERT INTO store_affiliate_configs (store_key, name, network, enabled, product_hosts) VALUES
  ('epic', 'Epic Games Store', 'direct', false, '{store.epicgames.com}'),
  ('gog', 'GOG', 'direct', false, '{www.gog.com}'),
  ('fanatical', 'Fanatical', 'direct', false, '{www.fanatical.com}'),
  ('gmg', 'Green Man Gaming', 'direct', false, '{www.greenmangaming.com}'),
  ('battlenet', 'Battle.net', 'direct', false,
    '{us.shop.battle.net,eu.shop.battle.net,kr.shop.battle.net,tw.shop.battle.net}'),
  ('ea', 'EA', 'direct', false, '{www.ea.com}'),
  ('ubisoft', 'Ubisoft Store', 'direct', false, '{store.ubisoft.com}'),
  ('xbox', 'Microsoft Store', 'direct', false, '{www.xbox.com}'),
  ('psn', 'PlayStation Store', 'direct', false, '{store.playstation.com}'),
  ('eshop', 'Nintendo eShop', 'direct', false, '{www.nintendo.com,ec.nintendo.com}')
ON CONFLICT (store_key) DO NOTHING;--> statement-breakpoint
GRANT INSERT ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (link_method) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (param_name) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (link_template) ON TABLE public.store_affiliate_configs TO two_web_app;--> statement-breakpoint
GRANT UPDATE (product_hosts) ON TABLE public.store_affiliate_configs TO two_web_app;
