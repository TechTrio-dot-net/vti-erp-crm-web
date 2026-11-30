ALTER TABLE "projects" ADD COLUMN "project_type" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "item_count" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "item_label" text DEFAULT 'Video' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "item_no" integer;--> statement-breakpoint
CREATE INDEX "tasks_project_id_workflow_step_item_no_index" ON "tasks" USING btree ("project_id","workflow_step","item_no");