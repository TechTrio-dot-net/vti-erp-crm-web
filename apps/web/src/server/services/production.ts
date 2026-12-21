import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { db } from '../db/index';
import {
  activities,
  files,
  leads,
  projectRawData,
  projects,
  taskStatusPeriods,
  taskSubmissions,
  tasks,
  users,
  type TaskPriority,
  type TaskStatus,
} from '../db/schema';
import { HttpError, isUuid } from '../lib/http';
import { itemDeadline, syncProjectFromTasks } from '../lib/projectSync';
import { emitKanbanUpdated } from '../lib/realtime';
import { background } from '../lib/background';
import { notifyMany, notifyUsers } from './activityService';
import { STEP_LABELS, orderSteps, stepTaskTitle } from '../../lib/projectWorkflow';
import {
  BDM_ROLES,
  COORDINATOR_ROLES,
  PRODUCTION_ROLE_LABELS,
  PRODUCTION_STATUS,
  STEP_RULES,
  TASK_DETAIL_FIELDS,
  canManageProduction,
  canMonitorProduction,
  isOptionalStep,
  isProductionRole,
  isProductionStep,
  rolesForStep,
} from '../../lib/production';

/**
 * Production workflow on top of project step tasks (lib/projectSync.ts). Status changes go through these functions
 * so each one is validated (who, from which status), written in one transaction with its submission and activity
 * record, and timed by the task_status_periods trigger (migration 0019) in that same transaction.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Conn = Tx | typeof db;

export interface Viewer {
  id: string;
  role: string;
  /** Every role held, when the viewer has more than one */
  roles?: string[];
}

export type ProjectAccess = 'manage' | 'monitor' | 'bdm' | 'employee';

// ─── Access ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What the viewer may do on a project: coordination and super roles manage every project (as they already do on
 * the project pages), admins monitor, a BDM reaches the projects they created or whose client is one of their leads,
 * and a production employee reaches only projects where a task is assigned to them.
 */
async function accessAs(viewer: Viewer, projectId: string): Promise<ProjectAccess | null> {
  if (canManageProduction(viewer.role)) return 'manage';
  if (canMonitorProduction(viewer.role)) return 'monitor';
  if (BDM_ROLES.includes(viewer.role)) {
    const [row] = await db
      .select({ one: sql`1` })
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          sql`(${projects.createdBy} = ${viewer.id} OR EXISTS (SELECT 1 FROM ${leads} l WHERE l.client_id = ${projects.clientId} AND l.assigned_to = ${viewer.id}))`
        )
      )
      .limit(1);
    return row ? 'bdm' : null;
  }
  if (isProductionRole(viewer.role)) {
    const [row] = await db
      .select({ one: sql`1` })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.assignedTo, viewer.id)))
      .limit(1);
    return row ? 'employee' : null;
  }
  return null;
}

/** The access each held role gives, main access first; someone with several roles may both sell and work on a project */
export async function projectAccesses(viewer: Viewer, projectId: string): Promise<ProjectAccess[]> {
  const roles = [...new Set([viewer.role, ...(viewer.roles ?? [])])];
  const each = await Promise.all(roles.map((role) => accessAs({ id: viewer.id, role }, projectId)));
  return each.filter((a): a is ProjectAccess => !!a);
}

export async function requireProjectAccess(viewer: Viewer, projectId: string, allowed?: ProjectAccess[]): Promise<ProjectAccess> {
  const [exists] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!exists) throw new HttpError(404, 'Project not found');
  const access = (await projectAccesses(viewer, projectId)).find((a) => !allowed || allowed.includes(a));
  if (!access) throw new HttpError(403, 'You do not have access to this project');
  return access;
}

export function requireManager(viewer: Viewer): void {
  if (!canManageProduction(viewer.role)) throw new HttpError(403, 'Only coordination can do this');
}

/** Managers and monitors see every task; an employee sees only tasks assigned to them */
export function canSeeTask(viewer: Viewer, task: { assignedTo: string | null }): boolean {
  return canMonitorProduction(viewer.role) || (!!task.assignedTo && task.assignedTo === viewer.id);
}

/**
 * Whether the viewer may open a stored file: monitors may open any production file; others need the project and
 * one of: the file is shared client raw data, it belongs to their own task or upload, or it is part of an approved
 * submission (the approved script / recording later stages work from). A BDM reaches raw data and their uploads only.
 */
export async function canOpenFile(viewer: Viewer, fileId: string): Promise<{ ok: boolean; file?: typeof files.$inferSelect }> {
  const [file] = await db.select().from(files).where(eq(files.id, fileId)).limit(1);
  if (!file) return { ok: false };
  if (canMonitorProduction(viewer.role)) return { ok: true, file };
  if (!file.projectId) return { ok: file.uploadedBy === viewer.id, file };
  const accesses = await projectAccesses(viewer, file.projectId);
  if (!accesses.length) return { ok: false, file };
  if (file.uploadedBy === viewer.id) return { ok: true, file };
  const [raw] = await db
    .select({ one: sql`1` })
    .from(projectRawData)
    .where(and(eq(projectRawData.fileId, file.id), isNull(projectRawData.deletedAt)))
    .limit(1);
  if (raw) return { ok: true, file };
  if (accesses.every((a) => a === 'bdm')) return { ok: false, file };
  if (file.taskId) {
    const [own] = await db
      .select({ one: sql`1` })
      .from(tasks)
      .where(and(eq(tasks.id, file.taskId), eq(tasks.assignedTo, viewer.id)))
      .limit(1);
    if (own) return { ok: true, file };
  }
  const [approved] = await db
    .select({ one: sql`1` })
    .from(taskSubmissions)
    .where(and(eq(taskSubmissions.projectId, file.projectId), eq(taskSubmissions.reviewStatus, 'APPROVED'), sql`${file.id} = ANY(${taskSubmissions.fileIds})`))
    .limit(1);
  return { ok: !!approved, file };
}

// ─── Activity and notifications ─────────────────────────────────────────────────────────────────────────────────

interface ActorInfo {
  id: string;
  name: string;
  role: string;
}

export async function actorInfo(conn: Conn, userId: string): Promise<ActorInfo> {
  const [u] = await conn.select({ id: users.id, name: users.name, role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
  return u ?? { id: userId, name: 'Unknown', role: '' };
}

/**
 * One entry of the project's activity timeline. Names, roles and titles are copied in as they were, so the history
 * reads the same after a reassignment, a rename or a deleted task.
 */
export async function recordActivity(
  conn: Conn,
  entry: {
    projectId: string;
    action: string;
    actor: ActorInfo;
    task?: { id: string; title: string; workflowStep?: string | null; itemNo?: number | null } | null;
    fromStatus?: string | null;
    toStatus?: string | null;
    remarks?: string | null;
    submissionId?: string | null;
    fileIds?: string[];
    extra?: Record<string, unknown>;
  }
): Promise<void> {
  await recordActivities(conn, [entry]);
}

/** recordActivity for many entries: one INSERT instead of one per entry */
export async function recordActivities(conn: Conn, entries: Array<Parameters<typeof recordActivity>[1]>): Promise<void> {
  if (!entries.length) return;
  await conn.insert(activities).values(entries.map((entry) => ({
    projectId: entry.projectId,
    action: entry.action,
    entityType: entry.task ? 'TASK' : 'PROJECT',
    entityId: entry.task?.id ?? entry.projectId,
    actorId: entry.actor.id,
    metadata: {
      actorName: entry.actor.name,
      actorRole: entry.actor.role,
      ...(entry.task && { taskId: entry.task.id, taskTitle: entry.task.title, step: entry.task.workflowStep ?? null, itemNo: entry.task.itemNo ?? null }),
      ...(entry.fromStatus !== undefined && { fromStatus: entry.fromStatus }),
      ...(entry.toStatus !== undefined && { toStatus: entry.toStatus }),
      ...(entry.remarks && { remarks: entry.remarks }),
      ...(entry.submissionId && { submissionId: entry.submissionId }),
      ...(entry.fileIds?.length && { fileIds: entry.fileIds }),
      ...entry.extra,
    },
  })));
}

/** Notifications go out after the response; a failure is logged, never surfaced */
function notifyLater(label: string, work: () => Promise<unknown>) {
  void background(work(), `Production: ${label}`);
}

async function coordinatorIds(): Promise<string[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.role, COORDINATOR_ROLES as never[]), eq(users.isActive, true)));
  return rows.map((r) => r.id);
}

export const taskLink = (taskId: string) => `/production/tasks/${taskId}`;

// ─── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A production task: always part of a project (manual tasks may have none, but are never production steps) */
export type TaskRow = typeof tasks.$inferSelect & { projectId: string };

/** Narrows a loaded task to a production task, refusing manual ones */
export function productionTask<T extends { projectId: string | null; workflowStep: string | null }>(task: T): T & { projectId: string } {
  if (!task.projectId || !isProductionStep(task.workflowStep)) throw new HttpError(400, 'This task is not a production task');
  return task as T & { projectId: string };
}

async function lockTask(tx: Tx, taskId: string): Promise<TaskRow> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update').limit(1);
  if (!task) throw new HttpError(404, 'Task not found');
  return productionTask(task);
}

/** The project's tasks of earlier steps for the same item, to tell whether a task may start */
async function earlierStepsDone(conn: Conn, task: { projectId: string | null; workflowStep: string | null; itemNo: number | null }): Promise<boolean> {
  if (!task.projectId) return true;
  const [project] = await conn.select({ workflow: projects.workflow }).from(projects).where(eq(projects.id, task.projectId)).limit(1);
  const order = orderSteps(project?.workflow ?? []).map((s) => s.key);
  const before = order.slice(0, Math.max(0, order.indexOf(task.workflowStep ?? '')));
  if (!before.length) return true;
  const rows = await conn
    .select({ status: tasks.status })
    .from(tasks)
    .where(and(eq(tasks.projectId, task.projectId), inArray(tasks.workflowStep, before), sql`coalesce(${tasks.itemNo}, 1) = ${task.itemNo ?? 1}`));
  return rows.every((r) => r.status === 'COMPLETED');
}

/**
 * earlierStepsDone for many tasks of one project: loads the step order and every step task's status once,
 * then answers in memory (instead of two queries per task).
 */
async function stepGate(conn: Conn, projectId: string): Promise<(task: { workflowStep: string | null; itemNo: number | null }) => boolean> {
  const [project] = await conn.select({ workflow: projects.workflow }).from(projects).where(eq(projects.id, projectId)).limit(1);
  const order = orderSteps(project?.workflow ?? []).map((s) => s.key);
  const rows = await conn
    .select({ step: tasks.workflowStep, itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)`, status: tasks.status })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), sql`${tasks.workflowStep} IS NOT NULL`));
  return (task) => {
    const before = new Set(order.slice(0, Math.max(0, order.indexOf(task.workflowStep ?? ''))));
    if (!before.size) return true;
    const itemNo = task.itemNo ?? 1;
    return rows.every((r) => !before.has(r.step!) || Number(r.itemNo) !== itemNo || r.status === 'COMPLETED');
  };
}

/**
 * Assigned tasks still waiting (Backlog) whose earlier stages are all done become ready (To Do). The project sync
 * readies later steps; this also covers a first stage that was assigned, or became first when a stage was skipped.
 */
async function readyAssignedTasks(projectId: string): Promise<void> {
  const waiting = await db
    .select({ id: tasks.id, projectId: tasks.projectId, workflowStep: tasks.workflowStep, itemNo: tasks.itemNo })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.status, 'BACKLOG'), sql`${tasks.assignedTo} IS NOT NULL`, sql`${tasks.workflowStep} IS NOT NULL`));
  if (!waiting.length) return;
  const isReady = await stepGate(db, projectId);
  const ready = waiting.filter(isReady).map((t) => t.id);
  if (ready.length) {
    await db.update(tasks).set({ status: 'TO_DO', updatedAt: new Date() }).where(and(inArray(tasks.id, ready), eq(tasks.status, 'BACKLOG')));
  }
}

/** Syncs steps and project status after a change, and records + announces a project that just completed */
async function afterChange(projectId: string, actor: ActorInfo): Promise<void> {
  const [before] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, projectId)).limit(1);
  await readyAssignedTasks(projectId);
  await syncProjectFromTasks(projectId, actor.id);
  const [after] = await db
    .select({ status: projects.projectStatus, name: projects.projectName, createdBy: projects.createdBy })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  emitKanbanUpdated({ projectId });
  if (before && after && before.status !== 'COMPLETED' && after.status === 'COMPLETED') {
    await recordActivity(db, { projectId, action: 'project_completed', actor, fromStatus: before.status, toStatus: 'COMPLETED' });
    notifyLater('project completed', async () => {
      const ids = [...(await coordinatorIds()), ...(after.createdBy ? [after.createdBy] : [])];
      await notifyUsers(ids, {
        title: 'Project production completed',
        body: `${after.name}: every production stage is approved`,
        type: 'project-completed',
        link: `/projects/${projectId}`,
        dedupeKey: `project-completed:${projectId}:${Date.now()}`,
      });
    });
  }
}

// ─── Assignment ──────────────────────────────────────────────────────────────────────────────────────────────────

const PRIORITIES: TaskPriority[] = ['LOW', 'MEDIUM', 'HIGH'];

function parsePriority(value: unknown): TaskPriority | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!PRIORITIES.includes(value as TaskPriority)) throw new HttpError(400, 'Priority must be LOW, MEDIUM or HIGH');
  return value as TaskPriority;
}

function parseDeadline(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const d = new Date(value as string);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, 'Invalid deadline');
  return d;
}

const clean = (value: unknown, max = 5000) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** Only the known detail fields, as trimmed strings */
export function parseDetails(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid task details');
  const out: Record<string, string> = {};
  for (const key of TASK_DETAIL_FIELDS) {
    const v = clean((value as Record<string, unknown>)[key], 2000);
    if (v) out[key] = v;
  }
  return out;
}

export interface AssignInput {
  step: string;
  assignedTo: string;
  /** Items to assign (default: every item of the project) */
  itemNos?: number[];
  priority?: unknown;
  deadline?: unknown;
  instructions?: unknown;
  details?: unknown;
}

/**
 * Gives a step to an employee. The step's main role (script writer, videographer, editor…) takes the step's task of
 * each item; an extra role (artists on a shoot) gets a task of their own beside it, so several people can share a
 * stage with independent statuses. A task already with someone else is reassigned; a finished one is left alone.
 */
export async function assignStep(viewer: Viewer, projectId: string, input: AssignInput): Promise<{ taskIds: string[] }> {
  requireManager(viewer);
  const step = input.step;
  const rule = STEP_RULES[step];
  if (!rule) throw new HttpError(400, 'This step is not a production step');
  if (!isUuid(input.assignedTo)) throw new HttpError(400, 'Choose an employee');
  const priority = parsePriority(input.priority);
  const deadline = parseDeadline(input.deadline);
  const instructions = input.instructions !== undefined ? clean(input.instructions) || null : undefined;
  const details = parseDetails(input.details);

  const [project] = await db
    .select({ id: projects.id, name: projects.projectName, workflow: projects.workflow, itemCount: projects.itemCount, itemLabel: projects.itemLabel, endDate: projects.endDate, itemDeadlines: projects.itemDeadlines })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new HttpError(404, 'Project not found');
  if (!project.workflow.some((s) => s.key === step)) throw new HttpError(400, `${STEP_LABELS[step] ?? step} is not a stage of this project`);

  const [assignee] = await db
    .select({ id: users.id, name: users.name, role: users.role, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, input.assignedTo))
    .limit(1);
  if (!assignee || !assignee.isActive) throw new HttpError(400, 'Employee not found or inactive');
  const allowed = rolesForStep(step);
  if (!allowed.includes(assignee.role as never)) {
    throw new HttpError(400, `${STEP_LABELS[step]} needs a ${allowed.map((r) => PRODUCTION_ROLE_LABELS[r]).join(' or ')}`);
  }
  const asExtra = (assignee.role as string) !== rule.role;

  const itemCount = Math.max(1, project.itemCount);
  const itemNos = input.itemNos?.length ? [...new Set(input.itemNos)] : Array.from({ length: itemCount }, (_, i) => i + 1);
  if (itemNos.some((n) => !Number.isInteger(n) || n < 1 || n > itemCount)) throw new HttpError(400, `Items must be between 1 and ${itemCount}`);

  const actor = await actorInfo(db, viewer.id);
  const now = new Date();
  const assigned: Array<{ id: string; title: string; previous: string | null }> = [];

  await db.transaction(async (tx) => {
    const stepTasks = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.workflowStep, step), inArray(sql`coalesce(${tasks.itemNo}, 1)`, itemNos)))
      .for('update');

    // Earlier stages aren't touched below, so one snapshot answers "is this item ready?" for every item
    const isReady = await stepGate(tx, projectId);
    const set = {
      assignedTo: assignee.id,
      assignedAt: now,
      assignedBy: viewer.id,
      productionRole: assignee.role,
      ...(priority && { priority }),
      ...(deadline !== undefined && { deadline }),
      ...(instructions !== undefined && { description: instructions }),
      ...(details && { details }),
      updatedAt: now,
    };
    // Collected per item, then written with one INSERT and one UPDATE per status instead of one query per item
    const inserts: Array<typeof tasks.$inferInsert & { itemNo: number }> = [];
    const updates: Array<{ itemNo: number; id: string; title: string; status: TaskStatus; previous: string | null }> = [];

    for (const itemNo of itemNos) {
      const ofItem = stepTasks.filter((t) => (t.itemNo ?? 1) === itemNo);
      if (ofItem.some((t) => t.assignedTo === assignee.id)) {
        throw new HttpError(409, `${assignee.name} already has ${stepTaskTitle(step, itemNo, itemCount, project.itemLabel)}`);
      }

      if (asExtra) {
        if (ofItem.length && ofItem.every((t) => t.status === 'COMPLETED')) {
          throw new HttpError(400, `${stepTaskTitle(step, itemNo, itemCount, project.itemLabel)} is already completed`);
        }
        const base = stepTaskTitle(step, itemNo, itemCount, project.itemLabel);
        inserts.push({
          projectId,
          title: `${base} · ${PRODUCTION_ROLE_LABELS[assignee.role] ?? assignee.role}`,
          workflowStep: step,
          itemNo,
          status: isReady({ workflowStep: step, itemNo }) ? 'TO_DO' : 'BACKLOG',
          position: (ofItem[0]?.position ?? itemNo * 100) + 0.5,
          deadline: deadline ?? ofItem[0]?.deadline ?? itemDeadline(project, itemNo),
          priority: priority ?? ofItem[0]?.priority ?? 'MEDIUM',
          description: instructions ?? ofItem[0]?.description ?? null,
          details: details ?? ofItem[0]?.details ?? {},
          createdBy: viewer.id,
          ...set,
        });
        continue;
      }

      // The step's main task: the one for the step's role, or the unassigned placeholder the project created
      const main = ofItem.find((t) => t.productionRole === rule.role) ?? ofItem.find((t) => !t.productionRole && t.assignedTo === null);
      if (main?.status === 'COMPLETED') throw new HttpError(400, `${main.title} is already completed`);
      if (main) {
        const ready = main.status === 'BACKLOG' && isReady(main);
        // A task taken from someone mid-session goes back to ready, so the new person starts their own session
        const status: TaskStatus = ready ? 'TO_DO' : main.status === 'IN_PROGRESS' && main.assignedTo ? 'TO_DO' : main.status;
        updates.push({ itemNo, id: main.id, title: main.title, status, previous: main.assignedTo });
      } else {
        inserts.push({
          projectId,
          title: stepTaskTitle(step, itemNo, itemCount, project.itemLabel),
          workflowStep: step,
          itemNo,
          status: isReady({ workflowStep: step, itemNo }) ? 'TO_DO' : 'BACKLOG',
          position: itemNo * 100,
          deadline: deadline ?? itemDeadline(project, itemNo),
          priority: priority ?? 'MEDIUM',
          description: instructions ?? null,
          details: details ?? {},
          createdBy: viewer.id,
          ...set,
        });
      }
    }

    const byStatus = new Map<TaskStatus, string[]>();
    for (const u of updates) byStatus.set(u.status, (byStatus.get(u.status) ?? []).concat(u.id));
    for (const [status, ids] of byStatus) await tx.update(tasks).set({ ...set, status }).where(inArray(tasks.id, ids));
    const created = inserts.length
      ? await tx.insert(tasks).values(inserts).returning({ id: tasks.id, title: tasks.title, itemNo: tasks.itemNo })
      : [];

    // Keep item order for the activity log, notifications and the response
    const byItem = new Map<number, { id: string; title: string; previous: string | null }>();
    for (const c of created) byItem.set(c.itemNo ?? 1, { id: c.id, title: c.title, previous: null });
    for (const u of updates) byItem.set(u.itemNo, { id: u.id, title: u.title, previous: u.previous });
    for (const itemNo of itemNos) {
      const t = byItem.get(itemNo);
      if (t) assigned.push(t);
    }

    await recordActivities(
      tx,
      assigned.map((t) => ({
        projectId,
        action: t.previous ? 'task_reassigned' : 'task_assigned',
        actor,
        task: { id: t.id, title: t.title, workflowStep: step },
        extra: { assignedTo: assignee.id, assigneeName: assignee.name, assigneeRole: assignee.role, previousAssignee: t.previous },
      }))
    );
  }).catch((err) => {
    if ((err as { cause?: { code?: string } }).cause?.code === '23505' || (err as { code?: string }).code === '23505') {
      throw new HttpError(409, `${assignee.name} is already assigned to this stage`);
    }
    throw err;
  });

  await afterChange(projectId, actor);

  notifyLater('assignment', async () => {
    const editing = step === 'video_edit' || step === 'audio_edit' || step === 'mixing';
    await notifyMany(
      assigned.flatMap((t) => [
        {
          userIds: [assignee.id],
          notification: {
            title: editing ? 'Editing task assigned' : 'New task assigned',
            body: `${actor.name} assigned you "${t.title}" in ${project.name}`,
            type: 'task-assigned',
            link: taskLink(t.id),
            dedupeKey: `assigned:${t.id}:${assignee.id}:${now.getTime()}`,
          },
        },
        ...(t.previous && t.previous !== assignee.id
          ? [
              {
                userIds: [t.previous],
                notification: {
                  title: 'Task reassigned',
                  body: `"${t.title}" in ${project.name} was reassigned to ${assignee.name}`,
                  type: 'task-reassigned',
                  link: '/production',
                  dedupeKey: `unassigned:${t.id}:${t.previous}:${now.getTime()}`,
                },
              },
            ]
          : []),
      ])
    );
  });

  return { taskIds: assigned.map((t) => t.id) };
}

/** Moves a task to another employee of a suitable role; its history and submissions stay with the task */
export async function reassignTask(viewer: Viewer, taskId: string, input: { assignedTo: string; remarks?: unknown }): Promise<void> {
  requireManager(viewer);
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!row) throw new HttpError(404, 'Task not found');
  const task = productionTask(row);
  if (task.status === 'COMPLETED') throw new HttpError(400, 'A completed task cannot be reassigned');
  if (!isUuid(input.assignedTo)) throw new HttpError(400, 'Choose an employee');
  if (task.assignedTo === input.assignedTo) throw new HttpError(400, 'The task is already with this employee');
  const [assignee] = await db
    .select({ id: users.id, name: users.name, role: users.role, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, input.assignedTo))
    .limit(1);
  if (!assignee || !assignee.isActive) throw new HttpError(400, 'Employee not found or inactive');
  const expected = task.productionRole ?? STEP_RULES[task.workflowStep!].role;
  if (assignee.role !== expected) throw new HttpError(400, `This task needs a ${PRODUCTION_ROLE_LABELS[expected] ?? expected}`);

  const actor = await actorInfo(db, viewer.id);
  const remarks = clean(input.remarks, 1000) || null;
  const [project] = await db.select({ name: projects.projectName }).from(projects).where(eq(projects.id, task.projectId)).limit(1);
  try {
    await db.transaction(async (tx) => {
      const locked = await lockTask(tx, taskId);
      const status: TaskStatus = locked.status === 'IN_PROGRESS' ? 'TO_DO' : locked.status;
      await tx
        .update(tasks)
        .set({ assignedTo: assignee.id, assignedAt: new Date(), assignedBy: viewer.id, productionRole: assignee.role, status, updatedAt: new Date() })
        .where(eq(tasks.id, taskId));
      await recordActivity(tx, {
        projectId: task.projectId,
        action: 'task_reassigned',
        actor,
        task: locked,
        fromStatus: locked.status,
        toStatus: status,
        remarks,
        extra: { assignedTo: assignee.id, assigneeName: assignee.name, previousAssignee: locked.assignedTo },
      });
    });
  } catch (err) {
    if ((err as { cause?: { code?: string } }).cause?.code === '23505') throw new HttpError(409, `${assignee.name} already has this stage`);
    throw err;
  }
  await afterChange(task.projectId, actor);
  notifyLater('reassignment', async () => {
    const stamp = Date.now();
    await notifyUsers([assignee.id], {
      title: 'Task reassigned to you',
      body: `${actor.name} assigned you "${task.title}" in ${project?.name ?? ''}`,
      type: 'task-reassigned',
      link: taskLink(taskId),
      dedupeKey: `reassigned:${taskId}:${assignee.id}:${stamp}`,
    });
    if (task.assignedTo) {
      await notifyUsers([task.assignedTo], {
        title: 'Task reassigned',
        body: `"${task.title}" was reassigned to ${assignee.name}`,
        type: 'task-reassigned',
        link: '/production',
        dedupeKey: `unassigned:${taskId}:${task.assignedTo}:${stamp}`,
      });
    }
  });
}

/** The tasks of one step and item: the step's main task (videographer, editor…) and any extra-role tasks (artists) */
export async function stepCrew(conn: Conn, task: { projectId: string | null; workflowStep: string | null; itemNo: number | null }) {
  const rule = STEP_RULES[task.workflowStep ?? ''];
  if (!rule || !task.projectId) return null;
  const rows = await conn
    .select({ id: tasks.id, title: tasks.title, status: tasks.status, productionRole: tasks.productionRole, assignedTo: tasks.assignedTo, assigneeName: users.name })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.assignedTo))
    .where(and(eq(tasks.projectId, task.projectId), eq(tasks.workflowStep, task.workflowStep!), sql`coalesce(${tasks.itemNo}, 1) = ${task.itemNo ?? 1}`))
    .orderBy(asc(tasks.position));
  const main = rows.find((t) => t.productionRole === rule.role) ?? rows.find((t) => !t.productionRole) ?? null;
  const extras = (rule.extraRoles ?? []).map((role) => ({ role, task: rows.find((t) => t.productionRole === role && t.id !== main?.id) ?? null }));
  return { rule, main, extras };
}

export interface CrewInput {
  /** The step's main role (videographer on a shoot, editor on an edit…): a user id, or null to unassign */
  main?: unknown;
  /** Extra roles by role (ARTIST on a shoot): a user id, or null when the item doesn't need one */
  extras?: Record<string, unknown>;
}

/**
 * Sets who works one item of a step, from any of its tasks: the videographer and, only when the video needs one
 * (green screen, on-camera talent), the artist of a shoot. Each person keeps a task of their own, so the artist's
 * task is created, reassigned or removed beside the videographer's. Started work is never removed.
 */
export async function setTaskCrew(viewer: Viewer, taskId: string, input: CrewInput): Promise<void> {
  requireManager(viewer);
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!row) throw new HttpError(404, 'Task not found');
  const task = productionTask(row);
  const crew = (await stepCrew(db, task))!;
  const step = task.workflowStep!;
  const itemNos = [task.itemNo ?? 1];
  const parseId = (v: unknown) => {
    if (v === null || v === '') return null;
    if (!isUuid(v)) throw new HttpError(400, 'Choose an employee');
    return v as string;
  };

  const apply = async (current: { id: string; assignedTo: string | null; status: string; title: string } | null, value: unknown, role: string, extra: boolean) => {
    if (value === undefined) return;
    const next = parseId(value);
    if (next === (current?.assignedTo ?? null)) return;
    if (next) {
      // assignStep files a person by their role, so the role must match the slot they were picked for
      const [person] = await db.select({ role: users.role }).from(users).where(eq(users.id, next)).limit(1);
      if (!person) throw new HttpError(400, 'Employee not found or inactive');
      if (person.role !== role) throw new HttpError(400, `Choose a ${PRODUCTION_ROLE_LABELS[role] ?? role} for this slot`);
      // An existing extra task is handed over rather than a second one created beside it
      if (current?.assignedTo || (current && extra)) await reassignTask(viewer, current.id, { assignedTo: next });
      else await assignStep(viewer, task.projectId, { step, assignedTo: next, itemNos });
      return;
    }
    if (!current) return;
    if (current.status !== 'BACKLOG' && current.status !== 'TO_DO') throw new HttpError(409, `${current.title} has already started and cannot be unassigned`);
    const actor = await actorInfo(db, viewer.id);
    await db.transaction(async (tx) => {
      const locked = await lockTask(tx, current.id);
      if (locked.status !== 'BACKLOG' && locked.status !== 'TO_DO') throw new HttpError(409, `${locked.title} has already started and cannot be unassigned`);
      if (extra) {
        // The item doesn't need this role after all: the extra task goes, its record stays on the timeline
        await recordActivity(tx, { projectId: locked.projectId, action: 'task_unassigned', actor, task: locked, extra: { previousAssignee: locked.assignedTo, removed: true } });
        await tx.delete(tasks).where(eq(tasks.id, locked.id));
      } else {
        await tx.update(tasks).set({ assignedTo: null, assignedAt: null, assignedBy: null, updatedAt: new Date() }).where(eq(tasks.id, locked.id));
        await recordActivity(tx, { projectId: locked.projectId, action: 'task_unassigned', actor, task: locked, extra: { previousAssignee: locked.assignedTo } });
      }
    });
    await afterChange(task.projectId, actor);
  };

  // The main task first, so an extra task created after it takes its deadline and details
  await apply(crew.main, input.main, crew.rule.role, false);
  for (const { role, task: extraTask } of crew.extras) {
    if (input.extras && role in input.extras) await apply(extraTask, input.extras[role], role, true);
  }
}

/**
 * Each item's own delivery deadline in a bulk order (`{ "3": date | null }`, null = back to the project end date).
 * The item's open tasks follow it, except a stage given an earlier deadline of its own (a script due before the
 * video) keeps it as long as it is still before the new delivery date. Finished tasks keep theirs.
 */
export async function setItemDeadlines(viewer: Viewer, projectId: string, input: unknown): Promise<{ updatedTasks: number }> {
  requireManager(viewer);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Send the deadlines by item number');
  const [project] = await db
    .select({ name: projects.projectName, itemCount: projects.itemCount, itemLabel: projects.itemLabel, endDate: projects.endDate, itemDeadlines: projects.itemDeadlines })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new HttpError(404, 'Project not found');
  const itemCount = Math.max(1, project.itemCount);
  const changes = new Map<number, Date | null>();
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const n = Number(key);
    if (!Number.isInteger(n) || n < 1 || n > itemCount) throw new HttpError(400, `Items must be between 1 and ${itemCount}`);
    const d = parseDeadline(value);
    if (d === undefined) continue;
    changes.set(n, d);
  }
  if (!changes.size) return { updatedTasks: 0 };

  const actor = await actorInfo(db, viewer.id);
  const next = { ...project.itemDeadlines };
  const touched: Array<{ id: string; title: string; assignedTo: string | null; deadline: Date | null }> = [];
  await db.transaction(async (tx) => {
    // Work out each item's old and new delivery date first, so its tasks can be read in one query
    const moved: Array<{ itemNo: number; before: Date | null; after: Date | null }> = [];
    for (const [itemNo, value] of changes) {
      const before = itemDeadline(project, itemNo);
      if (value) next[String(itemNo)] = value.toISOString();
      else delete next[String(itemNo)];
      const after = itemDeadline({ endDate: project.endDate, itemDeadlines: next }, itemNo);
      if ((before?.getTime() ?? null) === (after?.getTime() ?? null)) continue;
      moved.push({ itemNo, before, after });
    }
    const rows = moved.length
      ? await tx
          .select({ id: tasks.id, title: tasks.title, deadline: tasks.deadline, assignedTo: tasks.assignedTo, itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)` })
          .from(tasks)
          .where(
            and(
              eq(tasks.projectId, projectId),
              sql`${tasks.workflowStep} IS NOT NULL`,
              inArray(sql`coalesce(${tasks.itemNo}, 1)`, moved.map((m) => m.itemNo)),
              sql`${tasks.status} <> 'COMPLETED'`
            )
          )
          .for('update')
      : [];

    // Tasks moving to the same date share one UPDATE
    const byDeadline = new Map<number | null, { after: Date | null; ids: string[] }>();
    const entries: Array<Parameters<typeof recordActivity>[1]> = [];
    for (const { itemNo, before, after } of moved) {
      const follow = rows.filter(
        (t) =>
          Number(t.itemNo) === itemNo &&
          (!t.deadline || (before && t.deadline.getTime() === before.getTime()) || (after && t.deadline.getTime() > after.getTime()))
      );
      if (follow.length) {
        const key = after?.getTime() ?? null;
        const group = byDeadline.get(key) ?? { after, ids: [] };
        group.ids.push(...follow.map((t) => t.id));
        byDeadline.set(key, group);
        touched.push(...follow.map((t) => ({ id: t.id, title: t.title, assignedTo: t.assignedTo, deadline: after })));
      }
      entries.push({
        projectId,
        action: 'item_deadline_changed',
        actor,
        extra: {
          itemNo,
          itemLabel: `${project.itemLabel} ${itemNo}`,
          fromDeadline: before?.toISOString() ?? null,
          toDeadline: after?.toISOString() ?? null,
          tasks: follow.length,
        },
      });
    }
    for (const { after, ids } of byDeadline.values()) {
      await tx.update(tasks).set({ deadline: after, updatedAt: new Date() }).where(inArray(tasks.id, ids));
    }
    await recordActivities(tx, entries);
    await tx.update(projects).set({ itemDeadlines: next, updatedAt: new Date() }).where(eq(projects.id, projectId));
  });
  emitKanbanUpdated({ projectId });

  notifyLater('item deadlines', async () => {
    const stamp = Date.now();
    await notifyMany(
      touched
        .filter((t) => t.assignedTo && t.assignedTo !== viewer.id)
        .map((t) => ({
          userIds: [t.assignedTo!],
          notification: {
            title: 'Deadline changed',
            body: `"${t.title}" in ${project.name} is now due ${t.deadline ? t.deadline.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : 'with no deadline'}`,
            type: 'task-deadline',
            link: taskLink(t.id),
            dedupeKey: `deadline:${t.id}:${stamp}`,
          },
        }))
    );
  });
  return { updatedTasks: touched.length };
}

/** Deadline, priority, instructions and details of a production task */
export async function updateTask(viewer: Viewer, taskId: string, body: Record<string, unknown>): Promise<void> {
  requireManager(viewer);
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!row) throw new HttpError(404, 'Task not found');
  const task = productionTask(row);
  const priority = parsePriority(body.priority);
  const deadline = parseDeadline(body.deadline);
  const details = parseDetails(body.details);
  const set: Partial<typeof tasks.$inferInsert> = {
    ...(priority && { priority }),
    ...(deadline !== undefined && { deadline }),
    ...(body.instructions !== undefined && { description: clean(body.instructions) || null }),
    ...(details && { details: { ...task.details, ...details } }),
  };
  if (!Object.keys(set).length) return;
  const actor = await actorInfo(db, viewer.id);
  await db.transaction(async (tx) => {
    await tx.update(tasks).set({ ...set, updatedAt: new Date() }).where(eq(tasks.id, taskId));
    await recordActivity(tx, { projectId: task.projectId, action: 'task_updated', actor, task, extra: { fields: Object.keys(set) } });
  });
  emitKanbanUpdated({ id: taskId });
}

// ─── Employee actions ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Starts production, or resumes it after a revision request. The row lock makes a second start (double click,
 * second tab) fail instead of opening another session; the status-period trigger starts the clock in the same
 * transaction.
 */
export async function startTask(viewer: Viewer, taskId: string): Promise<void> {
  const actor = await actorInfo(db, viewer.id);
  const task = await db.transaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (t.assignedTo !== viewer.id) throw new HttpError(403, 'This task is not assigned to you');
    if (t.status === 'IN_PROGRESS') throw new HttpError(409, 'This task is already in production');
    if (t.status === 'BACKLOG') throw new HttpError(409, 'This task is waiting for an earlier stage to be approved');
    if (t.status === 'REVIEW') throw new HttpError(409, 'This task is under review');
    if (t.status === 'COMPLETED') throw new HttpError(409, 'This task is already completed');
    if (!(await earlierStepsDone(tx, t))) throw new HttpError(409, 'This task is waiting for an earlier stage to be approved');
    await tx.update(tasks).set({ status: 'IN_PROGRESS', completedAt: null, updatedAt: new Date() }).where(eq(tasks.id, taskId));
    const resumed = t.status === 'REVISION';
    const shoot = t.workflowStep === 'shoot';
    await recordActivity(tx, {
      projectId: t.projectId,
      action: resumed ? 'production_resumed' : shoot ? 'shoot_started' : 'task_started',
      actor,
      task: t,
      fromStatus: t.status,
      toStatus: 'IN_PROGRESS',
    });
    return t;
  });
  await afterChange(task.projectId, actor);
}

/** Uploaded files a submission may carry: uploaded to this task (or its project) by the employee */
async function validateSubmissionFiles(conn: Conn, fileIds: unknown, task: TaskRow, userId: string): Promise<string[]> {
  if (fileIds === undefined || fileIds === null) return [];
  if (!Array.isArray(fileIds) || !fileIds.every(isUuid)) throw new HttpError(400, 'Invalid files');
  const ids = [...new Set(fileIds)];
  if (ids.length > 20) throw new HttpError(400, 'At most 20 files per submission');
  if (!ids.length) return [];
  const rows = await conn
    .select({ id: files.id })
    .from(files)
    .where(and(inArray(files.id, ids), eq(files.projectId, task.projectId), eq(files.uploadedBy, userId)));
  if (rows.length !== ids.length) throw new HttpError(400, 'Some files were not uploaded to this task');
  return ids;
}

export interface SubmitInput {
  content?: unknown;
  fileIds?: unknown;
  externalLink?: unknown;
  storagePath?: unknown;
  handoverConfirmed?: unknown;
  remarks?: unknown;
}

const SUBMIT_ACTIONS: Record<string, string> = { script: 'script_submitted', audio: 'audio_uploaded', video: 'video_uploaded', shoot: 'shoot_completed' };

function parseLink(value: unknown): string | null {
  const v = clean(value, 2000);
  if (!v) return null;
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error();
    return url.toString();
  } catch {
    throw new HttpError(400, 'Links must start with http:// or https://');
  }
}

/** Hands the work in for review as a new version (In Production → In Review) */
export async function submitTask(viewer: Viewer, taskId: string, input: SubmitInput): Promise<{ submissionId: string; version: number }> {
  const actor = await actorInfo(db, viewer.id);
  const result = await db.transaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (t.assignedTo !== viewer.id) throw new HttpError(403, 'This task is not assigned to you');
    if (t.status !== 'IN_PROGRESS') {
      throw new HttpError(409, t.status === 'REVIEW' ? 'This task is already under review' : 'Start the task before submitting it');
    }
    const rule = STEP_RULES[t.workflowStep!];
    const isArtistOnShoot = t.workflowStep === 'shoot' && t.productionRole === 'ARTIST';
    const content = clean(input.content, 200_000) || null;
    const fileIds = await validateSubmissionFiles(tx, input.fileIds, t, viewer.id);
    const externalLink = parseLink(input.externalLink);
    const storagePath = clean(input.storagePath, 1000) || null;
    const remarks = clean(input.remarks, 5000) || null;
    const handoverConfirmed = input.handoverConfirmed === true;
    if (rule.needsDeliverable && !content && !fileIds.length && !externalLink) {
      throw new HttpError(400, rule.submission === 'script' ? 'Add the script text or attach the script file' : 'Attach the file or add a link to it');
    }

    const [{ next }] = await tx
      .select({ next: sql<number>`coalesce(max(${taskSubmissions.version}), 0)::int + 1` })
      .from(taskSubmissions)
      .where(eq(taskSubmissions.taskId, taskId));
    const [submission] = await tx
      .insert(taskSubmissions)
      .values({
        taskId,
        projectId: t.projectId,
        version: next,
        kind: rule.submission,
        content,
        fileIds,
        externalLink,
        storagePath,
        handoverConfirmed,
        remarks,
        submittedBy: viewer.id,
      })
      .returning({ id: taskSubmissions.id, version: taskSubmissions.version });
    await tx.update(tasks).set({ status: 'REVIEW', updatedAt: new Date() }).where(eq(tasks.id, taskId));
    await recordActivity(tx, {
      projectId: t.projectId,
      action: isArtistOnShoot ? 'participation_completed' : SUBMIT_ACTIONS[rule.submission],
      actor,
      task: t,
      fromStatus: 'IN_PROGRESS',
      toStatus: 'REVIEW',
      remarks,
      submissionId: submission.id,
      fileIds,
      extra: { version: submission.version, ...(externalLink && { externalLink }), ...(storagePath && { storagePath }), ...(handoverConfirmed && { handoverConfirmed }) },
    });
    return { submission, task: t, rule, isArtistOnShoot };
  });

  await afterChange(result.task.projectId, actor);
  notifyLater('submission', async () => {
    const [project] = await db.select({ name: projects.projectName }).from(projects).where(eq(projects.id, result.task.projectId)).limit(1);
    const kind = result.rule.submission;
    const title =
      kind === 'script' ? 'Script submitted for review' : kind === 'audio' ? 'Audio submitted' : kind === 'video' ? 'Video submitted' : result.isArtistOnShoot ? 'Shoot participation completed' : 'Shoot completed';
    const ids = [...(await coordinatorIds()), ...(result.task.assignedBy ? [result.task.assignedBy] : [])].filter((id) => id !== viewer.id);
    await notifyUsers(ids, {
      title,
      body: `${actor.name} submitted "${result.task.title}" (v${result.submission.version}) in ${project?.name ?? ''}`,
      type: 'task-submitted',
      link: taskLink(taskId),
      dedupeKey: `submitted:${result.submission.id}`,
    });
  });
  return { submissionId: result.submission.id, version: result.submission.version };
}

/** A blocker, delay or production remark: recorded on the timeline and sent to coordination */
export async function reportNote(viewer: Viewer, taskId: string, input: { note?: unknown; blocker?: unknown }): Promise<void> {
  const note = clean(input.note, 2000);
  if (!note) throw new HttpError(400, 'Write the remark');
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!row) throw new HttpError(404, 'Task not found');
  const task = productionTask(row);
  if (task.assignedTo !== viewer.id && !canManageProduction(viewer.role)) throw new HttpError(403, 'This task is not assigned to you');
  const actor = await actorInfo(db, viewer.id);
  const blocker = input.blocker === true;
  await recordActivity(db, { projectId: task.projectId, action: blocker ? 'blocker_reported' : 'remark_added', actor, task, remarks: note });
  if (blocker) {
    notifyLater('blocker', async () => {
      await notifyUsers((await coordinatorIds()).filter((id) => id !== viewer.id), {
        title: 'Blocker reported',
        body: `${actor.name} on "${task.title}": ${note.slice(0, 140)}`,
        type: 'task-blocker',
        link: taskLink(taskId),
        dedupeKey: `blocker:${taskId}:${Date.now()}`,
      });
    });
  }
}

// ─── Coordination review ────────────────────────────────────────────────────────────────────────────────────────

async function latestSubmission(conn: Conn, taskId: string) {
  const [s] = await conn.select().from(taskSubmissions).where(eq(taskSubmissions.taskId, taskId)).orderBy(desc(taskSubmissions.version)).limit(1);
  return s ?? null;
}

/**
 * Approves the version under review (In Review → Completed). A videographer's shoot needs the footage handover
 * confirmed. Nobody approves their own work.
 *
 * `fromBoard`: the task was moved to Completed on the task board. Completed means approved, so it is the same
 * approval: the latest hand-in (if any) becomes the approved version later stages work from, and everyone is told.
 * Only coordination may do it, never on their own work; moving the card is itself the coordinator's sign-off, so
 * it works from any open status and doesn't ask for a separate handover confirmation.
 */
export async function approveTask(
  viewer: Viewer,
  taskId: string,
  input: { feedback?: unknown; handoverConfirmed?: unknown; fromBoard?: boolean }
): Promise<void> {
  if (input.fromBoard && !canManageProduction(viewer.role)) {
    throw new HttpError(403, 'Only coordination can mark a production task completed, as that approves it');
  }
  requireManager(viewer);
  const fromBoard = input.fromBoard === true;
  const actor = await actorInfo(db, viewer.id);
  const feedback = clean(input.feedback, 5000) || (fromBoard ? 'Marked completed on the task board' : null);
  const outcome = await db.transaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (fromBoard ? t.status === 'COMPLETED' : t.status !== 'REVIEW') throw new HttpError(409, fromBoard ? 'This task is already completed' : 'Only a task in review can be approved');
    if (t.assignedTo === viewer.id) throw new HttpError(403, 'You cannot approve your own work');
    // Stages stay in order: a shoot can't be signed off before its script is approved
    if (fromBoard && !(await earlierStepsDone(tx, t))) throw new HttpError(409, 'Approve the earlier stage of this item first');
    const latest = await latestSubmission(tx, taskId);
    const submission = latest?.reviewStatus === 'PENDING' ? latest : null;
    if (!fromBoard && !submission) throw new HttpError(409, 'There is no submission waiting for review');
    if (submission?.submittedBy === viewer.id) throw new HttpError(403, 'You cannot approve your own work');
    const footage = t.workflowStep === 'shoot' && t.productionRole !== 'ARTIST';
    if (!fromBoard && footage && input.handoverConfirmed !== true) throw new HttpError(400, 'Confirm the footage handover to complete the shoot');

    const now = new Date();
    if (submission) {
      await tx
        .update(taskSubmissions)
        .set({ reviewStatus: 'APPROVED', reviewedBy: viewer.id, reviewedAt: now, feedback })
        .where(eq(taskSubmissions.id, submission.id));
    }
    // A session still open on the task ends with it (the status-period trigger closes the clock)
    await tx.update(tasks).set({ status: 'COMPLETED', completedAt: now, updatedAt: now }).where(eq(tasks.id, taskId));
    if (footage && (fromBoard ? submission?.handoverConfirmed : true)) {
      await recordActivity(tx, { projectId: t.projectId, action: 'footage_handover_confirmed', actor, task: t, submissionId: submission?.id, remarks: feedback });
    }
    const action = STEP_RULES[t.workflowStep!].submission === 'script' ? 'script_approved' : t.workflowStep === 'shoot' ? 'shoot_verified' : 'deliverable_approved';
    await recordActivity(tx, {
      projectId: t.projectId,
      action,
      actor,
      task: t,
      fromStatus: t.status,
      toStatus: 'COMPLETED',
      remarks: feedback,
      submissionId: submission?.id,
      fileIds: submission?.fileIds,
      extra: { ...(submission && { version: submission.version }), ...(fromBoard && { fromBoard: true, withoutSubmission: !submission }) },
    });
    await recordActivity(tx, { projectId: t.projectId, action: 'task_completed', actor, task: t, fromStatus: t.status, toStatus: 'COMPLETED' });
    return { task: t, submission };
  });

  await afterChange(outcome.task.projectId, actor);
  notifyLater('approval', async () => {
    const script = STEP_RULES[outcome.task.workflowStep!].submission === 'script';
    if (outcome.task.assignedTo) {
      await notifyUsers([outcome.task.assignedTo], {
        title: script ? 'Script approved' : outcome.task.workflowStep === 'shoot' ? 'Shoot completion verified' : 'Final deliverable approved',
        body: `${actor.name} approved "${outcome.task.title}"${outcome.submission ? ` (v${outcome.submission.version})` : ''}`,
        type: 'task-approved',
        link: taskLink(taskId),
        dedupeKey: `approved:${outcome.submission?.id ?? `${taskId}:${Date.now()}`}`,
      });
    }
    if (script) await notifyScriptReady(outcome.task, outcome.submission?.id ?? `${taskId}:${Date.now()}`, actor);
  });
}

/**
 * An approved script is the official material of the item's later stages: everyone already on them (videographer,
 * artist, editor) is told it is ready, and each sees it on their own task. People assigned later find it there too.
 */
async function notifyScriptReady(task: TaskRow, submissionId: string, actor: ActorInfo): Promise<void> {
  const [project] = await db
    .select({ name: projects.projectName, workflow: projects.workflow, itemCount: projects.itemCount })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (!project) return;
  const order = orderSteps(project.workflow).map((s) => s.key);
  const later = order.slice(order.indexOf(task.workflowStep ?? '') + 1).filter((k) => isProductionStep(k));
  if (!later.length) return;
  const rows = await db
    .select({ id: tasks.id, title: tasks.title, assignedTo: tasks.assignedTo })
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, task.projectId),
        inArray(tasks.workflowStep, later),
        sql`${tasks.assignedTo} IS NOT NULL`,
        // A single script serves every item of a one-item project; otherwise each item has its own
        project.itemCount > 1 ? sql`coalesce(${tasks.itemNo}, 1) = ${task.itemNo ?? 1}` : undefined
      )
    );
  await notifyMany(
    rows.map((t) => ({
      userIds: [t.assignedTo!],
      notification: {
        title: 'Approved script ready',
        body: `${actor.name} approved the script for "${t.title}" in ${project.name}`,
        type: 'script-ready',
        link: taskLink(t.id),
        dedupeKey: `script-ready:${submissionId}:${t.id}`,
      },
    }))
  );
}

/** Sends the version under review back with feedback (In Review → Revision Required) */
export async function requestRevision(viewer: Viewer, taskId: string, input: { feedback?: unknown }): Promise<void> {
  requireManager(viewer);
  const feedback = clean(input.feedback, 5000);
  if (feedback.length < 3) throw new HttpError(400, 'Write what needs to change');
  const actor = await actorInfo(db, viewer.id);
  const outcome = await db.transaction(async (tx) => {
    const t = await lockTask(tx, taskId);
    if (t.status !== 'REVIEW') throw new HttpError(409, 'Only a task in review can be sent back');
    if (t.assignedTo === viewer.id) throw new HttpError(403, 'You cannot review your own work');
    const submission = await latestSubmission(tx, taskId);
    if (!submission || submission.reviewStatus !== 'PENDING') throw new HttpError(409, 'There is no submission waiting for review');
    const now = new Date();
    await tx
      .update(taskSubmissions)
      .set({ reviewStatus: 'REVISION_REQUESTED', reviewedBy: viewer.id, reviewedAt: now, feedback })
      .where(eq(taskSubmissions.id, submission.id));
    await tx
      .update(tasks)
      .set({ status: 'REVISION', revisionCount: sql`${tasks.revisionCount} + 1`, completedAt: null, updatedAt: now })
      .where(eq(tasks.id, taskId));
    await recordActivity(tx, {
      projectId: t.projectId,
      action: 'revision_requested',
      actor,
      task: t,
      fromStatus: 'REVIEW',
      toStatus: 'REVISION',
      remarks: feedback,
      submissionId: submission.id,
      extra: { version: submission.version, revision: t.revisionCount + 1 },
    });
    return { task: t, submission };
  });
  await afterChange(outcome.task.projectId, actor);
  notifyLater('revision request', async () => {
    if (outcome.task.assignedTo) {
      await notifyUsers([outcome.task.assignedTo], {
        title: 'Revision requested',
        body: `${actor.name} on "${outcome.task.title}" (v${outcome.submission.version}): ${feedback.slice(0, 140)}`,
        type: 'task-revision',
        link: taskLink(taskId),
        dedupeKey: `revision:${outcome.submission.id}`,
      });
    }
  });
}

// ─── Stages ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Skips an optional stage the project doesn't need (script supplied by the client, no editing after a recording):
 * the stage leaves the project's steps and its unstarted tasks go. A stage anyone started or handed in stays.
 */
export async function skipStep(viewer: Viewer, projectId: string, key: string, input: { remarks?: unknown }): Promise<void> {
  requireManager(viewer);
  const [project] = await db
    .select({ workflow: projects.workflow, projectType: projects.projectType })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new HttpError(404, 'Project not found');
  if (!project.workflow.some((s) => s.key === key)) throw new HttpError(404, 'Stage not found');
  if (!isOptionalStep(project.projectType, key)) throw new HttpError(400, `${STEP_LABELS[key] ?? key} is required for this service`);
  if (project.workflow.length < 2) throw new HttpError(400, 'A project needs at least one stage');
  const actor = await actorInfo(db, viewer.id);
  const remarks = clean(input.remarks, 1000) || null;

  await db.transaction(async (tx) => {
    const stepTasks = await tx
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.workflowStep, key)))
      .for('update');
    const ids = stepTasks.map((t) => t.id);
    const worked = ids.length
      ? (
          await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(taskStatusPeriods)
            .where(and(inArray(taskStatusPeriods.taskId, ids), notInArray(taskStatusPeriods.status, ['BACKLOG', 'TO_DO'])))
        )[0].n
      : 0;
    if (worked || stepTasks.some((t) => t.status !== 'BACKLOG' && t.status !== 'TO_DO')) {
      throw new HttpError(409, `${STEP_LABELS[key]} has already been worked on and cannot be skipped`);
    }
    await tx
      .update(projects)
      .set({ workflow: project.workflow.filter((s) => s.key !== key), updatedAt: new Date() })
      .where(eq(projects.id, projectId));
    if (ids.length) await tx.delete(tasks).where(inArray(tasks.id, ids));
    await recordActivity(tx, { projectId, action: 'stage_skipped', actor, remarks, extra: { step: key, stepLabel: STEP_LABELS[key] ?? key } });
  });
  await afterChange(projectId, actor);
}

// ─── Raw data ────────────────────────────────────────────────────────────────────────────────────────────────────

export async function listRawData(projectId: string) {
  return db
    .select({
      id: projectRawData.id,
      kind: projectRawData.kind,
      title: projectRawData.title,
      description: projectRawData.description,
      content: projectRawData.content,
      url: projectRawData.url,
      fileId: projectRawData.fileId,
      fileName: files.filename,
      mimeType: files.mimeType,
      fileSize: files.size,
      uploadedBy: projectRawData.uploadedBy,
      uploaderName: projectRawData.uploaderName,
      uploaderRole: projectRawData.uploaderRole,
      createdAt: projectRawData.createdAt,
    })
    .from(projectRawData)
    .leftJoin(files, eq(files.id, projectRawData.fileId))
    .where(and(eq(projectRawData.projectId, projectId), isNull(projectRawData.deletedAt)))
    .orderBy(desc(projectRawData.createdAt));
}

/** Approved scripts (and other approved hand-ins) of the project: the official material for later stages */
export async function approvedSubmissions(projectId: string, steps?: string[]) {
  const rows = await db
    .select({
      id: taskSubmissions.id,
      taskId: taskSubmissions.taskId,
      taskTitle: tasks.title,
      step: tasks.workflowStep,
      itemNo: tasks.itemNo,
      version: taskSubmissions.version,
      kind: taskSubmissions.kind,
      content: taskSubmissions.content,
      fileIds: taskSubmissions.fileIds,
      externalLink: taskSubmissions.externalLink,
      storagePath: taskSubmissions.storagePath,
      remarks: taskSubmissions.remarks,
      submittedAt: taskSubmissions.submittedAt,
      reviewedAt: taskSubmissions.reviewedAt,
    })
    .from(taskSubmissions)
    .innerJoin(tasks, eq(tasks.id, taskSubmissions.taskId))
    .where(
      and(
        eq(taskSubmissions.projectId, projectId),
        eq(taskSubmissions.reviewStatus, 'APPROVED'),
        steps?.length ? inArray(tasks.workflowStep, steps) : undefined
      )
    )
    .orderBy(asc(tasks.itemNo), asc(tasks.position), desc(taskSubmissions.version));
  return withFiles(rows);
}

/** Replaces each row's fileIds with {id, filename, mimeType, size} */
export async function withFiles<T extends { fileIds: string[] }>(rows: T[]): Promise<Array<T & { files: Array<{ id: string; filename: string; mimeType: string; size: number }> }>> {
  const ids = [...new Set(rows.flatMap((r) => r.fileIds))];
  const found = ids.length
    ? await db.select({ id: files.id, filename: files.filename, mimeType: files.mimeType, size: files.size }).from(files).where(inArray(files.id, ids))
    : [];
  const byId = new Map(found.map((f) => [f.id, f]));
  return rows.map((r) => ({ ...r, files: r.fileIds.map((id) => byId.get(id)).filter((f): f is NonNullable<typeof f> => !!f) }));
}

export const statusLabel = (status: string) => PRODUCTION_STATUS[status]?.label ?? status;
