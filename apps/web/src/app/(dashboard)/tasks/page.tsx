"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { api, authedFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { FolderKanban, GripVertical, Search } from "lucide-react";
import { PROJECT_BOARD_STAGES, PROJECT_BOARD_STAGE_LABELS } from "@/lib/projectBoard";
import { TaskBoardTabs } from "@/components/tasks/TaskBoardTabs";
import { ProjectBoardDialog, type ProjectProgress } from "@/components/tasks/ProjectBoardDialog";
import { TaskDetailDialog, type DirectoryUser, type TaskDetail } from "@/components/tasks/TaskDetailDialog";

type BoardProject = {
  id: string;
  projectName: string;
  clientName: string;
  boardStage: string;
  projectStatus: string;
  itemCount: number;
  itemLabel: string;
  progress: ProjectProgress;
};
type Board = { canMove: boolean; hiddenCompleted: number; projects: BoardProject[] };
type Pending = { project: BoardProject; stage: string; itemsTotal: number; itemsDone: number; openTasks: number };

/**
 * The main Project Task Board: one card per project (never one per task or video), in the column of its stage.
 * Cards move only when coordination, an admin or a super admin drags them (or picks a column in the details);
 * production progress is shown but never moves a card. Employees' own tasks live on their task boards.
 */
export default function ProjectTaskBoardPage() {
  const queryClient = useQueryClient();
  const searchParams = useSearchParams()!;
  const [search, setSearch] = useState("");
  const [showAllCompleted, setShowAllCompleted] = useState(false);
  const [openProject, setOpenProject] = useState<string | null>(() => searchParams.get("project"));
  // Deep links like /tasks?task=<id> (project, team and search pages) still open that task
  const [taskId, setTaskId] = useState<string | null>(() => searchParams.get("task"));
  // Following a notification link while the board is open (?project= or ?task= changes) opens that item
  const [linked, setLinked] = useState(() => `${searchParams.get("project")}|${searchParams.get("task")}`);
  const linkNow = `${searchParams.get("project")}|${searchParams.get("task")}`;
  if (linkNow !== linked) {
    setLinked(linkNow);
    if (searchParams.get("project")) setOpenProject(searchParams.get("project"));
    if (searchParams.get("task")) setTaskId(searchParams.get("task"));
  }
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Pending | null>(null);
  // Narrow screens show one stage at a time (picked here) instead of scrolling sideways
  const [mobileStage, setMobileStage] = useState<string>("TO_DO");

  const query = new URLSearchParams({ ...(showAllCompleted && { completed: "all" }), ...(search.trim() && { search: search.trim() }) }).toString();
  const key = ["project-board", "list", query];
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: key,
    queryFn: () => api<Board>(`/project-board${query ? `?${query}` : ""}`),
  });

  const { data: taskDetail, isLoading: taskLoading, dataUpdatedAt: taskFetchedAt } = useQuery({
    queryKey: ["task", taskId],
    queryFn: () => api<TaskDetail>(`/tasks/${taskId}`),
    enabled: !!taskId,
  });
  const { data: users } = useQuery({
    queryKey: ["users", "directory"],
    queryFn: () => api<DirectoryUser[]>("/users/directory"),
    enabled: !!taskId,
  });

  const move = useMutation({
    mutationFn: async ({ id, stage, confirmIncomplete }: { id: string; stage: string; confirmIncomplete?: boolean }) => {
      // Read the body ourselves: a refused move to Completed says what is still open
      const res = await authedFetch(`/project-board/${id}/stage`, { method: "PATCH", body: JSON.stringify({ stage, confirmIncomplete }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(body.message || "Could not move the project"), { body, status: res.status });
      return body;
    },
    onMutate: async ({ id, stage }) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Board>(key);
      queryClient.setQueryData<Board>(key, (old) => old && { ...old, projects: old.projects.map((p) => (p.id === id ? { ...p, boardStage: stage } : p)) });
      return { previous };
    },
    onError: (err: Error & { body?: Record<string, number>; status?: number }, vars, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
      const project = context?.previous?.projects.find((p) => p.id === vars.id);
      if (err.status === 409 && err.body?.code && project) {
        setConfirm({ project, stage: vars.stage, itemsTotal: err.body.itemsTotal, itemsDone: err.body.itemsDone, openTasks: err.body.openTasks });
        return;
      }
      toast.error(err.message);
    },
    onSuccess: (_d, { stage }) => toast.success(`Moved to ${PROJECT_BOARD_STAGE_LABELS[stage]}`),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["project-board"] }),
  });

  /** Moving to Completed with work still open asks first, showing what is outstanding */
  const requestMove = (project: BoardProject, stage: string) => {
    if (project.boardStage === stage) return;
    const { itemsTotal, itemsDone, openTasks } = project.progress;
    if (stage === "COMPLETED" && (itemsDone < itemsTotal || openTasks > 0)) {
      setConfirm({ project, stage, itemsTotal, itemsDone, openTasks });
      return;
    }
    move.mutate({ id: project.id, stage });
  };

  const canMove = !!data?.canMove;
  const byStage = (stage: string) => (data?.projects ?? []).filter((p) => p.boardStage === stage);
  const opened = data?.projects.find((p) => p.id === openProject);

  /** Columns (and, on narrow screens, the stage chips) accept a dragged card */
  const dropProps = (stageKey: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!canMove || !dragging) return;
      e.preventDefault();
      if (dropTarget !== stageKey) setDropTarget(stageKey);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget((t) => (t === stageKey ? null : t));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDropTarget(null);
      const id = e.dataTransfer.getData("projectId");
      const project = data?.projects.find((p) => p.id === id);
      if (project) requestMove(project, stageKey);
    },
  });

  const renderColumn = (stage: (typeof PROJECT_BOARD_STAGES)[number], single: boolean) => {
    const cards = byStage(stage.key);
    return (
      <section
        key={stage.key}
        role="listitem"
        aria-label={`${stage.label}, ${cards.length} projects`}
        className={`board-col min-w-0 ${dropTarget === stage.key ? "is-drop-target" : ""}`}
        {...dropProps(stage.key)}
      >
        <div className={`h-1 rounded-t-[var(--radius)] ${stage.bar}`} />
        <div className="flex items-center justify-between gap-1 px-2.5 py-2.5 @[80rem]:px-3">
          <h2 className="min-w-0 text-[13px] font-semibold leading-tight">{stage.label}</h2>
          <span className="text-xs font-semibold tabular-nums text-muted-foreground">{isLoading ? "–" : cards.length}</span>
        </div>
        <div className={`flex-1 gap-2 px-2 pb-2.5 @[80rem]:px-2.5 ${single ? "grid content-start items-start @[36rem]:grid-cols-2" : "space-y-2"}`}>
          {isLoading && [0, 1].map((i) => <Skeleton key={i} className="h-14 w-full rounded-lg" />)}
          {!isLoading && cards.length === 0 && (
            <p className="rounded-lg border-2 border-dashed border-border/60 px-2 py-5 text-center text-xs text-muted-foreground @[36rem]:col-span-2">
              {canMove ? "Drop a project here" : "No projects"}
            </p>
          )}
          {cards.map((p) => {
            const { itemsTotal, itemsDone } = p.progress;
            const pct = itemsTotal ? Math.round((itemsDone / itemsTotal) * 100) : 0;
            return (
              <button
                key={p.id}
                type="button"
                draggable={canMove}
                onDragStart={(e) => {
                  e.dataTransfer.setData("projectId", p.id);
                  e.dataTransfer.effectAllowed = "move";
                  setDragging(p.id);
                }}
                onDragEnd={() => { setDragging(null); setDropTarget(null); }}
                onClick={() => setOpenProject(p.id)}
                className={`kanban-card group block w-full min-w-0 !px-2.5 !py-2 text-left ${canMove ? "" : "cursor-pointer"} ${dragging === p.id ? "opacity-50" : ""}`}
                title={itemsTotal ? `${p.projectName} · ${itemsDone}/${itemsTotal} ${p.itemLabel.toLowerCase()}s delivered` : p.projectName}
              >
                <span className="flex min-w-0 items-start gap-1">
                  {canMove && <GripVertical className="mt-0.5 size-3 shrink-0 text-muted-foreground/50 group-hover:text-muted-foreground" aria-hidden />}
                  <span className="min-w-0 text-[13px] font-semibold leading-snug [overflow-wrap:anywhere]">{p.projectName}</span>
                </span>
                {/* To-Do shows the project name only; later stages add a quiet delivery bar */}
                {stage.key !== "TO_DO" && itemsTotal > 0 && (
                  <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                    <span className={`block h-full rounded-full ${stage.bar}`} style={{ width: `${pct}%` }} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <div className="page space-y-4">
      <div className="page-header flex-wrap gap-3">
        <div>
          <h1 className="page-title">Project Task Board</h1>
          <p className="page-subtitle">
            One card per project. {canMove ? "Drag a card to change its stage; production progress never moves it." : "Stages are moved by coordination and admins."}
          </p>
        </div>
        <TaskBoardTabs />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 max-w-full">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search projects" className="w-64 max-w-full pl-9" aria-label="Search projects" />
        </div>
        {(data?.hiddenCompleted ?? 0) > 0 && !showAllCompleted && (
          <Button variant="outline" size="sm" onClick={() => setShowAllCompleted(true)}>
            Show {data!.hiddenCompleted} older completed
          </Button>
        )}
        {showAllCompleted && (
          <Button variant="outline" size="sm" onClick={() => setShowAllCompleted(false)}>Recent completed only</Button>
        )}
      </div>

      {isError ? (
        <div className="card flex flex-col items-center gap-3 p-10 text-center">
          <FolderKanban className="size-8 text-muted-foreground" />
          <p className="font-semibold">Could not load the board</p>
          <Button variant="outline" onClick={() => refetch()}>Try again</Button>
        </div>
      ) : (
        // The board sizes itself to the space it gets (container query), so the sidebar being open or collapsed
        // never pushes it sideways: seven equal columns when they fit, otherwise a stage picker and one stage.
        <div className="@container">
          <div className="space-y-3 @[60rem]:hidden">
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Project stages">
              {PROJECT_BOARD_STAGES.map((stage) => {
                const active = mobileStage === stage.key;
                return (
                  <button
                    key={stage.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setMobileStage(stage.key)}
                    {...dropProps(stage.key)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                      active ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground"
                    } ${dropTarget === stage.key ? "ring-2 ring-primary" : ""}`}
                  >
                    <span className={`size-2 rounded-full ${stage.bar}`} aria-hidden />
                    {stage.label}
                    <span className="tabular-nums opacity-80">{isLoading ? "–" : byStage(stage.key).length}</span>
                  </button>
                );
              })}
            </div>
            {PROJECT_BOARD_STAGES.filter((s) => s.key === mobileStage).map((stage) => renderColumn(stage, true))}
          </div>
          <div className="hidden grid-cols-7 gap-2 @[60rem]:grid @[80rem]:gap-3" role="list" aria-label="Project stages">
            {PROJECT_BOARD_STAGES.map((stage) => renderColumn(stage, false))}
          </div>
        </div>
      )}

      <ProjectBoardDialog
        projectId={openProject}
        onClose={() => setOpenProject(null)}
        moving={move.isPending}
        onMove={(stage) => {
          if (opened) requestMove(opened, stage);
          else if (openProject) move.mutate({ id: openProject, stage });
        }}
      />

      <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Move to {confirm ? PROJECT_BOARD_STAGE_LABELS[confirm.stage] : ""}?</DialogTitle>
          </DialogHeader>
          {confirm && (
            <div className="space-y-2 text-sm">
              <p>
                {confirm.itemsTotal > 0 ? (
                  <>
                    This project has {confirm.itemsTotal} {confirm.project.itemLabel.toLowerCase()}{confirm.itemsTotal === 1 ? "" : "s"}, of which {confirm.itemsDone} {confirm.itemsDone === 1 ? "is" : "are"} completed and {confirm.itemsTotal - confirm.itemsDone} {confirm.itemsTotal - confirm.itemsDone === 1 ? "is" : "are"} pending.
                  </>
                ) : (
                  <>This project still has {confirm.openTasks} open production task{confirm.openTasks === 1 ? "" : "s"}.</>
                )}{" "}
                Are you sure you want to move <b>{confirm.project.projectName}</b> to Completed?
              </p>
              <p className="text-muted-foreground">Its production tasks stay as they are.</p>
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setConfirm(null)}>Cancel</Button>
            <Button
              onClick={() => {
                if (confirm) move.mutate({ id: confirm.project.id, stage: confirm.stage, confirmIncomplete: true });
                setConfirm(null);
              }}
            >
              Move to Completed
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TaskDetailDialog
        key={taskDetail?.id ?? "none"}
        open={!!taskId}
        loading={taskLoading}
        task={taskDetail}
        fetchedAt={taskFetchedAt}
        users={users ?? []}
        onClose={() => setTaskId(null)}
      />
    </div>
  );
}
