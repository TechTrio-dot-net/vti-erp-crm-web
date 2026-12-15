-- Leave management: leave types and entitlements (HR settings), holidays, per-employee yearly balances, leave
-- applications with their audit trail, and the links that tie an approved leave to attendance.
-- Additive only and safe to run again: nothing is dropped or deleted, every statement checks before it creates, and
-- existing employees, attendance, notifications and roles keep every value they have.
CREATE TABLE IF NOT EXISTS "leave_applications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" integer GENERATED ALWAYS AS IDENTITY (sequence name "leave_applications_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"department_id" uuid,
	"department_name" text,
	"designation_name" text,
	"leave_type_id" uuid NOT NULL,
	"is_paid" boolean NOT NULL,
	"duration_type" text NOT NULL,
	"half_day_session" text,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"total_days" numeric(5, 1) NOT NULL,
	"leave_days" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text NOT NULL,
	"document" jsonb,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_remarks" text,
	"cancel_requested_at" timestamp with time zone,
	"cancel_request_reason" text,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"withdrawn_at" timestamp with time zone,
	"attendance_skipped" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_applications_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leave_balances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"allocated" numeric(5, 1),
	"used" numeric(5, 1) DEFAULT 0 NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leave_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application_id" uuid NOT NULL,
	"action" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"actor_id" uuid,
	"remarks" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leave_holidays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" date NOT NULL,
	"name" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_holidays_date_unique" UNIQUE("date")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leave_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"is_paid" boolean DEFAULT true NOT NULL,
	"annual_quota" numeric(5, 1),
	"allow_half_day" boolean DEFAULT true NOT NULL,
	"requires_document" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_types_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "leave_application_id" uuid;--> statement-breakpoint
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "pre_leave_status" text;--> statement-breakpoint
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "manager_id" uuid;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "reporting_manager_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "popup_dismissed_at" timestamp with time zone;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_applications" ADD CONSTRAINT "leave_applications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_applications" ADD CONSTRAINT "leave_applications_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_applications" ADD CONSTRAINT "leave_applications_leave_type_id_leave_types_id_fk" FOREIGN KEY ("leave_type_id") REFERENCES "public"."leave_types"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_applications" ADD CONSTRAINT "leave_applications_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_applications" ADD CONSTRAINT "leave_applications_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_leave_type_id_leave_types_id_fk" FOREIGN KEY ("leave_type_id") REFERENCES "public"."leave_types"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_events" ADD CONSTRAINT "leave_events_application_id_leave_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."leave_applications"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_events" ADD CONSTRAINT "leave_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "leave_holidays" ADD CONSTRAINT "leave_holidays_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_applications_user_id_from_date_to_date_index" ON "leave_applications" USING btree ("user_id","from_date","to_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_applications_status_from_date_index" ON "leave_applications" USING btree ("status","from_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_applications_department_id_index" ON "leave_applications" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_applications_created_at_index" ON "leave_applications" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "leave_balances_user_id_leave_type_id_year_index" ON "leave_balances" USING btree ("user_id","leave_type_id","year");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_events_application_id_created_at_index" ON "leave_events" USING btree ("application_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_types_active_sort_order_index" ON "leave_types" USING btree ("active","sort_order");--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance" ADD CONSTRAINT "attendance_leave_application_id_leave_applications_id_fk" FOREIGN KEY ("leave_application_id") REFERENCES "public"."leave_applications"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "departments" ADD CONSTRAINT "departments_manager_id_users_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "employees" ADD CONSTRAINT "employees_reporting_manager_id_users_id_fk" FOREIGN KEY ("reporting_manager_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint

-- ── Default leave types. HR edits names, paid / unpaid and yearly entitlements in Leave Settings; existing rows are
-- never changed. Types with no annual quota keep no balance (unpaid leave, other).
INSERT INTO "leave_types" ("code", "name", "is_paid", "annual_quota", "allow_half_day", "sort_order") VALUES
  ('CASUAL', 'Casual Leave', true, 12, true, 1),
  ('SICK', 'Sick Leave', true, 6, true, 2),
  ('PAID', 'Paid Leave', true, 12, true, 3),
  ('UNPAID', 'Unpaid Leave', false, NULL, true, 4),
  ('EMERGENCY', 'Emergency Leave', true, 3, true, 5),
  ('OTHER', 'Other', false, NULL, true, 6)
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint

-- ── Leave permissions for the roles that approve leave today (Super Admin and Management hold every permission
-- implicitly). Each is added once, only to roles that exist and lack it; admins can take it away again in
-- Roles & Permissions.
UPDATE "roles" SET "permissions" = array_append("permissions", 'leave.approve_all'), "updated_at" = now()
  WHERE "slug" IN ('HR', 'VTI_HR', 'ADMIN', 'VTI_ADMIN') AND NOT ('leave.approve_all' = ANY("permissions"));--> statement-breakpoint
UPDATE "roles" SET "permissions" = array_append("permissions", 'leave.settings'), "updated_at" = now()
  WHERE "slug" IN ('HR', 'VTI_HR', 'ADMIN', 'VTI_ADMIN') AND NOT ('leave.settings' = ANY("permissions"));--> statement-breakpoint
UPDATE "roles" SET "permissions" = array_append("permissions", 'leave.approve_team'), "updated_at" = now()
  WHERE "slug" IN ('PROJECT_MANAGER', 'VTI_MANAGER', 'MANAGER') AND NOT ('leave.approve_team' = ANY("permissions"));
