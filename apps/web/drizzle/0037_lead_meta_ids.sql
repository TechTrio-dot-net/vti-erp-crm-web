ALTER TABLE "leads" ADD COLUMN "meta_campaign_id" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "meta_ad_id" text;--> statement-breakpoint
CREATE INDEX "leads_meta_campaign_id_index" ON "leads" USING btree ("meta_campaign_id");--> statement-breakpoint
CREATE INDEX "leads_meta_ad_id_index" ON "leads" USING btree ("meta_ad_id");