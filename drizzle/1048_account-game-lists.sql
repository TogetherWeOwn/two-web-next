CREATE TABLE "member_game_lists" (
	"member_id" text NOT NULL,
	"igdb_id" integer NOT NULL,
	"list" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_game_lists_member_id_igdb_id_pk" PRIMARY KEY("member_id","igdb_id"),
	CONSTRAINT "member_game_lists_list_check" CHECK ("member_game_lists"."list" IN ('wishlist', 'ignored'))
);
--> statement-breakpoint
ALTER TABLE "member_game_lists" ADD CONSTRAINT "member_game_lists_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_game_lists" ADD CONSTRAINT "member_game_lists_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_game_lists_igdb_id_idx" ON "member_game_lists" USING btree ("igdb_id");
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (list) ON TABLE "public"."member_game_lists" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (added_at) ON TABLE "public"."member_game_lists" TO "two_web_app";
