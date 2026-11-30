CREATE TYPE "public"."affiliate_network" AS ENUM('humble', '2game', 'impact', 'cj', 'awin', 'direct', 'steam');--> statement-breakpoint
CREATE TABLE "game_deals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"igdb_id" integer NOT NULL,
	"store_key" text NOT NULL,
	"offer_key" text NOT NULL,
	"currency" varchar(3) NOT NULL,
	"price_minor" integer NOT NULL,
	"product_url" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "game_deals_store_offer_currency" UNIQUE("store_key","offer_key","currency"),
	CONSTRAINT "game_deals_money" CHECK ("game_deals"."price_minor" >= 0 AND "game_deals"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "game_deals_valid_window" CHECK ("game_deals"."valid_until" > "game_deals"."observed_at")
);
--> statement-breakpoint
CREATE TABLE "game_price_history" (
	"deal_id" uuid NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"price_minor" integer NOT NULL,
	CONSTRAINT "game_price_history_deal_id_observed_at_pk" PRIMARY KEY("deal_id","observed_at"),
	CONSTRAINT "game_price_history_nonnegative" CHECK ("game_price_history"."price_minor" >= 0)
);
--> statement-breakpoint
CREATE TABLE "games" (
	"igdb_id" integer PRIMARY KEY NOT NULL,
	"slug" varchar(55) NOT NULL,
	"allowlisted" boolean DEFAULT false NOT NULL,
	"name" text,
	"cover_url" text,
	"platforms" text[] DEFAULT '{}' NOT NULL,
	"genres" text[] DEFAULT '{}' NOT NULL,
	"release_date" date,
	"summary" text,
	"fetched_at" timestamp with time zone,
	"stale_at" timestamp with time zone,
	CONSTRAINT "games_slug_unique" UNIQUE("slug"),
	CONSTRAINT "games_igdb_id_positive" CHECK ("games"."igdb_id" > 0),
	CONSTRAINT "games_slug_valid" CHECK ("games"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	CONSTRAINT "games_cache_state" CHECK ((
    "games"."fetched_at" IS NULL AND "games"."stale_at" IS NULL AND "games"."name" IS NULL
  ) OR (
    "games"."fetched_at" IS NOT NULL AND "games"."stale_at" IS NOT NULL
    AND "games"."name" IS NOT NULL AND btrim("games"."name") <> ''
    AND "games"."stale_at" >= "games"."fetched_at" + interval '24 hours'
  ))
);
--> statement-breakpoint
CREATE TABLE "igdb_sync_queue" (
	"igdb_id" integer PRIMARY KEY NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "igdb_sync_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"request_after" timestamp with time zone DEFAULT now() NOT NULL,
	"consecutive_limits" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "igdb_sync_state_singleton" CHECK ("igdb_sync_state"."singleton")
);
--> statement-breakpoint
CREATE TABLE "store_affiliate_configs" (
	"store_key" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"network" "affiliate_network" NOT NULL,
	"affiliate_tag" text,
	"utm_template" jsonb,
	"enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "game_deals" ADD CONSTRAINT "game_deals_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_deals" ADD CONSTRAINT "game_deals_store_key_store_affiliate_configs_store_key_fk" FOREIGN KEY ("store_key") REFERENCES "public"."store_affiliate_configs"("store_key") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_price_history" ADD CONSTRAINT "game_price_history_deal_id_game_deals_id_fk" FOREIGN KEY ("deal_id") REFERENCES "public"."game_deals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "igdb_sync_queue" ADD CONSTRAINT "igdb_sync_queue_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "game_deals_igdb_id" ON "game_deals" USING btree ("igdb_id");--> statement-breakpoint
CREATE INDEX "game_deals_valid_until" ON "game_deals" USING btree ("valid_until");--> statement-breakpoint
CREATE INDEX "igdb_sync_queue_ready" ON "igdb_sync_queue" USING btree ("available_at","igdb_id");
--> statement-breakpoint
INSERT INTO igdb_sync_state (singleton) VALUES (true);
--> statement-breakpoint
INSERT INTO store_affiliate_configs (store_key, name, network, enabled) VALUES
  ('humble-bundle', 'Humble Bundle', 'humble', true),
  ('2game', '2Game', '2game', false);
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (name) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (summary) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (cover_url) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (platforms) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (genres) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (release_date) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (fetched_at) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (stale_at) ON TABLE "public"."games" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."igdb_sync_queue" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."igdb_sync_queue" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."igdb_sync_queue" TO "two_web_app";
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."igdb_sync_queue" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."igdb_sync_state" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."igdb_sync_state" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."store_affiliate_configs" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."game_deals" TO "two_web_app";
