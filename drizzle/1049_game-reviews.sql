CREATE TABLE "game_review_reports" (
	"review_id" uuid NOT NULL,
	"reporter_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_review_reports_review_id_reporter_id_pk" PRIMARY KEY("review_id","reporter_id"),
	CONSTRAINT "game_review_reports_reason_check" CHECK ("game_review_reports"."reason" IN ('spam', 'abuse', 'spoiler', 'other'))
);
--> statement-breakpoint
CREATE TABLE "game_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" text NOT NULL,
	"igdb_id" integer NOT NULL,
	"rating" smallint NOT NULL,
	"body" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_reviews_member_game" UNIQUE("member_id","igdb_id"),
	CONSTRAINT "game_reviews_rating_check" CHECK ("game_reviews"."rating" BETWEEN 1 AND 5),
	CONSTRAINT "game_reviews_body_check" CHECK ("game_reviews"."body" IS NULL OR (char_length("game_reviews"."body") <= 2000 AND "game_reviews"."body" ~ '[^[:space:]]')),
	CONSTRAINT "game_reviews_status_check" CHECK ("game_reviews"."status" IN ('pending', 'visible', 'hidden'))
);
--> statement-breakpoint
ALTER TABLE "game_review_reports" ADD CONSTRAINT "game_review_reports_review_id_game_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."game_reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_review_reports" ADD CONSTRAINT "game_review_reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_reviews" ADD CONSTRAINT "game_reviews_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_reviews" ADD CONSTRAINT "game_reviews_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "game_review_reports_reporter_idx" ON "game_review_reports" USING btree ("reporter_id");--> statement-breakpoint
CREATE INDEX "game_reviews_game_status_idx" ON "game_reviews" USING btree ("igdb_id","status");--> statement-breakpoint
CREATE INDEX "game_reviews_queue_idx" ON "game_reviews" USING btree ("status","updated_at");--> statement-breakpoint
GRANT DELETE ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (rating) ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (body) ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (status) ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (updated_at) ON TABLE "public"."game_reviews" TO "two_web_app";
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."game_review_reports" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."game_review_reports" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_review_reports" TO "two_web_app";
