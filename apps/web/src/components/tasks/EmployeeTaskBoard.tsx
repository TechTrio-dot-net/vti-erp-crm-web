"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useMutationState, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { AlertTriangle, Archive, Briefcase, CalendarDays, Check, ClipboardList, Clock, FolderOpen, MessageSquareText, Pencil, Plus, RotateCcw, X } from "lucide-react";
import { EMPLOYEE_TASK_FILTERS, STATUS_COLUMNS, TASK_PRIORITIES, showsStageTimes, type EmployeeTaskFilter } from "@/lib/projectBoard";
import { useStaffLeave } from "@/lib/leave";
import { LeaveClashWarning, OnLeaveBadge } from "@/components/leave/StaffLeaveHints";
import { TaskTimeBreakdown, type StatusPeriod, type TaskTiming } from "./TaskTimeTracking";
import { deadlineLabel, formatDateTime, formatDay, hmIn, ymdIn } from "./TaskBoardTabs";

// ─── Types (the API in server/services/employeeTasks.ts) ─────────────────────

type ReasonStatus = "NO_EXTENSION" | "PENDING" | "APPROVED" | "REJECTED" | "SUPERSEDED";
type ReasonSummary = {
  id: string;
  reason: string;
  notes: string | null;
  proposedDeadline: string | null;
  missedDeadline: string | null;
  status: ReasonStatus;
  createdAt: string;
  reviewNote: string | null;
  userName: string | null;
};
type Permissions = {
  canView: boolean; canComplete: boolean; canEdit: boolean; canReassign: boolean; canArchive: boolean;
  canSubmitReason: boolean; canDecideExtension: boolean; canAddReason: boolean;
};
export type EmployeeTask = {
  id: string;
  description: string;
  notes: string | null;
  priority: "LOW" | "MEDIUM" | "HIGH";
  status: string;
  completed: boolean;
  completedAt: string | null;
  completedBy: { id: string; name: string | null } | null;
  deadline: string | null;
  deadlineHasTime: boolean;
  originalDeadline: string | null;
  project: { id: string; projectName: string | null } | null;
  service: { id: string; name: string | null } | null;
  assignedTo: { id: string; name: string | null; role: string | null } | null;
  assignedBy: { id: string; name: string | null } | null;
  selfCreated: boolean;
  createdAt: string;
  archivedAt: string | null;
  overdue: boolean;
  dueSoon: boolean;
  reasonRequired: boolean;
  reason: ReasonSummary | null;
  reasonCount: number;
  permissions: Permissions;
};
type Stats = { total: number; pending: number; dueToday: number; completed: number; overdue: number; reasonsPending: number };
type BoardData = {
  employee: { id: string; name: string; role: string; roleName: string; isActive: boolean };
  stats: Stats;
  tasks: EmployeeTask[];
  truncated: boolean;
  permissions: { canAddTask: boolean; isManager: boolean };
};
type TaskDetail = EmployeeTask & {
  timeTracking?: TaskTiming;
  statusHistory?: StatusPeriod[];
  reasons: Array<{
    id: string; missedDeadline: string | null; reason: string; notes: string | null; proposedDeadline: string | null; status: ReasonStatus;
    createdAt: string; reviewedAt: string | null; reviewNote: string | null; userName: string | null; reviewerName: string | null;
  }>;
  history: Array<{ id: string; action: string; metadata: Record<string, unknown> | null; createdAt: string; actorName: string | null }>;
};
type Option = { id: string; name: string };
type ProjectOption = { id: string; projectName: string };

const fieldCls = "w-full h-9 min-w-0 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";
const smallField = "h-8 min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-xs text-foreground";
const textareaCls = "w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring";
const PRIORITY_LABEL: Record<string, string> = { LOW: "Low", MEDIUM: "Medium", HIGH: "High" };

const STAT_TILES: Array<{ key: keyof Stats; label: string; filter: EmployeeTaskFilter; tone?: string }> = [
  { key: "total", label: "Total Tasks", filter: "all" },
  { key: "pending", label: "Pending", filter: "pending" },
  { key: "dueToday", label: "Due Today", filter: "due_today" },
  { key: "completed", label: "Completed", filter: "completed" },
  { key: "overdue", label: "Overdue", filter: "overdue", tone: "text-red-600" },
  { key: "reasonsPending", label: "Reasons Required", filter: "reason_required", tone: "text-amber-600" },
];

function useInvalidate() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["employee-tasks"] });
    qc.invalidateQueries({ queryKey: ["project-board"] });
  };
}

function useProjectOptions(enabled: boolean) {
  return useQuery({
    queryKey: ["employee-tasks", "project-options"],
    queryFn: () => api<ProjectOption[]>("/employee-tasks/project-options"),
    enabled,
    staleTime: 60_000,
  });
}

/** Business services from Catalog → Services (never a fixed list) */
function useServiceOptions(enabled: boolean) {
  return useQuery({
    queryKey: ["employee-tasks", "service-options"],
    queryFn: () => api<Option[]>("/employee-tasks/service-options"),
    enabled,
    staleTime: 5 * 60_000,
  });
}

// ─── Completing and reopening: one status, everywhere ────────────────────────

const TOGGLE_KEY = ["employee-task-toggle"];

/** Puts one task's new state into every board list and its details, keeping the statistics in step */
function writeTask(qc: QueryClient, before: EmployeeTask, after: EmployeeTask) {
  qc.setQueriesData<BoardData>({ queryKey: ["employee-tasks", "board"] }, (old) => {
    if (!old || old.employee.id !== after.assignedTo?.id) return old;
    let stats = old.stats;
    if (before.completed !== after.completed) {
      const d = after.completed ? 1 : -1;
      const wasLate = !!before.deadline && new Date(before.deadline).getTime() < Date.now();
      const dueToday = !!before.deadline && ymdIn(before.deadline) === ymdIn(new Date());
      stats = {
        ...stats,
        pending: Math.max(0, stats.pending - d),
        completed: Math.max(0, stats.completed + d),
        overdue: wasLate ? Math.max(0, stats.overdue - d) : stats.overdue,
        dueToday: dueToday ? Math.max(0, stats.dueToday - d) : stats.dueToday,
      };
    }
    return { ...old, stats, tasks: old.tasks.map((x) => (x.id === after.id ? after : x)) };
  });
  qc.setQueryData<TaskDetail>(["employee-tasks", "task", after.id], (old) => old && { ...old, ...after });
}

/** What the task looks like the moment its box is ticked or unticked, until the server answers */
function optimistic(t: EmployeeTask, completed: boolean): EmployeeTask {
  const late = !!t.deadline && new Date(t.deadline).getTime() < Date.now();
  return {
    ...t,
    completed,
    status: completed ? "COMPLETED" : "TO_DO",
    completedAt: completed ? new Date().toISOString() : null,
    overdue: !completed && late,
    dueSoon: completed ? false : t.dueSoon,
    permissions: { ...t.permissions, canAddReason: t.permissions.canSubmitReason && (!completed || t.reasonRequired) },
  };
}

/**
 * Ticks and unticks a task. The server's answer is the status from then on (board, statistics, details); while a
 * request runs that task's box is disabled, and a failure puts everything back as it was.
 */
function useToggleTask() {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationKey: TOGGLE_KEY,
    mutationFn: ({ task, completed }: { task: EmployeeTask; completed: boolean }) =>
      api<EmployeeTask>(`/employee-tasks/${task.id}/${completed ? "complete" : "reopen"}`, { method: "POST" }),
    onMutate: async ({ task, completed }) => {
      await qc.cancelQueries({ queryKey: ["employee-tasks", "board"] });
      await qc.cancelQueries({ queryKey: ["employee-tasks", "task", task.id] });
      const boards = qc.getQueriesData<BoardData>({ queryKey: ["employee-tasks", "board"] });
      const detail = qc.getQueryData<TaskDetail>(["employee-tasks", "task", task.id]);
      writeTask(qc, task, optimistic(task, completed));
      return { boards, detail };
    },
    onError: (err: Error, { task }, ctx) => {
      ctx?.boards.forEach(([key, data]) => qc.setQueryData(key, data));
      if (ctx?.detail) qc.setQueryData(["employee-tasks", "task", task.id], ctx.detail);
      toast.error(err.message || "Could not update the task");
    },
    onSuccess: (updated, { task }) => {
      writeTask(qc, optimistic(task, updated.completed), updated);
      if (updated.completed && updated.reasonRequired) toast.warning("Completed. The deadline was missed, so a reason is still required.");
    },
    onSettled: () => {
      // Refetch once the last tick has been answered, so a slower answer never undoes a newer tick
      if (qc.isMutating({ mutationKey: TOGGLE_KEY }) <= 1) {
        qc.invalidateQueries({ queryKey: ["employee-tasks"] });
        qc.invalidateQueries({ queryKey: ["project-board"] });
      }
    },
  });
  const busy = useMutationState({
    filters: { mutationKey: TOGGLE_KEY, status: "pending" },
    select: (m) => (m.state.variables as { task: EmployeeTask } | undefined)?.task.id,
  });
  return {
    toggle: (task: EmployeeTask, completed: boolean) => {
      if (busy.includes(task.id) || task.completed === completed) return;
      mutation.mutate({ task, completed });
    },
    isBusy: (id: string) => busy.includes(id),
  };
}

function TaskCheckbox({ task, toggle, isBusy }: { task: EmployeeTask } & ReturnType<typeof useToggleTask>) {
  return (
    <input
      type="checkbox"
      className="task-check"
      checked={task.completed}
      disabled={!task.permissions.canComplete || !!task.archivedAt || isBusy(task.id)}
      onChange={(e) => toggle(task, e.target.checked)}
      aria-label={task.completed ? `Completed: ${task.description}. Uncheck to reopen` : `Mark "${task.description}" as completed`}
      title={task.permissions.canComplete ? (task.completed ? "Uncheck to mark as pending" : "Check to mark as completed") : undefined}
    />
  );
}

// ─── Add Task ────────────────────────────────────────────────────────────────

export function TaskEditor({ userId, name, onDone }: { userId: string; name?: string; onDone: () => void }) {
  const invalidate = useInvalidate();
  const { data: staffLeave } = useStaffLeave();
  const [description, setDescription] = useState("");
  const [more, setMore] = useState(false);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [priority, setPriority] = useState("");
  const [projectId, setProjectId] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const { data: projects } = useProjectOptions(more);
  const { data: services } = useServiceOptions(more);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);

  const save = useMutation({
    mutationFn: () =>
      api<EmployeeTask>("/employee-tasks", {
        method: "POST",
        body: JSON.stringify({
          assignedTo: userId,
          description: description.trim(),
          ...(date && { deadlineDate: date, ...(time && { deadlineTime: time }) }),
          ...(priority && { priority }),
          ...(projectId && { projectId }),
          ...(serviceId && { serviceId }),
          ...(notes.trim() && { notes: notes.trim() }),
        }),
      }),
    onSuccess: () => {
      toast.success("Task added");
      invalidate();
      onDone();
    },
    onError: (err: Error) => setError(err.message),
  });

  const submit = () => {
    if (save.isPending) return;
    if (!description.trim()) { setError("Write what needs to be done"); return; }
    if (time && !date) { setError("Pick a date for the time"); return; }
    save.mutate();
  };

  return (
    <form
      className="task-card space-y-3 ring-2 ring-primary/50"
      onSubmit={(e) => { e.preventDefault(); submit(); }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onDone();
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
      }}
      aria-label="New task"
    >
      <textarea
        ref={ref}
        value={description}
        onChange={(e) => { setDescription(e.target.value); setError(""); }}
        onKeyDown={(e) => {
          // Enter saves; Shift+Enter starts a new line
          if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); submit(); }
        }}
        rows={2}
        maxLength={500}
        placeholder="What needs to be done? e.g. Develop the client's website homepage"
        aria-label="Task description"
        className="w-full resize-none bg-transparent text-[15px] leading-snug placeholder:text-muted-foreground focus:outline-none"
      />
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <label className="inline-flex items-center gap-1">
          <CalendarDays className="size-3.5" />
          <span className="sr-only">Deadline date</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={smallField} />
        </label>
        {date && (
          <label className="inline-flex items-center gap-1">
            <Clock className="size-3.5" />
            <span className="sr-only">Deadline time</span>
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={smallField} />
          </label>
        )}
        {!date && <span>No deadline (optional)</span>}
        {!more && (
          <button type="button" onClick={() => setMore(true)} className="underline underline-offset-2 hover:text-foreground">
            + service, project, priority, notes
          </button>
        )}
      </div>
      <LeaveClashWarning leaves={staffLeave?.leaves} userId={userId} today={staffLeave?.today} deadlineDay={date || null} name={name} />
      {more && (
        <div className="grid gap-2 sm:grid-cols-3">
          <select value={serviceId} onChange={(e) => setServiceId(e.target.value)} aria-label="Service" className={smallField}>
            <option value="">Any service (optional)</option>
            {(services ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Project" className={smallField}>
            <option value="">No project</option>
            {(projects ?? []).map((p) => <option key={p.id} value={p.id}>{p.projectName}</option>)}
          </select>
          <select value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Priority" className={smallField}>
            <option value="">Priority (optional)</option>
            {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </select>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={2}
            maxLength={5000}
            placeholder="Notes (optional)"
            aria-label="Additional notes"
            className="sm:col-span-3 resize-none rounded-md border border-input bg-background px-2 py-1 text-xs focus:outline-none"
          />
        </div>
      )}
      {error && <p className="text-xs font-medium text-destructive" role="alert">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>Cancel</Button>
        <Button type="submit" size="sm" disabled={save.isPending || !description.trim()}>
          <Check className="size-3.5" />{save.isPending ? "Saving…" : "Save task"}
        </Button>
      </div>
    </form>
  );
}

// ─── One task ────────────────────────────────────────────────────────────────

function ReasonLine({ reason, onOpen }: { reason: ReasonSummary; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="block w-full min-w-0 rounded-lg bg-muted/60 px-2.5 py-1.5 text-left text-xs hover:bg-muted">
      <span className="font-semibold">{reason.missedDeadline ? "Reason" : "Blocker"}:</span>{" "}
      <span className="[overflow-wrap:anywhere]">{reason.reason}</span>
      {reason.proposedDeadline && (
        <span className="text-muted-foreground">
          {" "}· expected by {formatDay(reason.proposedDeadline)}
          {reason.status === "PENDING" && <span className="font-semibold text-amber-600"> (awaiting approval)</span>}
          {reason.status === "APPROVED" && " (approved)"}
          {reason.status === "REJECTED" && " (not approved)"}
        </span>
      )}
      <span className="ml-1 font-medium text-primary underline-offset-2 hover:underline">View reason</span>
    </button>
  );
}

function TaskCard({ task, checkbox, onOpen, onReason }: {
  task: EmployeeTask;
  checkbox: ReturnType<typeof useToggleTask>;
  onOpen: (edit?: boolean) => void;
  onReason: () => void;
}) {
  const p = task.permissions;
  const required = task.reasonRequired;
  const subtitle = [task.service?.name, task.project?.projectName].filter(Boolean).join(" · ");
  return (
    <article className={`task-card flex flex-col gap-1.5 ${task.overdue ? "is-overdue" : ""}`}>
      <div className="flex items-start gap-2.5">
        <TaskCheckbox task={task} {...checkbox} />
        <button type="button" onClick={() => onOpen()} className="min-w-0 flex-1 text-left">
          <p className="text-[15px] font-medium leading-snug [overflow-wrap:anywhere]">{task.description}</p>
          {subtitle && <p className="mt-0.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">{subtitle}</p>}
        </button>
        {p.canEdit && (
          <button type="button" onClick={() => onOpen(true)} className="-mr-1 shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label="Edit task" title="Edit">
            <Pencil className="size-3.5" />
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pl-[28px]">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className={`inline-flex items-center gap-1 ${task.overdue ? "font-semibold text-red-600" : ""}`}>
            <CalendarDays className="size-3.5" />
            {task.deadline ? `${deadlineLabel(task.deadline, task.deadlineHasTime)}${task.overdue ? " · Overdue" : ""}` : "No deadline"}
          </span>
          {task.dueSoon && <span className="inline-flex items-center gap-1 font-medium text-amber-600"><Clock className="size-3.5" />Due soon</span>}
          {task.priority === "HIGH" && <span className="font-semibold text-red-600">High priority</span>}
          <span>{task.selfCreated ? "Added by themselves" : `By ${task.assignedBy?.name ?? "—"}`} · {formatDay(task.createdAt)}</span>
        </div>
        {p.canAddReason && (
          <button
            type="button"
            onClick={onReason}
            className={`shrink-0 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
              required ? "border-red-500 text-red-600 hover:bg-red-500/10" : "border-border text-foreground hover:bg-muted"
            }`}
          >
            {required ? "Submit Reason" : "Add Reason"}
          </button>
        )}
      </div>

      {required && (
        <p className="pl-[28px] text-xs font-medium text-red-600">
          {p.canSubmitReason ? "Non-completion reason required" : <span className="inline-flex items-center gap-1"><AlertTriangle className="size-3.5" />Waiting for the employee&apos;s reason</span>}
        </p>
      )}
      {task.reason && (
        <div className="pl-[28px]">
          <ReasonLine reason={task.reason} onOpen={() => onOpen()} />
        </div>
      )}
    </article>
  );
}

// ─── Add Reason ──────────────────────────────────────────────────────────────

function ReasonDialog({ task, onClose }: { task: EmployeeTask | null; onClose: () => void }) {
  const invalidate = useInvalidate();
  const [reason, setReason] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const submit = useMutation({
    mutationFn: () =>
      api(`/employee-tasks/${task!.id}/reason`, {
        method: "POST",
        body: JSON.stringify({
          reason: reason.trim(),
          ...(notes.trim() && { notes: notes.trim() }),
          ...(date && { expectedDate: date, ...(time && { expectedTime: time }) }),
        }),
      }),
    onSuccess: () => {
      toast.success("Reason submitted");
      invalidate();
      onClose();
    },
    onError: (err: Error) => setError(err.message),
  });
  const required = !!task?.reasonRequired;
  const asksMore = !!date && !!task?.deadline && date > ymdIn(task.deadline);
  return (
    <Dialog open={!!task} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[min(30rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{required ? "Reason for missing the deadline" : "Add reason"}</DialogTitle>
        </DialogHeader>
        {task && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!reason.trim()) { setError("Write why the task isn't completed"); return; }
              if (time && !date) { setError("Pick a date for the time"); return; }
              submit.mutate();
            }}
          >
            <div className="rounded-lg bg-muted/60 px-3 py-2 text-sm">
              <p className="font-medium [overflow-wrap:anywhere]">{task.description}</p>
              <p className={`text-xs ${task.overdue ? "font-semibold text-red-600" : "text-muted-foreground"}`}>
                {task.deadline ? `Deadline: ${deadlineLabel(task.deadline, task.deadlineHasTime)}${task.overdue ? " · overdue" : ""}` : "No deadline"}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reason-text">Reason for non-completion *</Label>
              <textarea
                id="reason-text"
                value={reason}
                onChange={(e) => { setReason(e.target.value); setError(""); }}
                rows={3}
                maxLength={2000}
                required
                autoFocus
                placeholder="e.g. The client has not provided the final product footage."
                className={textareaCls}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="reason-date">Expected completion date</Label>
                <Input id="reason-date" type="date" value={date} min={ymdIn(new Date())} onChange={(e) => setDate(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="reason-time">Time (optional)</Label>
                <Input id="reason-time" type="time" value={time} disabled={!date} onChange={(e) => setTime(e.target.value)} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reason-notes">Additional notes</Label>
              <textarea id="reason-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={5000} placeholder="Optional" className={textareaCls} />
            </div>
            <p className="text-xs text-muted-foreground">
              Submitting a reason doesn&apos;t change the task&apos;s status or deadline.
              {asksMore && " A date after the deadline is sent for approval; the deadline changes only if it is approved."}
            </p>
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={submit.isPending || !reason.trim()}>{submit.isPending ? "Submitting…" : "Submit Reason"}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─── Task details: status, reasons, edit, extension decisions, history ───────

const OTHER_STATUS: Record<string, string> = { BACKLOG: "Waiting", REVISION: "Changes requested" };
const statusLabel = (status: string) => STATUS_COLUMNS.find((c) => c.key === status)?.label ?? OTHER_STATUS[status] ?? status;

function historyText(h: TaskDetail["history"][number]): string {
  const m = h.metadata ?? {};
  const when = (v: unknown) => (typeof v === "string" ? formatDateTime(v) : "none");
  switch (h.action) {
    case "task.created": return "created the task";
    case "task.assigned": return `assigned it to ${m.toName ?? "an employee"}`;
    case "task.reassigned": return `reassigned it to ${m.toName ?? "another employee"}`;
    case "task.updated": return `changed the ${m.field}${m.field === "description" ? ` from "${m.from ?? ""}" to "${m.to ?? ""}"` : ""}`;
    case "task.deadline_changed": return `changed the deadline from ${when(m.from)} to ${when(m.to)}`;
    case "task.completed": return m.late ? "marked it completed (after the deadline)" : "marked it completed";
    case "task.reopened": return `reopened it${typeof m.to === "string" && m.to !== "TO_DO" ? ` (${statusLabel(m.to)})` : " (marked pending)"}`;
    case "task.status_changed": return `moved it from ${statusLabel(String(m.from))} to ${statusLabel(String(m.to))}`;
    case "task.board_stage_moved": return `moved its card from ${m.fromLabel ?? ""} to ${m.toLabel ?? ""}`;
    case "task.reason_submitted":
      return `${m.kind === "blocker" ? "reported a blocker" : "gave a reason for missing the deadline"}: "${m.reason ?? ""}"${typeof m.proposedDeadline === "string" ? ` · expected by ${formatDay(m.proposedDeadline)}` : ""}`;
    case "task.extension_approved": return `approved the new deadline ${when(m.to)}`;
    case "task.extension_rejected": return "did not approve the new deadline";
    case "task.archived": return "archived it";
    case "task.restored": return "restored it";
    default: return h.action.replace(/[._]/g, " ");
  }
}

type TaskForm = { description: string; notes: string; date: string; time: string; priority: string; projectId: string; serviceId: string; assignedTo: string };

function formFrom(task: TaskDetail): TaskForm {
  return {
    description: task.description,
    notes: task.notes ?? "",
    date: task.deadline ? ymdIn(task.deadline) : "",
    time: task.deadline && task.deadlineHasTime ? hmIn(task.deadline) : "",
    priority: task.priority,
    projectId: task.project?.id ?? "",
    serviceId: task.service?.id ?? "",
    assignedTo: task.assignedTo?.id ?? "",
  };
}

const REASON_STATUS: Partial<Record<ReasonStatus, string>> = {
  PENDING: "awaiting approval",
  APPROVED: "approved",
  REJECTED: "not approved",
  SUPERSEDED: "replaced by a later date",
};

function TaskDialog({ taskId, startEditing, onClose, onReason }: { taskId: string | null; startEditing: boolean; onClose: () => void; onReason: (t: EmployeeTask) => void }) {
  const invalidate = useInvalidate();
  const checkbox = useToggleTask();
  const { data: task, isLoading, isError, dataUpdatedAt } = useQuery({
    queryKey: ["employee-tasks", "task", taskId],
    queryFn: () => api<TaskDetail>(`/employee-tasks/${taskId}`),
    enabled: !!taskId,
  });
  const [editing, setEditing] = useState(startEditing);
  // Unsaved edits; until the first change the form shows the task as loaded
  const [draft, setDraft] = useState<TaskForm | null>(null);
  const [note, setNote] = useState("");
  const { data: projects } = useProjectOptions(!!task && editing);
  const { data: services } = useServiceOptions(!!task && editing);
  const { data: people } = useQuery({
    queryKey: ["users", "directory"],
    queryFn: () => api<Array<{ id: string; name: string; role?: string }>>("/users/directory"),
    enabled: !!task?.permissions.canReassign && editing,
  });
  const { data: staffLeave } = useStaffLeave();
  const onLeaveToday = (id: string) => !!staffLeave?.leaves.some((l) => l.userId === id && l.leaveDays.includes(staffLeave.today));

  const form = draft ?? (task ? formFrom(task) : null);
  const setForm = (update: (f: TaskForm) => TaskForm) =>
    setDraft((d) => {
      const current = d ?? (task ? formFrom(task) : null);
      return current && update(current);
    });

  const save = useMutation({
    mutationFn: () =>
      api(`/employee-tasks/${taskId}`, {
        method: "PATCH",
        body: JSON.stringify({
          description: form!.description,
          notes: form!.notes,
          priority: form!.priority,
          projectId: form!.projectId || null,
          serviceId: form!.serviceId || null,
          deadlineDate: form!.date || null,
          deadlineTime: form!.date ? form!.time || null : null,
          ...(task?.permissions.canReassign && form!.assignedTo && form!.assignedTo !== task.assignedTo?.id && { assignedTo: form!.assignedTo }),
        }),
      }),
    onSuccess: () => { toast.success("Task saved"); setEditing(false); setDraft(null); invalidate(); },
    onError: (err: Error) => toast.error(err.message),
  });
  const changeStatus = useMutation({
    mutationFn: (status: string) => api(`/employee-tasks/${taskId}/status`, { method: "PATCH", body: JSON.stringify({ status }) }),
    onSuccess: (_d, status) => { toast.success(`Moved to ${statusLabel(status)}`); invalidate(); },
    onError: (err: Error) => toast.error(err.message),
  });
  const archive = useMutation({
    mutationFn: (archived: boolean) => api(`/employee-tasks/${taskId}/${archived ? "archive" : "restore"}`, { method: "POST" }),
    onSuccess: (_d, archived) => { toast.success(archived ? "Task archived" : "Task restored"); invalidate(); if (archived) onClose(); },
    onError: (err: Error) => toast.error(err.message),
  });
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) =>
      api(`/employee-tasks/reasons/${id}/decision`, { method: "POST", body: JSON.stringify({ approve, note: note.trim() || undefined }) }),
    onSuccess: (_d, { approve }) => { toast.success(approve ? "New deadline approved" : "Extension not approved"); setNote(""); invalidate(); },
    onError: (err: Error) => toast.error(err.message),
  });

  const p = task?.permissions;
  const set = (k: keyof TaskForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const value = e.target.value;
    setForm((f) => ({ ...f, [k]: value }));
  };
  const row = (label: string, value: React.ReactNode, wide = false) => (
    <div className={`min-w-0 ${wide ? "col-span-2" : ""}`}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="[overflow-wrap:anywhere]">{value}</dd></div>
  );

  return (
    <Dialog open={!!taskId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-[min(36rem,calc(100vw-2rem))] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isLoading ? "Loading…" : editing ? "Edit task" : "Task details"}</DialogTitle>
        </DialogHeader>
        {isError && <p className="text-sm text-destructive">Could not load this task.</p>}
        {task && form && (
          <div className="space-y-5">
            {editing ? (
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!form.description.trim()) { toast.error("Task description is required"); return; }
                  save.mutate();
                }}
              >
                <div className="space-y-1.5">
                  <Label htmlFor="et-desc">Task description *</Label>
                  <textarea id="et-desc" value={form.description} onChange={set("description")} rows={2} maxLength={500} className={textareaCls} />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="et-date">Deadline date</Label>
                    <Input id="et-date" type="date" value={form.date} onChange={set("date")} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="et-time">Deadline time</Label>
                    <Input id="et-time" type="time" value={form.time} disabled={!form.date} onChange={set("time")} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="et-service">Service</Label>
                    <select id="et-service" value={form.serviceId} onChange={set("serviceId")} className={fieldCls}>
                      <option value="">None</option>
                      {task.service && !(services ?? []).some((x) => x.id === task.service!.id) && <option value={task.service.id}>{task.service.name}</option>}
                      {(services ?? []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="et-project">Project</Label>
                    <select id="et-project" value={form.projectId} onChange={set("projectId")} className={fieldCls}>
                      <option value="">No project</option>
                      {task.project && !(projects ?? []).some((x) => x.id === task.project!.id) && <option value={task.project.id}>{task.project.projectName}</option>}
                      {(projects ?? []).map((x) => <option key={x.id} value={x.id}>{x.projectName}</option>)}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="et-priority">Priority</Label>
                    <select id="et-priority" value={form.priority} onChange={set("priority")} className={fieldCls}>
                      {TASK_PRIORITIES.map((x) => <option key={x} value={x}>{PRIORITY_LABEL[x]}</option>)}
                    </select>
                  </div>
                  {p?.canReassign && (
                    <div className="space-y-1.5">
                      <Label htmlFor="et-assignee">Assigned to</Label>
                      <select id="et-assignee" value={form.assignedTo} onChange={set("assignedTo")} className={fieldCls}>
                        {task.assignedTo && !(people ?? []).some((x) => x.id === task.assignedTo!.id) && <option value={task.assignedTo.id}>{task.assignedTo.name}</option>}
                        {(people ?? []).filter((x) => x.role !== "CLIENT").map((x) => <option key={x.id} value={x.id}>{x.name}{onLeaveToday(x.id) ? " (on leave)" : ""}</option>)}
                      </select>
                    </div>
                  )}
                  {editing && form.assignedTo && (
                    <div className="col-span-2">
                      <LeaveClashWarning
                        leaves={staffLeave?.leaves}
                        userId={form.assignedTo}
                        today={staffLeave?.today}
                        deadlineDay={form.date || null}
                        name={(people ?? []).find((x) => x.id === form.assignedTo)?.name ?? task.assignedTo?.name ?? undefined}
                      />
                    </div>
                  )}
                  <div className="col-span-2 space-y-1.5">
                    <Label htmlFor="et-notes">Notes</Label>
                    <textarea id="et-notes" value={form.notes} onChange={set("notes")} rows={2} maxLength={5000} className={textareaCls} />
                  </div>
                </div>
                {task.originalDeadline && task.deadline && task.originalDeadline !== task.deadline && (
                  <p className="text-xs text-muted-foreground">Original deadline: {formatDateTime(task.originalDeadline)}</p>
                )}
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="outline" onClick={() => { setEditing(false); setDraft(null); }}>Cancel</Button>
                  <Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</Button>
                </div>
              </form>
            ) : (
              <div className="space-y-3">
                <div className="flex items-start gap-2.5">
                  <TaskCheckbox task={task} {...checkbox} />
                  <p className="min-w-0 text-base font-medium [overflow-wrap:anywhere]">{task.description}</p>
                </div>
                {task.notes && <p className="whitespace-pre-wrap pl-[28px] text-sm text-muted-foreground">{task.notes}</p>}
                {task.reasonRequired && (
                  <p className="flex items-center gap-1.5 rounded-lg bg-red-500/10 px-3 py-2 text-sm font-medium text-red-600">
                    <AlertTriangle className="size-4 shrink-0" />
                    {p?.canSubmitReason ? "The deadline was missed: a non-completion reason is required." : "The deadline was missed and the employee hasn't given a reason yet."}
                  </p>
                )}
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  {row("Status", p?.canComplete && !task.archivedAt ? (
                    // Changing it moves the card to that column straight away
                    <select value={changeStatus.isPending ? changeStatus.variables : task.status} disabled={changeStatus.isPending} onChange={(e) => changeStatus.mutate(e.target.value)} aria-label="Status" className={fieldCls}>
                      {OTHER_STATUS[task.status] && <option value={task.status} disabled>{OTHER_STATUS[task.status]}</option>}
                      {STATUS_COLUMNS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                    </select>
                  ) : statusLabel(task.status))}
                  {task.completed && task.completedAt && row("Completed on", formatDateTime(task.completedAt))}
                  {row("Deadline", <span className={task.overdue ? "font-semibold text-red-600" : ""}>{task.deadline ? `${deadlineLabel(task.deadline, task.deadlineHasTime)}${task.overdue ? " · overdue" : ""}` : "No deadline"}</span>)}
                  {row("Assigned to", task.assignedTo?.name ?? "—")}
                  {row("Assigned by", task.assignedBy?.name ?? "—")}
                  {row("Project", task.project?.projectName ?? "None")}
                  {row("Service", task.service?.name ?? "None")}
                  {row("Priority", PRIORITY_LABEL[task.priority])}
                  {row("Created", formatDateTime(task.createdAt))}
                  {task.completed && task.completedBy?.name && row("Completed by", task.completedBy.name)}
                  {task.reason?.proposedDeadline && row("Expected completion", `${formatDateTime(task.reason.proposedDeadline)}${REASON_STATUS[task.reason.status] ? ` (${REASON_STATUS[task.reason.status]})` : ""}`)}
                  {task.originalDeadline && task.deadline && task.originalDeadline !== task.deadline && row("Original deadline", formatDateTime(task.originalDeadline), true)}
                </dl>
                <TaskTimeBreakdown status={task.status} timing={task.timeTracking} history={task.statusHistory} fetchedAt={dataUpdatedAt} stagesCompleted={showsStageTimes(task.assignedTo?.role)} />
                <div className="flex flex-wrap gap-2">
                  {p?.canAddReason && (
                    <Button size="sm" variant="outline" className={task.reasonRequired ? "border-red-400 text-red-600" : ""} onClick={() => onReason(task)}>
                      <MessageSquareText className="size-3.5" />{task.reasonRequired ? "Submit Reason" : "Add Reason"}
                    </Button>
                  )}
                  {p?.canEdit && <Button size="sm" variant="outline" onClick={() => setEditing(true)}><Pencil className="size-3.5" />Edit</Button>}
                  {p?.canArchive && !task.archivedAt && (
                    <Button
                      size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={archive.isPending}
                      onClick={() => window.confirm(`Archive "${task.description}"? It leaves the board but stays in the history and reports.`) && archive.mutate(true)}
                    >
                      <Archive className="size-3.5" />Archive
                    </Button>
                  )}
                  {p?.canArchive && task.archivedAt && (
                    <Button size="sm" variant="outline" disabled={archive.isPending} onClick={() => archive.mutate(false)}><RotateCcw className="size-3.5" />Restore</Button>
                  )}
                </div>
              </div>
            )}

            <section className="space-y-2">
              <h3 className="section-label">Non-completion reasons</h3>
              {task.reasons.length === 0 ? (
                <p className="text-sm text-muted-foreground">No reasons submitted.</p>
              ) : (
                task.reasons.map((r) => (
                  <div key={r.id} className="space-y-1 rounded-lg border border-border px-3 py-2 text-sm">
                    <p className="text-xs text-muted-foreground">
                      <span className="font-semibold text-foreground">{r.userName ?? "Employee"}</span> · {formatDateTime(r.createdAt)} ·{" "}
                      {r.missedDeadline ? `missed deadline ${formatDateTime(r.missedDeadline)}` : "blocker"}
                    </p>
                    <p className="[overflow-wrap:anywhere]">{r.reason}</p>
                    {r.notes && <p className="whitespace-pre-wrap text-xs text-muted-foreground">{r.notes}</p>}
                    {r.proposedDeadline && (
                      <p className="text-xs">
                        Expected completion: <b>{formatDateTime(r.proposedDeadline)}</b>
                        {r.status === "PENDING" && <span className="text-amber-600"> · awaiting approval</span>}
                        {r.status === "APPROVED" && ` · approved by ${r.reviewerName ?? "an admin"}`}
                        {r.status === "REJECTED" && ` · not approved by ${r.reviewerName ?? "an admin"}`}
                        {r.status === "SUPERSEDED" && " · replaced by a later date"}
                      </p>
                    )}
                    {r.reviewNote && <p className="text-xs">Note: {r.reviewNote}</p>}
                    {r.status === "PENDING" && p?.canDecideExtension && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="h-8 max-w-[220px] text-xs" />
                        <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, approve: true })}><Check className="size-3.5" />Approve as deadline</Button>
                        <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, approve: false })}><X className="size-3.5" />Reject</Button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </section>

            <section className="space-y-2">
              <h3 className="section-label">Activity history</h3>
              {task.history.length === 0 ? (
                <p className="text-sm text-muted-foreground">No activity recorded.</p>
              ) : (
                <ol className="max-h-56 space-y-1.5 overflow-y-auto text-sm">
                  {task.history.map((h) => (
                    <li key={h.id} className="[overflow-wrap:anywhere]">
                      <span className="font-medium">{h.actorName ?? "Someone"}</span> {historyText(h)}
                      <span className="text-xs text-muted-foreground"> · {formatDateTime(h.createdAt)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One personal task's details, with its Add Reason dialog, for the boards that only need to open it */
export function PersonalTaskDialogs({ taskId, onClose }: { taskId: string | null; onClose: () => void }) {
  const [reasonFor, setReasonFor] = useState<EmployeeTask | null>(null);
  return (
    <>
      <TaskDialog key={`task:${taskId ?? "none"}`} taskId={taskId} startEditing={false} onClose={onClose} onReason={(t) => { onClose(); setReasonFor(t); }} />
      <ReasonDialog key={`reason:${reasonFor?.id ?? "none"}`} task={reasonFor} onClose={() => setReasonFor(null)} />
    </>
  );
}

// ─── The board ───────────────────────────────────────────────────────────────

/** One employee's task board: statistics, filters, tasks and Add Task. `userId` "me" is your own. */
export function EmployeeTaskBoard({ userId, initialTaskId, subtitle }: { userId: string; initialTaskId?: string | null; subtitle?: string }) {
  const [filter, setFilter] = useState<EmployeeTaskFilter>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [projectId, setProjectId] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  const { data: staffLeave } = useStaffLeave();
  const [openTask, setOpenTask] = useState<{ id: string; edit: boolean } | null>(initialTaskId ? { id: initialTaskId, edit: false } : null);
  const [reasonFor, setReasonFor] = useState<EmployeeTask | null>(null);
  // A notification link to another task while this board is already open (?task= changes) opens that task too
  const [linkedTask, setLinkedTask] = useState(initialTaskId ?? null);
  if ((initialTaskId ?? null) !== linkedTask) {
    setLinkedTask(initialTaskId ?? null);
    if (initialTaskId) setOpenTask({ id: initialTaskId, edit: false });
  }
  const checkbox = useToggleTask();

  const params = new URLSearchParams({
    userId,
    filter,
    ...(from && { from }),
    ...(to && { to }),
    ...(projectId && { projectId }),
    ...(serviceId && { serviceId }),
    ...(showArchived && { archived: "1" }),
  }).toString();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["employee-tasks", "board", params],
    queryFn: () => api<BoardData>(`/employee-tasks/board?${params}`),
  });
  const { data: projects } = useProjectOptions(true);
  const { data: services } = useServiceOptions(true);

  const filtersActive = filter !== "all" || !!from || !!to || !!projectId || !!serviceId || showArchived;
  const canAdd = !!data?.permissions.canAddTask && !showArchived;

  if (isError) {
    return (
      <div className="card flex flex-col items-center gap-3 p-10 text-center">
        <ClipboardList className="size-8 text-muted-foreground" />
        <p className="font-semibold">Could not load this task board</p>
        <Button variant="outline" onClick={() => refetch()}>Try again</Button>
      </div>
    );
  }

  return (
    <section className="card min-w-0 space-y-4 p-4 sm:p-5" aria-label="Employee task board">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
            {data ? (userId === "me" ? "My Task Board" : `${data.employee.name}'s Task Board`) : <Skeleton className="h-6 w-48" />}
            {data && userId !== "me" && <OnLeaveBadge leaves={staffLeave?.leaves} userId={data.employee.id} today={staffLeave?.today} />}
          </h2>
          <p className="text-sm text-muted-foreground">{data ? subtitle ?? data.employee.roleName : " "}</p>
        </div>
        {canAdd && (
          <Button onClick={() => setAdding(true)} disabled={adding} className="rounded-full">
            <Plus className="size-4" />Add Task
          </Button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        {STAT_TILES.map((s) => {
          const active = s.filter === filter;
          const value = data?.stats[s.key];
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => setFilter(s.filter)}
              aria-pressed={active}
              className={`flex min-w-0 flex-col items-start rounded-xl border px-3 py-2.5 text-left transition-colors ${active ? "border-primary bg-primary/10" : "border-border bg-muted/40 hover:bg-muted"}`}
            >
              <span className="w-full truncate text-xs text-muted-foreground">{s.label}</span>
              <span className={`text-2xl font-bold tabular-nums ${value ? s.tone ?? "" : ""}`}>{isLoading ? "–" : value ?? 0}</span>
            </button>
          );
        })}
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter tasks">
          {EMPLOYEE_TASK_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              aria-pressed={filter === f.key}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${filter === f.key ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground"}`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label className="inline-flex items-center gap-1 text-muted-foreground">From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={smallField} /></label>
          <label className="inline-flex items-center gap-1 text-muted-foreground">To <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className={smallField} /></label>
          <select value={serviceId} onChange={(e) => setServiceId(e.target.value)} aria-label="Service" className={`${smallField} w-[160px]`}>
            <option value="">All services</option>
            <option value="none">No service</option>
            {(services ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Associated project" className={`${smallField} w-[180px]`}>
            <option value="">All projects</option>
            <option value="none">No project</option>
            {(projects ?? []).map((p) => <option key={p.id} value={p.id}>{p.projectName}</option>)}
          </select>
          {data?.permissions.isManager && (
            <label className="inline-flex items-center gap-1 text-muted-foreground">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />Archived
            </label>
          )}
          {filtersActive && (
            <button type="button" onClick={() => { setFilter("all"); setFrom(""); setTo(""); setProjectId(""); setServiceId(""); setShowArchived(false); }} className="text-muted-foreground underline underline-offset-2 hover:text-foreground">
              Clear filters
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-2.5 2xl:grid-cols-2">
        {adding && data && <div className="2xl:col-span-2"><TaskEditor userId={data.employee.id} name={data.employee.name} onDone={() => setAdding(false)} /></div>}
        {isLoading && [0, 1, 2].map((i) => <Skeleton key={i} className="h-24 w-full rounded-xl" />)}
        {data?.tasks.map((t) => (
          <TaskCard
            key={t.id}
            task={t}
            checkbox={checkbox}
            onOpen={(edit) => setOpenTask({ id: t.id, edit: !!edit })}
            onReason={() => setReasonFor(t)}
          />
        ))}
      </div>
      {data && data.tasks.length === 0 && !adding && (
        <div className="flex flex-col items-center gap-2 rounded-xl border-2 border-dashed border-border py-10 text-center">
          <Briefcase className="size-7 text-muted-foreground" />
          <p className="text-sm font-medium">{filtersActive ? "No tasks match these filters" : "No tasks yet"}</p>
          {canAdd && !filtersActive && <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus className="size-4" />Add the first task</Button>}
        </div>
      )}
      {data?.truncated && <p className="text-xs text-muted-foreground">Showing the first 500 tasks. Narrow the filters to see the rest.</p>}
      {data && data.tasks.length > 0 && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><FolderOpen className="size-3.5" />Check a task to mark it completed; uncheck it to mark it pending again.</p>
      )}

      <TaskDialog
        key={openTask ? `task:${openTask.id}:${openTask.edit}` : "task:none"}
        taskId={openTask?.id ?? null}
        startEditing={!!openTask?.edit}
        onClose={() => setOpenTask(null)}
        onReason={(t) => { setOpenTask(null); setReasonFor(t); }}
      />
      <ReasonDialog key={`reason:${reasonFor?.id ?? "none"}`} task={reasonFor} onClose={() => setReasonFor(null)} />
    </section>
  );
}
