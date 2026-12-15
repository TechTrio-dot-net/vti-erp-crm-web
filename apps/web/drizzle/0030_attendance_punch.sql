-- Attendance: where each punch came from, breaks, a full change log, and the permissions that decide who punches
-- and who manages attendance. Existing rows keep their times and statuses.
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "break_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "check_in_source" text;--> statement-breakpoint
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "check_out_source" text;--> statement-breakpoint
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "updated_by" uuid;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance" ADD CONSTRAINT "attendance_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
-- Punches recorded before sources existed were the employees' own check-ins
UPDATE "attendance" SET "check_in_source" = 'SELF' WHERE "check_in_at" IS NOT NULL AND "check_in_source" IS NULL;--> statement-breakpoint
UPDATE "attendance" SET "check_out_source" = 'SELF' WHERE "check_out_at" IS NOT NULL AND "check_out_source" IS NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "attendance_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attendance_id" uuid,
	"user_id" uuid NOT NULL,
	"date" date NOT NULL,
	"changed_by" uuid,
	"action" text NOT NULL,
	"source" text,
	"reason" text,
	"before" jsonb,
	"after" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance_changes" ADD CONSTRAINT "attendance_changes_attendance_id_attendance_id_fk" FOREIGN KEY ("attendance_id") REFERENCES "public"."attendance"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance_changes" ADD CONSTRAINT "attendance_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance_changes" ADD CONSTRAINT "attendance_changes_changed_by_users_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attendance_changes_user_id_date_index" ON "attendance_changes" USING btree ("user_id","date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attendance_changes_created_at_index" ON "attendance_changes" USING btree ("created_at");--> statement-breakpoint
-- Every employee role punches in and out; Super Admin, Management, Admin and clients don't (they can be granted it
-- in Roles & Permissions). Super Admin and Management never punch, whatever their role says.
UPDATE "roles" SET "permissions" = array_append("permissions", 'attendance.punch'), "updated_at" = now()
  WHERE "slug" NOT IN ('SUPER_ADMIN', 'MANAGEMENT', 'ADMIN', 'VTI_ADMIN', 'CLIENT') AND NOT ('attendance.punch' = ANY("permissions"));--> statement-breakpoint
UPDATE "roles" SET "permissions" = array_append("permissions", 'attendance.manage'), "updated_at" = now()
  WHERE "slug" IN ('HR', 'VTI_HR', 'ADMIN', 'VTI_ADMIN') AND NOT ('attendance.manage' = ANY("permissions"));--> statement-breakpoint
-- Who saw everyone's attendance before (project managers and coordination) keeps seeing it
UPDATE "roles" SET "permissions" = array_append("permissions", 'attendance.view_all'), "updated_at" = now()
  WHERE "slug" IN ('PROJECT_MANAGER', 'VTI_COORDINATION', 'COORDINATION') AND NOT ('attendance.view_all' = ANY("permissions"));
