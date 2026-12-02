-- Launch catalog for the public deals hub and game pages. IGDB slugs and
-- numeric IDs come from Wikidata (P5794 with its P9043 qualifier), matched to
-- each game's live Steam store page by Steam app ID (P1733). The IGDB job fills
-- the metadata; a page stays unpublished until IGDB has returned its game.
-- Existing rows keep their curation.
INSERT INTO games (igdb_id, slug, allowlisted) VALUES
  (26226, 'celeste', true),
  (9061, 'cuphead', true),
  (1877, 'cyberpunk-2077', true),
  (11133, 'dark-souls-iii', true),
  (26855, 'dead-cells', true),
  (27134, 'deep-rock-galactic', true),
  (141540, 'disco-elysium-the-final-cut', true),
  (17832, 'dont-starve-together', true),
  (7046, 'factorio', true),
  (125624, 'grounded', true),
  (151665, 'palworld', true),
  (27082, 'raft', true),
  (25076, 'red-dead-redemption-2', true),
  (9789, 'rimworld', true),
  (28512, 'risk-of-rain-2', true),
  (3277, 'rust', true),
  (11137, 'sea-of-thieves', true),
  (76882, 'sekiro-shadows-die-twice', true),
  (40477, 'slay-the-spire', true),
  (127346, 'sons-of-the-forest', true),
  (17000, 'stardew-valley', true),
  (9254, 'subnautica', true),
  (1879, 'terraria', true),
  (7504, 'the-forest', true),
  (1942, 'the-witcher-3-wild-hunt', true),
  (12517, 'undertale', true),
  (104967, 'valheim', true)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO igdb_sync_queue (igdb_id)
SELECT igdb_id FROM games
WHERE allowlisted AND fetched_at IS NULL AND igdb_id IN (26226, 9061, 1877, 11133, 26855, 27134, 141540, 17832, 7046, 125624, 151665, 27082, 25076, 9789, 28512, 3277, 11137, 76882, 40477, 127346, 17000, 9254, 1879, 7504, 1942, 12517, 104967)
ON CONFLICT DO NOTHING;
