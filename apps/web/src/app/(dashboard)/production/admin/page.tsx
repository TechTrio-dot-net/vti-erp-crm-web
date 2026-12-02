"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Eye, Hourglass, ListTodo, PlayCircle, RotateCcw, Timer } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDateTime } from "@/lib/crm";
import { PRODUCTION_ROLE_LABELS, PRODUCTION_ROLES, PRODUCTION_STATUS } from "@/lib/production";
import { PROJECT_TYPES, STEP_LABELS } from "@/lib/projectWorkflow";
import { DataTable, ErrorState, FilterBar, LoadingBlock, PageHeader, StatCard, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/components/tasks/TaskTimeTracking";
import { ActivityTimeline, DeadlineText, FileItem, LiveTimer, StatusBadge, attendanceBadge, type Activity, type FileInfo, type Timing } from "@/components/production/shared";
import { DateRange } from "@/components/production/TaskTable";

type OTask = {
  id: string; title: string; status: string; deadline: string | null; workflowStep: string | null; assigneeName: string | null; projectId: string; projectName: string;
  clientName: string; revisionCount: number; timeTracking: Timing; since?: string | null;
};
type Overview = {
  totals: { total: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; productionMs: number; reviewMs: number; revisions: number };
  byRole: Array<{ role: string; roleLabel: string; employees: number; tasks: number; completed: number; inReview: number; overdue: number; revisions: number; productionMs: number; avgProductionMs: number }>;
  employees: Array<{ id: string; name: string | null; roleLabel: string; tasks: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; productionMs: number; reviewMs: number; revisions: number; attendance: { status: string; checkInAt: string | null; checkOutAt: string | null } | null }>;
  activeTimers: OTask[];
  overdue: OTask[];
  awaitingReview: OTask[];
  projects: Array<{ id: string; projectName: string; clientName: string; projectType: string | null; tasks: number; completed: number; completion: number; productionMs: number; reviewMs: number; revisions: number }>;
  deliverables: Array<{ id: string; taskId: string; taskTitle: string; projectName: string; kind: string; version: number; reviewStatus: string; submittedAt: string; submitterName: string | null; files: FileInfo[]; externalLink: string | null }>;
  recentActivity: Activity[];
  truncated: boolean;
};

/** Admin / Super Admin view of all production: workload, performance, timers, reviews, deliverables and activity */
export default function ProductionAdminPage() {
  const router = useRouter();
  const [f, setF] = useState({ role: "", assignedTo: "", projectId: "", clientId: "", status: "", serviceType: "", createdFrom: "", createdTo: "" });
  const params = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
  const { data, isLoading, isError, dataUpdatedAt } = useQuery({
    queryKey: ["production", "overview", params.toString()],
    queryFn: () => api<Overview>(`/production/overview?${params}`),
    refetchInterval: 60_000,
    placeholderData: (prev) => prev,
  });
  const projects = useQuery({ queryKey: ["production", "projects", "options"], queryFn: () => api<{ rows: Array<{ id: string; projectName: string; clientName: string }> }>("/production/projects?pageSize=100") });
  const staff = useQuery({ queryKey: ["production", "employees", "all"], queryFn: () => api<Array<{ id: string; name: string; roleLabel: string }>>("/production/employees") });
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const openTask = (r: Record<string, unknown>) => router.push(`/production/tasks/${r.id as string}`);

  return (
    <div className="page space-y-6">
      <PageHeader title="Production Overview" subtitle="All projects, employees, timers, reviews and deliverables">
        <Button variant="outline" asChild><Link href="/production/attendance">Attendance</Link></Button>
      </PageHeader>

      <FilterBar>
        <select className={selectCls} value={f.role} onChange={(e) => set({ role: e.target.value })} aria-label="Role">
          <option value="">All roles</option>
          {PRODUCTION_ROLES.map((r) => <option key={r} value={r}>{PRODUCTION_ROLE_LABELS[r]}</option>)}
        </select>
        <select className={selectCls} value={f.assignedTo} onChange={(e) => set({ assignedTo: e.target.value })} aria-label="Employee">
          <option value="">All employees</option>
          {(staff.data ?? []).map((e) => <option key={e.id} value={e.id}>{e.name} · {e.roleLabel}</option>)}
        </select>
        <select className={selectCls} value={f.projectId} onChange={(e) => set({ projectId: e.target.value })} aria-label="Project">
          <option value="">All projects</option>
          {(projects.data?.rows ?? []).map((p) => <option key={p.id} value={p.id}>{p.projectName}</option>)}
        </select>
        <select className={selectCls} value={f.status} onChange={(e) => set({ status: e.target.value })} aria-label="Status">
          <option value="">All statuses</option>
          <option value="PENDING">Pending</option>
          {Object.entries(PRODUCTION_STATUS).filter(([k]) => k !== "BACKLOG" && k !== "TO_DO").map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
        <select className={selectCls} value={f.serviceType} onChange={(e) => set({ serviceType: e.target.value })} aria-label="Service type">
          <option value="">All services</option>
          {PROJECT_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
        </select>
        <DateRange label="Created" from={f.createdFrom} to={f.createdTo} onChange={(from, to) => set({ createdFrom: from, createdTo: to })} />
        {Object.values(f).some(Boolean) && <Button size="sm" variant="ghost" onClick={() => setF({ role: "", assignedTo: "", projectId: "", clientId: "", status: "", serviceType: "", createdFrom: "", createdTo: "" })}>Clear</Button>}
      </FilterBar>

      {isError ? <ErrorState message="Could not load the overview" /> : isLoading || !data ? <LoadingBlock rows={10} /> : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-4">
            <StatCard label="Tasks" value={data.totals.total} icon={ListTodo} tone="blue" />
            <StatCard label="Pending" value={data.totals.pending} icon={Hourglass} tone="sky" />
            <StatCard label="Ongoing" value={data.totals.ongoing} icon={PlayCircle} tone="amber" />
            <StatCard label="Awaiting review" value={data.totals.inReview} icon={Eye} tone="purple" />
            <StatCard label="Revisions open" value={data.totals.revision} sub={`${data.totals.revisions} requested in all`} icon={RotateCcw} tone="amber" />
            <StatCard label="Completed" value={data.totals.completed} icon={CheckCircle2} tone="green" />
            <StatCard label="Overdue" value={data.totals.overdue} icon={AlertTriangle} tone="red" />
            <StatCard label="Production time" value={formatDuration(data.totals.productionMs)} sub={`Review ${formatDuration(data.totals.reviewMs)}`} icon={Timer} tone="blue" />
          </div>
          {data.truncated && <p className="text-xs text-muted-foreground">Showing the first 5,000 matching tasks — narrow the filters for exact totals.</p>}

          <DataTable
            title="Role-wise performance"
            rows={data.byRole as unknown as Array<Record<string, unknown>>}
            csvName="production-roles"
            columns={[
              { key: "roleLabel", label: "Role", className: "font-semibold" },
              { key: "employees", label: "Employees", align: "right" },
              { key: "tasks", label: "Tasks", align: "right" },
              { key: "completed", label: "Completed", align: "right" },
              { key: "inReview", label: "In review", align: "right" },
              { key: "overdue", label: "Overdue", align: "right" },
              { key: "revisions", label: "Revisions", align: "right" },
              { key: "productionMs", label: "Production time", align: "right", render: (r) => formatDuration(r.productionMs as number), csv: (r) => Math.round((r.productionMs as number) / 60000) },
              { key: "avgProductionMs", label: "Avg per completed task", align: "right", render: (r) => (r.avgProductionMs ? formatDuration(r.avgProductionMs as number) : "—"), csv: (r) => Math.round((r.avgProductionMs as number) / 60000) },
            ]}
          />

          <DataTable
            title="Employees: workload, performance and attendance today"
            rows={data.employees as unknown as Array<Record<string, unknown>>}
            csvName="production-employees"
            empty="No assigned production tasks"
            columns={[
              { key: "name", label: "Employee", className: "font-semibold" },
              { key: "roleLabel", label: "Role" },
              { key: "attendance", label: "Attendance", render: (r) => {
                const a = r.attendance as Overview["employees"][number]["attendance"];
                return attendanceBadge(a?.status, a?.checkInAt, a?.checkOutAt);
              }, csv: (r) => (r.attendance as { status?: string } | null)?.status ?? "" },
              { key: "tasks", label: "Tasks", align: "right" },
              { key: "pending", label: "Pending", align: "right" },
              { key: "ongoing", label: "Ongoing", align: "right" },
              { key: "inReview", label: "Review", align: "right" },
              { key: "revision", label: "Revision", align: "right" },
              { key: "completed", label: "Done", align: "right" },
              { key: "overdue", label: "Overdue", align: "right" },
              { key: "productionMs", label: "Production", align: "right", render: (r) => formatDuration(r.productionMs as number), csv: (r) => Math.round((r.productionMs as number) / 60000) },
              { key: "reviewMs", label: "Review time", align: "right", render: (r) => formatDuration(r.reviewMs as number), csv: (r) => Math.round((r.reviewMs as number) / 60000) },
            ]}
          />

          <div className="grid xl:grid-cols-2 gap-6">
            <DataTable
              title="Active timers"
              rows={data.activeTimers as unknown as Array<Record<string, unknown>>}
              empty="No task in production right now"
              onRowClick={openTask}
              columns={[
                { key: "title", label: "Task", className: "font-semibold", render: (r) => <div><p>{r.title as string}</p><p className="text-xs text-muted-foreground font-normal">{r.projectName as string}</p></div> },
                { key: "assigneeName", label: "Employee" },
                { key: "since", label: "Session since", render: (r) => fmtDateTime(r.since as string | null) },
                { key: "timer", label: "Production", align: "right", render: (r) => <LiveTimer status="IN_PROGRESS" timing={r.timeTracking as Timing} fetchedAt={dataUpdatedAt} /> },
              ]}
            />
            <DataTable
              title="Awaiting review"
              rows={data.awaitingReview as unknown as Array<Record<string, unknown>>}
              empty="Nothing awaiting review"
              onRowClick={openTask}
              columns={[
                { key: "title", label: "Task", className: "font-semibold", render: (r) => <div><p>{r.title as string}</p><p className="text-xs text-muted-foreground font-normal">{r.projectName as string}</p></div> },
                { key: "assigneeName", label: "Employee" },
                { key: "wait", label: "Waiting", align: "right", render: (r) => <LiveTimer status="REVIEW" timing={r.timeTracking as Timing} fetchedAt={dataUpdatedAt} kind="review" format="short" /> },
              ]}
            />
          </div>

          <DataTable
            title="Overdue tasks"
            rows={data.overdue as unknown as Array<Record<string, unknown>>}
            empty="No overdue tasks"
            onRowClick={openTask}
            columns={[
              { key: "title", label: "Task", className: "font-semibold" },
              { key: "projectName", label: "Project" },
              { key: "workflowStep", label: "Stage", render: (r) => STEP_LABELS[r.workflowStep as string] ?? "—" },
              { key: "assigneeName", label: "Employee" },
              { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status as string} /> },
              { key: "deadline", label: "Deadline", render: (r) => <DeadlineText deadline={r.deadline as string} status={r.status as string} /> },
            ]}
          />

          <DataTable
            title="Projects: completion and time"
            rows={data.projects as unknown as Array<Record<string, unknown>>}
            csvName="production-projects"
            empty="No projects match"
            onRowClick={(r) => router.push(`/production/projects/${r.id as string}`)}
            columns={[
              { key: "projectName", label: "Project", className: "font-semibold", render: (r) => <div><p>{r.projectName as string}</p><p className="text-xs text-muted-foreground font-normal">{r.clientName as string}</p></div>, csv: (r) => r.projectName },
              { key: "projectType", label: "Service", render: (r) => PROJECT_TYPES.find((t) => t.key === r.projectType)?.label ?? "—" },
              { key: "completion", label: "Completion", render: (r) => (
                <div className="w-28">
                  <div className="h-1.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${r.completion as number}%` }} /></div>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{r.completion as number}% · {r.completed as number}/{r.tasks as number}</p>
                </div>
              ), csv: (r) => r.completion },
              { key: "productionMs", label: "Production", align: "right", render: (r) => formatDuration(r.productionMs as number), csv: (r) => Math.round((r.productionMs as number) / 60000) },
              { key: "reviewMs", label: "Review", align: "right", render: (r) => formatDuration(r.reviewMs as number), csv: (r) => Math.round((r.reviewMs as number) / 60000) },
              { key: "revisions", label: "Revisions", align: "right" },
            ]}
          />

          <div className="grid xl:grid-cols-2 gap-6">
            <div className="card">
              <div className="px-5 py-3 border-b border-border/50"><p className="text-[15px] font-semibold">Scripts, audio and videos submitted</p></div>
              <div className="p-5 space-y-3 max-h-[640px] overflow-y-auto">
                {data.deliverables.length === 0 ? <p className="text-sm text-muted-foreground">No submissions yet</p> : data.deliverables.map((d) => (
                  <div key={d.id} className="rounded-lg border border-border/70 p-3 space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <Link href={`/production/tasks/${d.taskId}`} className="font-semibold hover:underline">{d.taskTitle}</Link>
                      <span className="text-muted-foreground">v{d.version} · {d.projectName}</span>
                      <span className={`badge ml-auto ${d.reviewStatus === "APPROVED" ? "badge-green" : d.reviewStatus === "PENDING" ? "badge-purple" : "badge-orange"}`}>
                        {d.reviewStatus === "APPROVED" ? "Approved" : d.reviewStatus === "PENDING" ? "Awaiting review" : "Revision requested"}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">{d.submitterName} · {fmtDateTime(d.submittedAt)}</p>
                    {d.files.map((file) => <FileItem key={file.id} compact file={file} />)}
                  </div>
                ))}
              </div>
            </div>
            <div className="card">
              <div className="px-5 py-3 border-b border-border/50"><p className="text-[15px] font-semibold">Recent activity</p></div>
              <div className="p-5 max-h-[640px] overflow-y-auto"><ActivityTimeline rows={data.recentActivity} showProject /></div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
