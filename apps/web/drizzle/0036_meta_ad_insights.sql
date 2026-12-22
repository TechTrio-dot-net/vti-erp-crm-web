CREATE TABLE "ad_insights" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" date NOT NULL,
	"account_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	"campaign_name" text NOT NULL,
	"adset_id" text,
	"adset_name" text,
	"ad_id" text NOT NULL,
	"ad_name" text,
	"spend" double precision DEFAULT 0 NOT NULL,
	"impressions" bigint DEFAULT 0 NOT NULL,
	"reach" bigint DEFAULT 0 NOT NULL,
	"clicks" bigint DEFAULT 0 NOT NULL,
	"leads" integer DEFAULT 0 NOT NULL,
	"currency" text,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ad_insights_date_ad_id_index" ON "ad_insights" USING btree ("date","ad_id");--> statement-breakpoint
CREATE INDEX "ad_insights_campaign_id_index" ON "ad_insights" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "ad_insights_date_index" ON "ad_insights" USING btree ("date");