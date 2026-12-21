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
import { AlertTriangle, CalendarDays, FolderKanban, GripVertical, Plus, Search } from "lucide-react";
import { PROJECT_BOARD_STAGES, PROJECT_BOARD_STAGE_LABELS, hasOwnTaskBoard, roleSlugLabel } from "@/lib/projectBoard";
import { showsProjectBoard } from "@/lib/nav";
import { useMe } from "@/lib/erp/me";
import { useAuthStore } from "@/store/auth";
import { PersonalTaskDialogs, TaskEditor } from "@/components/tasks/EmployeeTaskBoard";
import { StatusTaskBoard } from "@/components/tasks/StatusTaskBoard";
import { TaskBoardTabs, formatDay } from "@/components/tasks/TaskBoardTabs";
import { ProjectBoardDialog } from "@/components/tasks/ProjectBoardDialog";
import { DeliverableDialog } from "@/components/tasks/DeliverableDialog";
import { TaskDetailDialog, type DirectoryUser, type TaskDetail } from "@/components/tasks/TaskDetailDialog";
import { plural, type Board, type BoardCard, type DeliverableCard, type GroupCard, type TaskCard } from "@/components/tasks/boardTypes";

type StartRequest = { card: GroupCard; stage: string };
type MoveVars = { card: DeliverableCard | TaskCard; stage: string };

const PRIORITY: Record<string, string> = { HIGH: "text-red-600", MEDIUM: "text-amber-600", LOW: "text-muted-foreground" };
const stageBar = (stage: string) => PROJECT_BOARD_STAGES.find((s) => s.key === stage)?.bar ?? "bg-muted";

const TASK_STATUS_LABEL: Record<string, string> = { IN_PROGRESS: "In progress", REVIEW: "In review", REVISION: "Changes requested", COMPLETED: "Done" };

/** The one Task Board: projects and videos for those who run or produce them, your own tasks for everybody else */
export default function TaskBoardPage() {
  const me = useMe();
  const searchParams = useSearchParams()!;
  if (!me.user) {
    return (
      <div className="page space-y-4">
        <h1 className="page-title">Task Board</h1>
        {me.isError ? <Button variant="outline" onClick={() => me.refetch()}>Could not load the board. Try again</Button> : <Skeleton className="h-64 w-full rounded-xl" />}
      </div>
    );
  }
  if (showsProjectBoard(me.user.roles ?? [])) return <ProjectTaskBoard />;
  return (
    <div className="page space-y-4">
      <div>
        <h1 className="page-title">Task Board</h1>
        <p className="page-subtitle">Your tasks. Drag a task to another column, or open it and change its status.</p>
      </div>
      <StatusTaskBoard initialTaskId={searchParams.get("task")} />
    </div>
  );
}

/**
 * The production board. Every item of a project (video 3 of 20) is its own card with a permanent number; the
 * items of a bulk order still in To-Do are one project card with the remaining quantity, and manual tasks are cards
 * of their own. Coordination and admins move cards (dragging a project card starts some of its items); finishing
 * a video's work never moves its card, while a manual task's card follows its status. Everybody else sees only the items and tasks assigned to them.
 */
function ProjectTaskBoard() {
  const queryClient = useQueryClient();
  const searchParams = useSearchParams()!;
  const self = useAuthStore((s) => s.user);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [openProject, setOpenProject] = useState<string | null>(() => searchParams.get("project"));
  const [openDeliverable, setOpenDeliverable] = useState<string | null>(() => searchParams.get("deliverable"));
  // Deep links like /tasks?task=<id> (project, team and search pages) still open that task
  const [taskId, setTaskId] = useState<string | null>(() => searchParams.get("task"));
  // Following a notification link while the board is open (?project= or ?task= changes) opens that item
  const [linked, setLinked] = useState(() => `${searchParams.get("project")}|${searchParams.get("task")}|${searchParams.get("deliverable")}`);
  const linkNow = `${searchParams.get("project")}|${searchParams.get("task")}|${searchParams.get("deliverable")}`;
  if (linkNow !== linked) {
    setLinked(linkNow);
    if (searchParams.get("project")) setOpenProject(searchParams.get("project"));
    if (searchParams.get("task")) setTaskId(searchParams.get("task"));
    if (searchParams.get("deliverable")) setOpenDeliverable(searchParams.get("deliverable"));
  }
  const [dragging, setDragging] = useState<BoardCard | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [start, setStart] = useState<StartRequest | null>(null);
  // Narrow screens show one stage at a time (picked here) instead of scrolling sideways
  const [mobileStage, setMobileStage] = useState<string>("TO_DO");

  const query = new URLSearchParams({ ...(search.trim() && { search: search.trim() }) }).toString();
  const key = ["project-board", "list", query];
  const { data, isLoading, isError, refetch, dataUpdatedAt: boardFetchedAt } = useQuery({
    queryKey: key,
    queryFn: () => api<Board>(`/project-board${query ? `?${query}` : ""}`),
  });

  // Your own tasks open with their reasons and history; other people's with the assignment form
  const personal = !!taskId && !!data?.cards.some((c) => c.kind === "task" && c.id === taskId && c.assignee?.id === self?.id);
  const detailId = data && !personal ? taskId : null;

  const { data: taskDetail, isLoading: taskLoading, dataUpdatedAt: taskFetchedAt } = useQuery({
    queryKey: ["task", detailId],
    queryFn: () => api<TaskDetail>(`/tasks/${detailId}`),
    enabled: !!detailId,
  });
  const { data: users } = useQuery({
    queryKey: ["users", "directory"],
    queryFn: () => api<DirectoryUser[]>("/users/directory"),
    enabled: !!detailId,
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["project-board"] });
    queryClient.invalidateQueries({ queryKey: ["employee-tasks"] });
    queryClient.invalidateQueries({ queryKey: ["task"] });
  };

  /** Moves one deliverable or manual task card; only that card changes */
  const move = useMutation({
    mutationFn: async ({ card, stage }: MoveVars) => {
      const path = card.kind === "deliverable" ? `/project-board/deliverables/${card.id}/stage` : `/project-board/tasks/${card.id}/stage`;
      const res = await authedFetch(path, { method: "PATCH", body: JSON.stringify({ stage, fromStage: card.stage }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Could not move the card");
      return body;
    },
    onMutate: async ({ card, stage }) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Board>(key);
      queryClient.setQueryData<Board>(key, (old) => old && { ...old, cards: old.cards.map((c) => (c.key === card.key ? ({ ...c, stage } as BoardCard) : c)) });
      return { previous };
    },
    onError: (err: Error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
      toast.error(err.message);
    },
    onSuccess: (_d, { card, stage }) => toast.success(`${card.kind === "deliverable" ? card.label : "Task"} moved to ${PROJECT_BOARD_STAGE_LABELS[stage]}`),
    onSettled: refresh,
  });

  /** Ticking a manual task's checkbox completes or reopens it, which moves its card */
  const toggle = useMutation({
    mutationFn: ({ card, done }: { card: TaskCard; done: boolean }) => api(`/employee-tasks/${card.id}/${done ? "complete" : "reopen"}`, { method: "POST" }),
    onError: (err: Error) => toast.error(err.message),
    onSettled: refresh,
  });

  const canMove = !!data?.canMove;
  const byStage = (stage: string) => (data?.cards ?? []).filter((c) => c.stage === stage);
  const allows = (card: BoardCard | null, stage: string) => !!card && card.allowedStages.includes(stage) && (card.kind === "group" ? stage !== "TO_DO" : card.stage !== stage);

  const drop = (card: BoardCard, stage: string) => {
    if (!card.allowedStages.includes(stage)) {
      toast.error(`${PROJECT_BOARD_STAGE_LABELS[stage]} is not a stage of this project`);
      return;
    }
    if (card.kind === "group") {
      if (stage !== "TO_DO") setStart({ card, stage });
      return;
    }
    if (card.stage !== stage) move.mutate({ card, stage });
  };

  /** Columns (and, on narrow screens, the stage chips) accept a dragged card */
  const dropProps = (stageKey: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!canMove || !allows(dragging, stageKey)) return;
      e.preventDefault();
      if (dropTarget !== stageKey) setDropTarget(stageKey);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget((t) => (t === stageKey ? null : t));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDropTarget(null);
      const card = data?.cards.find((c) => c.key === e.dataTransfer.getData("card"));
      if (card) drop(card, stageKey);
    },
  });

  const dragProps = (card: BoardCard) => ({
    draggable: canMove,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData("card", card.key);
      e.dataTransfer.effectAllowed = "move";
      setDragging(card);
    },
    onDragEnd: () => {
      setDragging(null);
      setDropTarget(null);
    },
  });

  const cardClass = (card: BoardCard, extra = "") =>
    `kanban-card group block w-full min-w-0 !px-2.5 !py-2 text-left ${dragging?.key === card.key ? "opacity-50" : ""} ${extra}`;

  const grip = canMove && <GripVertical className="mt-0.5 size-3 shrink-0 text-muted-foreground/50 group-hover:text-muted-foreground" aria-hidden />;

  const renderGroup = (c: GroupCard) => {
    const pct = c.itemCount ? Math.round((c.delivered / c.itemCount) * 100) : 0;
    return (
      <button key={c.key} type="button" {...dragProps(c)} onClick={() => setOpenProject(c.projectId)} className={cardClass(c)} title={`${c.projectName}: ${c.remaining} of ${c.itemCount} not started`}>
        <span className="flex min-w-0 items-start gap-1">
          {grip}
          <span className="min-w-0 text-[13px] font-semibold leading-snug [overflow-wrap:anywhere]">{c.projectName}</span>
        </span>
        <span className="mt-1 block text-xs">{plural(c.remaining, c.itemLabel)} remaining</span>
        <span className="mt-1 flex flex-wrap items-center gap-1">
          <span className="badge badge-gray !text-[10px]">Bulk order</span>
          {c.dueDate && <span className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground"><CalendarDays className="size-3" />{formatDay(c.dueDate)}</span>}
        </span>
        <span className="mt-1.5 block text-[11px] tabular-nums text-muted-foreground">{c.delivered}/{c.itemCount} completed</span>
        <span className="mt-1 block h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
          <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${pct}%` }} />
        </span>
      </button>
    );
  };

  const renderDeliverable = (c: DeliverableCard) => {
    const pct = c.stepsTotal ? Math.round((c.stepsDone / c.stepsTotal) * 100) : c.stage === "COMPLETED" ? 100 : 0;
    return (
      <button key={c.key} type="button" {...dragProps(c)} onClick={() => setOpenDeliverable(c.id)} className={cardClass(c)} title={`${c.projectName} · ${c.label}`}>
        <span className="flex min-w-0 items-start gap-1">
          {grip}
          <span className="min-w-0 text-[13px] font-semibold leading-snug [overflow-wrap:anywhere]">{c.projectName}</span>
        </span>
        <span className="mt-1 flex items-center gap-1 text-xs font-medium tabular-nums">
          {c.label}
          {c.needsReview && <AlertTriangle className="size-3 text-amber-600" aria-label="Needs review: confirm its column" />}
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{c.activity}</span>
        {c.assignees.length > 0 && (
          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{c.assignees.map((a) => a.name.split(" ")[0]).join(", ")}</span>
        )}
        {c.dueDate && c.stage !== "COMPLETED" && (
          <span className="mt-0.5 inline-flex items-center gap-0.5 text-[11px] text-muted-foreground"><CalendarDays className="size-3" />{formatDay(c.dueDate)}</span>
        )}
        <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
          <span className={`block h-full rounded-full ${stageBar(c.stage)}`} style={{ width: `${pct}%` }} />
        </span>
      </button>
    );
  };

  const renderTask = (c: TaskCard) => {
    const overdue = !c.completed && !!c.deadline && new Date(c.deadline).getTime() < boardFetchedAt;
    return (
      <div key={c.key} {...dragProps(c)} className={cardClass(c, "cursor-pointer")} onClick={() => setTaskId(c.id)} role="button" tabIndex={0}
        onKeyDown={(e) => { if (e.key === "Enter") setTaskId(c.id); }} title={c.title}>
        <span className="flex min-w-0 items-start gap-1.5">
          <input
            type="checkbox"
            className="task-check mt-0.5 shrink-0"
            checked={c.completed}
            disabled={toggle.isPending}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => toggle.mutate({ card: c, done: e.target.checked })}
            aria-label={c.completed ? `Completed: ${c.title}. Uncheck to reopen` : `Mark "${c.title}" as completed`}
          />
          <span className="min-w-0 text-[13px] font-semibold leading-snug [overflow-wrap:anywhere]">{c.title}</span>
        </span>
        {c.assignee && <span className="mt-1 block truncate text-xs">Assigned to {c.assignee.name.split(" ")[0]}</span>}
        <span className="mt-1 flex flex-wrap items-center gap-1">
          <span className="badge badge-purple !text-[10px]">Manual task</span>
          {c.serviceName && <span className="badge badge-gray !text-[10px]">{c.serviceName}</span>}
        </span>
        {c.assignee && <span className="mt-1 block truncate text-[11px] text-muted-foreground">{c.assignee.roleLabel || roleSlugLabel(c.assignee.role)}</span>}
        {c.projectName && <span className="block truncate text-[11px] text-muted-foreground">{c.projectName}</span>}
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px]">
          <span className={PRIORITY[c.priority] ?? ""}>{c.priority.charAt(0) + c.priority.slice(1).toLowerCase()}</span>
          {c.deadline && (
            <span className={`inline-flex items-center gap-0.5 ${overdue ? "font-medium text-red-600" : "text-muted-foreground"}`}>
              <CalendarDays className="size-3" />{formatDay(c.deadline)}
            </span>
          )}
          <span className="text-muted-foreground">{TASK_STATUS_LABEL[c.status] ?? "Pending"}</span>
        </span>
        {c.reasonRequired && c.assignee?.id === self?.id && <span className="mt-1 block text-[11px] font-medium text-red-600">Reason for missing the deadline required</span>}
        {c.pendingReason && <span className="mt-1 block text-[11px] leading-snug text-amber-700 [overflow-wrap:anywhere] dark:text-amber-400">Reason: {c.pendingReason}</span>}
      </div>
    );
  };

  const renderColumn = (stage: (typeof PROJECT_BOARD_STAGES)[number], single: boolean) => {
    const cards = byStage(stage.key);
    const blocked = !!dragging && !allows(dragging, stage.key) && dragging.stage !== stage.key;
    return (
      <section
        key={stage.key}
        role="listitem"
        aria-label={`${stage.label}, ${cards.length} cards`}
        className={`board-col min-w-0 transition-opacity ${dropTarget === stage.key ? "is-drop-target" : ""} ${blocked ? "opacity-50" : ""}`}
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
              {canMove ? "Drop a card here" : "Nothing here"}
            </p>
          )}
          {cards.map((c) => (c.kind === "group" ? renderGroup(c) : c.kind === "deliverable" ? renderDeliverable(c) : renderTask(c)))}
        </div>
      </section>
    );
  };

  return (
    <div className="page space-y-4">
      <div className="page-header flex-wrap gap-3">
        <div>
          <h1 className="page-title">Task Board</h1>
          <p className="page-subtitle">
            {data?.scope === "own"
              ? "The deliverables and tasks assigned to you. Drag a card to change its stage."
              : "Every video is its own card. Drag a card to change its stage; drag a project card to start some of its videos."}
          </p>
        </div>
        <TaskBoardTabs />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 max-w-full">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search projects or tasks" className="w-64 max-w-full pl-9" aria-label="Search projects or tasks" />
        </div>
        {/* Tasks added here are your own; tasks for other people are given in Assign Task */}
        {self && hasOwnTaskBoard(self.role) && !adding && <Button onClick={() => setAdding(true)} className="rounded-full"><Plus className="size-4" />Add Task</Button>}
      </div>
      {self && adding && <TaskEditor userId={self.id} name={self.name} onDone={() => setAdding(false)} />}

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

      <ProjectBoardDialog projectId={openProject} onClose={() => setOpenProject(null)} onOpenDeliverable={(id) => { setOpenProject(null); setOpenDeliverable(id); }} />

      <DeliverableDialog
        deliverableId={openDeliverable}
        onClose={() => setOpenDeliverable(null)}
        moving={move.isPending}
        onMove={(stage, fromStage) => {
          const card = data?.cards.find((c): c is DeliverableCard => c.kind === "deliverable" && c.id === openDeliverable);
          if (card) move.mutate({ card: { ...card, stage: fromStage }, stage });
          else if (openDeliverable) {
            authedFetch(`/project-board/deliverables/${openDeliverable}/stage`, { method: "PATCH", body: JSON.stringify({ stage, fromStage }) })
              .then(async (res) => (res.ok ? toast.success(`Moved to ${PROJECT_BOARD_STAGE_LABELS[stage]}`) : toast.error((await res.json().catch(() => ({}))).message ?? "Could not move it")))
              .finally(refresh);
          }
        }}
        onOpenProject={(id) => { setOpenDeliverable(null); setOpenProject(id); }}
      />

      <StartProductionDialog request={start} onClose={() => setStart(null)} onDone={refresh} />

      <PersonalTaskDialogs taskId={personal ? taskId : null} onClose={() => setTaskId(null)} />
      <TaskDetailDialog
        key={taskDetail?.id ?? "none"}
        open={!!detailId}
        loading={taskLoading}
        task={taskDetail}
        fetchedAt={taskFetchedAt}
        users={users ?? []}
        onClose={() => setTaskId(null)}
      />
    </div>
  );
}

/**
 * Dragging a bulk order's project card out of To-Do: choose how many items (the lowest numbers first) or exactly
 * which ones go into the column. The server checks again that they are still in To-Do.
 */
function StartProductionDialog({ request, onClose, onDone }: { request: StartRequest | null; onClose: () => void; onDone: () => void }) {
  const [mode, setMode] = useState<"count" | "pick">("count");
  const [count, setCount] = useState(1);
  const [picked, setPicked] = useState<number[]>([]);
  const [stage, setStage] = useState<string>("");
  const [opened, setOpened] = useState<string | null>(null);
  const card = request?.card;
  // A new drag resets the choices
  const requestKey = request ? `${request.card.key}:${request.stage}` : null;
  if (requestKey !== opened) {
    setOpened(requestKey);
    if (request) {
      setMode("count");
      setCount(1);
      setPicked([]);
      setStage(request.stage);
    }
  }

  const startItems = useMutation({
    mutationFn: async () => {
      const res = await authedFetch(`/project-board/${card!.projectId}/start`, {
        method: "POST",
        body: JSON.stringify(mode === "pick" ? { stage, itemNos: picked } : { stage, count }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Could not move the items");
      return body as { itemNos: number[] };
    },
    onSuccess: (body) => {
      toast.success(`${card!.itemLabel} ${body.itemNos.map((n) => String(n).padStart(2, "0")).join(", ")} moved to ${PROJECT_BOARD_STAGE_LABELS[stage]}`);
      onClose();
    },
    onError: (err: Error) => toast.error(err.message),
    onSettled: onDone,
  });

  const unit = card?.itemLabel.toLowerCase() ?? "item";
  const valid = mode === "pick" ? picked.length > 0 : count >= 1 && count <= (card?.remaining ?? 0);
  return (
    <Dialog open={!!request} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[min(32rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>Start {card?.projectName}</DialogTitle>
        </DialogHeader>
        {card && (
          <div className="space-y-4 text-sm">
            <p className="text-muted-foreground">{plural(card.remaining, card.itemLabel)} of {card.itemCount} not started yet. Only the {unit}s you choose move.</p>
            <label className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Move to</span>
              <select value={stage} onChange={(e) => setStage(e.target.value)} className="h-9 min-w-[160px] rounded-lg border border-input bg-background px-3 text-sm">
                {card.allowedStages.filter((s) => s !== "TO_DO").map((s) => <option key={s} value={s}>{PROJECT_BOARD_STAGE_LABELS[s]}</option>)}
              </select>
            </label>
            <fieldset className="space-y-2">
              <legend className="sr-only">Which {unit}s</legend>
              <label className="flex items-center gap-2">
                <input type="radio" name="start-mode" checked={mode === "count"} onChange={() => setMode("count")} />
                The next
                <Input
                  type="number"
                  min={1}
                  max={card.remaining}
                  value={count}
                  onFocus={() => setMode("count")}
                  onChange={(e) => setCount(Math.max(1, Math.min(card.remaining, Number(e.target.value) || 1)))}
                  className="h-8 w-20"
                  aria-label={`How many ${unit}s`}
                />
                {unit}s ({card.itemLabel} {String(card.itemNos[0]).padStart(2, "0")} onwards)
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="start-mode" checked={mode === "pick"} onChange={() => setMode("pick")} />
                Choose {unit}s
              </label>
              {mode === "pick" && (
                <div className="grid max-h-48 grid-cols-4 gap-1.5 overflow-y-auto rounded-lg border border-border p-2 sm:grid-cols-6">
                  {card.itemNos.map((n) => (
                    <label key={n} className="flex items-center gap-1.5 tabular-nums">
                      <input
                        type="checkbox"
                        checked={picked.includes(n)}
                        onChange={(e) => setPicked((p) => (e.target.checked ? [...p, n] : p.filter((x) => x !== n)))}
                      />
                      {String(n).padStart(2, "0")}
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
          </div>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!valid || !stage || startItems.isPending} onClick={() => startItems.mutate()}>
            Move {mode === "pick" ? picked.length : count} to {PROJECT_BOARD_STAGE_LABELS[stage] ?? ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
