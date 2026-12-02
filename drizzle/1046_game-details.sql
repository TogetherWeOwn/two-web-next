CREATE TYPE "public"."game_stat_scope" AS ENUM('global', 'community');--> statement-breakpoint
CREATE TABLE "game_member_stats" (
	"igdb_id" integer NOT NULL,
	"scope" "game_stat_scope" NOT NULL,
	"metric" text NOT NULL,
	"value" bigint,
	"source_app_id" bigint,
	"observed_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "game_member_stats_igdb_id_scope_metric_pk" PRIMARY KEY("igdb_id","scope","metric"),
	CONSTRAINT "game_member_stats_nonnegative" CHECK ("game_member_stats"."value" >= 0)
);
--> statement-breakpoint
CREATE TABLE "game_page_views" (
	"igdb_id" integer PRIMARY KEY NOT NULL,
	"views" bigint NOT NULL,
	CONSTRAINT "game_page_views_nonnegative" CHECK ("game_page_views"."views" >= 0)
);
--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "details" jsonb;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "public_signals" jsonb;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "steam_app_id" bigint;--> statement-breakpoint
ALTER TABLE "game_member_stats" ADD CONSTRAINT "game_member_stats_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_page_views" ADD CONSTRAINT "game_page_views_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_steam_games_app_id_idx" ON "member_steam_games" USING btree ("app_id");--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_steam_app_id_valid" CHECK ("games"."steam_app_id" BETWEEN 1 AND 4294967295);--> statement-breakpoint
GRANT UPDATE (details) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (steam_app_id) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_member_stats" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_member_stats" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."game_member_stats" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_page_views" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_page_views" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (views) ON TABLE "public"."game_page_views" TO "two_web_app";
--> statement-breakpoint
INSERT INTO igdb_sync_queue (igdb_id)
SELECT igdb_id FROM games WHERE allowlisted
ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE TABLE "game_steam_apps" (
	"app_id" bigint PRIMARY KEY NOT NULL,
	"next_players_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_reviews_at" timestamp with time zone DEFAULT now() NOT NULL,
	"review_total" integer,
	"review_positive" integer,
	"reviews_fetched_at" timestamp with time zone,
	CONSTRAINT "game_steam_apps_valid_id" CHECK ("game_steam_apps"."app_id" BETWEEN 1 AND 4294967295),
	CONSTRAINT "game_steam_apps_reviews_valid" CHECK ("game_steam_apps"."review_positive" BETWEEN 0 AND "game_steam_apps"."review_total")
);
--> statement-breakpoint
CREATE TABLE "game_steam_player_samples" (
	"app_id" bigint NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"players" integer NOT NULL,
	CONSTRAINT "game_steam_player_samples_app_id_observed_at_pk" PRIMARY KEY("app_id","observed_at"),
	CONSTRAINT "game_steam_players_nonnegative" CHECK ("game_steam_player_samples"."players" >= 0)
);
--> statement-breakpoint
ALTER TABLE "game_steam_player_samples" ADD CONSTRAINT "game_steam_player_samples_app_id_game_steam_apps_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."game_steam_apps"("app_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "game_steam_player_samples_retention" ON "game_steam_player_samples" USING btree ("observed_at");
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_steam_apps" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_steam_apps" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."game_steam_apps" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_steam_player_samples" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_steam_player_samples" TO "two_web_app";
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."game_steam_player_samples" TO "two_web_app";
