"use client";

import { useSearchParams } from "next/navigation";
import { EmployeeTaskBoard } from "@/components/tasks/EmployeeTaskBoard";
import { TaskBoardTabs } from "@/components/tasks/TaskBoardTabs";

/** Every employee's own task board, whatever their role: tasks given to them and ones they added themselves */
export default function MyTaskBoardPage() {
  const searchParams = useSearchParams();
  return (
    <div className="page space-y-4">
      <div className="page-header flex-wrap gap-3">
        <div>
          <h1 className="page-title">My Task Board</h1>
          <p className="page-subtitle">Check a task when it&apos;s done, uncheck it to reopen. Use Add Reason to explain anything that&apos;s holding a task up.</p>
        </div>
        <TaskBoardTabs />
      </div>
      <EmployeeTaskBoard userId="me" initialTaskId={searchParams?.get("task")} />
    </div>
  );
}
