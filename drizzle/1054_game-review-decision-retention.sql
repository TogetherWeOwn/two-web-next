-- The runtime can expire review decisions without a general activity_log DELETE grant.
CREATE FUNCTION "public"."prune_game_review_decisions"(cutoff timestamptz) RETURNS integer
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
    WITH expired AS (
      SELECT id FROM "public"."activity_log"
      WHERE description = 'admin.game-reviews.decide'
        AND created_at < LEAST(
          cutoff, ((clock_timestamp() AT TIME ZONE 'UTC') - interval '36 months') AT TIME ZONE 'UTC'
        )
        AND cutoff IS NOT NULL
      ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED
    ), deleted AS (
      DELETE FROM "public"."activity_log" WHERE id IN (SELECT id FROM expired) RETURNING 1
    )
    SELECT count(*)::integer FROM deleted;
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "public"."prune_game_review_decisions"(timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "public"."prune_game_review_decisions"(timestamptz) TO "two_web_app";
