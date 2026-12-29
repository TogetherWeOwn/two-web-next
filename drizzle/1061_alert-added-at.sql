ALTER TABLE "member_game_lists" ADD COLUMN "alert_added_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (alert_added_at) ON TABLE "public"."member_game_lists" TO "two_web_app";
