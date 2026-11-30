CREATE TABLE "member_steam_games" (
	"member_id" text NOT NULL,
	"app_id" bigint NOT NULL,
	"playtime_minutes" integer NOT NULL,
	CONSTRAINT "member_steam_games_member_id_app_id_pk" PRIMARY KEY("member_id","app_id"),
	CONSTRAINT "member_steam_games_app_id_check" CHECK ("member_steam_games"."app_id" BETWEEN 1 AND 4294967295),
	CONSTRAINT "member_steam_games_playtime_check" CHECK ("member_steam_games"."playtime_minutes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "member_steam_link_requests" (
	"member_id" text PRIMARY KEY NOT NULL,
	"state_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"claimed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member_steam_links" (
	"member_id" text PRIMARY KEY NOT NULL,
	"steam_id64" text NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sync_opt_in" boolean DEFAULT false NOT NULL,
	"last_synced_at" timestamp with time zone,
	"sync_started_at" timestamp with time zone,
	"sync_token" uuid,
	CONSTRAINT "member_steam_links_steam_id64_unique" UNIQUE("steam_id64"),
	CONSTRAINT "member_steam_links_steam_id64_check" CHECK ("member_steam_links"."steam_id64" ~ '^76[0-9]{15}$' AND
      "member_steam_links"."steam_id64" COLLATE "C" BETWEEN '76561197960265729' AND '76561202255233023'),
	CONSTRAINT "member_steam_links_consent_check" CHECK ("member_steam_links"."sync_opt_in" OR
      ("member_steam_links"."last_synced_at" IS NULL AND "member_steam_links"."sync_started_at" IS NULL AND "member_steam_links"."sync_token" IS NULL)),
	CONSTRAINT "member_steam_links_sync_token_check" CHECK ("member_steam_links"."sync_token" IS NULL OR "member_steam_links"."sync_started_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "member_steam_games" ADD CONSTRAINT "member_steam_games_member_id_member_steam_links_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member_steam_links"("member_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_steam_link_requests" ADD CONSTRAINT "member_steam_link_requests_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_steam_links" ADD CONSTRAINT "member_steam_links_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_steam_link_requests" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_steam_link_requests" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_steam_link_requests" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."member_steam_link_requests" TO "two_web_app";
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_steam_links" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_steam_links" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_steam_links" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ON TABLE "public"."member_steam_links" TO "two_web_app";
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_steam_games" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_steam_games" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_steam_games" TO "two_web_app";
