CREATE TABLE "member_alert_deliveries" (
	"member_id" text NOT NULL,
	"igdb_id" integer NOT NULL,
	"channel" text NOT NULL,
	"alert_set_at" timestamp with time zone NOT NULL,
	"delivery_key" uuid NOT NULL,
	"price_cents" integer NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	CONSTRAINT "member_alert_deliveries_pk" PRIMARY KEY("member_id","igdb_id","channel","alert_set_at"),
	CONSTRAINT "member_alert_deliveries_channel_check" CHECK ("member_alert_deliveries"."channel" IN ('discord', 'email')),
	CONSTRAINT "member_alert_deliveries_price_cents_check" CHECK ("member_alert_deliveries"."price_cents" BETWEEN 0 AND 100000)
);
--> statement-breakpoint
ALTER TABLE "member_alert_deliveries" ADD CONSTRAINT "member_alert_deliveries_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_alert_deliveries" ADD CONSTRAINT "member_alert_deliveries_igdb_id_games_igdb_id_fk" FOREIGN KEY ("igdb_id") REFERENCES "public"."games"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_alert_deliveries_delivery_key_idx" ON "member_alert_deliveries" USING btree ("delivery_key");--> statement-breakpoint
CREATE INDEX "member_alert_deliveries_channel_lease_idx" ON "member_alert_deliveries" USING btree ("channel","lease_until");
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_alert_deliveries" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_alert_deliveries" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_alert_deliveries" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (lease_until) ON TABLE "public"."member_alert_deliveries" TO "two_web_app";
