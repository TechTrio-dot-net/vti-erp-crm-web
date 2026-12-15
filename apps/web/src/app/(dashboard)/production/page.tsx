"use client";

import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CalendarDays, CheckCircle2, Eye, Hourglass, ListTodo, PlayCircle, RotateCcw, Timer } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { canMonitorProduction } from "@/lib/production";
import { isPathEnabled } from "@/lib/modules";
import { STEP_LABELS } from "@/lib/projectWorkflow";
import { ErrorState, LoadingBlock, PageHeader, StatCard } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/components/tasks/TaskTimeTracking";
import { LiveTimer, type TaskRow, type Timing } from "@/components/production/shared";
import { LeaveDashboardWidget } from "@/components/leave/LeaveDashboardWidget";
import { AttendanceCard } from "@/components/attendance/AttendanceCard";

type Dashboard = {
  role: string;
  roleLabel: string;
  counts: { total: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; dueToday: number };
  time: { productionMs: number; reviewMs: number };
  activeTasks: Array<TaskRow & { timeTracking?: Timing }>;
};

/**
 * Production employee dashboard: counts, the running task with its live timer and attendance. The tasks
 * themselves are worked on the Tasks board (Product → Tasks), which refreshes these numbers as they move.
 */
export default function MyProductionPage() {
  const router = useRouter();
  const role = useAuthStore((s) => s.user?.role ?? "");

  const dash = useQuery({
    queryKey: ["production", "me", "dashboard"],
    queryFn: () => api<Dashboard>("/production/me/dashboard"),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  const toBoard = () => router.push("/tasks");

  if (dash.isError) return <div className="page"><ErrorState message="Could not load your dashboard" /></div>;
  if (dash.isLoading || !dash.data) return <div className="page space-y-5"><PageHeader title="My Production" /><LoadingBlock rows={8} /></div>;
  const d = dash.data;
  const c = d.counts;
  const fetchedAt = dash.dataUpdatedAt;

  return (
    <div className="page space-y-6">
      <PageHeader title="My Production" subtitle={`${d.roleLabel} · your assigned tasks, time and attendance`}>
        <Button variant="outline" onClick={toBoard}>Open Tasks board</Button>
        {canMonitorProduction(role) && isPathEnabled("/production/manage") && <Button variant="outline" onClick={() => router.push("/production/manage")}>Production control</Button>}
      </PageHeader>
      <AttendanceCard />
      <LeaveDashboardWidget />

      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-4">
        <StatCard label="Assigned" value={c.total} icon={ListTodo} tone="blue" onClick={toBoard} />
        <StatCard label="Pending" value={c.pending} icon={Hourglass} tone="sky" onClick={toBoard} />
        <StatCard label="Ongoing" value={c.ongoing} icon={PlayCircle} tone="amber" onClick={toBoard} />
        <StatCard label="In review" value={c.inReview} icon={Eye} tone="purple" onClick={toBoard} />
        <StatCard label="Revisions" value={c.revision} icon={RotateCcw} tone="amber" onClick={toBoard} />
        <StatCard label="Completed" value={c.completed} icon={CheckCircle2} tone="green" onClick={toBoard} />
        <StatCard label="Overdue" value={c.overdue} icon={AlertTriangle} tone="red" onClick={toBoard} />
        <StatCard label="Due today" value={c.dueToday} icon={CalendarDays} tone="sky" onClick={toBoard} />
      </div>

      <div className="grid lg:grid-cols-3 gap-4">
        <div className="card p-5 lg:col-span-2 space-y-3">
          <div className="flex items-center gap-2">
            <Timer className="size-4 text-amber-600" />
            <p className="text-[15px] font-semibold flex-1">Current active task</p>
            <span className="text-xs text-muted-foreground">Total production time: <b>{formatDuration(d.time.productionMs)}</b></span>
          </div>
          {d.activeTasks.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">No task in production. Start one from the Tasks board.</p>
          ) : (
            d.activeTasks.map((t) => (
              <button key={t.id} type="button" onClick={() => router.push(`/production/tasks/${t.id}`)} className="w-full text-left rounded-xl border border-amber-300/60 bg-amber-50/50 dark:bg-amber-400/5 p-4 flex flex-wrap items-center gap-4 hover:shadow-sm transition">
                <div className="flex-1 min-w-0">
                  <p className="font-semibold truncate">{t.title}</p>
                  <p className="text-xs text-muted-foreground">{t.projectName} · {t.clientName} · {STEP_LABELS[t.workflowStep ?? ""] ?? t.workflowStep}</p>
                </div>
                <div className="text-right">
                  <p className="text-2xl"><LiveTimer status={t.status} timing={t.timeTracking} fetchedAt={fetchedAt} /></p>
                  <p className="text-[11px] text-muted-foreground">accumulated production time</p>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

    </div>
  );
}
