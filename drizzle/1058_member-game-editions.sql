CREATE TABLE "member_game_editions" (
	"member_id" text NOT NULL,
	"igdb_id" integer NOT NULL,
	"store" text NOT NULL,
	"product_id" text NOT NULL,
	"region" text NOT NULL,
	"edition" text,
	"platform" text,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_game_editions_pk" PRIMARY KEY("member_id","igdb_id","store","product_id","region")
);
--> statement-breakpoint
ALTER TABLE "member_game_editions" ADD CONSTRAINT "member_game_editions_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_game_editions" ADD CONSTRAINT "member_game_editions_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_game_editions_igdb_id_idx" ON "member_game_editions" USING btree ("igdb_id");
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_game_editions" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_game_editions" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_game_editions" TO "two_web_app";
