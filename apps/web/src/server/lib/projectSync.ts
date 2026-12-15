import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { projects, tasks, users, type ProjectWorkflowStep, type TaskStatus, type WorkflowStatus } from '../db/schema';
import { orderSteps, stepTaskTitle } from '../../lib/projectWorkflow';
import { COORDINATOR_ROLES } from '../../lib/production';
import { notifyUsers } from '../services/activityService';
import { caseWhen, chunk } from './batch';
import { emitKanbanUpdated } from './realtime';

/**
 * Project follow-up steps and tasks mirror each other. A project has N items (videos, voice overs…) and every
 * item has one task per step ("Video 3 · Shoot"). Moving tasks moves the step (a step is done when every item's
 * task for it is done) and finishing an item's step puts that item's next step in To Do. A project whose tasks are
 * all completed is announced as ready; it is completed only when coordination or an admin confirms it.
 */

export const TASK_FOR_STEP: Record<WorkflowStatus, TaskStatus> = { PENDING: 'BACKLOG', IN_PROGRESS: 'IN_PROGRESS', DONE: 'COMPLETED' };

function stepStatusFromTasks(statuses: TaskStatus[]): WorkflowStatus {
  if (statuses.every((s) => s === 'COMPLETED')) return 'DONE';
  if (statuses.some((s) => s !== 'BACKLOG' && s !== 'TO_DO')) return 'IN_PROGRESS';
  return 'PENDING';
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

interface ProjectShape {
  id: string;
  endDate?: Date | null;
  createdBy?: string | null;
  itemCount?: number;
  itemLabel?: string;
  itemDeadlines?: Record<string, string> | null;
}

/** An item's own delivery deadline in a bulk order, else the project's end date */
export function itemDeadline(project: { endDate?: Date | null; itemDeadlines?: Record<string, string> | null }, itemNo: number): Date | null {
  const own = project.itemDeadlines?.[String(itemNo)];
  return own ? new Date(own) : project.endDate ?? null;
}

/** Creates the task for every (item, step) pair that doesn't have one yet. Older tasks without an item are item 1. */
export async function createStepTasks(tx: Tx | typeof db, project: ProjectShape, steps: ProjectWorkflowStep[]): Promise<void> {
  if (!steps.length) return;
  const itemCount = Math.max(1, project.itemCount ?? 1);
  const unit = project.itemLabel ?? 'Video';
  const existing = await tx
    .select({ step: tasks.workflowStep, itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)` })
    .from(tasks)
    .where(and(eq(tasks.projectId, project.id), inArray(tasks.workflowStep, steps.map((s) => s.key))));
  const have = new Set(existing.map((e) => `${e.step}:${e.itemNo}`));

  const ordered = orderSteps(steps);
  const rows: Array<typeof tasks.$inferInsert> = [];
  for (let item = 1; item <= itemCount; item++) {
    ordered.forEach((step, i) => {
      if (have.has(`${step.key}:${item}`)) return;
      rows.push({
        projectId: project.id,
        title: stepTaskTitle(step.key, item, itemCount, unit),
        status: TASK_FOR_STEP[step.status],
        completedAt: step.status === 'DONE' ? new Date() : null,
        workflowStep: step.key,
        itemNo: item,
        // Item by item, steps in order, so the board lists video 1's steps before video 2's
        position: item * 100 + i,
        deadline: itemDeadline(project, item),
        createdBy: project.createdBy ?? null,
      });
    });
  }
  for (let i = 0; i < rows.length; i += 500) await tx.insert(tasks).values(rows.slice(i, i + 500));
}

/** Keeps step task titles in line with the item count ("Shoot" ↔ "Video 1 · Shoot") */
export async function retitleStepTasks(tx: Tx | typeof db, projectId: string, itemCount: number, unit: string): Promise<void> {
  const rows = await tx
    .select({ id: tasks.id, title: tasks.title, step: tasks.workflowStep, itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)` })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), sql`${tasks.workflowStep} IS NOT NULL`));
  const renamed = rows
    .map((r) => ({ id: r.id, title: stepTaskTitle(r.step!, r.itemNo, itemCount, unit), old: r.title }))
    .filter((r) => r.title !== r.old);
  // One UPDATE per thousand tasks (a CASE on the id) instead of one per task
  for (const part of chunk(renamed)) {
    await tx
      .update(tasks)
      .set({
        title: caseWhen(tasks.id, part.map((r) => [r.id, r.title]), tasks.title),
        itemNo: sql`coalesce(${tasks.itemNo}, 1)`,
      })
      .where(inArray(tasks.id, part.map((r) => r.id)));
  }
}

/** Moves the tasks behind one step to match it (from the project page's Pending / In progress / Done) */
export async function setStepTasks(projectId: string, stepKey: string, status: WorkflowStatus): Promise<void> {
  const taskStatus = TASK_FOR_STEP[status];
  await db
    .update(tasks)
    .set({ status: taskStatus, completedAt: status === 'DONE' ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(tasks.projectId, projectId), eq(tasks.workflowStep, stepKey)));
}

/**
 * When an item finishes a step, its next step is ready: Backlog → To Do. Only promotes (never moves a task back),
 * and the first step stays where coordination put it.
 */
async function promoteReadySteps(
  projectId: string,
  workflow: ProjectWorkflowStep[],
  projectTasks: Array<{ id: string; status: TaskStatus; step: string | null; itemNo: number }>
): Promise<boolean> {
  const order = orderSteps(workflow).map((s) => s.key);
  if (order.length < 2) return false;
  const byItem = new Map<number, Map<string, typeof projectTasks>>();
  for (const t of projectTasks) {
    if (!t.step) continue;
    const steps = byItem.get(t.itemNo) ?? new Map();
    steps.set(t.step, [...(steps.get(t.step) ?? []), t]);
    byItem.set(t.itemNo, steps);
  }
  const promote: string[] = [];
  for (const steps of byItem.values()) {
    for (let i = 1; i < order.length; i++) {
      const before = order.slice(0, i).flatMap((k) => steps.get(k) ?? []);
      if (!before.length || !before.every((t) => t.status === 'COMPLETED')) break;
      for (const t of steps.get(order[i]) ?? []) {
        if (t.status === 'BACKLOG') {
          promote.push(t.id);
          t.status = 'TO_DO';
        }
      }
    }
  }
  if (!promote.length) return false;
  await db.update(tasks).set({ status: 'TO_DO', updatedAt: new Date() }).where(and(eq(tasks.projectId, projectId), inArray(tasks.id, promote)));
  return true;
}

/** Recomputes step statuses and counts from their tasks, readies next steps, then completes or reopens the project */
export async function syncProjectFromTasks(projectId: string | null | undefined, actorId?: string): Promise<void> {
  if (!projectId) return;
  const [project] = await db
    .select({ workflow: projects.workflow, projectStatus: projects.projectStatus })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) return;

  const projectTasks = await db
    .select({ id: tasks.id, status: tasks.status, step: tasks.workflowStep, itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)` })
    .from(tasks)
    .where(eq(tasks.projectId, projectId));

  const promoted = await promoteReadySteps(projectId, project.workflow, projectTasks);

  const now = new Date().toISOString();
  let workflowChanged = false;
  const workflow = project.workflow.map((step) => {
    const linked = projectTasks.filter((t) => t.step === step.key).map((t) => t.status);
    if (!linked.length) return step;
    const status = stepStatusFromTasks(linked);
    const done = linked.filter((s) => s === 'COMPLETED').length;
    const total = linked.length;
    if (status === step.status && done === step.done && total === step.total) return step;
    workflowChanged = true;
    const moved = status !== step.status;
    return { ...step, status, done, total, ...(moved && { updatedAt: now, updatedBy: actorId ?? step.updatedBy }) };
  });

  // The project's status is never changed here: only coordination or an admin completes (or reopens) a project, on
  // the task board (services/projectBoard.ts completeProject). Finishing every task only tells them it is ready.
  const allDone = projectTasks.length > 0 && projectTasks.every((t) => t.status === 'COMPLETED');
  if (allDone && project.projectStatus !== 'COMPLETED') await announceReadyToComplete(projectId);

  if (workflowChanged) {
    await db.update(projects).set({ workflow, updatedAt: new Date() }).where(eq(projects.id, projectId));
  }
  if (workflowChanged || promoted) emitKanbanUpdated({ projectId });
}

/** Tells coordination once that every task of a project is done and it can be completed */
async function announceReadyToComplete(projectId: string): Promise<void> {
  const [project] = await db.select({ name: projects.projectName, createdBy: projects.createdBy }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) return;
  const coordinators = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.role, COORDINATOR_ROLES as never[]), eq(users.isActive, true)));
  await notifyUsers([...coordinators.map((c) => c.id), ...(project.createdBy ? [project.createdBy] : [])], {
    title: 'Project ready to complete',
    body: `${project.name}: every task is done. Confirm completion on the task board.`,
    type: 'project-ready',
    link: `/tasks?project=${projectId}`,
    dedupeKey: `project-ready:${projectId}`,
  }).catch(() => {});
}

/** Project of a task, for syncing after the task changes */
export async function projectOfTask(taskId: string): Promise<string | undefined> {
  const [row] = await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return row?.projectId ?? undefined;
}
