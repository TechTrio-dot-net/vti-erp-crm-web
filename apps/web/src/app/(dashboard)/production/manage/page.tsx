"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Eye, FolderKanban, Hourglass, PlayCircle, RotateCcw, UserX, Users } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/crm";
import { PRODUCTION_ROLE_LABELS, PRODUCTION_ROLES, PRODUCTION_STATUS } from "@/lib/production";
import { PROJECT_TYPES, STEP_LABELS } from "@/lib/projectWorkflow";
import { DataTable, ErrorState, FilterBar, LoadingBlock, PageHeader, StatCard, selectCls } from "@/components/crm/ui";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/components/tasks/TaskTimeTracking";
import { WorkflowChips, type WorkflowStep } from "@/components/projects/Workflow";
import { attendanceBadge, type TaskRow } from "@/components/production/shared";
import { Pager, TaskTable } from "@/components/production/TaskTable";

type ProjectRow = {
  id: string; projectName: string; projectType: string | null; projectStatus: string; clientName: string; endDate: string | null; workflow: WorkflowStep[];
  totalTasks: number; completedTasks: number; awaitingReview: number; unassigned: number; overdue: number; completion: number; currentStage: { label: string } | null;
};
type Employee = {
  id: string; name: string; roleLabel: string; attendanceStatus: string | null; checkInAt: string | null; checkOutAt: string | null; available: boolean;
  total: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; workload: number;
};
type Overview = { totals: { total: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; productionMs: number; reviewMs: number } };

const TABS = [
  { key: "review", label: "Awaiting review" },
  { key: "projects", label: "Projects" },
  { key: "team", label: "Team & attendance" },
  { key: "tasks", label: "All tasks" },
] as const;

/** Coordination's production control: what to review, every production project, the team's workload and all tasks */
export default function ProductionControlPage() {
  const router = useRouter();
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("review");
  const overview = useQuery({ queryKey: ["production", "overview", "totals"], queryFn: () => api<Overview>("/production/overview"), refetchInterval: 60_000 });
  const t = overview.data?.totals;

  return (
    <div className="page space-y-6">
      <PageHeader title="Production Control" subtitle="Assign, review and track every production stage">
        <Button variant="outline" onClick={() => router.push("/projects")}><FolderKanban className="size-4" />Projects</Button>
      </PageHeader>

      {overview.isError ? <ErrorState message="Could not load production totals" /> : (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
          <StatCard label="Awaiting review" value={t?.inReview ?? "—"} icon={Eye} tone="purple" onClick={() => setTab("review")} active={tab === "review"} />
          <StatCard label="In production" value={t?.ongoing ?? "—"} icon={PlayCircle} tone="amber" />
          <StatCard label="Revisions open" value={t?.revision ?? "—"} icon={RotateCcw} tone="amber" />
          <StatCard label="Pending" value={t?.pending ?? "—"} icon={Hourglass} tone="sky" />
          <StatCard label="Overdue" value={t?.overdue ?? "—"} icon={AlertTriangle} tone="red" />
          <StatCard label="Tracked time" value={t ? formatDuration(t.productionMs) : "—"} sub={t ? `+ ${formatDuration(t.reviewMs)} review` : undefined} icon={Users} tone="blue" />
        </div>
      )}

      <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1 w-fit" role="tablist">
        {TABS.map((x) => (
          <button key={x.key} role="tab" aria-selected={tab === x.key} onClick={() => setTab(x.key)} className={`px-3 py-1.5 rounded-md text-sm font-medium ${tab === x.key ? "bg-card shadow-sm" : "text-muted-foreground"}`}>{x.label}</button>
        ))}
      </div>

      {tab === "review" && <TaskList fixed={{ status: "REVIEW" }} title="Submissions awaiting your review" empty="Nothing waiting for review" />}
      {tab === "projects" && <ProjectsTab />}
      {tab === "team" && <TeamTab />}
      {tab === "tasks" && <TaskList withFilters title="All production tasks" />}
    </div>
  );
}

function TaskList({ fixed = {}, title, empty, withFilters = false }: { fixed?: Record<string, string>; title: string; empty?: string; withFilters?: boolean }) {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [f, setF] = useState({ status: "", role: "", step: "", q: "", unassigned: "", overdue: "" });
  const params = new URLSearchParams(Object.entries({ scope: "all", ...f, ...fixed, page: String(page), pageSize: "25", includeUnassigned: f.unassigned ? "" : "1" }).filter(([, v]) => v));
  const { data, isLoading, isError, dataUpdatedAt } = useQuery({
    queryKey: ["production", "tasks", "all", params.toString()],
    queryFn: () => api<{ rows: TaskRow[]; total: number }>(`/production/tasks?${params}`),
    placeholderData: (prev) => prev,
    refetchInterval: 60_000,
  });
  const set = (patch: Partial<typeof f>) => { setF((x) => ({ ...x, ...patch })); setPage(1); };
  return (
    <div className="space-y-3">
      {withFilters && (
        <FilterBar>
          <Input placeholder="Search" value={f.q} onChange={(e) => set({ q: e.target.value })} className="h-9 w-52" aria-label="Search" />
          <select className={selectCls} value={f.status} onChange={(e) => set({ status: e.target.value })} aria-label="Status">
            <option value="">All statuses</option>
            {Object.entries(PRODUCTION_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <select className={selectCls} value={f.role} onChange={(e) => set({ role: e.target.value })} aria-label="Role">
            <option value="">All roles</option>
            {PRODUCTION_ROLES.map((r) => <option key={r} value={r}>{PRODUCTION_ROLE_LABELS[r]}</option>)}
          </select>
          <select className={selectCls} value={f.step} onChange={(e) => set({ step: e.target.value })} aria-label="Stage">
            <option value="">All stages</option>
            {["script", "translation", "shoot", "recording", "dubbing", "video_edit", "audio_edit", "mixing"].map((s) => <option key={s} value={s}>{STEP_LABELS[s]}</option>)}
          </select>
          <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={!!f.unassigned} onChange={(e) => set({ unassigned: e.target.checked ? "1" : "" })} />Unassigned</label>
          <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={!!f.overdue} onChange={(e) => set({ overdue: e.target.checked ? "1" : "" })} />Overdue</label>
        </FilterBar>
      )}
      {isError ? <ErrorState message="Could not load tasks" /> : (
        <TaskTable
          title={title}
          rows={data?.rows ?? []}
          fetchedAt={dataUpdatedAt}
          showAssignee
          empty={isLoading ? "Loading…" : empty ?? "No tasks match"}
          onOpen={(id) => router.push(`/production/tasks/${id}`)}
          footer={<Pager page={page} pageSize={25} total={data?.total ?? 0} onPage={setPage} />}
        />
      )}
    </div>
  );
}

function ProjectsTab() {
  const router = useRouter();
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("ACTIVE");
  const [type, setType] = useState("");
  const [q, setQ] = useState("");
  const params = new URLSearchParams(Object.entries({ status, serviceType: type, q, page: String(page), pageSize: "25" }).filter(([, v]) => v));
  const { data, isLoading, isError } = useQuery({
    queryKey: ["production", "projects", params.toString()],
    queryFn: () => api<{ rows: ProjectRow[]; total: number }>(`/production/projects?${params}`),
    placeholderData: (prev) => prev,
  });
  if (isError) return <ErrorState message="Could not load projects" />;
  return (
    <div className="space-y-3">
      <FilterBar>
        <Input placeholder="Search project or client" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} className="h-9 w-56" aria-label="Search" />
        <select className={selectCls} value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Project status">
          <option value="">All</option><option value="ACTIVE">Active</option><option value="ON_HOLD">On hold</option><option value="COMPLETED">Completed</option>
        </select>
        <select className={selectCls} value={type} onChange={(e) => { setType(e.target.value); setPage(1); }} aria-label="Service type">
          <option value="">All services</option>
          {PROJECT_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
        </select>
      </FilterBar>
      {isLoading ? <LoadingBlock rows={5} /> : (
        <DataTable
          title="Production projects"
          rows={(data?.rows ?? []) as unknown as Array<Record<string, unknown>>}
          empty="No production projects"
          onRowClick={(r) => router.push(`/production/projects/${r.id}`)}
          footer={<Pager page={page} pageSize={25} total={data?.total ?? 0} onPage={setPage} />}
          columns={[
            { key: "projectName", label: "Project", className: "font-semibold", render: (r) => {
              const p = r as unknown as ProjectRow;
              return <div><p>{p.projectName}</p><p className="text-xs text-muted-foreground font-normal">{p.clientName} · {PROJECT_TYPES.find((t) => t.key === p.projectType)?.label ?? "—"}</p></div>;
            } },
            { key: "workflow", label: "Stages", render: (r) => <WorkflowChips steps={(r as unknown as ProjectRow).workflow} /> },
            { key: "currentStage", label: "Current stage", render: (r) => (r as unknown as ProjectRow).currentStage?.label ?? "Done" },
            { key: "completion", label: "Completion", render: (r) => {
              const p = r as unknown as ProjectRow;
              return (
                <div className="w-28">
                  <div className="h-1.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${p.completion}%` }} /></div>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{p.completion}% · {p.completedTasks}/{p.totalTasks}</p>
                </div>
              );
            } },
            { key: "awaitingReview", label: "To review", align: "right", render: (r) => (r.awaitingReview as number) ? <span className="badge badge-purple">{r.awaitingReview as number}</span> : "0" },
            { key: "unassigned", label: "Unassigned", align: "right" },
            { key: "overdue", label: "Overdue", align: "right", render: (r) => <span className={(r.overdue as number) ? "text-destructive font-semibold" : ""}>{r.overdue as number}</span> },
            { key: "endDate", label: "Delivery", align: "right", render: (r) => fmtDate(r.endDate as string | null) },
          ]}
        />
      )}
    </div>
  );
}

function TeamTab() {
  const [role, setRole] = useState("");
  const { data, isLoading, isError } = useQuery({
    queryKey: ["production", "employees", role || "all"],
    queryFn: () => api<Employee[]>(`/production/employees${role ? `?roles=${role}` : ""}`),
    refetchInterval: 60_000,
  });
  if (isError) return <ErrorState message="Could not load the team" />;
  return (
    <div className="space-y-3">
      <FilterBar>
        <select className={selectCls} value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          <option value="">All production roles</option>
          {PRODUCTION_ROLES.map((r) => <option key={r} value={r}>{PRODUCTION_ROLE_LABELS[r]}</option>)}
        </select>
      </FilterBar>
      {isLoading ? <LoadingBlock rows={5} /> : (
        <DataTable
          title="Production team today"
          rows={(data ?? []) as unknown as Array<Record<string, unknown>>}
          empty="No production employees yet. Create users with the Script Writer, Videographer, Artist or Video Editor role."
          csvName="production-team"
          columns={[
            { key: "name", label: "Employee", className: "font-semibold" },
            { key: "roleLabel", label: "Role" },
            { key: "attendance", label: "Attendance", render: (r) => attendanceBadge(r.attendanceStatus as string | null, r.checkInAt as string | null, r.checkOutAt as string | null), csv: (r) => (r.attendanceStatus as string) ?? "" },
            { key: "workload", label: "Open", align: "right" },
            { key: "pending", label: "Pending", align: "right" },
            { key: "ongoing", label: "Ongoing", align: "right" },
            { key: "inReview", label: "In review", align: "right" },
            { key: "revision", label: "Revisions", align: "right" },
            { key: "completed", label: "Completed", align: "right" },
            { key: "overdue", label: "Overdue", align: "right", render: (r) => <span className={(r.overdue as number) ? "text-destructive font-semibold" : ""}>{r.overdue as number}</span> },
            { key: "available", label: "", render: (r) => r.available ? null : <UserX className="size-3.5 text-muted-foreground" />, csvOnly: false },
          ]}
        />
      )}
    </div>
  );
}
