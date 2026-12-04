-- The owner's affiliate accounts. Humble Bundle goes live through its Impact
-- deep link; a feed row's own Impact link still takes precedence. Every other
-- program stays disabled until its approval and IDs arrive (see
-- docs/deals-operations.md). No keyshops or grey-market stores.
UPDATE store_affiliate_configs SET link_method = 'network_template',
  link_template = 'https://humblebundleinc.sjv.io/c/4850778/2059850/25796?u={url_encoded}'
WHERE store_key = 'humble-bundle';--> statement-breakpoint
UPDATE store_affiliate_configs SET network = 'cj' WHERE store_key IN ('gog', 'fanatical');--> statement-breakpoint
UPDATE store_affiliate_configs SET network = 'impact' WHERE store_key IN ('gmg', 'ubisoft', 'eshop');--> statement-breakpoint
INSERT INTO store_affiliate_configs (store_key, name, network, enabled, product_hosts) VALUES
  ('indiegala', 'IndieGala', 'direct', false, '{www.indiegala.com}'),
  ('gamersgate', 'GamersGate', 'cj', false, '{www.gamersgate.com}'),
  ('voidu', 'Voidu', 'cj', false, '{www.voidu.com}'),
  ('guildwars2', 'Guild Wars 2', 'cj', false, '{www.guildwars2.com}')
ON CONFLICT (store_key) DO NOTHING;
