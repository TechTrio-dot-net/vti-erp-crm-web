-- Project Task Board (manual project stages) and Employee Task Boards.
-- Additive only, and safe to run again: every statement checks before it creates or backfills.
CREATE TABLE IF NOT EXISTS "project_stage_transitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"from_stage" text,
	"to_stage" text NOT NULL,
	"moved_by" uuid,
	"progress" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "task_overdue_reasons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"user_id" uuid,
	"missed_deadline" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"proposed_deadline" timestamp with time zone,
	"status" text DEFAULT 'NO_EXTENSION' NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "board_stage" text DEFAULT 'TO_DO' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "board_stage_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "board_stage_updated_by" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "deadline_has_time" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "original_deadline" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "completed_by" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "assignee_role" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "archived_by" uuid;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_stage_transitions" ADD CONSTRAINT "project_stage_transitions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_stage_transitions" ADD CONSTRAINT "project_stage_transitions_moved_by_users_id_fk" FOREIGN KEY ("moved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "task_overdue_reasons" ADD CONSTRAINT "task_overdue_reasons_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "task_overdue_reasons" ADD CONSTRAINT "task_overdue_reasons_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "task_overdue_reasons" ADD CONSTRAINT "task_overdue_reasons_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "projects" ADD CONSTRAINT "projects_board_stage_updated_by_users_id_fk" FOREIGN KEY ("board_stage_updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "tasks" ADD CONSTRAINT "tasks_completed_by_users_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "tasks" ADD CONSTRAINT "tasks_archived_by_users_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_stage_transitions_project_id_created_at_index" ON "project_stage_transitions" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "task_overdue_reasons_task_id_missed_deadline_index" ON "task_overdue_reasons" USING btree ("task_id","missed_deadline");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_overdue_reasons_status_index" ON "task_overdue_reasons" USING btree ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_board_stage_index" ON "projects" USING btree ("board_stage");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_employee_board_idx" ON "tasks" USING btree ("assigned_to","status","deadline") WHERE "tasks"."workflow_step" IS NULL AND "tasks"."archived_at" IS NULL;--> statement-breakpoint

-- ── Data: place every existing project on the new board (the old board had a Backlog column of tasks) ──
-- One card per project, whatever its number of tasks. A project already placed (it has a transition) is left alone.
--   completed project                      → Completed
--   no production step started yet         → To-Do   (the former Backlog / waiting projects)
--   otherwise the earliest unfinished step → Script / Shoot / Edit; every step done but not completed → Client Approval
UPDATE "projects" p
SET
  "board_stage" = CASE
    WHEN p."project_status" = 'COMPLETED' THEN 'COMPLETED'
    WHEN NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p."workflow") s WHERE s->>'status' IN ('IN_PROGRESS', 'DONE')
    ) THEN 'TO_DO'
    ELSE coalesce((
      SELECT o.stage
      FROM jsonb_array_elements(p."workflow") s
      JOIN (VALUES
        ('script', 1, 'SCRIPT'), ('translation', 2, 'SCRIPT'),
        ('shoot', 3, 'SHOOT'), ('recording', 4, 'SHOOT'), ('dubbing', 5, 'SHOOT'), ('design', 9, 'SHOOT'),
        ('video_edit', 6, 'EDIT'), ('audio_edit', 7, 'EDIT'), ('mixing', 8, 'EDIT'), ('development', 10, 'EDIT'),
        ('post', 11, 'CLIENT_APPROVAL'), ('ads', 12, 'CLIENT_APPROVAL'), ('launch', 13, 'CLIENT_APPROVAL')
      ) AS o(step_key, step_order, stage) ON o.step_key = s->>'key'
      WHERE coalesce(s->>'status', 'PENDING') <> 'DONE'
      ORDER BY o.step_order
      LIMIT 1
    ), 'CLIENT_APPROVAL')
  END,
  "board_stage_updated_at" = coalesce(p."board_stage_updated_at", p."updated_at")
WHERE NOT EXISTS (SELECT 1 FROM "project_stage_transitions" t WHERE t."project_id" = p."id");--> statement-breakpoint

-- The placement is the first entry of each project's stage history
INSERT INTO "project_stage_transitions" ("project_id", "from_stage", "to_stage", "moved_by", "progress", "note", "created_at")
SELECT p."id", NULL, p."board_stage", NULL, '{}'::jsonb, 'Placed on the Project Task Board from the existing production workflow', now()
FROM "projects" p
WHERE NOT EXISTS (SELECT 1 FROM "project_stage_transitions" t WHERE t."project_id" = p."id");--> statement-breakpoint

-- ── Data: general (non-production) tasks become employee board tasks ──
-- Deadlines picked with a date only were stored at midnight UTC; they now mean the end of that day in the
-- business timezone, so a task due "13 Dec" is not overdue on the morning of the 13th. Other times are kept.
UPDATE "tasks"
SET "deadline" = ((("deadline" AT TIME ZONE 'UTC')::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') - interval '1 millisecond'
WHERE "workflow_step" IS NULL
  AND "deadline" IS NOT NULL
  AND "original_deadline" IS NULL
  AND ("deadline" AT TIME ZONE 'UTC')::time = '00:00:00';--> statement-breakpoint
UPDATE "tasks"
SET "deadline_has_time" = true
WHERE "workflow_step" IS NULL
  AND "deadline" IS NOT NULL
  AND "original_deadline" IS NULL
  AND ("deadline" AT TIME ZONE 'Asia/Kolkata')::time <> '23:59:59.999';--> statement-breakpoint
UPDATE "tasks" SET "original_deadline" = "deadline" WHERE "workflow_step" IS NULL AND "deadline" IS NOT NULL AND "original_deadline" IS NULL;--> statement-breakpoint
UPDATE "tasks" t SET "assignee_role" = u."role" FROM "users" u WHERE u."id" = t."assigned_to" AND t."assignee_role" IS NULL;
