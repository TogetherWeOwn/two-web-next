CREATE TABLE "account_retention" (
	"user_id" text PRIMARY KEY NOT NULL,
	"protected_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_retention_start" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"started_at" timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
	"interrupted_at" timestamp with time zone,
	CONSTRAINT "account_retention_start_singleton" CHECK ("account_retention_start"."singleton")
);

--> statement-breakpoint
GRANT SELECT ON TABLE "public"."account_retention" TO "two_web_app";
--> statement-breakpoint
GRANT INSERT ON TABLE "public"."account_retention" TO "two_web_app";
--> statement-breakpoint
GRANT UPDATE ("protected_at") ON TABLE "public"."account_retention" TO "two_web_app";
--> statement-breakpoint
GRANT DELETE ON TABLE "public"."account_retention" TO "two_web_app";
--> statement-breakpoint
GRANT SELECT ON TABLE "public"."account_retention_start" TO "two_web_app";
