"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { PROJECT_BOARD_STAGES, PROJECT_BOARD_STAGE_LABELS, roleSlugLabel } from "@/lib/projectBoard";
import { ExternalLink, Lock } from "lucide-react";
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

type ProjectDetails = {
  project: {
    id: string; projectName: string; clientName: string; projectStatus: string; boardStage: string; boardStageUpdatedAt: string | null;
    startDate: string | null; endDate: string | null; itemCount: number; itemLabel: string; description: string | null;
  };
  canMove: boolean;
  progress: ProjectProgress;
  assignees: Array<{ id: string; name: string; role: string; roleLabel: string; work: string[] }>;
  productionTasks: Array<{ id: string; title: string; status: string; stepLabel: string; itemNo: number | null; assigneeName: string | null; deadline: string | null }>;
  employeeTasks: Array<{ id: string; title: string; status: string; assigneeId: string | null; assigneeName: string | null; deadline: string | null }>;
  transitions: Array<{ id: string; fromStage: string | null; toStage: string; movedByName: string | null; createdAt: string; note: string | null; progress: { itemsDone?: number; itemsTotal?: number } }>;
  activity: Array<{ id: string; action: string; actorName: string | null; createdAt: string; metadata: Record<string, unknown> | null }>;
};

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
    case "task.created": return `added the task "${m.description ?? ""}"`;
    case "task.completed": return "completed a task";
    case "task.reopened": return "reopened a task";
    case "task.reason_submitted": return m.kind === "blocker" ? "reported a blocker on a task" : "explained a missed deadline";
    default: return a.action.replace(/[._]/g, " ");
  }
}

export function ProjectBoardDialog({ projectId, onClose, onMove, moving }: {
  projectId: string | null;
  onClose: () => void;
  onMove: (stage: string) => void;
  moving: boolean;
}) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["project-board", "project", projectId],
    queryFn: () => api<ProjectDetails>(`/project-board/${projectId}`),
    enabled: !!projectId,
  });
  const p = data?.project;
  const progress = data?.progress;
  const unit = (progress?.itemLabel ?? "Video").toLowerCase();

  return (
    <Dialog open={!!projectId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[min(44rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {p?.projectName ?? (isLoading ? "Loading…" : "Project")}
            {p && <span className="badge badge-gray">{PROJECT_BOARD_STAGE_LABELS[p.boardStage] ?? p.boardStage}</span>}
          </DialogTitle>
          {p && (
            <p className="text-sm text-muted-foreground">
              {p.clientName}
              {progress && progress.itemsTotal > 1 && ` · Bulk order · ${progress.itemsTotal} ${unit}s`}
              {p.endDate && ` · due ${formatDay(p.endDate, true)}`}
              {p.projectStatus === "COMPLETED" && " · production finished"}
            </p>
          )}
        </DialogHeader>

        {isError && <p className="text-sm text-destructive">Could not load this project. Try again.</p>}
        {isLoading && (
          <div className="space-y-3">
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-8 w-full" />)}
          </div>
        )}

        {data && p && progress && (
          <>
            {data.canMove && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <label htmlFor="board-move" className="text-sm font-medium">Move to</label>
                <select
                  id="board-move"
                  value={p.boardStage}
                  disabled={moving}
                  onChange={(e) => onMove(e.target.value)}
                  className="h-9 min-w-[180px] rounded-lg border border-input bg-background px-3 text-sm"
                >
                  {PROJECT_BOARD_STAGES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                </select>
                <span className="text-xs text-muted-foreground">or drag the card on the board</span>
              </div>
            )}

            <Tabs defaultValue="progress">
              <TabsList>
                <TabsTrigger value="progress">Progress</TabsTrigger>
                <TabsTrigger value="team">Team &amp; tasks</TabsTrigger>
                <TabsTrigger value="history">History</TabsTrigger>
              </TabsList>

              <TabsContent value="progress" className="space-y-4 pt-3">
                {progress.steps.length === 0 ? (
                  <p className="text-sm text-muted-foreground">This project has no production steps yet.</p>
                ) : (
                  <div className="space-y-3">
                    {progress.steps.map((s, i) => (
                      <ProgressRow key={s.key} label={s.label} done={s.done} total={s.total} bar={STEP_BAR[i % STEP_BAR.length]} />
                    ))}
                    <ProgressRow label="Client approval" done={progress.clientApproved} total={progress.itemsTotal} bar="bg-amber-500" />
                    <ProgressRow label="Final delivery" done={progress.itemsDone} total={progress.itemsTotal} bar="bg-emerald-600" />
                    {progress.changesRequested > 0 && (
                      <p className="text-sm text-muted-foreground">Changes requested on {progress.changesRequested} {unit}{progress.changesRequested === 1 ? "" : "s"}.</p>
                    )}
                  </div>
                )}
                <p className="flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
                  <Lock className="size-3.5" />
                  The project stage stays where it is until someone moves the card. Finishing work updates this progress only.
                </p>
              </TabsContent>

              <TabsContent value="team" className="space-y-4 pt-3">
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
                    <h3 className="section-label">Employee tasks linked to this project</h3>
                    <ul className="space-y-1 text-sm">
                      {data.employeeTasks.map((t) => (
                        <li key={t.id} className="flex items-center justify-between gap-3">
                          <Link
                            href={t.assigneeId ? `/tasks/team?user=${t.assigneeId}&task=${t.id}` : `/tasks?task=${t.id}`}
                            className={`truncate hover:underline ${t.status === "COMPLETED" ? "line-through text-muted-foreground" : ""}`}
                          >
                            {t.title}
                          </Link>
                          <span className="shrink-0 text-xs text-muted-foreground">{t.assigneeName ?? ""}</span>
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
                    <ol className="space-y-2 text-sm">
                      {data.transitions.map((t) => (
                        <li key={t.id} className="rounded-lg border border-border px-3 py-2">
                          <p>
                            {t.fromStage ? <><b>{PROJECT_BOARD_STAGE_LABELS[t.fromStage] ?? t.fromStage}</b> → </> : "Placed in "}
                            <b>{PROJECT_BOARD_STAGE_LABELS[t.toStage] ?? t.toStage}</b>
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {t.movedByName ?? "System"} · {formatDateTime(t.createdAt)}
                            {typeof t.progress?.itemsTotal === "number" && t.progress.itemsTotal > 0 && ` · ${t.progress.itemsDone}/${t.progress.itemsTotal} ${unit}s delivered then`}
                          </p>
                          {t.note && <p className="mt-1 text-xs">{t.note}</p>}
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
                <section className="space-y-2">
                  <h3 className="section-label">Recent activity</h3>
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
      </DialogContent>
    </Dialog>
  );
}
