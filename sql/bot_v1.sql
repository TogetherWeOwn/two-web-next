-- TWO Bot's read contract. Add columns at the end of a view. Create bot_v2
-- for a removed, renamed, reordered, or retyped column or a breaking semantic
-- change. The protected database owner applies this file as one transaction.
BEGIN;
SET LOCAL search_path = pg_catalog;

DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'two_bot_reader') THEN
    CREATE ROLE two_bot_reader NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles AS r
    WHERE r.rolname = 'two_bot_reader'
      AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
           OR EXISTS (SELECT 1 FROM pg_auth_members AS m WHERE m.member = r.oid))
  ) THEN
    RAISE EXCEPTION 'two_bot_reader must be a dedicated role without elevated privileges or memberships';
  END IF;
END
$role$;

CREATE SCHEMA IF NOT EXISTS bot_v1;
CREATE TABLE IF NOT EXISTS bot_v1._contract_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  applied_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  steam_linking_enabled boolean NOT NULL DEFAULT false
);
INSERT INTO bot_v1._contract_state DEFAULT VALUES ON CONFLICT (singleton) DO NOTHING;

CREATE OR REPLACE VIEW bot_v1.member_steam_link WITH (security_barrier = true) AS
SELECT u.id AS discord_user_id,
       l.steam_id64,
       l.verified_at AS linked_at,
       l.profile_public,
       l.last_synced_at
FROM public.member_steam_links AS l
JOIN public.users AS u ON u.id = l.member_id
LEFT JOIN public.profiles AS p ON p.user_id = u.id
WHERE l.sync_opt_in = true
  AND u.member = true
  AND p.community_game_snapshots_opt_out IS NOT TRUE
  AND (SELECT s.steam_linking_enabled FROM bot_v1._contract_state AS s WHERE s.singleton);

CREATE OR REPLACE VIEW bot_v1.member_steam_games WITH (security_barrier = true) AS
SELECT l.discord_user_id,
       g.app_id,
       g.playtime_minutes AS playtime_forever_min,
       g.playtime_2w_minutes AS playtime_2w_min,
       g.last_played_at
FROM public.member_steam_games AS g
JOIN bot_v1.member_steam_link AS l ON l.discord_user_id = g.member_id;

CREATE OR REPLACE VIEW bot_v1.contract_meta AS
SELECT 'bot_v1'::text AS version, s.applied_at
FROM bot_v1._contract_state AS s WHERE s.singleton;

REVOKE ALL ON SCHEMA bot_v1 FROM PUBLIC, two_bot_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA bot_v1 FROM PUBLIC, two_bot_reader;
GRANT USAGE ON SCHEMA bot_v1 TO two_bot_reader;
GRANT SELECT ON bot_v1.member_steam_link, bot_v1.member_steam_games, bot_v1.contract_meta TO two_bot_reader;

DO $rights$
BEGIN
  -- Fail the installation if an existing role, owner, PUBLIC grant, or column
  -- grant would let this reader bypass the views.
  IF EXISTS (
    SELECT 1 FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'drizzle', 'bot_v1') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND (has_table_privilege('two_bot_reader', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
           OR has_any_column_privilege('two_bot_reader', c.oid, 'INSERT,UPDATE,REFERENCES')
           OR ((n.nspname <> 'bot_v1' OR c.relname NOT IN ('member_steam_link', 'member_steam_games', 'contract_meta'))
               AND has_any_column_privilege('two_bot_reader', c.oid, 'SELECT')))
  ) OR EXISTS (
    SELECT 1 FROM pg_namespace AS n
    WHERE n.nspname IN ('public', 'drizzle', 'bot_v1')
      AND has_schema_privilege('two_bot_reader', n.oid, 'CREATE')
  ) OR has_database_privilege('two_bot_reader', current_database(), 'CREATE')
  THEN
    RAISE EXCEPTION 'two_bot_reader has privileges outside the bot_v1 read contract';
  END IF;
END
$rights$;
COMMIT;
