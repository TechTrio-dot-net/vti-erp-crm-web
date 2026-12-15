"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, authedFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { PROJECT_BOARD_STAGES, PROJECT_BOARD_STAGE_LABELS, roleSlugLabel } from "@/lib/projectBoard";
import { AlertTriangle, CheckCircle2, ExternalLink, Lock } from "lucide-react";
import { formatDateTime, formatDay } from "./TaskBoardTabs";

export type StepProgress = { key: string; label: string; done: number; total: number; inReview: number; revision: number };
export type ProjectProgress = {
  itemsTotal: number;
  itemsDone: number;
  itemLabel: string;
  openTasks: number;
  clientApproved: number;
  changesRequested: number;
  steps: StepProgress[];
};
type StageCounts = Record<string, number> & { total: number; percent: number };

type ProjectDetails = {
  project: {
    id: string; projectName: string; clientName: string; projectStatus: string; boardStage: string; boardStageUpdatedAt: string | null;
    startDate: string | null; endDate: string | null; itemCount: number; itemLabel: string; description: string | null;
  };
  scope: "all" | "bdm" | "own";
  canMove: boolean;
  canComplete: boolean;
  canReopen: boolean;
  readyToComplete: boolean;
  allowedStages: string[];
  stages: StageCounts;
  progress: ProjectProgress | null;
  deliverables: Array<{ id: string; itemNo: number; label: string; stage: string; needsReview: boolean; dueDate: string | null }>;
  assignees: Array<{ id: string; name: string; role: string; roleLabel: string; work: string[] }>;
  productionTasks: Array<{ id: string; title: string; status: string; stepLabel: string; itemNo: number | null; assigneeName: string | null; deadline: string | null; roleMismatch: boolean }>;
  employeeTasks: Array<{ id: string; title: string; status: string; assigneeId: string | null; assigneeName: string | null; deadline: string | null }>;
  transitions: Array<{ id: string; label: string | null; fromStage: string | null; toStage: string; movedByName: string | null; createdAt: string; note: string | null; progress: { itemsDone?: number; itemsTotal?: number } }>;
  activity: Array<{ id: string; action: string; actorName: string | null; createdAt: string; metadata: Record<string, unknown> | null }>;
};

type Incomplete = { itemsTotal: number; itemsDone: number; pendingItems: number; openTasks: number };

const STEP_BAR = ["bg-emerald-500", "bg-blue-500", "bg-violet-500", "bg-amber-500", "bg-cyan-500", "bg-rose-500"];
const TASK_STATUS: Record<string, string> = {
  BACKLOG: "Waiting", TO_DO: "Pending", IN_PROGRESS: "In production", REVIEW: "In review", REVISION: "Changes requested", COMPLETED: "Completed",
};

function ProgressRow({ label, done, total, bar }: { label: string; done: number; total: number; bar: string }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-sm">
        <span className="text-foreground">{label}</span>
        <span className="tabular-nums text-muted-foreground">{done}/{total}</span>
      </div>
      <div className="h-2 rounded-full bg-muted overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className={`h-full rounded-full ${bar}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** What an activity entry says, in words */
function describe(a: ProjectDetails["activity"][number]): string {
  const m = a.metadata ?? {};
  switch (a.action) {
    case "project.board_stage_moved": return `moved the project from ${m.fromLabel ?? m.from} to ${m.toLabel ?? m.to}`;
    case "deliverable.board_stage_moved": return `moved ${m.label ?? "an item"} from ${m.fromLabel ?? m.from} to ${m.toLabel ?? m.to}`;
    case "task.board_stage_moved": return `moved "${m.description ?? "a task"}" to ${m.toLabel ?? m.to}`;
    case "project_completed": return "completed the project";
    case "project_reopened": return "reopened the project";
    case "task.created": return `added the task "${m.description ?? ""}"`;
    case "task.completed": return "completed a task";
    case "task.reopened": return "reopened a task";
    case "task.reason_submitted": return m.kind === "blocker" ? "reported a blocker on a task" : "explained a missed deadline";
    default: return a.action.replace(/[._]/g, " ");
  }
}

/**
 * Project details from the board. For a bulk order it shows how many items are in each column and overall
 * completion. Coordination and admins complete (or reopen) the project here: it never completes by itself.
 */
export function ProjectBoardDialog({ projectId, onClose, onOpenDeliverable }: {
  projectId: string | null;
  onClose: () => void;
  onOpenDeliverable: (deliverableId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<Incomplete | null>(null);
  const { data, isLoading, isError } = useQuery({
    queryKey: ["project-board", "project", projectId],
    queryFn: () => api<ProjectDetails>(`/project-board/${projectId}`),
    enabled: !!projectId,
  });
  const p = data?.project;
  const unit = (p?.itemLabel ?? "Video").toLowerCase();

  const complete = useMutation({
    mutationFn: async (confirmIncomplete: boolean) => {
      const res = await authedFetch(`/project-board/${projectId}/complete`, { method: "POST", body: JSON.stringify({ confirmIncomplete }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(body.message || "Could not complete the project"), { body, status: res.status });
      return body;
    },
    onError: (err: Error & { body?: Incomplete & { code?: string }; status?: number }) => {
      if (err.status === 409 && err.body?.code) setConfirm(err.body);
      else toast.error(err.message);
    },
    onSuccess: () => {
      setConfirm(null);
      toast.success("Project completed");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["project-board"] }),
  });
  const reopen = useMutation({
    mutationFn: () => api(`/project-board/${projectId}/reopen`, { method: "POST" }),
    onSuccess: () => toast.success("Project reopened"),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["project-board"] }),
  });

  return (
    <Dialog open={!!projectId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[min(44rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {p?.projectName ?? (isLoading ? "Loading…" : "Project")}
            {p && <span className={`badge ${p.projectStatus === "COMPLETED" ? "badge-green" : "badge-gray"}`}>{p.projectStatus === "COMPLETED" ? "Completed" : p.projectStatus === "ON_HOLD" ? "On hold" : "Active"}</span>}
          </DialogTitle>
          {p && (
            <p className="text-sm text-muted-foreground">
              {p.clientName}
              {p.itemCount > 1 && ` · Bulk order · ${p.itemCount} ${unit}s`}
              {p.endDate && ` · due ${formatDay(p.endDate, true)}`}
            </p>
          )}
        </DialogHeader>

        {isError && <p className="text-sm text-destructive">Could not load this project. Try again.</p>}
        {isLoading && <div className="space-y-3">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>}

        {data && p && (
          <>
            {(data.canComplete || data.canReopen) && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                {data.readyToComplete ? (
                  <span className="flex items-center gap-1.5 text-sm"><CheckCircle2 className="size-4 text-emerald-600" />Every {unit} is completed. Ready to complete.</span>
                ) : (
                  <span className="text-sm text-muted-foreground">
                    {data.canReopen ? "This project is completed." : `${data.stages.COMPLETED} of ${data.stages.total} ${unit}s completed.`}
                  </span>
                )}
                <span className="flex-1" />
                {data.canComplete && (
                  <Button size="sm" disabled={complete.isPending} onClick={() => complete.mutate(false)}>Complete project</Button>
                )}
                {data.canReopen && (
                  <Button size="sm" variant="outline" disabled={reopen.isPending} onClick={() => reopen.mutate()}>Reopen</Button>
                )}
              </div>
            )}

            <Tabs defaultValue="progress">
              <TabsList>
                <TabsTrigger value="progress">Progress</TabsTrigger>
                <TabsTrigger value="team">{data.scope === "own" ? "Your tasks" : "Team & tasks"}</TabsTrigger>
                <TabsTrigger value="history">History</TabsTrigger>
              </TabsList>

              <TabsContent value="progress" className="space-y-4 pt-3">
                <section className="space-y-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <h3 className="section-label">{data.scope === "own" ? `Your ${unit}s` : `${unit.charAt(0).toUpperCase() + unit.slice(1)}s by stage`}</h3>
                    <span className="text-sm tabular-nums text-muted-foreground">
                      {data.stages.COMPLETED}/{data.stages.total} completed · {data.stages.percent}%
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={data.stages.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Overall completion">
                    <div className="h-full rounded-full bg-emerald-600" style={{ width: `${data.stages.percent}%` }} />
                  </div>
                  <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
                    {data.scope !== "own" && (
                      <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Ordered</dt><dd className="tabular-nums font-medium">{data.stages.total}</dd></div>
                    )}
                    {PROJECT_BOARD_STAGES.filter((s) => data.allowedStages.includes(s.key)).map((s) => (
                      <div key={s.key} className="flex justify-between gap-2">
                        <dt className="flex items-center gap-1.5 text-muted-foreground"><span className={`size-2 rounded-full ${s.bar}`} aria-hidden />{s.key === "TO_DO" ? "Remaining" : s.label}</dt>
                        <dd className="tabular-nums font-medium">{data.stages[s.key] ?? 0}</dd>
                      </div>
                    ))}
                  </dl>
                </section>

                {data.deliverables.some((d) => d.stage !== "TO_DO") && (
                  <section className="space-y-2">
                    <h3 className="section-label">In production and done</h3>
                    <ul className="flex flex-wrap gap-1.5">
                      {data.deliverables.filter((d) => d.stage !== "TO_DO").map((d) => (
                        <li key={d.id}>
                          <button
                            type="button"
                            onClick={() => onOpenDeliverable(d.id)}
                            className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-xs hover:bg-muted"
                          >
                            <span className={`size-2 rounded-full ${PROJECT_BOARD_STAGES.find((s) => s.key === d.stage)?.bar ?? "bg-muted"}`} aria-hidden />
                            {d.label} · {PROJECT_BOARD_STAGE_LABELS[d.stage]}
                            {d.needsReview && <AlertTriangle className="size-3 text-amber-600" aria-label="needs review" />}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {data.progress && data.progress.steps.length > 0 && (
                  <section className="space-y-3">
                    <h3 className="section-label">Production tasks</h3>
                    {data.progress.steps.map((s, i) => (
                      <ProgressRow key={s.key} label={s.label} done={s.done} total={s.total} bar={STEP_BAR[i % STEP_BAR.length]} />
                    ))}
                  </section>
                )}
                <p className="flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
                  <Lock className="size-3.5" />
                  Each {unit} stays in its column until someone moves it. Finishing tasks updates progress only, and the project is completed only when confirmed.
                </p>
              </TabsContent>

              <TabsContent value="team" className="space-y-4 pt-3">
                {data.scope !== "own" && (
                  <section className="space-y-2">
                    <h3 className="section-label">Assigned employees</h3>
                    {data.assignees.length === 0 ? (
                      <p className="text-sm text-muted-foreground">Nobody is assigned yet.</p>
                    ) : (
                      <ul className="grid gap-2 sm:grid-cols-2">
                        {data.assignees.map((a) => (
                          <li key={a.id} className="rounded-lg border border-border px-3 py-2 text-sm">
                            <p className="font-medium">{a.name}</p>
                            <p className="text-xs text-muted-foreground">{a.roleLabel === a.role ? roleSlugLabel(a.role) : a.roleLabel}{a.work.length ? ` · ${a.work.join(", ")}` : ""}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}
                <section className="space-y-2">
                  <h3 className="section-label">Production tasks ({data.productionTasks.length})</h3>
                  {data.productionTasks.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No production tasks.</p>
                  ) : (
                    <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
                      <table className="w-full text-sm">
                        <tbody>
                          {data.productionTasks.map((t) => (
                            <tr key={t.id} className="border-b border-border last:border-0">
                              <td className="px-3 py-1.5">
                                <Link href={`/tasks?task=${t.id}`} className="hover:underline">{t.title}</Link>
                                {t.roleMismatch && <span className="badge badge-orange ml-2">Wrong role for this step</span>}
                              </td>
                              <td className="px-3 py-1.5 text-muted-foreground">{t.assigneeName ?? "Unassigned"}</td>
                              <td className="px-3 py-1.5 text-right text-xs text-muted-foreground">{TASK_STATUS[t.status] ?? t.status}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
                {data.employeeTasks.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="section-label">Manual tasks linked to this project</h3>
                    <ul className="space-y-1 text-sm">
                      {data.employeeTasks.map((t) => (
                        <li key={t.id} className="flex items-center justify-between gap-3">
                          <Link href={`/tasks?task=${t.id}`} className="truncate hover:underline">{t.title}</Link>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t.status === "COMPLETED" ? "Completed · " : ""}{t.assigneeName ?? ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </TabsContent>

              <TabsContent value="history" className="space-y-4 pt-3">
                <section className="space-y-2">
                  <h3 className="section-label">Stage history</h3>
                  {data.transitions.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Not moved yet.</p>
                  ) : (
                    <ol className="max-h-72 space-y-2 overflow-y-auto text-sm">
                      {data.transitions.map((t) => (
                        <li key={t.id} className="rounded-lg border border-border px-3 py-2">
                          <p>
                            {t.label ? <span className="font-medium">{t.label}: </span> : <span className="font-medium">Project: </span>}
                            {t.fromStage ? <><b>{PROJECT_BOARD_STAGE_LABELS[t.fromStage] ?? t.fromStage}</b> → </> : "placed in "}
                            <b>{PROJECT_BOARD_STAGE_LABELS[t.toStage] ?? t.toStage}</b>
                          </p>
                          <p className="text-xs text-muted-foreground">{t.movedByName ?? "System"} · {formatDateTime(t.createdAt)}</p>
                          {t.note && <p className="mt-1 text-xs">{t.note}</p>}
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
                <section className="space-y-2">
                  <h3 className="section-label">{data.scope === "own" ? "Your recent activity" : "Recent activity"}</h3>
                  {data.activity.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No activity yet.</p>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {data.activity.map((a) => (
                        <li key={a.id}>
                          <span className="font-medium">{a.actorName ?? "Someone"}</span> {describe(a)}
                          <span className="text-xs text-muted-foreground"> · {formatDateTime(a.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </TabsContent>
            </Tabs>

            <Link
              href={`/projects/${p.id}`}
              className="inline-flex w-fit items-center gap-1.5 text-sm font-medium underline decoration-primary decoration-2 underline-offset-4 hover:text-muted-foreground"
            >
              <ExternalLink className="size-4" />Open the full project page
            </Link>
          </>
        )}

        <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Complete {p?.projectName}?</DialogTitle>
            </DialogHeader>
            {confirm && (
              <div className="space-y-2 text-sm">
                <p>
                  {confirm.itemsDone} of {confirm.itemsTotal} {unit}{confirm.itemsTotal === 1 ? "" : "s"} {confirm.itemsDone === 1 ? "is" : "are"} completed
                  {confirm.pendingItems > 0 && `, ${confirm.pendingItems} still in other columns`}
                  {confirm.openTasks > 0 && ` and ${confirm.openTasks} production task${confirm.openTasks === 1 ? " is" : "s are"} open`}.
                </p>
                <p className="text-muted-foreground">Completing it leaves every {unit} and task as it is.</p>
              </div>
            )}
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
              <Button disabled={complete.isPending} onClick={() => complete.mutate(true)}>Complete anyway</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}
