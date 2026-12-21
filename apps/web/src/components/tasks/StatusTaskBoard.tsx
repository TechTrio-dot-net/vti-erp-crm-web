"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CalendarDays, ClipboardList, GripVertical, Plus } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { STATUS_COLUMNS, columnOfStatus, showsStageTimes, type StatusColumnKey } from "@/lib/projectBoard";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PersonalTaskDialogs, TaskEditor, type EmployeeTask } from "./EmployeeTaskBoard";
import { deadlineLabel } from "./TaskBoardTabs";
import { TaskDetailDialog, type TaskDetail } from "./TaskDetailDialog";
import { CompletedStageTimes, TaskTimeBadges, type TaskTiming } from "./TaskTimeTracking";

type BoardTask = EmployeeTask & { step: string | null; stepLabel: string | null; productionStep: boolean; timeTracking: TaskTiming };
type StatusBoard = { canAddTask: boolean; tasks: BoardTask[] };

const KEY = ["employee-tasks", "status-board"];

/**
 * Your own Task Board: To-Do, In Progress, Review and Completed. The columns are the task's status, so a card moves
 * when it is dragged and also when its status is changed anywhere else. Tasks added here are your own.
 */
export function StatusTaskBoard({ initialTaskId }: { initialTaskId: string | null }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const me = useAuthStore((s) => s.user);
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState(initialTaskId);
  // A notification link to another task while the board is open (?task= changes) opens that one
  const [linked, setLinked] = useState(initialTaskId);
  if (initialTaskId !== linked) {
    setLinked(initialTaskId);
    if (initialTaskId) setOpenId(initialTaskId);
  }
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<StatusColumnKey | null>(null);

  const { data, isLoading, isError, refetch, dataUpdatedAt } = useQuery({ queryKey: KEY, queryFn: () => api<StatusBoard>("/employee-tasks/status-board") });
  const opened = data?.tasks.find((t) => t.id === openId);
  const openStep = opened?.step ? opened.id : null;
  const step = useQuery({ queryKey: ["task", openStep], queryFn: () => api<TaskDetail>(`/tasks/${openStep}`), enabled: !!openStep });

  const move = useMutation({
    mutationFn: ({ id, status }: { id: string; status: StatusColumnKey }) => api(`/employee-tasks/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) }),
    onMutate: async ({ id, status }) => {
      await queryClient.cancelQueries({ queryKey: KEY });
      const previous = queryClient.getQueryData<StatusBoard>(KEY);
      queryClient.setQueryData<StatusBoard>(KEY, (old) => old && { ...old, tasks: old.tasks.map((t) => (t.id === id ? { ...t, status, completed: status === "COMPLETED" } : t)) });
      return { previous };
    },
    onError: (err: Error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(KEY, context.previous);
      toast.error(err.message || "Could not move the task");
    },
    onSettled: () => {
      for (const queryKey of [["employee-tasks"], ["project-board"], ["tasks"], ["task"]]) queryClient.invalidateQueries({ queryKey });
    },
  });

  const open = (t: BoardTask) => (t.productionStep ? router.push(`/production/tasks/${t.id}`) : setOpenId(t.id));
  const drop = (column: StatusColumnKey, id: string) => {
    const task = data?.tasks.find((t) => t.id === id);
    if (task && columnOfStatus(task.status) !== column) move.mutate({ id, status: column });
  };

  const renderCard = (t: BoardTask) => {
    const timed = showsStageTimes(t.assignedTo?.role);
    return (
      <div
        key={t.id}
        role="button"
        tabIndex={0}
        draggable
        onDragStart={(e) => { e.dataTransfer.setData("task", t.id); e.dataTransfer.effectAllowed = "move"; setDragging(t.id); }}
        onDragEnd={() => { setDragging(null); setDropTarget(null); }}
        onClick={() => open(t)}
        onKeyDown={(e) => { if (e.key === "Enter") open(t); }}
        className={`kanban-card group block w-full min-w-0 cursor-pointer !px-3 !py-2.5 text-left ${dragging === t.id ? "opacity-50" : ""}`}
      >
        <span className="flex min-w-0 items-start gap-1">
          <GripVertical className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50 group-hover:text-muted-foreground" aria-hidden />
          <span className="min-w-0 text-sm font-semibold leading-snug [overflow-wrap:anywhere]">{t.description}</span>
        </span>
        {(t.project?.projectName || t.service?.name) && (
          <span className="mt-1 block text-xs text-muted-foreground [overflow-wrap:anywhere]">{[t.service?.name, t.project?.projectName].filter(Boolean).join(" · ")}</span>
        )}
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {t.stepLabel && <span className="badge badge-gray !text-[10px]">{t.stepLabel}</span>}
          {t.status === "REVISION" && <span className="badge badge-yellow !text-[10px]">Changes requested</span>}
          {t.status === "BACKLOG" && <span className="badge badge-gray !text-[10px]">Waiting for an earlier step</span>}
          {t.priority === "HIGH" && !t.completed && <span className="font-semibold text-red-600">High</span>}
          {t.deadline && !t.completed && (
            <span className={`inline-flex items-center gap-1 ${t.overdue ? "font-semibold text-red-600" : ""}`}>
              <CalendarDays className="size-3" />{deadlineLabel(t.deadline, t.deadlineHasTime)}{t.overdue ? " · Overdue" : ""}
            </span>
          )}
          {!t.selfCreated && t.assignedBy?.name && <span>By {t.assignedBy.name.split(" ")[0]}</span>}
        </span>
        {t.reasonRequired && <span className="mt-1 block text-xs font-medium text-red-600">Reason for missing the deadline required</span>}
        {timed && (
          <div className="mt-1.5 empty:hidden">
            {t.completed ? <CompletedStageTimes timing={t.timeTracking} /> : <TaskTimeBadges status={t.status} timing={t.timeTracking} fetchedAt={dataUpdatedAt} />}
          </div>
        )}
      </div>
    );
  };

  if (isError) {
    return (
      <div className="card flex flex-col items-center gap-3 p-10 text-center">
        <ClipboardList className="size-8 text-muted-foreground" />
        <p className="font-semibold">Could not load your task board</p>
        <Button variant="outline" onClick={() => refetch()}>Try again</Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {data?.canAddTask && me && (adding
        ? <TaskEditor userId={me.id} name={me.name} onDone={() => setAdding(false)} />
        : <Button onClick={() => setAdding(true)} className="rounded-full"><Plus className="size-4" />Add Task</Button>)}

      <div className="@container">
        <div className="grid grid-cols-1 gap-3 @[34rem]:grid-cols-2 @[60rem]:grid-cols-4" role="list" aria-label="Task Board">
          {STATUS_COLUMNS.map((column) => {
            const cards = (data?.tasks ?? []).filter((t) => columnOfStatus(t.status) === column.key);
            return (
              <section
                key={column.key}
                role="listitem"
                aria-label={`${column.label}, ${cards.length} tasks`}
                className={`board-col min-w-0 ${dropTarget === column.key ? "is-drop-target" : ""}`}
                onDragOver={(e) => { if (dragging) { e.preventDefault(); if (dropTarget !== column.key) setDropTarget(column.key); } }}
                onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget((t) => (t === column.key ? null : t)); }}
                onDrop={(e) => { e.preventDefault(); setDropTarget(null); drop(column.key, e.dataTransfer.getData("task")); }}
              >
                <div className={`h-1 rounded-t-[var(--radius)] ${column.bar}`} />
                <div className="flex items-center justify-between gap-1 px-3 py-2.5">
                  <h2 className="text-sm font-semibold">{column.label}</h2>
                  <span className="text-xs font-semibold tabular-nums text-muted-foreground">{isLoading ? "–" : cards.length}</span>
                </div>
                <div className="flex-1 space-y-2 px-2.5 pb-2.5">
                  {isLoading && [0, 1].map((i) => <Skeleton key={i} className="h-16 w-full rounded-lg" />)}
                  {!isLoading && cards.length === 0 && (
                    <p className="rounded-lg border-2 border-dashed border-border/60 px-2 py-5 text-center text-xs text-muted-foreground">Drop a task here</p>
                  )}
                  {cards.map(renderCard)}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      {/* Personal tasks, including older ones a link opens that are no longer on the board */}
      <PersonalTaskDialogs taskId={data && !openStep ? openId : null} onClose={() => setOpenId(null)} />
      <TaskDetailDialog
        key={step.data?.id ?? "none"}
        open={!!openStep}
        loading={step.isLoading}
        task={step.data}
        fetchedAt={step.dataUpdatedAt}
        users={[]}
        onClose={() => setOpenId(null)}
      />
    </div>
  );
}
