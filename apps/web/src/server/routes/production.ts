import { Router, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import { and, asc, desc, eq, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { db } from '../db/index';
import { activities, attendance, clients, files, projectRawData, projects, taskSubmissions, tasks, users } from '../db/schema';
import { actAs, authMiddleware, type AuthRequest } from '../lib/auth';
import { HttpError, optionalId, sendError, uuidParam } from '../lib/http';
import { APP_TIMEZONE, todayLocal } from '../lib/crm';
import { MAX_UPLOAD_BYTES, getObject, presignedGetUrl } from '../lib/storage';
import { createFile, saveUpload, uploadKey } from '../services/fileService';
import { milestonesFrom, statusHistory, timingForTasks } from '../lib/taskTiming';
import { orderSteps, STEP_LABELS } from '../../lib/projectWorkflow';
import {
  PENDING_STATUSES,
  PRODUCTION_EXTENSIONS,
  PRODUCTION_FILE_TYPES,
  PRODUCTION_ROLES,
  PRODUCTION_ROLE_LABELS,
  RAW_DATA_KINDS,
  SCRIPT_STEPS,
  STEP_RULES,
  canManageProduction,
  canMonitorProduction,
  isOptionalStep,
  isProductionRole,
  rolesForStep,
} from '../../lib/production';
import {
  actorInfo,
  approveTask,
  approvedSubmissions,
  assignStep,
  canOpenFile,
  canSeeTask,
  listRawData,
  reassignTask,
  recordActivity,
  reportNote,
  requestRevision,
  requireProjectAccess,
  setItemDeadlines,
  setTaskCrew,
  skipStep,
  startTask,
  submitTask,
  updateTask,
  withFiles,
  type Viewer,
} from '../services/production';

const router = Router();
router.use(authMiddleware);
router.param('id', uuidParam);
router.param('taskId', uuidParam);
router.param('fileId', uuidParam);
router.param('rawId', uuidParam);

const PRODUCTION_STEPS = Object.keys(STEP_RULES);
const viewerOf = (req: AuthRequest): Viewer => ({ id: req.user!.id, role: req.user!.role, roles: req.user!.roles });

/** Wraps a handler so thrown HttpErrors become responses */
function handle(fallback: string, fn: (req: AuthRequest, res: Response) => Promise<unknown>) {
  return async (req: AuthRequest, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };
}

function requireMonitor(req: AuthRequest): void {
  if (!actAs(req, canMonitorProduction)) throw new HttpError(403, 'Forbidden');
}

/** Production staff, coordination, admins and BDMs reach this module; clients and unrelated roles don't */
router.use((req: AuthRequest, res, next) => {
  const role = req.user!.role;
  if (role === 'CLIENT') return res.status(403).json({ message: 'Forbidden' });
  // Production Control / Overview ticked under Menu (lib/menuApi.ts): the page works as it does for coordination
  const ticked = (req as AuthRequest & { menuGrant?: string[] }).menuGrant ?? [];
  if (ticked.includes('nav.production.manage')) actAs(req, canManageProduction);
  else if (ticked.includes('nav.production.admin')) actAs(req, canMonitorProduction);
  next();
});

const dayOf = (column: SQL | AnyPgColumn) => sql`(${column} AT TIME ZONE ${APP_TIMEZONE})::date`;

function pageParams(query: AuthRequest['query'], maxSize = 100) {
  const page = Math.max(1, Number.parseInt(String(query.page ?? '1'), 10) || 1);
  const pageSize = Math.min(maxSize, Math.max(1, Number.parseInt(String(query.pageSize ?? '25'), 10) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

const dateParam = (value: unknown, field: string): string | undefined => {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400, `Invalid ${field}`);
  return value;
};

const listParam = (value: unknown): string[] =>
  typeof value === 'string' && value ? value.split(',').map((v) => v.trim()).filter(Boolean) : [];

// ─── Task lists ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Filters shared by the employee task list and the admin views: project, client, status, priority, stage, role,
 * employee, service type and deadline / assigned / completed date ranges.
 */
function taskFilters(req: AuthRequest, scopeToSelf: boolean): SQL[] {
  const q = req.query;
  const where: SQL[] = [inArray(tasks.workflowStep, PRODUCTION_STEPS)];
  if (scopeToSelf) where.push(eq(tasks.assignedTo, req.user!.id));
  const projectId = optionalId(q.projectId, 'projectId');
  const clientId = optionalId(q.clientId, 'clientId');
  const assignedTo = optionalId(q.assignedTo, 'assignedTo');
  if (projectId) where.push(eq(tasks.projectId, projectId));
  if (clientId) where.push(eq(projects.clientId, clientId));
  if (assignedTo && !scopeToSelf) where.push(eq(tasks.assignedTo, assignedTo));
  const statuses = listParam(q.status).flatMap((s) => (s === 'PENDING' ? PENDING_STATUSES : [s]));
  if (statuses.length) where.push(inArray(tasks.status, statuses as never[]));
  if (typeof q.priority === 'string' && q.priority) where.push(eq(tasks.priority, q.priority as never));
  const steps = listParam(q.step);
  if (steps.length) where.push(inArray(tasks.workflowStep, steps));
  const roles = listParam(q.role);
  if (roles.length) where.push(inArray(tasks.productionRole, roles));
  if (typeof q.serviceType === 'string' && q.serviceType) where.push(eq(projects.projectType, q.serviceType));
  if (q.unassigned === '1') where.push(isNull(tasks.assignedTo));
  else if (!scopeToSelf && q.includeUnassigned !== '1') where.push(sql`${tasks.assignedTo} IS NOT NULL`);
  if (q.overdue === '1') where.push(and(lt(tasks.deadline, new Date()), ne(tasks.status, 'COMPLETED'))!);
  if (q.dueToday === '1') where.push(and(sql`${dayOf(tasks.deadline)} = ${todayLocal()}::date`, ne(tasks.status, 'COMPLETED'))!);
  const ranges: Array<[string, SQL | AnyPgColumn]> = [
    ['deadline', tasks.deadline],
    ['assigned', sql`coalesce(${tasks.assignedAt}, ${tasks.createdAt})`],
    ['completed', tasks.completedAt],
    ['created', tasks.createdAt],
  ];
  for (const [name, column] of ranges) {
    const from = dateParam(q[`${name}From`], `${name}From`);
    const to = dateParam(q[`${name}To`], `${name}To`);
    if (from) where.push(sql`${dayOf(column)} >= ${from}::date`);
    if (to) where.push(sql`${dayOf(column)} <= ${to}::date`);
  }
  if (typeof q.q === 'string' && q.q.trim()) {
    const term = `%${q.q.trim().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    where.push(sql`(${tasks.title} ILIKE ${term} OR ${projects.projectName} ILIKE ${term} OR ${clients.companyName} ILIKE ${term})`);
  }
  return where;
}

const taskListColumns = {
  id: tasks.id,
  title: tasks.title,
  status: tasks.status,
  priority: tasks.priority,
  deadline: tasks.deadline,
  workflowStep: tasks.workflowStep,
  itemNo: tasks.itemNo,
  productionRole: tasks.productionRole,
  revisionCount: tasks.revisionCount,
  assignedAt: tasks.assignedAt,
  completedAt: tasks.completedAt,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
  projectId: tasks.projectId,
  projectName: projects.projectName,
  projectType: projects.projectType,
  clientId: projects.clientId,
  clientName: clients.companyName,
  assignedTo: tasks.assignedTo,
  assigneeName: users.name,
  assigneeRole: users.role,
};

async function listTasks(req: AuthRequest, scopeToSelf: boolean) {
  const where = and(...taskFilters(req, scopeToSelf));
  const { page, pageSize, offset } = pageParams(req.query);
  const base = () =>
    db
      .select(taskListColumns)
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(clients, eq(clients.id, projects.clientId))
      .leftJoin(users, eq(users.id, tasks.assignedTo));
  const [rows, [{ total }]] = await Promise.all([
    base()
      .where(where)
      .orderBy(
        sql`CASE ${tasks.status} WHEN 'IN_PROGRESS' THEN 0 WHEN 'REVISION' THEN 1 WHEN 'TO_DO' THEN 2 WHEN 'REVIEW' THEN 3 WHEN 'BACKLOG' THEN 4 ELSE 5 END`,
        sql`${tasks.deadline} ASC NULLS LAST`,
        desc(tasks.updatedAt)
      )
      .limit(pageSize)
      .offset(offset),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(clients, eq(clients.id, projects.clientId))
      .leftJoin(users, eq(users.id, tasks.assignedTo))
      .where(where),
  ]);
  const timing = await timingForTasks(rows.map((r) => r.id));
  return { rows: rows.map((r) => ({ ...r, timeTracking: timing.get(r.id) })), total, page, pageSize };
}

/** Counts behind a dashboard, for one employee or for everyone */
async function taskCounts(assignedTo?: string) {
  const today = todayLocal();
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      pending: sql<number>`count(*) FILTER (WHERE ${tasks.status} IN ('BACKLOG', 'TO_DO'))::int`,
      ongoing: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'IN_PROGRESS')::int`,
      inReview: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'REVIEW')::int`,
      revision: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'REVISION')::int`,
      completed: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'COMPLETED')::int`,
      overdue: sql<number>`count(*) FILTER (WHERE ${tasks.status} <> 'COMPLETED' AND ${tasks.deadline} < now())::int`,
      dueToday: sql<number>`count(*) FILTER (WHERE ${tasks.status} <> 'COMPLETED' AND ${dayOf(tasks.deadline)} = ${today}::date)::int`,
    })
    .from(tasks)
    .where(and(inArray(tasks.workflowStep, PRODUCTION_STEPS), assignedTo ? eq(tasks.assignedTo, assignedTo) : sql`${tasks.assignedTo} IS NOT NULL`));
  return row;
}

/** Summed In Production / In Review time of the tasks a user holds (or of every production task) */
async function trackedTime(assignedTo?: string) {
  const { rows } = await db.execute<{ productionMs: number; reviewMs: number }>(sql`
    SELECT
      coalesce(sum(extract(epoch FROM (coalesce(p.ended_at, now()) - p.started_at)) * 1000) FILTER (WHERE p.status = 'IN_PROGRESS'), 0)::float8 AS "productionMs",
      coalesce(sum(extract(epoch FROM (coalesce(p.ended_at, now()) - p.started_at)) * 1000) FILTER (WHERE p.status = 'REVIEW'), 0)::float8 AS "reviewMs"
    FROM task_status_periods p JOIN tasks t ON t.id = p.task_id
    WHERE t.workflow_step IN (${sql.join(PRODUCTION_STEPS.map((s) => sql`${s}`), sql`, `)})
      ${assignedTo ? sql`AND t.assigned_to = ${assignedTo}` : sql``}`);
  return { productionMs: Math.round(Number(rows[0]?.productionMs ?? 0)), reviewMs: Math.round(Number(rows[0]?.reviewMs ?? 0)) };
}

async function todayAttendance(userId: string) {
  const [row] = await db
    .select({ status: attendance.status, checkInAt: attendance.checkInAt, checkOutAt: attendance.checkOutAt, date: attendance.date })
    .from(attendance)
    .where(and(eq(attendance.userId, userId), eq(attendance.date, todayLocal())))
    .limit(1);
  return row ?? null;
}

/** The signed-in employee's production dashboard */
router.get(
  '/me/dashboard',
  handle('Failed to load your dashboard', async (req, res) => {
    const userId = req.user!.id;
    const [counts, time, att, active] = await Promise.all([
      taskCounts(userId),
      trackedTime(userId),
      todayAttendance(userId),
      db
        .select(taskListColumns)
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(clients, eq(clients.id, projects.clientId))
        .leftJoin(users, eq(users.id, tasks.assignedTo))
        .where(and(eq(tasks.assignedTo, userId), eq(tasks.status, 'IN_PROGRESS'), inArray(tasks.workflowStep, PRODUCTION_STEPS)))
        .orderBy(desc(tasks.updatedAt)),
    ]);
    const timing = await timingForTasks(active.map((t) => t.id));
    res.json({
      role: req.user!.mainRole,
      roleLabel: PRODUCTION_ROLE_LABELS[req.user!.mainRole] ?? req.user!.mainRole,
      counts,
      time,
      attendance: att,
      activeTasks: active.map((t) => ({ ...t, timeTracking: timing.get(t.id) })),
    });
  })
);

/** Tasks: an employee's own, or (coordination and admins) every production task */
router.get(
  '/tasks',
  handle('Failed to load tasks', async (req, res) => {
    const all = req.query.scope === 'all';
    if (all) requireMonitor(req);
    res.json(await listTasks(req, !all));
  })
);

// ─── One task ───────────────────────────────────────────────────────────────────────────────────────────────────

async function submissionsOf(taskId: string) {
  const rows = await db
    .select({
      id: taskSubmissions.id,
      version: taskSubmissions.version,
      kind: taskSubmissions.kind,
      content: taskSubmissions.content,
      fileIds: taskSubmissions.fileIds,
      externalLink: taskSubmissions.externalLink,
      storagePath: taskSubmissions.storagePath,
      handoverConfirmed: taskSubmissions.handoverConfirmed,
      remarks: taskSubmissions.remarks,
      submittedBy: taskSubmissions.submittedBy,
      submitterName: sql<string | null>`(SELECT name FROM users WHERE id = ${taskSubmissions.submittedBy})`,
      submittedAt: taskSubmissions.submittedAt,
      reviewStatus: taskSubmissions.reviewStatus,
      reviewedBy: taskSubmissions.reviewedBy,
      reviewerName: sql<string | null>`(SELECT name FROM users WHERE id = ${taskSubmissions.reviewedBy})`,
      reviewedAt: taskSubmissions.reviewedAt,
      feedback: taskSubmissions.feedback,
    })
    .from(taskSubmissions)
    .where(eq(taskSubmissions.taskId, taskId))
    .orderBy(desc(taskSubmissions.version));
  return withFiles(rows);
}

/**
 * Everything an employee needs for a task: the project and client, client raw data, the approved script and the
 * approved work of earlier stages for the same item (recordings, shoot footage location), instructions, deadline,
 * every submitted version with coordination's feedback, the time tracking and the task's activity.
 */
router.get(
  '/tasks/:taskId',
  handle('Failed to load the task', async (req, res) => {
    const viewer = viewerOf(req);
    const [row] = await db.select().from(tasks).where(eq(tasks.id, req.params.taskId as string)).limit(1);
    if (!row || !row.projectId || !row.workflowStep || !STEP_RULES[row.workflowStep]) throw new HttpError(404, 'Task not found');
    const task = { ...row, projectId: row.projectId, workflowStep: row.workflowStep };
    if (!canSeeTask(viewer, task)) throw new HttpError(403, 'This task is not assigned to you');

    const [project] = await db
      .select({
        id: projects.id,
        projectName: projects.projectName,
        projectType: projects.projectType,
        projectStatus: projects.projectStatus,
        description: projects.description,
        startDate: projects.startDate,
        endDate: projects.endDate,
        itemCount: projects.itemCount,
        itemLabel: projects.itemLabel,
        workflow: projects.workflow,
        clientName: clients.companyName,
        clientContact: clients.contactName,
      })
      .from(projects)
      .innerJoin(clients, eq(clients.id, projects.clientId))
      .where(eq(projects.id, task.projectId))
      .limit(1);

    const order = orderSteps(project.workflow).map((s) => s.key);
    const earlier = order.slice(0, Math.max(0, order.indexOf(task.workflowStep)));
    const [people, timing, history, submissions, rawData, approved, taskActivity] = await Promise.all([
      db
        .select({ id: users.id, name: users.name, role: users.role })
        .from(users)
        .where(inArray(users.id, [task.assignedTo, task.assignedBy].filter((v): v is string => !!v).concat('00000000-0000-0000-0000-000000000000'))),
      timingForTasks([task.id]),
      statusHistory(task.id),
      submissionsOf(task.id),
      listRawData(task.projectId),
      approvedSubmissions(task.projectId, [...new Set([...SCRIPT_STEPS, ...earlier])]),
      db
        .select({ id: activities.id, action: activities.action, metadata: activities.metadata, createdAt: activities.createdAt, actorId: activities.actorId })
        .from(activities)
        .where(eq(activities.entityId, task.id))
        .orderBy(desc(activities.createdAt))
        .limit(100),
    ]);
    const person = (id: string | null) => people.find((p) => p.id === id) ?? null;
    const sameItem = (a: { itemNo: number | null; step: string | null }) => (a.itemNo ?? 1) === (task.itemNo ?? 1) || (a.step && SCRIPT_STEPS.includes(a.step) && project.itemCount === 1);
    const manager = canManageProduction(viewer.role);
    const mine = task.assignedTo === viewer.id;

    res.json({
      task: { ...task, stepLabel: STEP_LABELS[task.workflowStep], rule: STEP_RULES[task.workflowStep] },
      assignee: person(task.assignedTo),
      assignedBy: person(task.assignedBy),
      project,
      rawData,
      approvedScripts: approved.filter((a) => a.step && SCRIPT_STEPS.includes(a.step) && sameItem(a)),
      upstream: approved.filter((a) => a.step && !SCRIPT_STEPS.includes(a.step) && earlier.includes(a.step) && (a.itemNo ?? 1) === (task.itemNo ?? 1)),
      submissions,
      timeTracking: timing.get(task.id),
      statusHistory: history,
      milestones: milestonesFrom(history, task),
      activity: taskActivity,
      can: {
        start: mine && (task.status === 'TO_DO' || task.status === 'REVISION'),
        submit: mine && task.status === 'IN_PROGRESS',
        review: manager && task.status === 'REVIEW' && !mine,
        manage: manager,
        report: mine || manager,
      },
    });
  })
);

router.post(
  '/tasks/:taskId/start',
  handle('Failed to start the task', async (req, res) => {
    await startTask(viewerOf(req), req.params.taskId as string);
    res.json({ ok: true });
  })
);

router.post(
  '/tasks/:taskId/submit',
  handle('Failed to submit', async (req, res) => {
    res.status(201).json(await submitTask(viewerOf(req), req.params.taskId as string, req.body ?? {}));
  })
);

router.post(
  '/tasks/:taskId/notes',
  handle('Failed to add the remark', async (req, res) => {
    await reportNote(viewerOf(req), req.params.taskId as string, req.body ?? {});
    res.status(201).json({ ok: true });
  })
);

router.post(
  '/tasks/:taskId/approve',
  handle('Failed to approve', async (req, res) => {
    await approveTask(viewerOf(req), req.params.taskId as string, req.body ?? {});
    res.json({ ok: true });
  })
);

router.post(
  '/tasks/:taskId/request-revision',
  handle('Failed to request a revision', async (req, res) => {
    await requestRevision(viewerOf(req), req.params.taskId as string, req.body ?? {});
    res.json({ ok: true });
  })
);

router.post(
  '/tasks/:taskId/reassign',
  handle('Failed to reassign', async (req, res) => {
    await reassignTask(viewerOf(req), req.params.taskId as string, req.body ?? {});
    res.json({ ok: true });
  })
);

/** Who works a task's item of its step: the main role and, on a shoot, the artist when the video needs one */
router.put(
  '/tasks/:taskId/crew',
  handle('Failed to update the assignment', async (req, res) => {
    await setTaskCrew(viewerOf(req), req.params.taskId as string, req.body ?? {});
    res.json({ ok: true });
  })
);

router.patch(
  '/tasks/:taskId',
  handle('Failed to update the task', async (req, res) => {
    await updateTask(viewerOf(req), req.params.taskId as string, req.body ?? {});
    res.json({ ok: true });
  })
);

// ─── Employees (assignment) ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Production employees with today's attendance and their workload, for choosing who gets a task.
 * `step` narrows to the roles that can work it; `roles` to given roles.
 */
router.get(
  '/employees',
  handle('Failed to load employees', async (req, res) => {
    requireMonitor(req);
    const step = typeof req.query.step === 'string' ? req.query.step : '';
    const roles = step ? rolesForStep(step) : listParam(req.query.roles).filter(isProductionRole);
    const wanted = roles.length ? roles : [...PRODUCTION_ROLES];
    const today = todayLocal();
    const { rows } = await db.execute<Record<string, unknown>>(sql`
      SELECT u.id, u.name, u.role, u.is_active AS "isActive",
        a.status AS "attendanceStatus", a.check_in_at AS "checkInAt", a.check_out_at AS "checkOutAt",
        count(t.id)::int AS total,
        count(t.id) FILTER (WHERE t.status IN ('BACKLOG', 'TO_DO'))::int AS pending,
        count(t.id) FILTER (WHERE t.status = 'IN_PROGRESS')::int AS ongoing,
        count(t.id) FILTER (WHERE t.status = 'REVIEW')::int AS "inReview",
        count(t.id) FILTER (WHERE t.status = 'REVISION')::int AS revision,
        count(t.id) FILTER (WHERE t.status = 'COMPLETED')::int AS completed,
        count(t.id) FILTER (WHERE t.status <> 'COMPLETED' AND t.deadline < now())::int AS overdue,
        count(t.id) FILTER (WHERE t.status NOT IN ('COMPLETED', 'REVIEW'))::int AS workload
      FROM users u
      LEFT JOIN attendance a ON a.user_id = u.id AND a.date = ${today}::date
      LEFT JOIN tasks t ON t.assigned_to = u.id AND t.workflow_step IN (${sql.join(PRODUCTION_STEPS.map((s) => sql`${s}`), sql`, `)})
      WHERE u.role IN (${sql.join(wanted.map((r) => sql`${r}`), sql`, `)}) AND u.is_active
      GROUP BY u.id, a.status, a.check_in_at, a.check_out_at
      ORDER BY (a.check_in_at IS NOT NULL AND a.check_out_at IS NULL) DESC, count(t.id) FILTER (WHERE t.status NOT IN ('COMPLETED', 'REVIEW')) ASC, u.name`);
    res.json(
      rows.map((r) => ({
        ...r,
        roleLabel: PRODUCTION_ROLE_LABELS[r.role as string] ?? r.role,
        available: !!r.checkInAt && !r.checkOutAt && r.attendanceStatus !== 'LEAVE' && r.attendanceStatus !== 'ABSENT',
      }))
    );
  })
);

// ─── Projects ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Production projects with progress, current stage and what is waiting on coordination */
router.get(
  '/projects',
  handle('Failed to load projects', async (req, res) => {
    requireMonitor(req);
    const { page, pageSize, offset } = pageParams(req.query);
    const where: SQL[] = [sql`EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = ${projects.id} AND t.workflow_step IN (${sql.join(PRODUCTION_STEPS.map((s) => sql`${s}`), sql`, `)}))`];
    if (typeof req.query.status === 'string' && req.query.status) where.push(eq(projects.projectStatus, req.query.status as never));
    if (typeof req.query.serviceType === 'string' && req.query.serviceType) where.push(eq(projects.projectType, req.query.serviceType));
    const clientId = optionalId(req.query.clientId, 'clientId');
    if (clientId) where.push(eq(projects.clientId, clientId));
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      const term = `%${req.query.q.trim().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
      where.push(sql`(${projects.projectName} ILIKE ${term} OR ${clients.companyName} ILIKE ${term})`);
    }
    const stepList = sql.join(PRODUCTION_STEPS.map((s) => sql`${s}`), sql`, `);
    const [rows, [{ total }]] = await Promise.all([
      db
        .select({
          id: projects.id,
          projectName: projects.projectName,
          projectType: projects.projectType,
          projectStatus: projects.projectStatus,
          clientName: clients.companyName,
          endDate: projects.endDate,
          workflow: projects.workflow,
          itemCount: projects.itemCount,
          itemLabel: projects.itemLabel,
          totalTasks: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.project_id = ${projects.id} AND t.workflow_step IN (${stepList}))`,
          completedTasks: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.project_id = ${projects.id} AND t.workflow_step IN (${stepList}) AND t.status = 'COMPLETED')`,
          awaitingReview: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.project_id = ${projects.id} AND t.workflow_step IN (${stepList}) AND t.status = 'REVIEW')`,
          unassigned: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.project_id = ${projects.id} AND t.workflow_step IN (${stepList}) AND t.assigned_to IS NULL AND t.status <> 'COMPLETED')`,
          overdue: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.project_id = ${projects.id} AND t.workflow_step IN (${stepList}) AND t.status <> 'COMPLETED' AND t.deadline < now())`,
          updatedAt: projects.updatedAt,
        })
        .from(projects)
        .innerJoin(clients, eq(clients.id, projects.clientId))
        .where(and(...where))
        .orderBy(sql`CASE ${projects.projectStatus} WHEN 'ACTIVE' THEN 0 WHEN 'ON_HOLD' THEN 1 ELSE 2 END`, sql`${projects.endDate} ASC NULLS LAST`, desc(projects.updatedAt))
        .limit(pageSize)
        .offset(offset),
      db.select({ total: sql<number>`count(*)::int` }).from(projects).innerJoin(clients, eq(clients.id, projects.clientId)).where(and(...where)),
    ]);
    res.json({
      rows: rows.map((p) => {
        const steps = orderSteps(p.workflow);
        const current = steps.find((s) => s.status !== 'DONE');
        return {
          ...p,
          completion: p.totalTasks ? Math.round((p.completedTasks / p.totalTasks) * 100) : 0,
          currentStage: current ? { key: current.key, label: STEP_LABELS[current.key] ?? current.label } : null,
        };
      }),
      total,
      page,
      pageSize,
    });
  })
);

/** Next thing a stage's task needs, as coordination reads it */
function nextAction(t: { status: string; assigneeName: string | null; assignedTo: string | null }, stepLabel: string, waitingFor: string | null, role: string) {
  if (!t.assignedTo) return { who: 'coordinator', text: `Assign a ${PRODUCTION_ROLE_LABELS[role] ?? role}` };
  switch (t.status) {
    case 'BACKLOG':
      return { who: 'system', text: waitingFor ? `Waiting for ${waitingFor}` : 'Waiting for an earlier stage' };
    case 'TO_DO':
      return { who: 'employee', text: `${t.assigneeName} to start` };
    case 'IN_PROGRESS':
      return { who: 'employee', text: `${t.assigneeName} is working on it` };
    case 'REVIEW':
      return { who: 'coordinator', text: `Review the ${stepLabel.toLowerCase()} submission` };
    case 'REVISION':
      return { who: 'employee', text: `${t.assigneeName} to revise` };
    default:
      return { who: 'none', text: 'Done' };
  }
}

/**
 * The project's production pipeline: each stage with its tasks (employee, status, live durations, revisions,
 * deadline, latest submission) and the next action, so coordination runs the whole project from one screen.
 */
/** Each item's own delivery deadline in a bulk order: { "1": "2026-12-20", "2": null } */
router.put(
  '/projects/:id/item-deadlines',
  handle('Failed to save the deadlines', async (req, res) => {
    res.json(await setItemDeadlines(viewerOf(req), req.params.id as string, req.body?.deadlines));
  })
);

router.get(
  '/projects/:id/pipeline',
  handle('Failed to load the pipeline', async (req, res) => {
    const viewer = viewerOf(req);
    const access = await requireProjectAccess(viewer, req.params.id as string, ['manage', 'monitor']);
    const projectId = req.params.id as string;
    const [project] = await db
      .select({
        id: projects.id,
        projectName: projects.projectName,
        projectType: projects.projectType,
        projectStatus: projects.projectStatus,
        workflow: projects.workflow,
        itemCount: projects.itemCount,
        itemLabel: projects.itemLabel,
        endDate: projects.endDate,
        itemDeadlines: projects.itemDeadlines,
        clientName: clients.companyName,
      })
      .from(projects)
      .innerJoin(clients, eq(clients.id, projects.clientId))
      .where(eq(projects.id, projectId))
      .limit(1);

    const rows = await db
      .select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        priority: tasks.priority,
        deadline: tasks.deadline,
        workflowStep: tasks.workflowStep,
        itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)`,
        productionRole: tasks.productionRole,
        revisionCount: tasks.revisionCount,
        assignedTo: tasks.assignedTo,
        assigneeName: users.name,
        assignedAt: tasks.assignedAt,
        completedAt: tasks.completedAt,
        details: tasks.details,
        description: tasks.description,
        latestVersion: sql<number | null>`(SELECT max(version) FROM task_submissions s WHERE s.task_id = ${tasks.id})`,
        latestSubmittedAt: sql<string | null>`(SELECT max(submitted_at) FROM task_submissions s WHERE s.task_id = ${tasks.id})`,
        submissionCount: sql<number>`(SELECT count(*)::int FROM task_submissions s WHERE s.task_id = ${tasks.id})`,
      })
      .from(tasks)
      .leftJoin(users, eq(users.id, tasks.assignedTo))
      .where(and(eq(tasks.projectId, projectId), inArray(tasks.workflowStep, PRODUCTION_STEPS)))
      .orderBy(asc(sql`coalesce(${tasks.itemNo}, 1)`), asc(tasks.position));
    const timing = await timingForTasks(rows.map((r) => r.id));

    const steps = orderSteps(project.workflow).filter((s) => STEP_RULES[s.key]);
    const stages = steps.map((s, i) => {
      const rule = STEP_RULES[s.key];
      const label = STEP_LABELS[s.key] ?? s.label;
      const prev = i > 0 ? STEP_LABELS[steps[i - 1].key] : null;
      const stageTasks = rows
        .filter((r) => r.workflowStep === s.key)
        .map((r) => ({
          ...r,
          roleLabel: PRODUCTION_ROLE_LABELS[r.productionRole ?? rule.role] ?? r.productionRole,
          timeTracking: timing.get(r.id),
          next: nextAction(r, label, prev, r.productionRole ?? rule.role),
        }));
      const worked = stageTasks.some((t) => t.status !== 'BACKLOG' && t.status !== 'TO_DO') || stageTasks.some((t) => t.submissionCount > 0);
      return {
        key: s.key,
        label,
        status: s.status,
        role: rule.role,
        roleLabel: PRODUCTION_ROLE_LABELS[rule.role],
        extraRoles: rule.extraRoles ?? [],
        submission: rule.submission,
        optional: isOptionalStep(project.projectType, s.key),
        canSkip: access === 'manage' && isOptionalStep(project.projectType, s.key) && !worked && steps.length > 1,
        tasks: stageTasks,
        pendingApprovals: stageTasks.filter((t) => t.status === 'REVIEW').length,
        revisions: stageTasks.reduce((sum, t) => sum + t.revisionCount, 0),
        productionMs: stageTasks.reduce((sum, t) => sum + (t.timeTracking?.inProgressMs ?? 0), 0),
        reviewMs: stageTasks.reduce((sum, t) => sum + (t.timeTracking?.reviewMs ?? 0), 0),
      };
    });
    const total = rows.length;
    const completed = rows.filter((r) => r.status === 'COMPLETED').length;
    const current = stages.find((s) => s.status !== 'DONE') ?? null;
    res.json({
      project,
      access,
      stages,
      currentStage: current ? { key: current.key, label: current.label } : null,
      completion: total ? Math.round((completed / total) * 100) : 0,
      pendingApprovals: rows.filter((r) => r.status === 'REVIEW').length,
      asOf: new Date().toISOString(),
      otherSteps: orderSteps(project.workflow).filter((s) => !STEP_RULES[s.key]).map((s) => ({ key: s.key, label: s.label, status: s.status })),
    });
  })
);

router.post(
  '/projects/:id/assign',
  handle('Failed to assign', async (req, res) => {
    const body = req.body ?? {};
    const itemNos = Array.isArray(body.itemNos) ? body.itemNos.map(Number) : undefined;
    res.status(201).json(await assignStep(viewerOf(req), req.params.id as string, { ...body, itemNos }));
  })
);

router.post(
  '/projects/:id/steps/:key/skip',
  handle('Failed to skip the stage', async (req, res) => {
    await skipStep(viewerOf(req), req.params.id as string, req.params.key as string, req.body ?? {});
    res.json({ ok: true });
  })
);

/** The project's activity timeline, newest first (coordination and admins) */
router.get(
  '/projects/:id/activity',
  handle('Failed to load the activity', async (req, res) => {
    await requireProjectAccess(viewerOf(req), req.params.id as string, ['manage', 'monitor']);
    const { page, pageSize, offset } = pageParams(req.query, 200);
    const where = eq(activities.projectId, req.params.id as string);
    const [rows, [{ total }]] = await Promise.all([
      db
        .select({ id: activities.id, action: activities.action, metadata: activities.metadata, actorId: activities.actorId, createdAt: activities.createdAt })
        .from(activities)
        .where(where)
        .orderBy(desc(activities.createdAt))
        .limit(pageSize)
        .offset(offset),
      db.select({ total: sql<number>`count(*)::int` }).from(activities).where(where),
    ]);
    res.json({ rows, total, page, pageSize });
  })
);

// ─── Client raw data ────────────────────────────────────────────────────────────────────────────────────────────

router.get(
  '/projects/:id/raw-data',
  handle('Failed to load client raw data', async (req, res) => {
    const access = await requireProjectAccess(viewerOf(req), req.params.id as string);
    res.json({ items: await listRawData(req.params.id as string), canEdit: access === 'manage' || access === 'bdm' });
  })
);

const RAW_KINDS = RAW_DATA_KINDS.map((k) => k.key as string);

router.post(
  '/projects/:id/raw-data',
  handle('Failed to add client raw data', async (req, res) => {
    const viewer = viewerOf(req);
    const projectId = req.params.id as string;
    await requireProjectAccess(viewer, projectId, ['manage', 'bdm']);
    const b = req.body ?? {};
    const kind = typeof b.kind === 'string' && RAW_KINDS.includes(b.kind) ? b.kind : null;
    if (!kind) throw new HttpError(400, 'Choose what kind of material this is');
    const title = typeof b.title === 'string' ? b.title.trim().slice(0, 200) : '';
    if (!title) throw new HttpError(400, 'Give it a title');
    const content = typeof b.content === 'string' ? b.content.trim().slice(0, 100_000) || null : null;
    const description = typeof b.description === 'string' ? b.description.trim().slice(0, 5000) || null : null;
    let url: string | null = null;
    if (typeof b.url === 'string' && b.url.trim()) {
      try {
        const u = new URL(b.url.trim());
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error();
        url = u.toString();
      } catch {
        throw new HttpError(400, 'Links must start with http:// or https://');
      }
    }
    const fileId = optionalId(b.fileId, 'fileId') ?? null;
    if (fileId) {
      const [f] = await db.select({ projectId: files.projectId, uploadedBy: files.uploadedBy }).from(files).where(eq(files.id, fileId)).limit(1);
      if (!f || f.projectId !== projectId || f.uploadedBy !== viewer.id) throw new HttpError(400, 'Upload the file to this project first');
    }
    if (!content && !url && !fileId && !description) throw new HttpError(400, 'Add a file, a link or some text');
    const actor = await actorInfo(db, viewer.id);
    const [row] = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(projectRawData)
        .values({ projectId, kind, title, description, content, url, fileId, uploadedBy: viewer.id, uploaderName: actor.name, uploaderRole: actor.role })
        .returning({ id: projectRawData.id });
      await recordActivity(tx, {
        projectId,
        action: 'raw_data_uploaded',
        actor,
        remarks: description,
        fileIds: fileId ? [fileId] : [],
        extra: { rawDataId: inserted[0].id, kind, title, ...(url && { url }) },
      });
      return inserted;
    });
    res.status(201).json({ id: row.id });
  })
);

router.delete(
  '/raw-data/:rawId',
  handle('Failed to remove the item', async (req, res) => {
    const viewer = viewerOf(req);
    const [row] = await db.select().from(projectRawData).where(and(eq(projectRawData.id, req.params.rawId as string), isNull(projectRawData.deletedAt))).limit(1);
    if (!row) throw new HttpError(404, 'Item not found');
    const access = await requireProjectAccess(viewer, row.projectId, ['manage', 'bdm']);
    if (access === 'bdm' && row.uploadedBy !== viewer.id) throw new HttpError(403, 'You can only remove what you added');
    const actor = await actorInfo(db, viewer.id);
    await db.transaction(async (tx) => {
      await tx.update(projectRawData).set({ deletedAt: new Date(), deletedBy: viewer.id }).where(eq(projectRawData.id, row.id));
      await recordActivity(tx, { projectId: row.projectId, action: 'raw_data_removed', actor, extra: { rawDataId: row.id, title: row.title, kind: row.kind } });
    });
    res.json({ ok: true });
  })
);

// ─── Files ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Production files (raw data, scripts, recordings, edited videos) go to the existing file storage, never into the
 * database. Vercel caps request bodies near 4.5 MB; a local server takes up to PRODUCTION_UPLOAD_MB (default 200 MB).
 * Raw shoot footage is not uploaded at all: shoots record where it is stored.
 */
const PRODUCTION_UPLOAD_BYTES = process.env.VERCEL
  ? MAX_UPLOAD_BYTES
  : Math.max(MAX_UPLOAD_BYTES, (Number(process.env.PRODUCTION_UPLOAD_MB) || 200) * 1024 * 1024);

const MIME_FAMILY: Record<string, string> = Object.fromEntries(
  Object.entries(PRODUCTION_FILE_TYPES).flatMap(([family, exts]) => exts.map((e) => [e, family]))
);

function mimeMatches(ext: string, mime: string): boolean {
  const family = MIME_FAMILY[ext];
  if (!family) return false;
  if (mime === 'application/octet-stream' || !mime) return true;
  if (family === 'document') return !/^(audio|video|image)\//.test(mime);
  return mime.startsWith(`${family}/`) || (family === 'audio' && mime === 'video/ogg') || (family === 'video' && mime === 'application/mp4');
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PRODUCTION_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, PRODUCTION_EXTENSIONS.includes(ext) && mimeMatches(ext, file.mimetype));
  },
});

/** The name as shown and downloaded: no folders, control characters or quotes, at most 180 characters */
export function safeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>|:*?/\\]+/g, '_').replace(/^\.+/, '').trim();
  const ext = path.extname(cleaned).slice(0, 10);
  const stem = cleaned.slice(0, cleaned.length - ext.length).slice(0, 170);
  return `${stem || 'file'}${ext}`;
}

router.post('/files', (req: AuthRequest, res: Response) => {
  upload.single('file')(req, res, async (err: unknown) => {
    try {
      if (err) {
        const code = (err as { code?: string }).code;
        if (code === 'LIMIT_FILE_SIZE') throw new HttpError(413, `Files can be up to ${Math.round(PRODUCTION_UPLOAD_BYTES / 1024 / 1024)} MB`);
        throw new HttpError(400, 'Upload failed');
      }
      if (!req.file) throw new HttpError(400, `Choose a file (${PRODUCTION_EXTENSIONS.join(', ')})`);
      const viewer = viewerOf(req);
      const projectId = optionalId(req.body?.projectId, 'projectId');
      const taskId = optionalId(req.body?.taskId, 'taskId');
      if (!projectId) throw new HttpError(400, 'projectId is required');
      if (taskId) {
        const [task] = await db.select({ projectId: tasks.projectId, assignedTo: tasks.assignedTo, status: tasks.status }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
        if (!task || task.projectId !== projectId) throw new HttpError(404, 'Task not found');
        if (task.assignedTo !== viewer.id) throw new HttpError(403, 'This task is not assigned to you');
        if (task.status !== 'IN_PROGRESS') throw new HttpError(409, 'Start the task before uploading its files');
      } else {
        await requireProjectAccess(viewer, projectId, ['manage', 'bdm']);
      }
      const filename = safeFilename(req.file.originalname);
      const { url, storageKey } = await saveUpload(req.file.buffer, filename, req.file.mimetype);
      const { id } = await createFile({
        filename,
        mimeType: req.file.mimetype || 'application/octet-stream',
        size: req.file.size,
        url,
        storageKey,
        projectId,
        taskId,
        uploadedBy: viewer.id,
      });
      res.status(201).json({ id, filename, mimeType: req.file.mimetype, size: req.file.size });
    } catch (e) {
      sendError(res, e, 'Upload failed');
    }
  });
});

async function openableFile(req: AuthRequest) {
  const { ok, file } = await canOpenFile(viewerOf(req), req.params.fileId as string);
  if (!file) throw new HttpError(404, 'File not found');
  if (!ok) throw new HttpError(403, 'You do not have access to this file');
  return file;
}

/** Streams a file the viewer may open: inline for preview / playback, or as a download with ?download=1 */
router.get(
  '/files/:fileId',
  handle('Failed to load the file', async (req, res) => {
    const file = await openableFile(req);
    const stored = await getObject(uploadKey(file.storageKey));
    if (!stored) throw new HttpError(404, 'File not found in storage');
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    res.set({
      'Content-Type': file.mimeType || stored.contentType || 'application/octet-stream',
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${disposition}; filename="${safeFilename(file.filename).replace(/[^\w.\- ]+/g, '_')}"`,
      ...(stored.size && { 'Content-Length': String(stored.size) }),
    });
    stored.stream.pipe(res);
  })
);

/** A short-lived direct link for playing large audio / video (R2); null locally, where the page fetches the file */
router.get(
  '/files/:fileId/link',
  handle('Failed to load the file', async (req, res) => {
    const file = await openableFile(req);
    res.json({ url: await presignedGetUrl(uploadKey(file.storageKey), 3600, file.mimeType), filename: file.filename, mimeType: file.mimeType });
  })
);

// ─── Admin overview ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Everything production for admins and coordination: totals, role-wise performance, each employee's workload and
 * attendance, running timers, overdue and awaiting-review tasks, project completion and recent deliverables.
 * Filters: employee, role, project, client, status, service type and a date range (tasks created in it).
 */
router.get(
  '/overview',
  handle('Failed to load the overview', async (req, res) => {
    requireMonitor(req);
    const where = and(...taskFilters(req, false));
    const base = () =>
      db
        .select({
          id: tasks.id,
          title: tasks.title,
          status: tasks.status,
          deadline: tasks.deadline,
          workflowStep: tasks.workflowStep,
          productionRole: tasks.productionRole,
          revisionCount: tasks.revisionCount,
          assignedTo: tasks.assignedTo,
          assigneeName: users.name,
          assigneeRole: users.role,
          projectId: tasks.projectId,
          projectName: projects.projectName,
          projectType: projects.projectType,
          clientName: clients.companyName,
          updatedAt: tasks.updatedAt,
          completedAt: tasks.completedAt,
        })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(clients, eq(clients.id, projects.clientId))
        .leftJoin(users, eq(users.id, tasks.assignedTo));
    const all = await base().where(where).limit(5000);
    const timing = await timingForTasks(all.map((t) => t.id));
    const withTime = all.map((t) => ({ ...t, timeTracking: timing.get(t.id)! }));

    const now = Date.now();
    const count = (pred: (t: (typeof withTime)[number]) => boolean) => withTime.filter(pred).length;
    const totals = {
      total: withTime.length,
      pending: count((t) => PENDING_STATUSES.includes(t.status)),
      ongoing: count((t) => t.status === 'IN_PROGRESS'),
      inReview: count((t) => t.status === 'REVIEW'),
      revision: count((t) => t.status === 'REVISION'),
      completed: count((t) => t.status === 'COMPLETED'),
      overdue: count((t) => t.status !== 'COMPLETED' && !!t.deadline && new Date(t.deadline).getTime() < now),
      productionMs: withTime.reduce((s, t) => s + t.timeTracking.inProgressMs, 0),
      reviewMs: withTime.reduce((s, t) => s + t.timeTracking.reviewMs, 0),
      revisions: withTime.reduce((s, t) => s + t.revisionCount, 0),
    };

    const byRole = PRODUCTION_ROLES.map((role) => {
      const mine = withTime.filter((t) => (t.productionRole ?? t.assigneeRole) === role);
      const done = mine.filter((t) => t.status === 'COMPLETED');
      return {
        role,
        roleLabel: PRODUCTION_ROLE_LABELS[role],
        employees: new Set(mine.map((t) => t.assignedTo)).size,
        tasks: mine.length,
        completed: done.length,
        inReview: mine.filter((t) => t.status === 'REVIEW').length,
        overdue: mine.filter((t) => t.status !== 'COMPLETED' && t.deadline && new Date(t.deadline).getTime() < now).length,
        revisions: mine.reduce((s, t) => s + t.revisionCount, 0),
        productionMs: mine.reduce((s, t) => s + t.timeTracking.inProgressMs, 0),
        avgProductionMs: done.length ? Math.round(done.reduce((s, t) => s + t.timeTracking.inProgressMs, 0) / done.length) : 0,
      };
    });

    const employees = new Map<string, { id: string; name: string | null; role: string | null; tasks: number; pending: number; ongoing: number; inReview: number; revision: number; completed: number; overdue: number; productionMs: number; reviewMs: number; revisions: number }>();
    for (const t of withTime) {
      if (!t.assignedTo) continue;
      const e = employees.get(t.assignedTo) ?? { id: t.assignedTo, name: t.assigneeName, role: t.assigneeRole, tasks: 0, pending: 0, ongoing: 0, inReview: 0, revision: 0, completed: 0, overdue: 0, productionMs: 0, reviewMs: 0, revisions: 0 };
      e.tasks++;
      if (PENDING_STATUSES.includes(t.status)) e.pending++;
      if (t.status === 'IN_PROGRESS') e.ongoing++;
      if (t.status === 'REVIEW') e.inReview++;
      if (t.status === 'REVISION') e.revision++;
      if (t.status === 'COMPLETED') e.completed++;
      if (t.status !== 'COMPLETED' && t.deadline && new Date(t.deadline).getTime() < now) e.overdue++;
      e.productionMs += t.timeTracking.inProgressMs;
      e.reviewMs += t.timeTracking.reviewMs;
      e.revisions += t.revisionCount;
      employees.set(t.assignedTo, e);
    }
    const ids = [...employees.keys()];
    const att = ids.length
      ? await db
          .select({ userId: attendance.userId, status: attendance.status, checkInAt: attendance.checkInAt, checkOutAt: attendance.checkOutAt })
          .from(attendance)
          .where(and(inArray(attendance.userId, ids), eq(attendance.date, todayLocal())))
      : [];

    const projectIds = [...new Set(withTime.map((t) => t.projectId))].filter((id): id is string => !!id);
    const projectsSummary = projectIds
      .map((id) => {
        const ts = withTime.filter((t) => t.projectId === id);
        const done = ts.filter((t) => t.status === 'COMPLETED').length;
        return {
          id,
          projectName: ts[0].projectName,
          clientName: ts[0].clientName,
          projectType: ts[0].projectType,
          tasks: ts.length,
          completed: done,
          completion: ts.length ? Math.round((done / ts.length) * 100) : 0,
          productionMs: ts.reduce((s, t) => s + t.timeTracking.inProgressMs, 0),
          reviewMs: ts.reduce((s, t) => s + t.timeTracking.reviewMs, 0),
          revisions: ts.reduce((s, t) => s + t.revisionCount, 0),
        };
      })
      .sort((a, b) => a.completion - b.completion);

    const deliverables = await db
      .select({
        id: taskSubmissions.id,
        taskId: taskSubmissions.taskId,
        taskTitle: tasks.title,
        projectName: projects.projectName,
        kind: taskSubmissions.kind,
        version: taskSubmissions.version,
        reviewStatus: taskSubmissions.reviewStatus,
        submittedAt: taskSubmissions.submittedAt,
        submitterName: users.name,
        fileIds: taskSubmissions.fileIds,
        externalLink: taskSubmissions.externalLink,
      })
      .from(taskSubmissions)
      .innerJoin(tasks, eq(tasks.id, taskSubmissions.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(clients, eq(clients.id, projects.clientId))
      .leftJoin(users, eq(users.id, taskSubmissions.submittedBy))
      .where(where)
      .orderBy(desc(taskSubmissions.submittedAt))
      .limit(30);

    const recentActivity = await db
      .select({ id: activities.id, action: activities.action, metadata: activities.metadata, createdAt: activities.createdAt, projectId: activities.projectId, projectName: projects.projectName })
      .from(activities)
      .innerJoin(projects, eq(projects.id, activities.projectId))
      .where(projectIds.length ? inArray(activities.projectId, projectIds) : sql`false`)
      .orderBy(desc(activities.createdAt))
      .limit(40);

    const byTime = (a: (typeof withTime)[number], b: (typeof withTime)[number]) => (a.deadline ? new Date(a.deadline).getTime() : Infinity) - (b.deadline ? new Date(b.deadline).getTime() : Infinity);
    res.json({
      totals,
      byRole,
      employees: [...employees.values()]
        .map((e) => ({ ...e, roleLabel: PRODUCTION_ROLE_LABELS[e.role ?? ''] ?? e.role, attendance: att.find((a) => a.userId === e.id) ?? null }))
        .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')),
      activeTimers: withTime.filter((t) => t.status === 'IN_PROGRESS').map((t) => ({ ...t, since: t.timeTracking.statusSince })),
      overdue: withTime.filter((t) => t.status !== 'COMPLETED' && t.deadline && new Date(t.deadline).getTime() < now).sort(byTime).slice(0, 50),
      awaitingReview: withTime.filter((t) => t.status === 'REVIEW').sort((a, b) => (a.timeTracking.statusSince ?? '').localeCompare(b.timeTracking.statusSince ?? '')).slice(0, 50),
      projects: projectsSummary,
      deliverables: await withFiles(deliverables),
      recentActivity,
      asOf: new Date().toISOString(),
      truncated: all.length >= 5000,
    });
  })
);

export default router;
