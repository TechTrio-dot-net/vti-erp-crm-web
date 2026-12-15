"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { PROJECT_BOARD_STAGE_LABELS } from "@/lib/projectBoard";
import { AlertTriangle, FolderOpen } from "lucide-react";
import { formatDateTime, formatDay } from "./TaskBoardTabs";

type DeliverableDetails = {
  deliverable: {
    id: string; itemNo: number; label: string; stage: string; stageUpdatedAt: string | null; startedAt: string | null; completedAt: string | null;
    dueDate: string | null; needsReview: boolean; reviewNote: string | null; clientApproval: "APPROVED" | "CHANGES_REQUESTED" | "AWAITING" | "NOT_SENT";
    revisions: number; delivered: boolean;
  };
  project: { id: string; projectName: string; clientName: string; projectStatus: string; itemCount: number; itemLabel: string };
  scope: "all" | "bdm" | "own";
  canMove: boolean;
  allowedStages: string[];
  tasks: Array<{
    id: string; title: string; step: string; stepLabel: string; status: string; deadline: string | null; completedAt: string | null;
    assigneeName: string | null; roleMismatch: boolean;
  }>;
  reasons: Array<{ id: string; taskId: string; reason: string; status: string; createdAt: string; byName: string | null }>;
  comments: Array<{ id: string; taskId: string; content: string; createdAt: string; byName: string | null }>;
  history: Array<{ id: string; fromStage: string | null; toStage: string; note: string | null; createdAt: string; movedByName: string | null }>;
  activity: Array<{ id: string; action: string; metadata: Record<string, unknown> | null; createdAt: string; actorName: string | null }>;
};

const TASK_STATUS: Record<string, string> = {
  BACKLOG: "Waiting", TO_DO: "Pending", IN_PROGRESS: "In production", REVIEW: "In review", REVISION: "Changes requested", COMPLETED: "Completed",
};
const APPROVAL: Record<string, { text: string; badge: string }> = {
  APPROVED: { text: "Approved", badge: "badge-green" },
  CHANGES_REQUESTED: { text: "Changes requested", badge: "badge-orange" },
  AWAITING: { text: "Awaiting client", badge: "badge-sky" },
  NOT_SENT: { text: "Not sent yet", badge: "badge-gray" },
};

/** One deliverable (video 3 of 20): its own column, dates, people, reasons, comments and history */
export function DeliverableDialog({ deliverableId, onClose, onMove, moving, onOpenProject }: {
  deliverableId: string | null;
  onClose: () => void;
  onMove: (stage: string, fromStage: string) => void;
  moving: boolean;
  onOpenProject: (projectId: string) => void;
}) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["project-board", "deliverable", deliverableId],
    queryFn: () => api<DeliverableDetails>(`/project-board/deliverables/${deliverableId}`),
    enabled: !!deliverableId,
  });
  const d = data?.deliverable;
  const titleOf = (taskId: string) => data?.tasks.find((t) => t.id === taskId)?.stepLabel ?? "Task";

  return (
    <Dialog open={!!deliverableId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[min(44rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {data ? `${data.project.projectName} · ${d!.label}` : isLoading ? "Loading…" : "Deliverable"}
            {d && <span className="badge badge-gray">{PROJECT_BOARD_STAGE_LABELS[d.stage] ?? d.stage}</span>}
          </DialogTitle>
          {data && (
            <p className="text-sm text-muted-foreground">
              {data.project.clientName}
              {d!.dueDate && ` · due ${formatDay(d!.dueDate, true)}`}
              {data.project.itemCount > 1 && ` · item ${d!.itemNo} of ${data.project.itemCount}`}
            </p>
          )}
        </DialogHeader>

        {isError && <p className="text-sm text-destructive">Could not load this deliverable.</p>}
        {isLoading && <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>}

        {data && d && (
          <>
            {d.needsReview && (
              <p className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
                <span>{d.reviewNote ?? "Placed from older records. Confirm its column."} Moving it confirms the column.</span>
              </p>
            )}
            {data.canMove && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                <label htmlFor="deliverable-move" className="text-sm font-medium">Move {d.label} to</label>
                <select
                  id="deliverable-move"
                  value={d.stage}
                  disabled={moving}
                  onChange={(e) => onMove(e.target.value, d.stage)}
                  className="h-9 min-w-[180px] rounded-lg border border-input bg-background px-3 text-sm"
                >
                  {data.allowedStages.map((s) => <option key={s} value={s}>{PROJECT_BOARD_STAGE_LABELS[s]}</option>)}
                </select>
                <span className="text-xs text-muted-foreground">Only this {data.project.itemLabel.toLowerCase()} moves</span>
              </div>
            )}

            <Tabs defaultValue="overview">
              <TabsList>
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="tasks">Tasks &amp; notes</TabsTrigger>
                <TabsTrigger value="history">History</TabsTrigger>
              </TabsList>

              <TabsContent value="overview" className="pt-3">
                <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                  <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Stage</dt><dd className="font-medium">{PROJECT_BOARD_STAGE_LABELS[d.stage]}</dd></div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Client approval</dt>
                    <dd><span className={`badge ${APPROVAL[d.clientApproval].badge}`}>{APPROVAL[d.clientApproval].text}</span></dd>
                  </div>
                  <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Started</dt><dd>{d.startedAt ? formatDateTime(d.startedAt) : "Not yet"}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Delivered</dt><dd>{d.completedAt ? formatDateTime(d.completedAt) : d.delivered ? "Yes" : "Not yet"}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Due</dt><dd>{d.dueDate ? formatDay(d.dueDate, true) : "No date"}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Revisions</dt><dd className="tabular-nums">{d.revisions}</dd></div>
                </dl>
              </TabsContent>

              <TabsContent value="tasks" className="space-y-4 pt-3">
                <section className="space-y-2">
                  <h3 className="section-label">{data.scope === "own" ? "Your tasks on it" : "Tasks"} ({data.tasks.length})</h3>
                  {data.tasks.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No tasks on this {data.project.itemLabel.toLowerCase()} yet.</p>
                  ) : (
                    <ul className="divide-y divide-border rounded-lg border border-border text-sm">
                      {data.tasks.map((t) => (
                        <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                          <span className="min-w-0">
                            <Link href={`/tasks?task=${t.id}`} className="font-medium hover:underline">{t.stepLabel}</Link>
                            <span className="text-muted-foreground"> · {t.assigneeName ?? "Unassigned"}</span>
                            {t.roleMismatch && <span className="badge badge-orange ml-2">Wrong role for this step</span>}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {TASK_STATUS[t.status] ?? t.status}{t.deadline && ` · due ${formatDay(t.deadline)}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className="space-y-2">
                  <h3 className="section-label">Pending reasons</h3>
                  {data.reasons.length === 0 ? (
                    <p className="text-sm text-muted-foreground">None given.</p>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {data.reasons.map((r) => (
                        <li key={r.id}>
                          <span className="font-medium">{titleOf(r.taskId)}:</span> {r.reason}
                          <span className="text-xs text-muted-foreground"> · {r.byName ?? "Someone"}, {formatDateTime(r.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className="space-y-2">
                  <h3 className="section-label">Comments</h3>
                  {data.comments.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No comments.</p>
                  ) : (
                    <ul className="space-y-1.5 text-sm">
                      {data.comments.map((c) => (
                        <li key={c.id}>
                          <span className="font-medium">{c.byName ?? "Someone"}</span> on {titleOf(c.taskId)}: {c.content}
                          <span className="text-xs text-muted-foreground"> · {formatDateTime(c.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </TabsContent>

              <TabsContent value="history" className="space-y-4 pt-3">
                <section className="space-y-2">
                  <h3 className="section-label">Stage history</h3>
                  {data.history.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Not moved yet.</p>
                  ) : (
                    <ol className="space-y-2 text-sm">
                      {data.history.map((h) => (
                        <li key={h.id} className="rounded-lg border border-border px-3 py-2">
                          <p>
                            {h.fromStage ? <><b>{PROJECT_BOARD_STAGE_LABELS[h.fromStage] ?? h.fromStage}</b> → </> : "Placed in "}
                            <b>{PROJECT_BOARD_STAGE_LABELS[h.toStage] ?? h.toStage}</b>
                          </p>
                          <p className="text-xs text-muted-foreground">{h.movedByName ?? "System"} · {formatDateTime(h.createdAt)}</p>
                          {h.note && <p className="mt-1 text-xs">{h.note}</p>}
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
                {data.activity.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="section-label">Activity</h3>
                    <ul className="space-y-1.5 text-sm">
                      {data.activity.map((a) => (
                        <li key={a.id}>
                          <span className="font-medium">{a.actorName ?? "Someone"}</span> {a.action.replace(/[._]/g, " ")}
                          <span className="text-xs text-muted-foreground"> · {formatDateTime(a.createdAt)}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </TabsContent>
            </Tabs>

            {data.scope !== "own" && (
              <button
                type="button"
                onClick={() => onOpenProject(data.project.id)}
                className="inline-flex w-fit items-center gap-1.5 text-sm font-medium underline decoration-primary decoration-2 underline-offset-4 hover:text-muted-foreground"
              >
                <FolderOpen className="size-4" />Project overview ({data.project.itemCount} {data.project.itemLabel.toLowerCase()}{data.project.itemCount === 1 ? "" : "s"})
              </button>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
