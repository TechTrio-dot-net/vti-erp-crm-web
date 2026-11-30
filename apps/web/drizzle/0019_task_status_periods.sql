CREATE TABLE "task_status_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "task_status_periods" ADD CONSTRAINT "task_status_periods_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_status_periods_task_id_started_at_index" ON "task_status_periods" USING btree ("task_id","started_at");--> statement-breakpoint
-- Every new task and every status change closes the open period and opens one for the new status,
-- whichever code path made the change (board drag, task dialog, project steps, client rejection…)
CREATE OR REPLACE FUNCTION "track_task_status"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    UPDATE "task_status_periods" SET "ended_at" = now() WHERE "task_id" = NEW.id AND "ended_at" IS NULL;
  END IF;
  INSERT INTO "task_status_periods" ("task_id", "status", "started_at") VALUES (NEW.id, NEW.status, now());
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tasks_track_status" AFTER INSERT OR UPDATE OF "status" ON "tasks" FOR EACH ROW EXECUTE FUNCTION "track_task_status"();--> statement-breakpoint
-- Existing tasks have no history: start their current status at their last update, the best estimate available
INSERT INTO "task_status_periods" ("task_id", "status", "started_at") SELECT "id", "status", "updated_at" FROM "tasks";
