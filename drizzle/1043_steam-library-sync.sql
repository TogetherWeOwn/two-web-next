CREATE TABLE "steam_api_budget" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"hour" integer NOT NULL,
	"calls" integer NOT NULL,
	"blocked_until" timestamp with time zone,
	CONSTRAINT "steam_api_budget_singleton" CHECK ("steam_api_budget"."id"),
	CONSTRAINT "steam_api_budget_calls_check" CHECK ("steam_api_budget"."calls" BETWEEN 1 AND 3600)
);
--> statement-breakpoint
ALTER TABLE "member_steam_games" ADD COLUMN "playtime_2w_minutes" integer;--> statement-breakpoint
ALTER TABLE "member_steam_games" ADD COLUMN "last_played_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "member_steam_links" ADD COLUMN "profile_public" boolean;--> statement-breakpoint
ALTER TABLE "profiles" ADD COLUMN "community_game_snapshots_opt_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "member_steam_games" ADD CONSTRAINT "member_steam_games_playtime_2w_check" CHECK ("member_steam_games"."playtime_2w_minutes" >= 0);
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."steam_api_budget" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."steam_api_budget" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."steam_api_budget" TO "two_web_app";
