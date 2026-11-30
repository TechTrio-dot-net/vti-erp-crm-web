CREATE TABLE "business_report_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"report_date" date NOT NULL,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"message" text,
	"snapshot_id" uuid,
	"user_id" uuid,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_report_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"report_date" date NOT NULL,
	"version" integer NOT NULL,
	"trigger" text NOT NULL,
	"data" jsonb NOT NULL,
	"generated_by" uuid,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lead_quality_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"old_quality" text,
	"new_quality" text,
	"changed_by" uuid,
	"remarks" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "lead_quality" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "lead_quality_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "lead_quality_updated_by" uuid;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "lead_quality_at_conversion" text;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "rejected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "deal_owner_id" uuid;--> statement-breakpoint
ALTER TABLE "quotations" ADD COLUMN "lead_quality_at_close" text;--> statement-breakpoint
ALTER TABLE "business_report_runs" ADD CONSTRAINT "business_report_runs_snapshot_id_business_report_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."business_report_snapshots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_report_runs" ADD CONSTRAINT "business_report_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_report_snapshots" ADD CONSTRAINT "business_report_snapshots_generated_by_users_id_fk" FOREIGN KEY ("generated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_quality_history" ADD CONSTRAINT "lead_quality_history_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_quality_history" ADD CONSTRAINT "lead_quality_history_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "business_report_runs_created_at_index" ON "business_report_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "business_report_runs_report_date_index" ON "business_report_runs" USING btree ("report_date");--> statement-breakpoint
CREATE UNIQUE INDEX "business_report_snapshots_report_date_version_index" ON "business_report_snapshots" USING btree ("report_date","version");--> statement-breakpoint
CREATE UNIQUE INDEX "business_report_snapshots_scheduled_unique" ON "business_report_snapshots" USING btree ("report_date") WHERE "business_report_snapshots"."trigger" = 'scheduled';--> statement-breakpoint
CREATE INDEX "lead_quality_history_lead_id_created_at_index" ON "lead_quality_history" USING btree ("lead_id","created_at");--> statement-breakpoint
CREATE INDEX "lead_quality_history_created_at_index" ON "lead_quality_history" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_lead_quality_updated_by_users_id_fk" FOREIGN KEY ("lead_quality_updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotations" ADD CONSTRAINT "quotations_deal_owner_id_users_id_fk" FOREIGN KEY ("deal_owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leads_lead_quality_index" ON "leads" USING btree ("lead_quality");--> statement-breakpoint
CREATE INDEX "quotations_accepted_at_index" ON "quotations" USING btree ("accepted_at");--> statement-breakpoint
CREATE INDEX "quotations_sent_at_index" ON "quotations" USING btree ("sent_at");--> statement-breakpoint
CREATE INDEX "quotations_rejected_at_index" ON "quotations" USING btree ("rejected_at");--> statement-breakpoint
CREATE INDEX "quotations_deal_owner_id_index" ON "quotations" USING btree ("deal_owner_id");--> statement-breakpoint
-- Backfill when each quotation last reached each status, from the audit log (the only record of it so far)
UPDATE "quotations" q SET "sent_at" = s.at FROM (SELECT subject_id, max(created_at) AS at FROM "activity_logs" WHERE event = 'status_changed' AND subject_type = 'Quotation' AND properties->>'to' = 'sent' GROUP BY 1) s WHERE s.subject_id = q.id::text;--> statement-breakpoint
UPDATE "quotations" q SET "accepted_at" = s.at FROM (SELECT subject_id, max(created_at) AS at FROM "activity_logs" WHERE event = 'status_changed' AND subject_type = 'Quotation' AND properties->>'to' = 'accepted' GROUP BY 1) s WHERE s.subject_id = q.id::text;--> statement-breakpoint
UPDATE "quotations" q SET "rejected_at" = s.at FROM (SELECT subject_id, max(created_at) AS at FROM "activity_logs" WHERE event = 'status_changed' AND subject_type = 'Quotation' AND properties->>'to' = 'rejected' GROUP BY 1) s WHERE s.subject_id = q.id::text;--> statement-breakpoint
UPDATE "quotations" q SET "cancelled_at" = s.at FROM (SELECT subject_id, max(created_at) AS at FROM "activity_logs" WHERE event = 'status_changed' AND subject_type = 'Quotation' AND properties->>'to' = 'cancelled' GROUP BY 1) s WHERE s.subject_id = q.id::text;--> statement-breakpoint
-- Rows whose status change predates the audit log: the last update is the best record of when it happened
UPDATE "quotations" SET "accepted_at" = "updated_at" WHERE "status" = 'accepted' AND "accepted_at" IS NULL;--> statement-breakpoint
UPDATE "quotations" SET "rejected_at" = "updated_at" WHERE "status" = 'rejected' AND "rejected_at" IS NULL;--> statement-breakpoint
UPDATE "quotations" SET "cancelled_at" = "updated_at" WHERE "status" = 'cancelled' AND "cancelled_at" IS NULL;--> statement-breakpoint
UPDATE "quotations" SET "sent_at" = coalesce("accepted_at", "rejected_at", "updated_at") WHERE "status" IN ('sent', 'accepted', 'rejected') AND "sent_at" IS NULL;--> statement-breakpoint
-- Credit existing accepted deals to the lead's BDM (or the quotation's creator when it has no lead)
UPDATE "quotations" q SET "deal_owner_id" = coalesce((SELECT l.assigned_to FROM "leads" l WHERE l.id = q.lead_id), q.created_by) WHERE q."accepted_at" IS NOT NULL;--> statement-breakpoint
-- Snapshot Hot/Medium/Cold at the moment a lead is won, whichever code path wins it
CREATE OR REPLACE FUNCTION "leads_quality_at_conversion"() RETURNS trigger AS $$
BEGIN
  IF NEW.stage = 'WON' AND (TG_OP = 'INSERT' OR OLD.stage IS DISTINCT FROM 'WON') THEN
    NEW.lead_quality_at_conversion := NEW.lead_quality;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "leads_quality_at_conversion" ON "leads";--> statement-breakpoint
CREATE TRIGGER "leads_quality_at_conversion" BEFORE INSERT OR UPDATE OF "stage" ON "leads" FOR EACH ROW EXECUTE FUNCTION "leads_quality_at_conversion"();--> statement-breakpoint
-- Report access: admins see the whole company, BDMs their own figures; both may set lead quality.
-- Granted once here, so a Super Admin's later change in Roles & Permissions is never undone.
UPDATE "roles" SET "permissions" = "permissions" || ARRAY(SELECT p FROM unnest(ARRAY['business_report.view_all', 'leads.quality.update']::text[]) AS p WHERE p <> ALL("permissions")) WHERE "slug" IN ('VTI_ADMIN', 'ADMIN');--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions" || ARRAY(SELECT p FROM unnest(ARRAY['business_report.view_own', 'leads.quality.update']::text[]) AS p WHERE p <> ALL("permissions")) WHERE "slug" = 'SALES';
