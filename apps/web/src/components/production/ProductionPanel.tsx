"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Activity as ActivityIcon, CalendarClock, CheckCircle2, Clapperboard, Eye, Loader2, Paperclip, Plus, SkipForward, UserPlus, Users } from "lucide-react";
import { api } from "@/lib/api";
import { EDITING_STEPS, PRODUCTION_EXTENSIONS, PRODUCTION_ROLE_LABELS, RAW_DATA_KINDS, TASK_DETAIL_FIELDS } from "@/lib/production";
import { selectCls, textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfirmDialog } from "@/components/erp/ui/ConfirmDialog";
import { formatDuration } from "@/components/tasks/TaskTimeTracking";
import { useStaffLeave } from "@/lib/leave";
import { LeaveClashWarning, OnLeaveBadge } from "@/components/leave/StaffLeaveHints";
import { stepIcon } from "@/components/projects/Workflow";
import {
  ActivityTimeline, DeadlineText, LiveTimer, PriorityBadge, RawDataList, StatusBadge, attendanceBadge, uploadProductionFile,
  type Activity, type RawItem, type Timing,
} from "./shared";

type StageTask = {
  id: string; title: string; status: string; priority: string; deadline: string | null; workflowStep: string; itemNo: number; productionRole: string | null;
  roleLabel: string; revisionCount: number; assignedTo: string | null; assigneeName: string | null; latestVersion: number | null; submissionCount: number;
  timeTracking?: Timing; next: { who: string; text: string };
};
type Stage = {
  key: string; label: string; status: string; role: string; roleLabel: string; extraRoles: string[]; submission: string; optional: boolean; canSkip: boolean;
  tasks: StageTask[]; pendingApprovals: number; revisions: number; productionMs: number; reviewMs: number;
};
type Pipeline = {
  project: { id: string; projectName: string; projectType: string | null; itemCount: number; itemLabel: string; endDate: string | null; itemDeadlines: Record<string, string> };
  access: "manage" | "monitor";
  stages: Stage[];
  currentStage: { key: string; label: string } | null;
  completion: number;
  pendingApprovals: number;
};
type Employee = {
  id: string; name: string; role: string; roleLabel: string; available: boolean; attendanceStatus: string | null; checkInAt: string | null; checkOutAt: string | null;
  total: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; workload: number;
};

const DETAIL_FIELDS_BY_STEP: Record<string, Array<(typeof TASK_DETAIL_FIELDS)[number]>> = {
  script: ["language", "referenceNotes"],
  translation: ["language", "referenceNotes"],
  shoot: ["shootDate", "shootLocation", "referenceNotes"],
  recording: ["language", "voiceRequirements", "pronunciation", "recordingInstructions"],
  dubbing: ["language", "voiceRequirements", "pronunciation", "recordingInstructions"],
  video_edit: ["editingInstructions", "referenceNotes"],
  audio_edit: ["editingInstructions", "referenceNotes"],
  mixing: ["editingInstructions", "referenceNotes"],
};
const DETAIL_LABELS: Record<string, string> = {
  shootDate: "Shoot date & time", shootLocation: "Shoot location", language: "Language", voiceRequirements: "Voice requirements",
  pronunciation: "Pronunciation guidelines", recordingInstructions: "Recording instructions", editingInstructions: "Editing instructions", referenceNotes: "Reference notes",
};

/** Production pipeline of one project: every stage with its people, status, time and next action, run from one place */
export function ProductionPanel({ projectId }: { projectId: string }) {
  const [tab, setTab] = useState<"pipeline" | "raw" | "activity">("pipeline");
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1 rounded-lg bg-muted p-1 w-fit" role="tablist">
        {([["pipeline", "Production pipeline", Clapperboard], ["raw", "Client raw data", Paperclip], ["activity", "Activity timeline", ActivityIcon]] as const).map(([key, label, Icon]) => (
          <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)} className={`px-3 py-1.5 rounded-md text-sm font-medium inline-flex items-center gap-1.5 ${tab === key ? "bg-card shadow-sm" : "text-muted-foreground"}`}>
            <Icon className="size-3.5" />{label}
          </button>
        ))}
      </div>
      {tab === "pipeline" && <PipelineView projectId={projectId} />}
      {tab === "raw" && <RawDataSection projectId={projectId} />}
      {tab === "activity" && <ProjectActivity projectId={projectId} />}
    </div>
  );
}

function PipelineView({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error, dataUpdatedAt } = useQuery({
    queryKey: ["production", "pipeline", projectId],
    queryFn: () => api<Pipeline>(`/production/projects/${projectId}/pipeline`),
    refetchInterval: 60_000,
  });
  const [assignFor, setAssignFor] = useState<{ stage: Stage; role: string } | null>(null);
  const [skip, setSkip] = useState<Stage | null>(null);
  const skipMutation = useMutation({
    mutationFn: (stage: Stage) => api(`/production/projects/${projectId}/steps/${stage.key}/skip`, { method: "POST", body: JSON.stringify({ remarks: EDITING_STEPS.includes(stage.key) ? "Editing not required" : "Stage not required" }) }),
    onSuccess: () => {
      toast.success("Stage skipped");
      setSkip(null);
      queryClient.invalidateQueries({ queryKey: ["production"] });
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isError) return <div className="card p-6 text-sm text-muted-foreground">{(error as Error).message}</div>;
  if (isLoading || !data) return <div className="card p-6 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />Loading pipeline…</div>;
  if (!data.stages.length) return <div className="card p-6 text-sm text-muted-foreground">This project has no production stages (script, shoot, recording, dubbing or editing). Add them in Follow-up steps.</div>;
  const manage = data.access === "manage";

  return (
    <div className="space-y-4">
      <div className="card p-4 flex flex-wrap items-center gap-4">
        <div className="flex-1 min-w-48">
          <p className="text-xs text-muted-foreground">Current stage</p>
          <p className="font-semibold">{data.currentStage?.label ?? "All stages approved"}</p>
        </div>
        <div className="min-w-48 flex-1">
          <p className="text-xs text-muted-foreground mb-1">Completion · {data.completion}%</p>
          <div className="h-2 rounded-full bg-muted overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${data.completion}%` }} /></div>
        </div>
        <div><p className="text-xs text-muted-foreground">Pending approvals</p><p className="font-semibold text-purple-600">{data.pendingApprovals}</p></div>
      </div>

      {data.project.itemCount > 1 && <ItemDeadlines projectId={projectId} pipeline={data} manage={manage} />}

      {data.stages.map((stage, i) => {
        const Icon = stepIcon(stage.key);
        const editingQuestion = manage && EDITING_STEPS.includes(stage.key) && stage.canSkip;
        return (
          <div key={stage.key} className="card">
            <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
              <span className="size-6 rounded-full bg-muted text-xs font-bold flex items-center justify-center">{i + 1}</span>
              <Icon className="size-4 text-muted-foreground" />
              <p className="font-semibold">{stage.label}</p>
              <span className="text-xs text-muted-foreground">{stage.roleLabel}{stage.extraRoles.length ? ` + ${stage.extraRoles.map((r) => PRODUCTION_ROLE_LABELS[r]).join(", ")}` : ""}</span>
              {stage.optional && <span className="badge badge-gray">Optional</span>}
              <span className={`badge ${stage.status === "DONE" ? "badge-green" : stage.status === "IN_PROGRESS" ? "badge-yellow" : "badge-gray"}`}>{stage.status === "DONE" ? "Done" : stage.status === "IN_PROGRESS" ? "In progress" : "Pending"}</span>
              {stage.pendingApprovals > 0 && <span className="badge badge-purple">{stage.pendingApprovals} to review</span>}
              <span className="ml-auto text-xs text-muted-foreground">Production {formatDuration(stage.productionMs)} · Review {formatDuration(stage.reviewMs)} · {stage.revisions} revision{stage.revisions === 1 ? "" : "s"}</span>
              {manage && stage.status !== "DONE" && (
                <>
                  <Button size="sm" variant="outline" onClick={() => setAssignFor({ stage, role: stage.role })}><UserPlus className="size-3.5" />Assign {stage.roleLabel}</Button>
                  {stage.extraRoles.map((r) => (
                    <Button key={r} size="sm" variant="outline" onClick={() => setAssignFor({ stage, role: r })}><Users className="size-3.5" />Add {PRODUCTION_ROLE_LABELS[r]}</Button>
                  ))}
                  {stage.canSkip && !editingQuestion && <Button size="sm" variant="ghost" onClick={() => setSkip(stage)}><SkipForward className="size-3.5" />Skip</Button>}
                </>
              )}
            </div>
            {editingQuestion && (
              <div className="px-5 py-3 border-b border-border/50 bg-muted/30 flex flex-wrap items-center gap-3 text-sm">
                <span className="font-medium">Is editing required?</span>
                <Button size="sm" onClick={() => setAssignFor({ stage, role: stage.role })}>Yes, assign an editor</Button>
                <Button size="sm" variant="outline" onClick={() => setSkip(stage)}>No, approve the recording as final</Button>
              </div>
            )}
            {stage.tasks.length === 0 ? (
              <p className="px-5 py-6 text-sm text-muted-foreground">No tasks yet</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="data-table">
                  <thead>
                    <tr><th>Task</th><th>Employee</th><th>Status</th><th>Priority</th><th>Deadline</th><th className="text-right">Production</th><th className="text-right">Review</th><th className="text-right">Rev.</th><th>Submitted</th><th>Next action</th></tr>
                  </thead>
                  <tbody>
                    {stage.tasks.map((t) => (
                      <tr key={t.id}>
                        <td className="font-medium"><Link href={`/production/tasks/${t.id}`} className="hover:underline">{t.title}</Link></td>
                        <td>{t.assigneeName ?? <span className="badge badge-orange">Unassigned</span>}<p className="text-[11px] text-muted-foreground">{t.roleLabel}</p></td>
                        <td><StatusBadge status={t.status} /></td>
                        <td><PriorityBadge priority={t.priority} /></td>
                        <td><DeadlineText deadline={t.deadline} status={t.status} /></td>
                        <td className="text-right"><LiveTimer status={t.status} timing={t.timeTracking} fetchedAt={dataUpdatedAt} format="short" /></td>
                        <td className="text-right"><LiveTimer status={t.status} timing={t.timeTracking} fetchedAt={dataUpdatedAt} kind="review" format="short" /></td>
                        <td className="text-right tabular-nums">{t.revisionCount}</td>
                        <td>{t.latestVersion ? `v${t.latestVersion}` : "—"}</td>
                        <td>
                          {t.status === "REVIEW" && manage ? (
                            <Button asChild size="sm"><Link href={`/production/tasks/${t.id}`}><Eye className="size-3.5" />Review</Link></Button>
                          ) : (
                            <span className={`text-xs ${t.next.who === "coordinator" ? "font-semibold text-amber-700 dark:text-amber-300" : "text-muted-foreground"}`}>
                              {t.status === "COMPLETED" ? <CheckCircle2 className="size-3.5 inline text-emerald-600" /> : null} {t.next.text}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })}

      {assignFor && <AssignDialog projectId={projectId} pipeline={data} stage={assignFor.stage} role={assignFor.role} onClose={() => setAssignFor(null)} />}
      <ConfirmDialog
        open={!!skip}
        tone="primary"
        title={skip && EDITING_STEPS.includes(skip.key) ? "No editing required?" : `Skip ${skip?.label ?? "stage"}?`}
        message={skip && EDITING_STEPS.includes(skip.key)
          ? "The approved recording becomes the final deliverable and the editing stage is removed from this project."
          : "This stage is removed from the project. Only stages nobody has started can be skipped."}
        confirmLabel={skip && EDITING_STEPS.includes(skip.key) ? "Complete without editing" : "Skip stage"}
        loading={skipMutation.isPending}
        onClose={() => setSkip(null)}
        onConfirm={() => skip && skipMutation.mutate(skip)}
      />
    </div>
  );
}

const dayOf = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "");
const fmtDay = (day: string) => new Date(`${day}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

/**
 * Bulk orders: every video / voice over / dubbing has its own delivery deadline. Its stage tasks follow it (a stage
 * given an earlier deadline of its own keeps it); items left empty use the project's end date.
 */
function ItemDeadlines({ projectId, pipeline, manage }: { projectId: string; pipeline: Pipeline; manage: boolean }) {
  const queryClient = useQueryClient();
  const { itemCount, itemLabel, endDate, itemDeadlines } = pipeline.project;
  const saved = (n: number) => dayOf(itemDeadlines?.[String(n)]);
  const [draft, setDraft] = useState<Record<number, string>>(() => Object.fromEntries(Array.from({ length: itemCount }, (_, i) => [i + 1, saved(i + 1)])));
  const [fillDay, setFillDay] = useState("");
  const [savedKey, setSavedKey] = useState(JSON.stringify(itemDeadlines ?? {}));
  // Another save (or another person) changed them: start again from what is stored
  if (savedKey !== JSON.stringify(itemDeadlines ?? {})) {
    setSavedKey(JSON.stringify(itemDeadlines ?? {}));
    setDraft(Object.fromEntries(Array.from({ length: itemCount }, (_, i) => [i + 1, saved(i + 1)])));
  }
  const changed = Object.entries(draft).filter(([n, day]) => day !== saved(Number(n)));

  const save = useMutation({
    mutationFn: () => api<{ updatedTasks: number }>(`/production/projects/${projectId}/item-deadlines`, {
      method: "PUT",
      body: JSON.stringify({ deadlines: Object.fromEntries(changed.map(([n, day]) => [n, day || null])) }),
    }),
    onSuccess: (r) => {
      toast.success(`Deadlines saved${r.updatedTasks ? ` · ${r.updatedTasks} task${r.updatedTasks === 1 ? "" : "s"} updated` : ""}`);
      queryClient.invalidateQueries({ queryKey: ["production"] });
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const today = new Date().toISOString().slice(0, 10);
  // "Due soon" = within two days, compared as calendar days
  const soonDay = new Date(new Date(`${today}T00:00:00Z`).getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
  const tasksOf = (n: number) => pipeline.stages.flatMap((st) => st.tasks.filter((t) => (t.itemNo ?? 1) === n));

  return (
    <div className="card">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
        <CalendarClock className="size-4 text-muted-foreground" />
        <p className="font-semibold">{itemLabel} deadlines</p>
        <span className="text-xs text-muted-foreground">Each {itemLabel.toLowerCase()} has its own delivery date; its stage tasks follow it.</span>
        {manage && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Input type="date" value={fillDay} onChange={(e) => setFillDay(e.target.value)} className="h-8 w-40" aria-label="Date for every empty item" />
            <Button size="sm" variant="outline" disabled={!fillDay} onClick={() => setDraft((d) => Object.fromEntries(Object.entries(d).map(([n, day]) => [n, day || fillDay])))}>
              Fill empty
            </Button>
          </div>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="data-table">
          <thead><tr><th>{itemLabel}</th><th>Deadline</th><th>Progress</th><th>Status</th></tr></thead>
          <tbody>
            {Array.from({ length: itemCount }, (_, i) => i + 1).map((n) => {
              const list = tasksOf(n);
              const done = list.filter((t) => t.status === "COMPLETED").length;
              const finished = list.length > 0 && done === list.length;
              const effective = draft[n] || dayOf(endDate);
              const overdue = !finished && !!effective && effective < today;
              const dueSoon = !finished && !overdue && !!effective && effective <= soonDay;
              return (
                <tr key={n}>
                  <td className="font-medium whitespace-nowrap">{itemLabel} {n}</td>
                  <td>
                    {manage ? (
                      <div className="flex items-center gap-2">
                        <Input type="date" value={draft[n] ?? ""} onChange={(e) => setDraft((d) => ({ ...d, [n]: e.target.value }))} className="h-8 w-40" aria-label={`${itemLabel} ${n} deadline`} />
                        {!draft[n] && <span className="text-xs text-muted-foreground whitespace-nowrap">{endDate ? `Project end · ${fmtDay(dayOf(endDate))}` : "No deadline"}</span>}
                      </div>
                    ) : effective ? fmtDay(effective) : <span className="text-muted-foreground">—</span>}
                  </td>
                  <td className="tabular-nums text-sm">{done}/{list.length} stages</td>
                  <td>
                    {finished ? <span className="badge badge-green">Delivered</span>
                      : overdue ? <span className="badge badge-red">Overdue</span>
                      : dueSoon ? <span className="badge badge-orange">Due soon</span>
                      : <span className="badge badge-gray">On track</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {manage && (
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-border/50">
          {changed.length > 0 && <span className="text-xs text-muted-foreground">{changed.length} unsaved change{changed.length === 1 ? "" : "s"}</span>}
          <Button size="sm" variant="outline" disabled={!changed.length || save.isPending} onClick={() => setDraft(Object.fromEntries(Array.from({ length: itemCount }, (_, i) => [i + 1, saved(i + 1)])))}>Reset</Button>
          <Button size="sm" disabled={!changed.length || save.isPending} onClick={() => save.mutate()}>
            {save.isPending && <Loader2 className="size-3.5 animate-spin" />}Save deadlines
          </Button>
        </div>
      )}
    </div>
  );
}

function AssignDialog({ projectId, pipeline, stage, role, onClose }: { projectId: string; pipeline: Pipeline; stage: Stage; role: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const staff = useQuery({ queryKey: ["production", "employees", role], queryFn: () => api<Employee[]>(`/production/employees?roles=${role}`) });
  const { data: staffLeave } = useStaffLeave();
  const [assignedTo, setAssignedTo] = useState("");
  const [priority, setPriority] = useState("MEDIUM");
  const [deadline, setDeadline] = useState("");
  const [instructions, setInstructions] = useState("");
  const [details, setDetails] = useState<Record<string, string>>({});
  const items = pipeline.project.itemCount;
  const [itemMode, setItemMode] = useState<"all" | "one">("all");
  const [itemNo, setItemNo] = useState(1);
  const assign = useMutation({
    mutationFn: () => api(`/production/projects/${projectId}/assign`, {
      method: "POST",
      body: JSON.stringify({
        step: stage.key, assignedTo, priority, instructions, details,
        deadline: deadline ? new Date(deadline).toISOString() : undefined,
        itemNos: itemMode === "one" ? [itemNo] : undefined,
      }),
    }),
    onSuccess: () => {
      toast.success("Task assigned");
      queryClient.invalidateQueries({ queryKey: ["production"] });
      queryClient.invalidateQueries({ queryKey: ["project", projectId] });
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const label = PRODUCTION_ROLE_LABELS[role] ?? role;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader><DialogTitle>Assign {label} · {stage.label}</DialogTitle></DialogHeader>
        <div className="space-y-4 max-h-[70vh] overflow-y-auto pr-1">
          <div className="space-y-1.5">
            <Label>Choose a {label.toLowerCase()} (attendance and workload today)</Label>
            {staff.isLoading ? <Loader2 className="size-4 animate-spin" /> : (staff.data ?? []).length === 0 ? (
              <p className="text-sm text-muted-foreground">No active {label.toLowerCase()} accounts. Create them in User Master with the {label} role.</p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border/60">
                <table className="data-table">
                  <thead><tr><th></th><th>Name</th><th>Attendance</th><th className="text-right">Open</th><th className="text-right">Ongoing</th><th className="text-right">In review</th><th className="text-right">Overdue</th><th className="text-right">Completed</th></tr></thead>
                  <tbody>
                    {staff.data!.map((e) => (
                      <tr key={e.id} onClick={() => setAssignedTo(e.id)} className={`cursor-pointer ${assignedTo === e.id ? "bg-primary/10" : ""}`}>
                        <td><input type="radio" name="assignee" checked={assignedTo === e.id} onChange={() => setAssignedTo(e.id)} aria-label={e.name} /></td>
                        <td className="font-medium"><span className="flex flex-wrap items-center gap-1.5">{e.name}<OnLeaveBadge leaves={staffLeave?.leaves} userId={e.id} today={staffLeave?.today} /></span></td>
                        <td>{attendanceBadge(e.attendanceStatus, e.checkInAt, e.checkOutAt)}</td>
                        <td className="text-right tabular-nums">{e.workload}</td>
                        <td className="text-right tabular-nums">{e.ongoing}</td>
                        <td className="text-right tabular-nums">{e.inReview}</td>
                        <td className={`text-right tabular-nums ${e.overdue ? "text-destructive font-semibold" : ""}`}>{e.overdue}</td>
                        <td className="text-right tabular-nums">{e.completed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          {items > 1 && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <label className="flex items-center gap-1.5"><input type="radio" checked={itemMode === "all"} onChange={() => setItemMode("all")} />All {items} {pipeline.project.itemLabel.toLowerCase()}s</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={itemMode === "one"} onChange={() => setItemMode("one")} />Only</label>
              <select className={selectCls} value={itemNo} onChange={(e) => { setItemNo(Number(e.target.value)); setItemMode("one"); }} aria-label="Item">
                {Array.from({ length: items }, (_, i) => <option key={i + 1} value={i + 1}>{pipeline.project.itemLabel} {i + 1}</option>)}
              </select>
            </div>
          )}
          <div className="grid sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="a-priority">Priority</Label>
              <select id="a-priority" className={`${selectCls} w-full`} value={priority} onChange={(e) => setPriority(e.target.value)}>
                <option value="HIGH">High</option><option value="MEDIUM">Medium</option><option value="LOW">Low</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="a-deadline">Deadline</Label>
              <Input id="a-deadline" type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
              {items > 1 && <p className="text-xs text-muted-foreground">Leave empty to keep each {pipeline.project.itemLabel.toLowerCase()}&apos;s own deadline.</p>}
            </div>
          </div>
          <LeaveClashWarning
            leaves={staffLeave?.leaves}
            userId={assignedTo || null}
            today={staffLeave?.today}
            deadlineDay={deadline ? deadline.slice(0, 10) : null}
            name={staff.data?.find((e) => e.id === assignedTo)?.name}
          />
          <div className="space-y-1.5">
            <Label htmlFor="a-instr">Instructions</Label>
            <textarea id="a-instr" className={textareaCls} rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="What to do, tone, length, references to follow…" />
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            {(DETAIL_FIELDS_BY_STEP[stage.key] ?? []).map((f) => (
              <div key={f} className="space-y-1.5">
                <Label htmlFor={`d-${f}`}>{DETAIL_LABELS[f]}</Label>
                <Input id={`d-${f}`} value={details[f] ?? ""} onChange={(e) => setDetails((d) => ({ ...d, [f]: e.target.value }))} />
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">The employee also sees the project brief, client raw data and the approved script.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!assignedTo || assign.isPending} onClick={() => assign.mutate()}>
            {assign.isPending && <Loader2 className="size-4 animate-spin" />}Assign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RawDataSection({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["production", "raw", projectId],
    queryFn: () => api<{ items: RawItem[]; canEdit: boolean }>(`/production/projects/${projectId}/raw-data`),
  });
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<RawItem | null>(null);
  const remove = useMutation({
    mutationFn: (item: RawItem) => api(`/production/raw-data/${item.id}`, { method: "DELETE" }),
    onSuccess: () => { toast.success("Removed"); setRemoving(null); queryClient.invalidateQueries({ queryKey: ["production", "raw", projectId] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  if (isError) return <div className="card p-6 text-sm text-muted-foreground">{(error as Error).message}</div>;
  return (
    <div className="card">
      <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50">
        <p className="text-[15px] font-semibold flex-1">Client raw data & requirements</p>
        {data?.canEdit && <Button size="sm" onClick={() => setAdding(true)}><Plus className="size-3.5" />Add</Button>}
      </div>
      <div className="p-5">
        {isLoading ? <Loader2 className="size-4 animate-spin" /> : <RawDataList items={data?.items ?? []} onRemove={data?.canEdit ? setRemoving : undefined} />}
        <p className="text-xs text-muted-foreground mt-3">Everything here is shared with the employees assigned to this project&apos;s tasks.</p>
      </div>
      {adding && <AddRawDataDialog projectId={projectId} onClose={() => setAdding(false)} />}
      <ConfirmDialog
        open={!!removing}
        title="Remove this item?"
        message="Employees will no longer see it. The record of who added it stays in the activity timeline."
        confirmLabel="Remove"
        loading={remove.isPending}
        onClose={() => setRemoving(null)}
        onConfirm={() => removing && remove.mutate(removing)}
      />
    </div>
  );
}

function AddRawDataDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState("requirement");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const save = useMutation({
    mutationFn: async () => {
      const uploaded = file ? await uploadProductionFile(file, projectId) : null;
      return api(`/production/projects/${projectId}/raw-data`, {
        method: "POST",
        body: JSON.stringify({ kind, title: title || file?.name || "", description, content, url, fileId: uploaded?.id }),
      });
    },
    onSuccess: () => {
      toast.success("Added to client raw data");
      queryClient.invalidateQueries({ queryKey: ["production", "raw", projectId] });
      queryClient.invalidateQueries({ queryKey: ["production", "activity", projectId] });
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const linkKinds = ["website", "social", "drive"];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader><DialogTitle>Add client raw data</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="grid sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="r-kind">Type</Label>
              <select id="r-kind" className={`${selectCls} w-full`} value={kind} onChange={(e) => setKind(e.target.value)}>
                {RAW_DATA_KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-title">Title</Label>
              <Input id="r-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={file?.name ?? "e.g. Brand colour guide"} />
            </div>
          </div>
          {linkKinds.includes(kind) && (
            <div className="space-y-1.5">
              <Label htmlFor="r-url">Link</Label>
              <Input id="r-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
            </div>
          )}
          {["requirement", "brief", "text", "instructions", "pronunciation"].includes(kind) && (
            <div className="space-y-1.5">
              <Label htmlFor="r-content">Text</Label>
              <textarea id="r-content" className={textareaCls} rows={5} value={content} onChange={(e) => setContent(e.target.value)} />
            </div>
          )}
          <div className="space-y-1.5">
            <Label>File (optional)</Label>
            <div className="flex items-center gap-2">
              <input ref={fileRef} type="file" accept={PRODUCTION_EXTENSIONS.join(",")} className="hidden" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="Choose file" />
              <Button type="button" size="sm" variant="outline" onClick={() => fileRef.current?.click()}><Paperclip className="size-3.5" />{file ? "Change file" : "Choose file"}</Button>
              {file && <span className="text-sm truncate">{file.name}</span>}
            </div>
            {!linkKinds.includes(kind) && (
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Or a link (Drive, website, social media)" aria-label="Link" />
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="r-desc">Description / remarks</Label>
            <textarea id="r-desc" className={textareaCls} rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={save.isPending || (!title && !file)} onClick={() => save.mutate()}>{save.isPending && <Loader2 className="size-4 animate-spin" />}Add</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProjectActivity({ projectId }: { projectId: string }) {
  const [page, setPage] = useState(1);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["production", "activity", projectId, page],
    queryFn: () => api<{ rows: Activity[]; total: number; pageSize: number }>(`/production/projects/${projectId}/activity?page=${page}&pageSize=50`),
  });
  if (isError) return <div className="card p-6 text-sm text-muted-foreground">{(error as Error).message}</div>;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <div className="card p-5 space-y-4">
      {isLoading ? <Loader2 className="size-4 animate-spin" /> : <ActivityTimeline rows={data?.rows ?? []} />}
      {pages > 1 && (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Newer</Button>
          <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Older</Button>
        </div>
      )}
    </div>
  );
}
