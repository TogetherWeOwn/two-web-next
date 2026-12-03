ALTER TABLE "member_game_lists" ADD COLUMN "alert_below_cents" integer;--> statement-breakpoint
ALTER TABLE "member_game_lists" ADD COLUMN "alert_email" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "member_game_lists" ADD COLUMN "alert_discord" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "member_game_lists" ADD COLUMN "alert_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "member_game_lists" ADD CONSTRAINT "member_game_lists_alert_check" CHECK (CASE WHEN "member_game_lists"."alert_below_cents" IS NULL
        THEN NOT ("member_game_lists"."alert_email" OR "member_game_lists"."alert_discord") AND "member_game_lists"."alert_set_at" IS NULL
        ELSE "member_game_lists"."alert_below_cents" BETWEEN 0 AND 100000 AND ("member_game_lists"."alert_email" OR "member_game_lists"."alert_discord")
          AND "member_game_lists"."alert_set_at" IS NOT NULL END);--> statement-breakpoint
GRANT UPDATE (alert_below_cents) ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (alert_email) ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (alert_discord) ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (alert_set_at) ON TABLE "public"."member_game_lists" TO "two_web_app";
