-- A manual task's board column now follows its status. Cards dragged on before this kept the status To Do, so give
-- them the status of the column they are in; otherwise they would jump back to To-Do. Any other status was set by
-- hand and wins over the column. completed_by stays empty: nobody is asked why an old task was late.
UPDATE "tasks" SET
  "status" = CASE "board_stage" WHEN 'COMPLETED' THEN 'COMPLETED' WHEN 'CLIENT_APPROVAL' THEN 'REVIEW' WHEN 'CHANGES' THEN 'REVISION' ELSE 'IN_PROGRESS' END,
  "completed_at" = CASE WHEN "board_stage" = 'COMPLETED' THEN coalesce("board_stage_updated_at", "updated_at") ELSE NULL END
WHERE "workflow_step" IS NULL AND "status" IN ('BACKLOG', 'TO_DO')
  AND "board_stage" IN ('SCRIPT', 'SHOOT', 'EDIT', 'CLIENT_APPROVAL', 'CHANGES', 'COMPLETED');
