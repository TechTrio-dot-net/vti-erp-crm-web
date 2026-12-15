-- Deliverable-level Project Task Board: one row per item of a project (video 3 of 20), manual tasks on the board,
-- and stage history per deliverable or task.
-- Additive only and safe to run again: nothing is dropped or deleted, every statement checks before it creates or
-- backfills, and existing projects, tasks, assignments and completed work are left as they are.
CREATE TABLE IF NOT EXISTS "project_deliverables" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"item_no" integer NOT NULL,
	"board_stage" text DEFAULT 'TO_DO' NOT NULL,
	"board_stage_updated_at" timestamp with time zone,
	"board_stage_updated_by" uuid,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"needs_review" boolean DEFAULT false NOT NULL,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- A history row can now be about a manual task without a project (loosens a rule; no data changes)
ALTER TABLE "project_stage_transitions" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_stage_transitions" ADD COLUMN IF NOT EXISTS "deliverable_id" uuid;--> statement-breakpoint
ALTER TABLE "project_stage_transitions" ADD COLUMN IF NOT EXISTS "task_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "board_stage" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "board_stage_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "board_stage_updated_by" uuid;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_deliverables" ADD CONSTRAINT "project_deliverables_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_deliverables" ADD CONSTRAINT "project_deliverables_board_stage_updated_by_users_id_fk" FOREIGN KEY ("board_stage_updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_stage_transitions" ADD CONSTRAINT "project_stage_transitions_deliverable_id_project_deliverables_id_fk" FOREIGN KEY ("deliverable_id") REFERENCES "public"."project_deliverables"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_stage_transitions" ADD CONSTRAINT "project_stage_transitions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "tasks" ADD CONSTRAINT "tasks_board_stage_updated_by_users_id_fk" FOREIGN KEY ("board_stage_updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
-- One deliverable per item number of a project: what stops duplicates, also under concurrent inserts
CREATE UNIQUE INDEX IF NOT EXISTS "project_deliverables_project_id_item_no_index" ON "project_deliverables" USING btree ("project_id","item_no");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_deliverables_board_stage_index" ON "project_deliverables" USING btree ("board_stage");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_stage_transitions_deliverable_id_created_at_index" ON "project_stage_transitions" USING btree ("deliverable_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_stage_transitions_task_id_created_at_index" ON "project_stage_transitions" USING btree ("task_id","created_at");--> statement-breakpoint

-- ── Data: one deliverable per item of every project ──
-- Only what the records show is used; anything that would need guessing is flagged for a coordinator to confirm.
--   completed project                      → Completed (the order was delivered)
--   single-item project                    → the column the project card is in now (set by hand on the board)
--   bulk order, item with no work started  → To-Do
--   bulk order, item in production         → column of its earliest unfinished step (Script / Shoot / Edit);
--                                            flagged when a later step started before an earlier one finished
--   bulk order, every step of the item done → Client Approval, flagged (delivery is not recorded per item)
--   bulk order, unfinished step without a column (design, development, post…) → To-Do, flagged
-- Items that already have a deliverable row are left alone.
WITH steps(step_key, step_order, stage) AS (
  VALUES
    ('script', 1, 'SCRIPT'), ('translation', 2, 'SCRIPT'),
    ('shoot', 3, 'SHOOT'), ('recording', 4, 'SHOOT'), ('dubbing', 5, 'SHOOT'),
    ('video_edit', 6, 'EDIT'), ('audio_edit', 7, 'EDIT'), ('mixing', 8, 'EDIT'),
    ('design', 9, NULL), ('development', 10, NULL), ('post', 11, NULL), ('ads', 12, NULL), ('launch', 13, NULL)
),
items AS (
  SELECT p."id" AS project_id, g.item_no, p."item_count", p."project_status", p."board_stage" AS project_stage,
    coalesce(p."board_stage_updated_at", p."updated_at") AS project_stage_at
  FROM "projects" p
  CROSS JOIN LATERAL generate_series(
    1,
    GREATEST(p."item_count", 1, (SELECT coalesce(max(t."item_no"), 1) FROM "tasks" t WHERE t."project_id" = p."id" AND t."workflow_step" IS NOT NULL))
  ) AS g(item_no)
),
item_tasks AS (
  SELECT t."project_id", coalesce(t."item_no", 1) AS item_no, t."workflow_step", coalesce(s.step_order, 99) AS step_order, s.stage,
    t."status", t."completed_at"
  FROM "tasks" t
  LEFT JOIN steps s ON s.step_key = t."workflow_step"
  WHERE t."workflow_step" IS NOT NULL AND t."project_id" IS NOT NULL
),
per_item AS (
  SELECT "project_id", item_no,
    bool_or("status" NOT IN ('BACKLOG', 'TO_DO')) AS started,
    bool_and("status" = 'COMPLETED') AS all_done,
    max("completed_at") AS last_completed_at,
    min(step_order) FILTER (WHERE "status" <> 'COMPLETED') AS first_open_order,
    max(step_order) FILTER (WHERE "status" NOT IN ('BACKLOG', 'TO_DO', 'COMPLETED')) AS last_active_order
  FROM item_tasks
  GROUP BY 1, 2
),
placed AS (
  SELECT i.project_id, i.item_no, i."project_status", i."item_count", i.project_stage, i.project_stage_at, pi.started, pi.all_done, pi.last_completed_at,
    pi.first_open_order, pi.last_active_order,
    (SELECT it.stage FROM item_tasks it
      WHERE it."project_id" = i.project_id AND it.item_no = i.item_no AND it."status" <> 'COMPLETED'
      ORDER BY it.step_order LIMIT 1) AS open_stage,
    (SELECT it."workflow_step" FROM item_tasks it
      WHERE it."project_id" = i.project_id AND it.item_no = i.item_no AND it."status" <> 'COMPLETED'
      ORDER BY it.step_order LIMIT 1) AS open_step
  FROM items i
  LEFT JOIN per_item pi ON pi."project_id" = i.project_id AND pi.item_no = i.item_no
),
decided AS (
  SELECT project_id, item_no, last_completed_at, project_stage_at,
    CASE
      WHEN "project_status" = 'COMPLETED' THEN 'COMPLETED'
      WHEN "item_count" <= 1 AND item_no = 1 THEN project_stage
      WHEN started IS NOT TRUE THEN 'TO_DO'
      WHEN all_done THEN 'CLIENT_APPROVAL'
      WHEN open_stage IS NOT NULL THEN open_stage
      ELSE 'TO_DO'
    END AS stage,
    CASE
      WHEN "project_status" = 'COMPLETED' OR ("item_count" <= 1 AND item_no = 1) OR started IS NOT TRUE THEN NULL
      WHEN all_done THEN 'Every production step of this item is done, but its client approval and delivery are not recorded per item. Confirm its column.'
      WHEN open_stage IS NULL THEN 'Work has started and the next open step (' || coalesce(open_step, 'unknown') || ') has no board column. Confirm its column.'
      WHEN last_active_order > first_open_order THEN 'A later step was started before an earlier one finished. Confirm its column.'
      ELSE NULL
    END AS review_note
  FROM placed
)
INSERT INTO "project_deliverables" ("project_id", "item_no", "board_stage", "board_stage_updated_at", "started_at", "completed_at", "needs_review", "review_note")
SELECT project_id, item_no, stage,
  -- When it got to its column, where known (so long-finished work doesn't count as recently completed)
  CASE WHEN stage = 'COMPLETED' THEN coalesce(last_completed_at, project_stage_at)
       WHEN review_note IS NULL AND stage <> 'TO_DO' THEN project_stage_at
       ELSE now() END,
  NULL,
  CASE WHEN stage = 'COMPLETED' THEN last_completed_at END,
  review_note IS NOT NULL, review_note
FROM decided
ON CONFLICT ("project_id", "item_no") DO NOTHING;--> statement-breakpoint

-- The placement is the first entry of each deliverable's stage history
INSERT INTO "project_stage_transitions" ("project_id", "deliverable_id", "from_stage", "to_stage", "moved_by", "progress", "note", "created_at")
SELECT d."project_id", d."id", NULL, d."board_stage", NULL, '{}'::jsonb,
  CASE WHEN d."needs_review" THEN 'Placed from the existing production records; needs review' ELSE 'Placed from the existing production records' END, now()
FROM "project_deliverables" d
WHERE NOT EXISTS (SELECT 1 FROM "project_stage_transitions" t WHERE t."deliverable_id" = d."id");--> statement-breakpoint

-- ── Data: manual tasks (no production step) get a board column ──
-- Completed ones in Completed, the rest in To-Do. Their status, assignee and deadline are not touched.
UPDATE "tasks"
SET "board_stage" = CASE WHEN "status" = 'COMPLETED' THEN 'COMPLETED' ELSE 'TO_DO' END,
    "board_stage_updated_at" = coalesce("completed_at", "updated_at")
WHERE "workflow_step" IS NULL AND "board_stage" IS NULL;
