"use client";

import { CalendarOff, TriangleAlert } from "lucide-react";
import { leaveClashes, leaveDates, leaveOf, SESSION_LABEL, type StaffLeave } from "@/lib/leave";

/**
 * Leave hints for task assignment. They only inform: nothing here reassigns, completes or removes a task.
 * The data comes from useStaffLeave() (approved leave only, never the reason).
 */

const describe = (l: StaffLeave) =>
  l.durationType === "HALF_DAY" && l.halfDaySession ? `${leaveDates(l.fromDate, l.toDate)} (${SESSION_LABEL[l.halfDaySession]})` : leaveDates(l.fromDate, l.toDate);

/** "On leave" today, or the next approved leave within the loaded range */
export function OnLeaveBadge({ leaves, userId, today, upcoming = true }: { leaves?: StaffLeave[]; userId?: string | null; today?: string; upcoming?: boolean }) {
  if (!today) return null;
  const mine = leaveOf(leaves, userId);
  const now = mine.find((l) => l.leaveDays.includes(today));
  if (now) {
    return (
      <span className="badge badge-red inline-flex items-center gap-1 whitespace-nowrap" title={`On approved leave: ${describe(now)}`}>
        <CalendarOff className="size-3" />
        {now.durationType === "HALF_DAY" ? "On leave (half day)" : "On leave"}
      </span>
    );
  }
  if (!upcoming) return null;
  const next = mine.filter((l) => l.leaveDays.some((d) => d > today)).sort((a, b) => a.fromDate.localeCompare(b.fromDate))[0];
  if (!next) return null;
  return (
    <span className="badge badge-yellow inline-flex items-center gap-1 whitespace-nowrap" title="Approved upcoming leave">
      <CalendarOff className="size-3" />
      Leave {describe(next)}
    </span>
  );
}

/** Warning when the person is on approved leave between today and the task's deadline day */
export function LeaveClashWarning({ leaves, userId, today, deadlineDay, name }: { leaves?: StaffLeave[]; userId?: string | null; today?: string; deadlineDay?: string | null; name?: string }) {
  if (!today || !userId) return null;
  const clashes = leaveClashes(leaves, userId, today, deadlineDay);
  if (clashes.length === 0) return null;
  return (
    <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {name ?? "This person"} has approved leave {clashes.map(describe).join(", ")}
        {deadlineDay ? " before this deadline" : ""}. You can still assign it, or pick someone else.
      </span>
    </div>
  );
}
