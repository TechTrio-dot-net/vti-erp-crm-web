-- Late-arrival deductions HR has decided: every N late arrivals in a month (attendance.late_marks_per_half_day)
-- come to half a day; HR approves them (deducting the days from a leave balance) or waives them. What is still due
-- is worked out from the punches less what HR has already decided.
CREATE TABLE IF NOT EXISTS "attendance_late_deductions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"month" text NOT NULL,
	"late_count" integer NOT NULL,
	"days" numeric(4, 1) NOT NULL,
	"status" text NOT NULL,
	"leave_type_id" uuid,
	"remarks" text,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance_late_deductions" ADD CONSTRAINT "attendance_late_deductions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance_late_deductions" ADD CONSTRAINT "attendance_late_deductions_leave_type_id_leave_types_id_fk" FOREIGN KEY ("leave_type_id") REFERENCES "public"."leave_types"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "attendance_late_deductions" ADD CONSTRAINT "attendance_late_deductions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attendance_late_deductions_user_id_month_index" ON "attendance_late_deductions" USING btree ("user_id","month");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attendance_late_deductions_month_index" ON "attendance_late_deductions" USING btree ("month");
