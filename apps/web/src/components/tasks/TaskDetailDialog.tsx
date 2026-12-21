"use client";

import { useActingRole } from "@/lib/useRoles";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { toast } from "sonner";
import { Copy, Trash2, FileText } from "lucide-react";
import { useAuthStore } from "@/store/auth";
import { showsStageTimes } from "@/lib/projectBoard";
import { useStaffLeave } from "@/lib/leave";
import { LeaveClashWarning } from "@/components/leave/StaffLeaveHints";
import { TaskTimeBreakdown, type StatusPeriod, type TaskTiming } from "@/components/tasks/TaskTimeTracking";

/**
 * Details of one task (production step or general), opened from deep links such as /tasks?task=<id> on the project,
 * team, search and dashboard pages. A manual task's card follows the status saved here to its column; the cards of
 * project items don't, their columns are project stages (lib/projectBoard.ts).
 */
const COLS = [
  { key: "BACKLOG",     label: "Waiting (earlier step not done)" },
  { key: "TO_DO",       label: "To Do" },
  { key: "IN_PROGRESS", label: "In Progress" },
  { key: "REVIEW",      label: "Review" },
  { key: "REVISION",    label: "Changes requested" },
  { key: "COMPLETED",   label: "Completed" },
] as const;

export type Task = {
  id: string; title: string; status: string; priority: string;
  deadline?: string;
  assignedTo?: { name: string; initials?: string };
  projectId?: { projectName: string };
  timeTracking?: TaskTiming;
};
export type TaskDetail = Task & {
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
export type DirectoryUser = { id: string; name: string; role?: string };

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

const CAN_DELETE_TASKS = TASK_MANAGERS;
const fieldCls = "w-full h-9 rounded-lg border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

export function TaskDetailDialog({ open, loading, task, fetchedAt, users, onClose }: {
  open: boolean;
  loading: boolean;
  task?: TaskDetail;
  fetchedAt: number;
  users: DirectoryUser[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const role = useActingRole("work");
  const myRole = useAuthStore((s) => s.user?.role);
  // Someone without the people list only ever opens their own task
  const assigneeRole = users.find((u) => u.id === task?.assignedTo?.id)?.role ?? (task?.canEdit === false ? myRole : undefined);
  const [form, setForm] = useState(() => ({
    title: task?.title ?? "",
    description: task?.description ?? "",
    status: task?.status ?? "BACKLOG",
    priority: task?.priority ?? "MEDIUM",
    assignedTo: task?.assignedTo?.id ?? "",
    deadline: task?.deadline ? task.deadline.slice(0, 10) : "",
  }));
  const production = task?.production ?? null;
  const { data: staffLeave } = useStaffLeave();
  const leaveTag = (id: string) => (staffLeave?.leaves.some((l) => l.userId === id && l.leaveDays.includes(staffLeave.today)) ? " (on leave)" : "");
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
    queryClient.invalidateQueries({ queryKey: ["project-board"] });
    queryClient.invalidateQueries({ queryKey: ["employee-tasks"] });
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
                    {peopleFor(users, production.main).map((u) => <option key={u.id} value={u.id}>{u.name}{leaveTag(u.id)}</option>)}
                  </select>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label>Assigned to</Label>
                  <select value={form.assignedTo} onChange={set("assignedTo")} className={fieldCls}>
                    <option value="">Unassigned</option>
                    {users.map((u) => <option key={u.id} value={u.id}>{u.name}{leaveTag(u.id)}</option>)}
                  </select>
                </div>
              )}
              <div className="space-y-1.5">
                <Label>Deadline</Label>
                <Input type="date" value={form.deadline} onChange={set("deadline")} />
                {production?.item && <ItemDeadlineNote item={production.item} taskDay={form.deadline} />}
              </div>
              {!readOnly && (production ? crewMain : form.assignedTo) && (
                <div className="col-span-2">
                  <LeaveClashWarning
                    leaves={staffLeave?.leaves}
                    userId={production ? crewMain : form.assignedTo}
                    today={staffLeave?.today}
                    deadlineDay={form.deadline || null}
                    name={users.find((u) => u.id === (production ? crewMain : form.assignedTo))?.name}
                  />
                </div>
              )}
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
                      {peopleFor(users, slot).map((u) => <option key={u.id} value={u.id}>{u.name}{leaveTag(u.id)}</option>)}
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
            <TaskTimeBreakdown status={task.status} timing={task.timeTracking} history={task.statusHistory} fetchedAt={fetchedAt} stagesCompleted={showsStageTimes(assigneeRole)} />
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
