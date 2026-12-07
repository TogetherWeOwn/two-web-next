CREATE TABLE "game_steam_chart_state" (
	"metric" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_steam_chart_state" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_steam_chart_state" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (requested_at) ON TABLE "public"."game_steam_chart_state" TO "two_web_app";
