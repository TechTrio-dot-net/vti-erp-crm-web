-- Business Reports: one closing record per won CRM deal, BDM sales targets, reasons for missed targets and an
-- audit trail. Additive only: no existing table, column or row is dropped or rewritten.

-- ─── Closings: CRM deals won without (or before) a quotation ─────────────────────────────────────────────────────
-- One ACTIVE row per lead, whatever number of "Converted" call logs it has. A row is credited to the lead's BDM at
-- the moment it was won (owner_id), so a later reassignment never moves historical business.
CREATE TABLE IF NOT EXISTS "crm_closings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"owner_id" uuid,
	"amount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"service_id" uuid,
	"service_label" text,
	"closed_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"cancelled_at" timestamp with time zone,
	"quotation_id" uuid,
	"followup_id" uuid,
	"call_log_id" uuid,
	"remarks" text,
	"payment_status" text,
	"amount_locked" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_quotation_id_quotations_id_fk" FOREIGN KEY ("quotation_id") REFERENCES "public"."quotations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_followup_id_lead_followups_id_fk" FOREIGN KEY ("followup_id") REFERENCES "public"."lead_followups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_call_log_id_call_logs_id_fk" FOREIGN KEY ("call_log_id") REFERENCES "public"."call_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_closings" ADD CONSTRAINT "crm_closings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "crm_closings_active_lead_unique" ON "crm_closings" USING btree ("lead_id") WHERE "crm_closings"."status" = 'active';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_closings_closed_at_index" ON "crm_closings" USING btree ("closed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_closings_owner_id_closed_at_index" ON "crm_closings" USING btree ("owner_id","closed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crm_closings_quotation_id_index" ON "crm_closings" USING btree ("quotation_id");--> statement-breakpoint

-- ─── Targets ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- Daily, weekly (Monday–Sunday) and monthly targets are separate rows; one row per BDM per period, so a new
-- period never overwrites an earlier one. Changes to a row are kept in sales_report_audit.
CREATE TABLE IF NOT EXISTS "sales_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"period_type" text NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"remarks" text,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_targets" ADD CONSTRAINT "sales_targets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sales_targets_user_period_unique" ON "sales_targets" USING btree ("user_id","period_type","period_start");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sales_targets_period_index" ON "sales_targets" USING btree ("period_type","period_start");--> statement-breakpoint

-- ─── Reasons a target was not achieved ───────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "sales_target_reasons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"period_type" text NOT NULL,
	"period_start" date NOT NULL,
	"reason_code" text NOT NULL,
	"details" text,
	"submitted_by" uuid,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sales_target_reasons" ADD CONSTRAINT "sales_target_reasons_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_target_reasons" ADD CONSTRAINT "sales_target_reasons_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_target_reasons" ADD CONSTRAINT "sales_target_reasons_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sales_target_reasons_user_period_unique" ON "sales_target_reasons" USING btree ("user_id","period_type","period_start");--> statement-breakpoint

-- ─── Audit trail: targets, reasons and closing corrections ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "sales_report_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity" text NOT NULL,
	"entity_id" uuid,
	"action" text NOT NULL,
	"subject_user_id" uuid,
	"period_type" text,
	"period_start" date,
	"previous_amount" numeric(14, 2),
	"new_amount" numeric(14, 2),
	"before" jsonb,
	"after" jsonb,
	"reason" text,
	"changed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sales_report_audit" ADD CONSTRAINT "sales_report_audit_subject_user_id_users_id_fk" FOREIGN KEY ("subject_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_report_audit" ADD CONSTRAINT "sales_report_audit_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sales_report_audit_entity_index" ON "sales_report_audit" USING btree ("entity","entity_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sales_report_audit_subject_index" ON "sales_report_audit" USING btree ("subject_user_id","created_at");--> statement-breakpoint

-- ─── Keep crm_closings in step with the lead, whatever code path changes it ─────────────────────────────────────
-- Won: a new active closing (owner = the BDM now), linked to an accepted quotation of the same lead within 30 days
-- (the same deal; the quotation amount then counts instead). Reopened / lost: the active closing is cancelled
-- (kept for history). Value or service edited while won: the closing follows unless an admin corrected it.
CREATE OR REPLACE FUNCTION "crm_closings_sync"() RETURNS trigger AS $$
DECLARE
  at timestamptz;
BEGIN
  IF NEW.stage = 'WON' AND (TG_OP = 'INSERT' OR OLD.stage IS DISTINCT FROM 'WON') THEN
    at := coalesce(NEW.closed_at, now());
    INSERT INTO crm_closings (lead_id, owner_id, amount, service_id, service_label, closed_at, quotation_id, created_by, updated_by)
    VALUES (
      NEW.id, NEW.assigned_to, coalesce(NEW.estimated_value, 0), NEW.service_id, NEW.service, at,
      (SELECT q.id FROM quotations q
        WHERE q.lead_id = NEW.id AND q.status = 'accepted' AND q.deleted_at IS NULL AND q.accepted_at IS NOT NULL
          AND abs(extract(epoch FROM (q.accepted_at - at))) <= 30 * 86400
          AND NOT EXISTS (SELECT 1 FROM crm_closings c WHERE c.quotation_id = q.id)
        ORDER BY abs(extract(epoch FROM (q.accepted_at - at))) LIMIT 1),
      NEW.updated_by, NEW.updated_by)
    ON CONFLICT ("lead_id") WHERE "status" = 'active' DO NOTHING;
  ELSIF TG_OP = 'UPDATE' AND OLD.stage = 'WON' AND NEW.stage IS DISTINCT FROM 'WON' THEN
    UPDATE crm_closings SET status = 'cancelled', cancelled_at = now(), updated_at = now(), updated_by = NEW.updated_by
    WHERE lead_id = NEW.id AND status = 'active';
  ELSIF TG_OP = 'UPDATE' AND NEW.stage = 'WON'
    AND (NEW.estimated_value IS DISTINCT FROM OLD.estimated_value OR NEW.service_id IS DISTINCT FROM OLD.service_id OR NEW.service IS DISTINCT FROM OLD.service) THEN
    UPDATE crm_closings SET
      amount = CASE WHEN amount_locked THEN amount ELSE coalesce(NEW.estimated_value, 0) END,
      service_id = coalesce(NEW.service_id, service_id),
      service_label = coalesce(NEW.service, service_label),
      updated_at = now()
    WHERE lead_id = NEW.id AND status = 'active';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "crm_closings_sync" ON "leads";--> statement-breakpoint
CREATE TRIGGER "crm_closings_sync" AFTER INSERT OR UPDATE OF "stage", "estimated_value", "service_id", "service" ON "leads" FOR EACH ROW EXECUTE FUNCTION "crm_closings_sync"();--> statement-breakpoint

-- A quotation accepted for a lead that was already won on a call is the same deal: link them (also when the
-- quotation is stored already accepted, or tied to the lead after it was accepted)
CREATE OR REPLACE FUNCTION "crm_closings_link_quotation"() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'accepted' AND NEW.lead_id IS NOT NULL AND NEW.deleted_at IS NULL
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'accepted' OR OLD.lead_id IS DISTINCT FROM NEW.lead_id) THEN
    UPDATE crm_closings c SET quotation_id = NEW.id, updated_at = now()
    WHERE c.lead_id = NEW.lead_id AND c.status = 'active' AND c.quotation_id IS NULL
      AND abs(extract(epoch FROM (coalesce(NEW.accepted_at, now()) - c.closed_at))) <= 30 * 86400;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS "crm_closings_link_quotation" ON "quotations";--> statement-breakpoint
CREATE TRIGGER "crm_closings_link_quotation" AFTER INSERT OR UPDATE OF "status", "lead_id" ON "quotations" FOR EACH ROW EXECUTE FUNCTION "crm_closings_link_quotation"();--> statement-breakpoint

-- ─── Backfill: one closing per lead that is won today ────────────────────────────────────────────────────────────
-- Credited to whoever owned the lead when it was won (the last hand-over before closed_at), else its current BDM.
INSERT INTO crm_closings (lead_id, owner_id, amount, service_id, service_label, closed_at, followup_id, remarks)
SELECT l.id,
  coalesce((SELECT a.to_user_id FROM lead_assignments a WHERE a.lead_id = l.id AND a.created_at <= coalesce(l.closed_at, l.updated_at) ORDER BY a.created_at DESC LIMIT 1), l.assigned_to),
  coalesce(l.estimated_value, 0), l.service_id, l.service, coalesce(l.closed_at, l.updated_at),
  (SELECT f.id FROM lead_followups f WHERE f.lead_id = l.id AND f.outcome = 'CONVERTED' ORDER BY f.created_at DESC LIMIT 1),
  (SELECT f.note FROM lead_followups f WHERE f.lead_id = l.id AND f.outcome = 'CONVERTED' ORDER BY f.created_at DESC LIMIT 1)
FROM leads l
WHERE l.stage = 'WON'
ON CONFLICT ("lead_id") WHERE "status" = 'active' DO NOTHING;--> statement-breakpoint
UPDATE crm_closings c SET call_log_id = f.call_log_id FROM lead_followups f WHERE f.id = c.followup_id AND c.call_log_id IS NULL AND f.call_log_id IS NOT NULL;--> statement-breakpoint
UPDATE crm_closings c SET quotation_id = (
  SELECT q.id FROM quotations q
  WHERE q.lead_id = c.lead_id AND q.status = 'accepted' AND q.deleted_at IS NULL AND q.accepted_at IS NOT NULL
    AND abs(extract(epoch FROM (q.accepted_at - c.closed_at))) <= 30 * 86400
  ORDER BY abs(extract(epoch FROM (q.accepted_at - c.closed_at))) LIMIT 1)
WHERE c.quotation_id IS NULL AND c.status = 'active';--> statement-breakpoint

-- ─── Permissions (granted once, never re-applied, so a later change in Roles & Permissions stands) ────────────────
-- Admin and Coordination: the company-wide report and target management. BDMs keep their own view.
UPDATE "roles" SET "permissions" = "permissions" || ARRAY(SELECT p FROM unnest(ARRAY['business_report.view_all', 'business_report.manage_targets']::text[]) AS p WHERE p <> ALL("permissions")) WHERE "slug" IN ('VTI_ADMIN', 'ADMIN', 'VTI_COORDINATION', 'COORDINATION');
