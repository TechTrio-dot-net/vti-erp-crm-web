"use client";

import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { toast } from "sonner";
import confetti from "canvas-confetti";
import { Copy, Square, Plus, Trash2, FileText } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { TaskTimeBadges, TaskTimeBreakdown, type StatusPeriod, type TaskTiming } from "@/components/tasks/TaskTimeTracking";

type Task = {
  id: string; title: string; status: string; priority: string;
  deadline?: string;
  assignedTo?: { name: string; initials?: string };
  projectId?: { projectName: string };
  timeTracking?: TaskTiming;
};
type TaskDetail = Task & {
  description?: string;
  approvalStatus?: string;
  rejectionReason?: string;
  createdBy?: { name: string; initials?: string };
  assignedTo?: { id?: string; name: string; initials?: string };
  statusHistory?: StatusPeriod[];
  /** Production step tasks are assigned per role: the step's main role and, on a shoot, an optional artist */
  production?: {
    step: string; stepLabel: string; itemNo: number | null;
    /** The item's delivery date in a bulk order (its own, or the project end date) */
    item: { label: string; deadline: string | null; own: boolean } | null;
    main: CrewSlot;
    extras: CrewSlot[];
  } | null;
  /** False when the board is reached through the menu grant only: just the status of your own task moves */
  canEdit?: boolean;
};
type CrewSlot = { role: string; label: string; taskId: string | null; status: string | null; assignedTo: string | null; assigneeName: string | null };
type DirectoryUser = { id: string; name: string; role?: string };

/** When an extra role is used, so coordinators know when to leave it empty */
const EXTRA_ROLE_HINTS: Record<string, string> = {
  ARTIST: "Only for videos with on-camera talent, e.g. green screen or anchor.",
};

/** The item's delivery date under the task's own deadline, flagged when the task is due after it */
function ItemDeadlineNote({ item, taskDay }: { item: { label: string; deadline: string | null; own: boolean }; taskDay: string }) {
  const itemDay = item.deadline ? item.deadline.slice(0, 10) : "";
  if (!itemDay) return <p className="text-xs text-muted-foreground">{item.label} delivery: no deadline set</p>;
  const shown = new Date(`${itemDay}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
  const late = !!taskDay && taskDay > itemDay;
  return (
    <p className={`text-xs ${late ? "text-destructive font-medium" : "text-muted-foreground"}`}>
      {item.label} delivery: {shown}{item.own ? "" : " (project end)"}
      {late && " · this task is due after it"}
    </p>
  );
}

/** People of one role, keeping the current assignee even if they no longer match (inactive, role changed) */
function peopleFor(users: DirectoryUser[], slot: CrewSlot) {
  const list = users.filter((u) => u.role === slot.role);
  if (slot.assignedTo && !list.some((u) => u.id === slot.assignedTo)) list.unshift({ id: slot.assignedTo, name: slot.assigneeName ?? "Current assignee", role: slot.role });
  return list;
}

// Mirrors the API permission matrix: tasks "full" may delete
/**
 * Admins and coordination see every task and create, assign and delete them (TASK_MANAGER_ROLES in
 * server/lib/menuAccess.ts); everyone else sees and moves only the tasks assigned to them.
 */
const TASK_MANAGERS = ["SUPER_ADMIN", "MANAGEMENT", "ADMIN", "VTI_ADMIN", "PROJECT_MANAGER", "VTI_COORDINATION", "COORDINATION"];
/** "VIDEO_EDITOR" → "Video Editor"; a few roles go by another name in the team */
const ROLE_NAMES: Record<string, string> = { SALES: "Sales (BDM)", VTI_COORDINATION: "Coordination", VTI_ADMIN: "Admin", ADS_TEAM: "Ads Team", HR: "HR" };
function roleLabel(role: string): string {
  return ROLE_NAMES[role] ?? role.toLowerCase().split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** Who gives tasks to other people; everyone can add tasks for themselves */
const CAN_ASSIGN_TASKS = TASK_MANAGERS;
const CAN_DELETE_TASKS = TASK_MANAGERS;
const fieldCls = "w-full h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

/** Isolated so the once-per-interval tick re-renders only this text, not the whole board */
function ElapsedTime({ startTime }: { startTime: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);
  const mins = Math.max(0, Math.floor((now - new Date(startTime).getTime()) / 60000));
  return <>{`${Math.floor(mins / 60)}h ${mins % 60}m`}</>;
}

function TaskDetailDialog({ open, loading, task, fetchedAt, users, onClose }: {
  open: boolean;
  loading: boolean;
  task?: TaskDetail;
  fetchedAt: number;
  users: DirectoryUser[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const role = useAuthStore((st) => st.user?.role ?? "");
  const [form, setForm] = useState(() => ({
    title: task?.title ?? "",
    description: task?.description ?? "",
    status: task?.status ?? "BACKLOG",
    priority: task?.priority ?? "MEDIUM",
    assignedTo: task?.assignedTo?.id ?? "",
    deadline: task?.deadline ? task.deadline.slice(0, 10) : "",
  }));
  const production = task?.production ?? null;
  const readOnly = task?.canEdit === false;
  const [crewMain, setCrewMain] = useState(production?.main.assignedTo ?? "");
  const [crewExtras, setCrewExtras] = useState<Record<string, string>>(() =>
    Object.fromEntries((production?.extras ?? []).map((e) => [e.role, e.assignedTo ?? ""]))
  );

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["tasks"] });
    queryClient.invalidateQueries({ queryKey: ["task"] });
    queryClient.invalidateQueries({ queryKey: ["dashboard-me"] });
    queryClient.invalidateQueries({ queryKey: ["production"] });
  };

  const saveMutation = useMutation({
    mutationFn: async (body: object) => {
      await api(`/tasks/${task!.id}`, { method: "PATCH", body: JSON.stringify(body) });
      if (!production) return;
      // Only the slots that changed, so an untouched one is never reassigned or removed
      const crew: { main?: string | null; extras?: Record<string, string | null> } = {};
      if (crewMain !== (production.main.assignedTo ?? "")) crew.main = crewMain || null;
      const extras = Object.fromEntries(
        production.extras.filter((e) => (crewExtras[e.role] ?? "") !== (e.assignedTo ?? "")).map((e) => [e.role, crewExtras[e.role] || null])
      );
      if (Object.keys(extras).length) crew.extras = extras;
      if (crew.main !== undefined || crew.extras) {
        await api(`/production/tasks/${task!.id}/crew`, { method: "PUT", body: JSON.stringify(crew) });
      }
    },
    onSuccess: () => { toast.success("Task saved"); refresh(); onClose(); },
    // A failed crew change after the details saved still leaves the board stale
    onError: (err: Error) => { toast.error(err.message || "Could not save the task"); refresh(); },
  });

  const deleteMutation = useMutation({
    mutationFn: () => api(`/tasks/${task!.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Task deleted"); refresh(); onClose(); },
  });

  const set = (field: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [field]: e.target.value }));

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[min(32rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{loading || !task ? "Loading…" : "Task details"}</DialogTitle>
        </DialogHeader>
        {task && (
          <form
            className="space-y-4 pt-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (readOnly) { saveMutation.mutate({ status: form.status }); return; }
              if (!form.title.trim()) { toast.error("Title is required"); return; }
              saveMutation.mutate({
                title: form.title.trim(),
                description: form.description.trim() || null,
                status: form.status,
                priority: form.priority,
                // Production tasks are assigned per role through the crew endpoint
                ...(!production && { assignedTo: form.assignedTo || null }),
                deadline: form.deadline || null,
              });
            }}
          >
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono bg-muted px-2 py-1 rounded">#{task.id?.slice(-6)}</span>
              <button type="button" onClick={() => navigator.clipboard.writeText(task.id)} className="hover:text-foreground" title="Copy task ID"><Copy className="size-3.5" /></button>
              <span>{(task.projectId as { projectName?: string })?.projectName || "No project"}</span>
              {task.createdBy?.name && <span>· created by {task.createdBy.name}</span>}
              {task.approvalStatus && <span className="badge badge-gray">Client: {task.approvalStatus.toLowerCase()}</span>}
            </div>
            {task.approvalStatus === "REJECTED" && task.rejectionReason && (
              <p className="text-sm bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2">Client feedback: {task.rejectionReason}</p>
            )}
            {readOnly ? (
              <OwnTaskSummary task={task} status={form.status} onStatus={(status) => setForm((f) => ({ ...f, status }))} />
            ) : (<>
            <div className="space-y-1.5">
              <Label htmlFor="td-title">Title</Label>
              <Input id="td-title" value={form.title} onChange={set("title")} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="td-desc">Description</Label>
              <textarea id="td-desc" value={form.description} onChange={set("description")} rows={2}className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-ring" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Status</Label>
                <select value={form.status} onChange={set("status")} className={fieldCls}>
                  {COLS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label>Priority</Label>
                <select value={form.priority} onChange={set("priority")} className={fieldCls}>
                  <option value="LOW">Low</option>
                  <option value="MEDIUM">Medium</option>
                  <option value="HIGH">High</option>
                </select>
              </div>
              {production ? (
                <div className="space-y-1.5">
                  <Label htmlFor="td-main">{production.main.label}</Label>
                  <select
                    id="td-main" value={crewMain} onChange={(e) => setCrewMain(e.target.value)} className={fieldCls}
                    disabled={production.main.status === "COMPLETED"}
                  >
                    <option value="">Unassigned</option>
                    {peopleFor(users, production.main).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label>Assigned to</Label>
                  <select value={form.assignedTo} onChange={set("assignedTo")} className={fieldCls}>
                    <option value="">Unassigned</option>
                    {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                  </select>
                </div>
              )}
              <div className="space-y-1.5">
                <Label>Deadline</Label>
                <Input type="date" value={form.deadline} onChange={set("deadline")} />
                {production?.item && <ItemDeadlineNote item={production.item} taskDay={form.deadline} />}
              </div>
              {production?.extras.map((slot) => {
                const started = !!slot.status && slot.status !== "BACKLOG" && slot.status !== "TO_DO";
                return (
                  <div key={slot.role} className="space-y-1.5 col-span-2">
                    <Label htmlFor={`td-extra-${slot.role}`}>{slot.label} <span className="font-normal text-muted-foreground">(optional)</span></Label>
                    <select
                      id={`td-extra-${slot.role}`} className={fieldCls}
                      value={crewExtras[slot.role] ?? ""}
                      onChange={(e) => setCrewExtras((c) => ({ ...c, [slot.role]: e.target.value }))}
                      disabled={slot.status === "COMPLETED"}
                    >
                      {/* Once the artist has started, their task can go to another artist but not be dropped */}
                      {!started && <option value="">Not needed</option>}
                      {peopleFor(users, slot).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                    </select>
                    {EXTRA_ROLE_HINTS[slot.role] && <p className="text-xs text-muted-foreground">{EXTRA_ROLE_HINTS[slot.role]}</p>}
                  </div>
                );
              })}
            </div>
            {production && production.step !== "script" && production.step !== "translation" && (
              <Link href={`/production/tasks/${task.id}`} className="inline-flex w-fit items-center gap-1.5 text-xs font-medium text-foreground underline decoration-primary decoration-2 underline-offset-4 hover:text-muted-foreground">
                <FileText className="size-3.5" />Open the brief and approved script
              </Link>
            )}
            </>)}
            <TaskTimeBreakdown status={task.status} timing={task.timeTracking} history={task.statusHistory} fetchedAt={fetchedAt} />
            {/* Pinned to the bottom of the scrolling dialog so Save is always in reach */}
            <DialogFooter className="sticky bottom-0 z-10 -mx-6 -mb-6 mt-2 gap-2 border-t bg-background px-6 py-4 sm:justify-between after:absolute after:inset-x-0 after:top-full after:h-6 after:bg-background">

              {CAN_DELETE_TASKS.includes(role) ? (
                <Button
                  type="button" variant="ghost" className="text-muted-foreground hover:text-destructive"
                  disabled={deleteMutation.isPending}
                  onClick={() => window.confirm(`Delete "${task.title}"?`) && deleteMutation.mutate()}
                >
                  <Trash2 className="size-4" />Delete
                </Button>
              ) : <span />}
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={onClose}>Close</Button>
                {!(readOnly && production) && <Button type="submit" disabled={saveMutation.isPending}>{saveMutation.isPending ? "Saving…" : "Save"}</Button>}
              </div>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Task details for someone who reaches the board through the menu grant only (production staff): the brief
 * and the status of their own task. A production step is started here or on the board; the work is handed
 * in for review on the task's own page.
 */
function OwnTaskSummary({ task, status, onStatus }: { task: TaskDetail; status: string; onStatus: (status: string) => void }) {
  const production = task.production ?? null;
  return (
    <>
      <div className="space-y-1">
        <p className="font-semibold text-foreground">{task.title}</p>
        {task.description && <p className="text-sm text-muted-foreground whitespace-pre-wrap">{task.description}</p>}
      </div>
      <div className="grid grid-cols-2 gap-3 text-sm">
        <div className="space-y-1.5">
          <Label>Status</Label>
          {production ? (
            <p className="h-9 flex items-center">{COLS.find((c) => c.key === task.status)?.label ?? task.status}</p>
          ) : (
            <select value={status} onChange={(e) => onStatus(e.target.value)} className={fieldCls}>
              {COLS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          )}
        </div>
        <div className="space-y-1.5">
          <Label>Deadline</Label>
          <p className="h-9 flex items-center">{task.deadline ? new Date(task.deadline).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—"}</p>
        </div>
        {production && (
          <div className="space-y-1.5">
            <Label>Stage</Label>
            <p>{production.stepLabel}{production.item ? ` · ${production.item.label}` : ""}</p>
          </div>
        )}
        <div className="space-y-1.5">
          <Label>Priority</Label>
          <p className="capitalize">{task.priority.toLowerCase()}</p>
        </div>
      </div>
      {production && (
        <Link href={`/production/tasks/${task.id}`} className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-foreground underline decoration-primary decoration-2 underline-offset-4 hover:text-muted-foreground">
          <FileText className="size-4" />Open the task to start it, see the brief and hand in your work
        </Link>
      )}
    </>
  );
}

const COLS = [
  { key: "BACKLOG",     label: "Backlog",      color: "border-t-slate-400",   dot: "bg-slate-400"   },
  { key: "TO_DO",       label: "To Do",        color: "border-t-blue-400",    dot: "bg-blue-400"    },
  { key: "IN_PROGRESS", label: "In Progress",  color: "border-t-amber-400",   dot: "bg-amber-400"   },
  { key: "REVIEW",      label: "Review",       color: "border-t-purple-400",  dot: "bg-purple-400"  },
  { key: "REVISION",    label: "Changes requested", color: "border-t-orange-400", dot: "bg-orange-400" },
  { key: "COMPLETED",   label: "Completed",    color: "border-t-emerald-400", dot: "bg-emerald-400" },
] as const;

const PRIORITY_COLORS: Record<string, string> = {
  HIGH:   "priority-high",
  MEDIUM: "priority-medium",
  LOW:    "priority-low",
};
const PRIORITY_DOT: Record<string, string> = {
  HIGH: "bg-red-400", MEDIUM: "bg-amber-400", LOW: "bg-emerald-400",
};

export default function TasksKanbanPage() {
  const queryClient = useQueryClient();
  const role = useAuthStore((st) => st.user?.role ?? "");
  const canAssign = CAN_ASSIGN_TASKS.includes(role);
  const searchParams = useSearchParams()!;
  const [projectFilter, setProjectFilter] = useState("");
  // Admins, project managers and coordination can also look role-wise: a role, then one of its people
  const [view, setView]                   = useState<"project" | "role">("project");
  const [roleFilter, setRoleFilter]       = useState("");
  const [personFilter, setPersonFilter]   = useState("");
  const [addOpen, setAddOpen]             = useState(false);
  // Deep links like /tasks?task=<id> (from project and team pages) open that task's details
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => searchParams.get("task"));
  const [newTitle, setNewTitle]           = useState("");
  const [newProjectId, setNewProjectId]   = useState("");
  const [newAssignee, setNewAssignee]     = useState("");
  const [newPriority, setNewPriority]     = useState("MEDIUM");
  const [newDeadline, setNewDeadline]     = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [addError, setAddError]           = useState("");

  const { data: projects } = useQuery({
    queryKey: ["projects"],
    queryFn: () => api<{ ACTIVE: { id: string; projectName: string }[]; ON_HOLD: unknown[]; COMPLETED: unknown[] }>("/projects"),
  });
  const { data: users } = useQuery({
    queryKey: ["users", "directory"],
    queryFn: () => api<Array<{ id: string; name: string; role?: string }>>("/users/directory"),
  });

  const byRole = canAssign && view === "role";
  const taskQuery = new URLSearchParams(
    Object.entries(byRole ? { assigneeRole: roleFilter, assignedTo: personFilter } : { projectId: projectFilter }).filter(([, v]) => v)
  ).toString();
  // Roles that have people, and the people of the chosen role
  const teamRoles = [...new Set((users ?? []).map((u) => u.role).filter((r): r is string => !!r && r !== "CLIENT"))].sort((a, b) => roleLabel(a).localeCompare(roleLabel(b)));
  const roleMembers = (users ?? []).filter((u) => u.role === roleFilter);
  const person = roleMembers.find((u) => u.id === personFilter);

  const addTaskMutation = useMutation({
    mutationFn: (body: object) => api("/tasks", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      setAddOpen(false);
      setNewTitle(""); setNewProjectId(""); setNewAssignee("");
      setNewPriority("MEDIUM"); setNewDeadline(""); setNewDescription(""); setAddError("");
      toast.success("Task created successfully.");
    },
    onError: (err: Error) => {
      setAddError(err.message || "Failed to create task.");
    },
  });

  const { data: tasks, isLoading, isError, dataUpdatedAt: tasksFetchedAt } = useQuery({
    queryKey: ["tasks", taskQuery],
    queryFn: () => api<Task[]>(`/tasks${taskQuery ? `?${taskQuery}` : ""}`),
  });

  const { data: taskDetail, isLoading: taskDetailLoading, dataUpdatedAt: taskDetailFetchedAt } = useQuery({
    queryKey: ["task", selectedTaskId],
    queryFn: () => api<TaskDetail>(`/tasks/${selectedTaskId}`),
    enabled: !!selectedTaskId,
  });

  // The timer only changes through this user's own start/stop actions, which refresh it below,
  // so no polling — just re-check when the tab regains focus (e.g. after using another tab).
  const { data: activeTimer } = useQuery({
    queryKey: ["time-entries-active"],
    queryFn: () => api<{ taskId: string; startTime: string; taskTitle?: string; projectName?: string } | null>("/time-entries/active"),
    refetchOnWindowFocus: true,
  });

  const refreshTimer = () => {
    queryClient.invalidateQueries({ queryKey: ["time-entries-active"] });
    queryClient.invalidateQueries({ queryKey: ["time-entries"] });
  };

  const stopTimerMutation = useMutation({
    mutationFn: () => api("/time-entries/stop", { method: "POST" }),
    onSuccess: refreshTimer,
  });

  const moveMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      api(`/tasks/${id}/reorder`, { method: "PATCH", body: JSON.stringify({ status }) }),
    onMutate: async ({ id, status }) => {
      await queryClient.cancelQueries({ queryKey: ["tasks", taskQuery] });
      const previous = queryClient.getQueryData<Task[]>(["tasks", taskQuery]);
      queryClient.setQueryData<Task[]>(["tasks", taskQuery], (old) =>
        (old || []).map((t) => (t.id === id ? { ...t, status } : t))
      );
      return { previous };
    },
    onSuccess: (_, { id, status }) => {
      if (status === "COMPLETED") {
        confetti({ particleCount: 120, spread: 80, origin: { y: 0.6 }, colors: ["#34d399", "#6366f1", "#f59e0b", "#38bdf8"] });
        toast.success("Task completed! 🎉", { description: "Great work — it'll disappear from the board in 24 hours." });
      }
      if (status === "IN_PROGRESS") {
        api("/time-entries/start", { method: "POST", body: JSON.stringify({ taskId: id }) })
          .then(refreshTimer)
          .catch(() => {});
      } else if (status === "COMPLETED") {
        api("/time-entries/stop", { method: "POST" })
          .then(refreshTimer)
          .catch(() => {});
      }
    },
    onError: (err, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["tasks", taskQuery], context.previous);
      }
      // Production tasks explain why (only coordination approves, earlier stage first…)
      toast.error((err as Error)?.message || "Failed to move task. Please try again.");
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      // My Production's counts and running task follow the board
      queryClient.invalidateQueries({ queryKey: ["production"] });
    },
  });

  // Changes made by others arrive through useRealtime in the dashboard layout


  if (isError) return (
    <div className="page flex flex-col items-center justify-center min-h-[40vh] gap-3 text-center">
      <div className="size-12 rounded-2xl bg-muted flex items-center justify-center">
        <Square className="size-6 text-muted-foreground" />
      </div>
      <p className="font-semibold text-foreground">Could not load tasks</p>
      <p className="text-sm text-muted-foreground">Check your connection or try refreshing the page.</p>
    </div>
  );

  if (isLoading || !tasks) return (
    <div className="page space-y-4">
      <div className="page-header">
        <div className="space-y-2">
          <Skeleton className="h-7 w-32" />
          <Skeleton className="h-4 w-64" />
        </div>
        <Skeleton className="h-9 w-28 rounded-lg" />
      </div>
      <div className="flex gap-3 overflow-x-auto pb-4">
        {[0,1,2,3,4].map(i => (
          <div key={i} className="kanban-col flex-1 basis-0 min-w-[180px] border-t-2 border-t-slate-300">
            <div className="kanban-col-header">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-5 w-8 rounded-full" />
            </div>
            <div className="p-2.5 space-y-2">
              {[0,1,2].map(j => (
                <div key={j} className="card p-3 space-y-2">
                  <Skeleton className="h-3 w-16 rounded-full" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-3 w-24" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  const allProjects = [...(projects?.ACTIVE || []), ...(projects?.ON_HOLD || []), ...(projects?.COMPLETED || [])] as { id: string; projectName: string }[];
  // A new task goes on an active project, or none
  const activeProjects = (projects?.ACTIVE || []) as { id: string; projectName: string }[];
  const grouped = COLS.reduce((acc, col) => {
    acc[col.key] = (tasks || []).filter((t) => t.status === col.key);
    return acc;
  }, {} as Record<string, Task[]>);

  return (
    <div className="page space-y-4">
      {/* Active timer */}
      {activeTimer && (
        <div className="timer-bar animate-fade-in">
          <div className="flex items-center gap-3">
            <div className="timer-dot" />
            <div>
              <p className="font-semibold text-sm text-foreground">{activeTimer.taskTitle || "Task"}</p>
              <p className="text-xs text-muted-foreground">{activeTimer.projectName && `${activeTimer.projectName} · `}<ElapsedTime startTime={activeTimer.startTime} /></p>
            </div>
          </div>
          <Button size="sm" variant="outline" onClick={() => stopTimerMutation.mutate()} disabled={stopTimerMutation.isPending}>
            <Square className="size-3" />Stop timer
          </Button>
        </div>
      )}

      {/* Header */}
      <div className="page-header">
        <div>
          <h1 className="page-title">Tasks Board</h1>
          <p className="page-subtitle">
            {!canAssign ? "Your tasks · drag a card to update its status, or add your own"
              : byRole ? (person ? `${person.name}'s tasks · ${roleLabel(roleFilter)}` : roleFilter ? `Tasks of everyone in ${roleLabel(roleFilter)}` : "Choose a role, then a person, to see their tasks")
              : "Drag cards to update status · Timer auto-starts on In Progress"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canAssign && (
            <div className="inline-flex h-9 rounded-lg border border-input bg-card p-0.5" role="group" aria-label="Board view">
              {(["project", "role"] as const).map((v) => (
                <button
                  key={v} type="button" onClick={() => setView(v)} aria-pressed={view === v}
                  className={`px-3 rounded-md text-sm font-medium transition-colors ${view === v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                >
                  {v === "project" ? "Project wise" : "Role wise"}
                </button>
              ))}
            </div>
          )}
          {byRole ? (
            <>
              <select
                value={roleFilter} onChange={(e) => { setRoleFilter(e.target.value); setPersonFilter(""); }}
                className="h-9 rounded-lg border border-input bg-card px-3 text-sm min-w-[160px]" aria-label="Role"
              >
                <option value="">All roles</option>
                {teamRoles.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
              </select>
              <select
                value={personFilter} onChange={(e) => setPersonFilter(e.target.value)} disabled={!roleFilter}
                className="h-9 rounded-lg border border-input bg-card px-3 text-sm min-w-[160px] disabled:opacity-50" aria-label="Person"
              >
                <option value="">{roleFilter ? `Everyone (${roleMembers.length})` : "Choose a role first"}</option>
                {roleMembers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </>
          ) : (
            <select
              value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}
              className="h-9 rounded-lg border border-input bg-card px-3 text-sm min-w-[160px]" aria-label="Project"
            >
              <option value="">All Projects</option>
              <option value="none">Manual tasks (no project)</option>
              {allProjects.map((p) => <option key={p.id} value={p.id}>{p.projectName}</option>)}
            </select>
          )}
          <Button onClick={() => setAddOpen(true)}><Plus className="size-4" />Add Task</Button>
        </div>
      </div>

      {/* Kanban */}
      <div className="flex gap-3 overflow-x-auto pb-4" style={{ minHeight: 520 }}>
        {COLS.map(({ key, label, color, dot }) => {
          const items = grouped[key] || [];
          return (
            <div
              key={key}
              className={`kanban-col flex-1 basis-0 min-w-[180px] border-t-2 ${color}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const id = e.dataTransfer.getData("taskId");
                if (id) {
                  const task = Object.values(grouped).flat().find((t) => t.id === id);
                  if (task && task.status !== key) moveMutation.mutate({ id: task.id, status: key });
                }
              }}
            >
              <div className="kanban-col-header">
                <div className="flex items-center gap-2">
                  <span className={`size-2 rounded-full ${dot}`} />
                  <span className="text-sm font-semibold text-foreground">{label}</span>
                </div>
                <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-muted text-muted-foreground">{items.length}</span>
              </div>

              <div className="flex-1 p-2.5 space-y-2 overflow-y-auto">
                {items.length === 0 && (
                  <div className="flex items-center justify-center h-16 rounded-lg border-2 border-dashed border-border/50 mt-1">
                    <p className="text-xs text-muted-foreground">Drop here</p>
                  </div>
                )}
                {items.map((t) => {
                  const isOverdue = t.deadline && new Date(t.deadline) < new Date();
                  return (
                    <div
                      key={t.id}
                      draggable
                      onDragStart={(e) => e.dataTransfer.setData("taskId", t.id)}
                      onClick={() => setSelectedTaskId(t.id)}
                      className="kanban-card"
                    >
                      {/* Priority + copy */}
                      <div className="flex items-center justify-between mb-2">
                        <span className={`badge ${PRIORITY_COLORS[t.priority] || "badge-gray"} flex items-center gap-1`}>
                          <span className={`size-1.5 rounded-full ${PRIORITY_DOT[t.priority] || "bg-gray-400"}`} />
                          {t.priority}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); if (t.id) navigator.clipboard.writeText(t.id); }}
                          className="text-muted-foreground hover:text-foreground transition-colors p-0.5"
                        >
                          <Copy className="size-3" />
                        </button>
                      </div>

                      {/* Title */}
                      <p className="text-sm font-semibold leading-snug mb-2">{t.title}</p>

                      {/* Project */}
                      {(t.projectId as { projectName?: string })?.projectName && (
                        <p className="text-xs text-muted-foreground mb-2 truncate">
                          {(t.projectId as { projectName?: string }).projectName}
                        </p>
                      )}

                      <TaskTimeBadges status={t.status} timing={t.timeTracking} fetchedAt={tasksFetchedAt} />

                      {/* Footer */}
                      <div className="flex items-center justify-between mt-1">
                        {(t.assignedTo as { name?: string })?.name ? (
                          <div className="avatar avatar-sm" style={{ width: 22, height: 22, fontSize: 9 }}>
                            {((t.assignedTo as { initials?: string; name?: string })?.initials || (t.assignedTo as { name?: string }).name?.slice(0,2) || "?").toUpperCase()}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground/50">Unassigned</span>
                        )}
                        {t.deadline && (
                          <span className={`text-[10px] font-medium ${isOverdue ? "text-red-500" : "text-muted-foreground"}`}>
                            {isOverdue ? "⚠ " : ""}{new Date(t.deadline).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Add Task Dialog */}
      <Dialog open={addOpen} onOpenChange={(o) => { if (!o) { setAddOpen(false); setAddError(""); } }}>
        <DialogContent className="max-w-[min(32rem,calc(100vw-2rem))]">
          <DialogHeader><DialogTitle>{canAssign ? "Add Task" : "Add a task for yourself"}</DialogTitle></DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!newTitle.trim()) { setAddError("Task title is required."); return; }
              addTaskMutation.mutate({
                title: newTitle.trim(),
                // A manual task needs no project
                projectId: newProjectId || null,
                // Admins, project managers and coordination assign anyone; others add tasks for themselves
                ...(canAssign && { assignedTo: newAssignee || undefined }),
                priority: newPriority,
                deadline: newDeadline || undefined,
                description: newDescription.trim() || undefined,
                status: "TO_DO",
              });
            }}
            className="space-y-4 pt-1"
          >
            {/* Title */}
            <div className="space-y-1.5">
              <Label htmlFor="t-title">Title *</Label>
              <Input
                id="t-title"
                value={newTitle}
                onChange={(e) => { setNewTitle(e.target.value); setAddError(""); }}
                placeholder="e.g. Design landing page hero section"
                autoComplete="off"
              />
            </div>

            {/* Description */}
            <div className="space-y-1.5">
              <Label htmlFor="t-desc">Description</Label>
              <textarea
                id="t-desc"
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
                placeholder="Optional details about this task…"
                rows={2}
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>

            {/* Project + Assignee */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5 col-span-2">
                <Label htmlFor="t-project">Project</Label>
                <select
                  id="t-project"
                  value={newProjectId}
                  onChange={(e) => { setNewProjectId(e.target.value); setAddError(""); }}
                  className="w-full h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <option value="">No project (manual task)</option>
                  {activeProjects.map((p) => <option key={p.id} value={p.id}>{p.projectName}</option>)}
                </select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="t-priority">Priority</Label>
                <select
                  id="t-priority"
                  value={newPriority}
                  onChange={(e) => setNewPriority(e.target.value)}
                  className="w-full h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <option value="LOW">Low</option>
                  <option value="MEDIUM">Medium</option>
                  <option value="HIGH">High</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="t-deadline">Deadline</Label>
                <Input
                  id="t-deadline"
                  type="date"
                  value={newDeadline}
                  onChange={(e) => setNewDeadline(e.target.value)}
                  min={new Date().toISOString().split("T")[0]}
                />
              </div>

              {canAssign && (
              <div className="space-y-1.5 col-span-2">
                <Label htmlFor="t-assignee">Assign to</Label>
                <select
                  id="t-assignee"
                  value={newAssignee}
                  onChange={(e) => setNewAssignee(e.target.value)}
                  className="w-full h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <option value="">Unassigned</option>
                  {users?.filter((u) => u.role !== "CLIENT").map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
              </div>
              )}
            </div>

            {addError && (
              <p className="text-sm text-destructive bg-destructive/8 border border-destructive/20 px-3 py-2.5 rounded-lg">
                {addError}
              </p>
            )}

            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={addTaskMutation.isPending}>
                {addTaskMutation.isPending ? (
                  <span className="flex items-center gap-2">
                    <span className="size-4 border-2 border-current/30 border-t-current rounded-full animate-spin" />
                    Creating…
                  </span>
                ) : "Create Task"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Task detail / edit */}
      <TaskDetailDialog
        key={taskDetail?.id ?? "none"}
        open={!!selectedTaskId}
        loading={taskDetailLoading}
        task={taskDetail}
        fetchedAt={taskDetailFetchedAt}
        users={users ?? []}
        onClose={() => setSelectedTaskId(null)}
      />
    </div>
  );
}
