CREATE TABLE "member_alert_emails" (
	"member_id" text PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"address" varchar(254) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "member_alert_emails_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "member_alert_emails" ADD CONSTRAINT "member_alert_emails_member_id_users_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."member_alert_emails" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."member_alert_emails" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."member_alert_emails" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (address) ON TABLE "public"."member_alert_emails" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (confirmed_at) ON TABLE "public"."member_alert_emails" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (expires_at) ON TABLE "public"."member_alert_emails" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE (id) ON TABLE "public"."member_alert_emails" TO "two_web_app";
