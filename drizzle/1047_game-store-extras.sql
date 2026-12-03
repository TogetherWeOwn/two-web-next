CREATE TABLE "game_steam_store_details" (
	"app_id" bigint PRIMARY KEY NOT NULL,
	"details" jsonb,
	"fetched_at" timestamp with time zone,
	"refresh_after" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_steam_store_details_valid_id" CHECK ("game_steam_store_details"."app_id" BETWEEN 1 AND 4294967295)
);
--> statement-breakpoint
CREATE TABLE "game_twitch_streams" (
	"igdb_id" integer PRIMARY KEY NOT NULL,
	"twitch_game_id" text,
	"streams" jsonb,
	"fetched_at" timestamp with time zone,
	"refresh_after" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_twitch_streams_game_id_valid" CHECK ("game_twitch_streams"."twitch_game_id" ~ '^[0-9]{1,20}$')
);
--> statement-breakpoint
ALTER TABLE "game_twitch_streams" ADD CONSTRAINT "game_twitch_streams_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_steam_store_details" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_steam_store_details" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (details) ON TABLE "public"."game_steam_store_details" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (fetched_at) ON TABLE "public"."game_steam_store_details" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (refresh_after) ON TABLE "public"."game_steam_store_details" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_twitch_streams" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_twitch_streams" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (twitch_game_id) ON TABLE "public"."game_twitch_streams" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (streams) ON TABLE "public"."game_twitch_streams" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (fetched_at) ON TABLE "public"."game_twitch_streams" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (refresh_after) ON TABLE "public"."game_twitch_streams" TO "two_web_app";
