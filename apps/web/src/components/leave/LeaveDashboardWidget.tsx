"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CalendarDays, Inbox } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { durationText, leaveDates, takesPersonalLeave, useCanApproveLeave, useLeaveMe, type LeaveApplication } from "@/lib/leave";
import { Skeleton } from "@/components/ui/skeleton";
import { ApplyLeaveButton } from "./ApplyLeaveDialog";
import { LeaveActionDialog, type LeaveAction } from "./LeaveActionDialog";
import { LeaveActionButtons, LeaveApplicationDialog } from "./LeaveApplicationDialog";

/**
 * Pending leave requests the user may decide, with Approve / Reject right here. Shown on the main dashboards to
 * HR, admins and managers; the API only returns applications in their scope.
 */
export function PendingLeaveRequests({ limit = 5 }: { limit?: number }) {
  const canApprove = useCanApproveLeave();
  const [open, setOpen] = useState<string | null>(null);
  const [action, setAction] = useState<{ app: LeaveApplication; action: LeaveAction } | null>(null);
  const { data, isLoading, isError } = useQuery({
    queryKey: ["leave", "applications", "pending-widget"],
    queryFn: () => api<LeaveApplication[]>("/leave/applications?status=PENDING"),
    enabled: canApprove,
    refetchInterval: 60_000,
  });
  if (!canApprove) return null;
  const rows = (data ?? []).filter((a) => a.actions.approve || a.actions.reject);

  return (
    <section className="card" aria-label="Pending leave requests">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
        <p className="text-[15px] font-semibold">Pending Leave Requests</p>
        <span className={`badge ${rows.length ? "badge-yellow" : "badge-gray"}`}>{rows.length}</span>
        <Link href="/leave/manage" className="ml-auto inline-flex items-center gap-1 text-sm font-medium hover:underline">Leave Management<ArrowRight className="size-3.5" /></Link>
      </div>
      {isLoading ? (
        <div className="p-5 space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-12" />)}</div>
      ) : isError ? (
        <p className="p-5 text-sm text-destructive">Could not load leave requests.</p>
      ) : rows.length === 0 ? (
        <div className="py-8 flex flex-col items-center gap-2 text-sm text-muted-foreground"><Inbox className="size-6" />No leave requests waiting for you</div>
      ) : (
        <ul className="divide-y divide-border/60">
          {rows.slice(0, limit).map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <button type="button" onClick={() => setOpen(a.id)} className="min-w-0 flex-1 text-left">
                <p className="font-semibold truncate">{a.employeeName} <span className="font-normal text-muted-foreground">· {a.departmentName ?? a.designationName}</span></p>
                <p className="text-sm text-muted-foreground truncate">{a.leaveTypeName} · {durationText(a)} · {leaveDates(a.fromDate, a.toDate)} · {a.reason}</p>
              </button>
              <LeaveActionButtons application={a} onAction={(act) => setAction({ app: a, action: act })} />
            </li>
          ))}
          {rows.length > limit && (
            <li className="px-5 py-2 text-sm"><Link href="/leave/manage?status=PENDING" className="hover:underline">{rows.length - limit} more pending…</Link></li>
          )}
        </ul>
      )}
      <LeaveApplicationDialog applicationId={open} onClose={() => setOpen(null)} />
      <LeaveActionDialog application={action?.app ?? null} action={action?.action ?? null} onClose={() => setAction(null)} />
    </section>
  );
}

/** Apply for Leave plus the employee's own leave at a glance, for every staff dashboard */
export function MyLeaveCard() {
  const role = useAuthStore((s) => s.user?.role);
  const { data, isLoading } = useLeaveMe(takesPersonalLeave(role));
  // Clients, Super Admin and Admin have no personal leave
  if (!takesPersonalLeave(role)) return null;
  return (
    <section className="card p-4 flex flex-wrap items-center gap-4" aria-label="My leave">
      <div className="icon-chip size-10 icon-chip-purple"><CalendarDays className="size-5" /></div>
      <div className="min-w-0 flex-1">
        <p className="font-semibold">My Leaves</p>
        {isLoading || !data ? <Skeleton className="h-4 w-56 mt-1" /> : (
          <p className="text-sm text-muted-foreground">
            <b className="text-foreground">{data.stats.available}</b> days available · {data.stats.pending} pending · {data.stats.upcoming} upcoming
            {(data.stats.unpaid ?? 0) > 0 && <span className="font-semibold text-red-600 dark:text-red-400"> · {data.stats.unpaid} unpaid</span>}
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Link href="/leave" className="inline-flex items-center h-9 px-3 rounded-lg border border-border text-sm font-semibold hover:bg-muted/60">View</Link>
        <ApplyLeaveButton />
      </div>
    </section>
  );
}

/** What every dashboard shows about leave: the employee's own card, and approvers' pending requests */
export function LeaveDashboardWidget() {
  return (
    <div className="space-y-4">
      <MyLeaveCard />
      <PendingLeaveRequests />
    </div>
  );
}
