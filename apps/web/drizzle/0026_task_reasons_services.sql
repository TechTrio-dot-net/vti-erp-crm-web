-- Task board corrections: an optional business service on any task, and non-completion reasons that can be given at
-- any time and added to (no longer one per missed deadline). Safe to run more than once; no data is changed or removed.
DROP INDEX IF EXISTS "task_overdue_reasons_task_id_missed_deadline_index";--> statement-breakpoint
ALTER TABLE "task_overdue_reasons" ALTER COLUMN "missed_deadline" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_overdue_reasons" ADD COLUMN IF NOT EXISTS "notes" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "service_id" uuid;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "tasks" ADD CONSTRAINT "tasks_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_overdue_reasons_task_id_created_at_index" ON "task_overdue_reasons" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_service_id_index" ON "tasks" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_overdue_reasons_task_id_missed_deadline_index" ON "task_overdue_reasons" USING btree ("task_id","missed_deadline");
