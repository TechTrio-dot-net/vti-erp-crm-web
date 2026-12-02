"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CalendarDays, CheckCircle2, Eye, Hourglass, ListTodo, PlayCircle, RotateCcw, Timer } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { canMonitorProduction, PRODUCTION_STATUS } from "@/lib/production";
import { STEP_LABELS } from "@/lib/projectWorkflow";
import { ErrorState, FilterBar, LoadingBlock, PageHeader, StatCard, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDuration } from "@/components/tasks/TaskTimeTracking";
import { AttendanceCard, LiveTimer, type TaskRow, type Timing } from "@/components/production/shared";
import { DateRange, Pager, TaskTable } from "@/components/production/TaskTable";

type Dashboard = {
  role: string;
  roleLabel: string;
  counts: { total: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; dueToday: number };
  time: { productionMs: number; reviewMs: number };
  activeTasks: Array<TaskRow & { timeTracking?: Timing }>;
};

type Filters = {
  status: string; priority: string; projectId: string; clientId: string; q: string;
  deadlineFrom: string; deadlineTo: string; assignedFrom: string; assignedTo: string; completedFrom: string; completedTo: string;
  overdue: string; dueToday: string;
};
const EMPTY: Filters = { status: "", priority: "", projectId: "", clientId: "", q: "", deadlineFrom: "", deadlineTo: "", assignedFrom: "", assignedTo: "", completedFrom: "", completedTo: "", overdue: "", dueToday: "" };

/** Production employee dashboard: counts, the running task with its live timer, attendance and the task list */
export default function MyProductionPage() {
  const router = useRouter();
  const role = useAuthStore((s) => s.user?.role ?? "");
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [page, setPage] = useState(1);

  const dash = useQuery({
    queryKey: ["production", "me", "dashboard"],
    queryFn: () => api<Dashboard>("/production/me/dashboard"),
    refetchInterval: 60_000,
  });
  const params = new URLSearchParams(Object.entries({ ...filters, page: String(page), pageSize: "20" }).filter(([, v]) => v));
  const list = useQuery({
    queryKey: ["production", "me", "tasks", params.toString()],
    queryFn: () => api<{ rows: TaskRow[]; total: number; page: number; pageSize: number }>(`/production/tasks?${params}`),
    placeholderData: (prev) => prev,
  });

  const set = (patch: Partial<Filters>) => { setFilters((f) => ({ ...f, ...patch })); setPage(1); };
  const tile = (patch: Partial<Filters>) => set({ ...EMPTY, ...patch });
  // Lists for the project / client filters come from the employee's own tasks
  const projectsSeen = new Map((list.data?.rows ?? []).map((t) => [t.projectId, t.projectName]));
  const clientsSeen = new Map((list.data?.rows ?? []).map((t) => [t.clientId, t.clientName]));

  if (dash.isError) return <div className="page"><ErrorState message="Could not load your dashboard" /></div>;
  if (dash.isLoading || !dash.data) return <div className="page space-y-5"><PageHeader title="My Production" /><LoadingBlock rows={8} /></div>;
  const d = dash.data;
  const c = d.counts;
  const fetchedAt = dash.dataUpdatedAt;

  return (
    <div className="page space-y-6">
      <PageHeader title="My Production" subtitle={`${d.roleLabel} · your assigned tasks, time and attendance`}>
        {canMonitorProduction(role) && <Button variant="outline" onClick={() => router.push("/production/manage")}>Production control</Button>}
      </PageHeader>

      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-4">
        <StatCard label="Assigned" value={c.total} icon={ListTodo} tone="blue" onClick={() => tile({})} active={!filters.status && !filters.overdue && !filters.dueToday} />
        <StatCard label="Pending" value={c.pending} icon={Hourglass} tone="sky" onClick={() => tile({ status: "PENDING" })} active={filters.status === "PENDING"} />
        <StatCard label="Ongoing" value={c.ongoing} icon={PlayCircle} tone="amber" onClick={() => tile({ status: "IN_PROGRESS" })} active={filters.status === "IN_PROGRESS"} />
        <StatCard label="In review" value={c.inReview} icon={Eye} tone="purple" onClick={() => tile({ status: "REVIEW" })} active={filters.status === "REVIEW"} />
        <StatCard label="Revisions" value={c.revision} icon={RotateCcw} tone="amber" onClick={() => tile({ status: "REVISION" })} active={filters.status === "REVISION"} />
        <StatCard label="Completed" value={c.completed} icon={CheckCircle2} tone="green" onClick={() => tile({ status: "COMPLETED" })} active={filters.status === "COMPLETED"} />
        <StatCard label="Overdue" value={c.overdue} icon={AlertTriangle} tone="red" onClick={() => tile({ overdue: "1" })} active={filters.overdue === "1"} />
        <StatCard label="Due today" value={c.dueToday} icon={CalendarDays} tone="sky" onClick={() => tile({ dueToday: "1" })} active={filters.dueToday === "1"} />
      </div>

      <div className="grid lg:grid-cols-3 gap-4">
        <div className="card p-5 lg:col-span-2 space-y-3">
          <div className="flex items-center gap-2">
            <Timer className="size-4 text-amber-600" />
            <p className="text-[15px] font-semibold flex-1">Current active task</p>
            <span className="text-xs text-muted-foreground">Total production time: <b>{formatDuration(d.time.productionMs)}</b></span>
          </div>
          {d.activeTasks.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">No task in production. Start one from the list below.</p>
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
        <AttendanceCard />
      </div>

      <FilterBar>
        <Input placeholder="Search task, project or client" value={filters.q} onChange={(e) => set({ q: e.target.value })} className="h-9 w-56" aria-label="Search" />
        <select className={selectCls} value={filters.status} onChange={(e) => set({ status: e.target.value })} aria-label="Status">
          <option value="">All statuses</option>
          <option value="PENDING">Pending</option>
          {Object.entries(PRODUCTION_STATUS).filter(([k]) => k !== "BACKLOG" && k !== "TO_DO").map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
        <select className={selectCls} value={filters.priority} onChange={(e) => set({ priority: e.target.value })} aria-label="Priority">
          <option value="">Any priority</option><option value="HIGH">High</option><option value="MEDIUM">Medium</option><option value="LOW">Low</option>
        </select>
        <select className={selectCls} value={filters.projectId} onChange={(e) => set({ projectId: e.target.value })} aria-label="Project">
          <option value="">All projects</option>
          {[...projectsSeen].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select className={selectCls} value={filters.clientId} onChange={(e) => set({ clientId: e.target.value })} aria-label="Client">
          <option value="">All clients</option>
          {[...clientsSeen].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <DateRange label="Deadline" from={filters.deadlineFrom} to={filters.deadlineTo} onChange={(from, to) => set({ deadlineFrom: from, deadlineTo: to })} />
        <DateRange label="Assigned" from={filters.assignedFrom} to={filters.assignedTo} onChange={(from, to) => set({ assignedFrom: from, assignedTo: to })} />
        <DateRange label="Completed" from={filters.completedFrom} to={filters.completedTo} onChange={(from, to) => set({ completedFrom: from, completedTo: to })} />
        {JSON.stringify(filters) !== JSON.stringify(EMPTY) && <Button variant="ghost" size="sm" onClick={() => set(EMPTY)}>Clear</Button>}
      </FilterBar>

      {list.isError ? <ErrorState message="Could not load your tasks" /> : (
        <TaskTable
          rows={list.data?.rows ?? []}
          fetchedAt={list.dataUpdatedAt}
          onOpen={(id) => router.push(`/production/tasks/${id}`)}
          footer={<Pager page={page} pageSize={20} total={list.data?.total ?? 0} onPage={setPage} />}
          empty={list.isLoading ? "Loading…" : "No tasks match"}
        />
      )}
    </div>
  );
}
