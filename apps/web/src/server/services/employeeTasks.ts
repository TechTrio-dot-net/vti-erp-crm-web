import { and, asc, desc, eq, gte, isNotNull, isNull, lte, ne, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index';
import { activities, projects, roles, services, taskOverdueReasons, tasks, users, type OverdueReasonStatus, type TaskPriority, type TaskStatus } from '../db/schema';
import { HttpError, optionalId } from '../lib/http';
import { todayLocal } from '../lib/crm';
import { dayIn, endOfDay, startOfDay } from '../erp/time';
import { emitKanbanUpdated } from '../lib/realtime';
import { background } from '../lib/background';
import { seesAllProjects } from '../lib/menuAccess';
import { syncProjectFromTasks } from '../lib/projectSync';
import { statusHistory, timingForTasks } from '../lib/taskTiming';
import { notifyUsers } from './activityService';
import { startTask } from './production';
import { isProductionStep } from '../../lib/production';
import { STEP_LABELS } from '../../lib/projectWorkflow';
import {
  DUE_SOON_HOURS,
  TASK_PRIORITIES,
  TOP_ROLES,
  canManageRole,
  canManageTaskBoards,
  hasOwnTaskBoard,
  roleSlugLabel,
  type EmployeeTaskFilter,
} from '../../lib/projectBoard';

/**
 * Employee task boards: every employee's own sticky-note tasks. They are the general tasks of the `tasks` table
 * (no production step), so tasks handed out before the board existed appear on it too. Completing one never moves
 * a project: these endpoints don't touch the project, its production steps or its board stage.
 *
 * Who may do what (enforced here; the website hides what you can't do):
 *  - Super Admin / Management: every board.
 *  - Admins and coordination (TASK_MANAGER_ROLES): every board but Super Admin's and Management's.
 *  - Everyone else: their own board. They add tasks for themselves, complete and reopen their tasks, explain a
 *    missed deadline, and edit or archive only the tasks they created themselves.
 *
 * Tasks can be about anything the business does (a website page, an SEO update, a sales follow-up, a script): the
 * project and the business service (Catalog → Services) are both optional.
 *
 * Non-completion reasons: the assignee may report a blocker on a pending task at any time; once a deadline has been
 * missed a reason for it is mandatory (`reasonRequired`) until one is given, even after the task is completed.
 * Every submission is kept. An expected completion date later than the deadline waits for an authorized decision;
 * neither a reason nor a date ever changes the task's status or deadline by itself.
 */

export type Actor = { id: string; role: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const MAX_TITLE = 500;
const MAX_NOTES = 5000;
const MAX_REASON = 2000;
/** The same sticky note saved twice within this window (double click, retry) is one task */
const DUPLICATE_WINDOW_MS = 15_000;
const BOARD_LIMIT = 500;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** A general task (not a production step) */
const isGeneral = isNull(tasks.workflowStep);

// ─── People and permissions ──────────────────────────────────────────────────

type Person = { id: string; name: string; role: string; isActive: boolean };

async function person(id: string): Promise<Person | undefined> {
  const [row] = await db.select({ id: users.id, name: users.name, role: users.role, isActive: users.isActive }).from(users).where(eq(users.id, id)).limit(1);
  return row;
}

/** Your own board, or one you manage */
export function canViewBoardOf(actor: Actor, target: { id: string; role: string }): boolean {
  return actor.id === target.id || canManageRole(actor.role, target.role);
}

async function requireBoardAccess(actor: Actor, userId: string): Promise<Person> {
  const target = await person(userId);
  if (!target || target.role === 'CLIENT') throw new HttpError(404, 'Employee not found');
  if (!canViewBoardOf(actor, target)) throw new HttpError(403, "You can't open this employee's task board");
  return target;
}

type TaskRow = typeof tasks.$inferSelect & { assigneeRoleNow: string | null };

async function loadTask(id: string, tx: Tx | typeof db = db, lock = false): Promise<TaskRow> {
  const query = tx
    .select({ task: tasks, assigneeRoleNow: users.role })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.assignedTo))
    .where(and(eq(tasks.id, id), isGeneral))
    .limit(1);
  const [row] = lock ? await query.for('update', { of: tasks }) : await query;
  if (!row) throw new HttpError(404, 'Task not found');
  return { ...row.task, assigneeRoleNow: row.assigneeRoleNow };
}

/** What `actor` may do with one task */
export function taskPermissions(actor: Actor, task: { assignedTo: string | null; createdBy: string | null; assigneeRoleNow: string | null }) {
  const own = task.assignedTo === actor.id;
  const manages = !own && canManageRole(actor.role, task.assigneeRoleNow);
  // A manager is also in charge of their own board
  const manager = manages || (own && canManageTaskBoards(actor.role));
  const selfCreated = own && task.createdBy === actor.id;
  return {
    canView: own || manages,
    canComplete: own || manages,
    canEdit: manager || selfCreated,
    canReassign: manager,
    canArchive: manager || selfCreated,
    /** Employees give their own reason for a missed deadline */
    canSubmitReason: own,
    canDecideExtension: manages || (own && TOP_ROLES.includes(actor.role)),
  };
}

function requireTaskPermission(actor: Actor, task: TaskRow, what: keyof ReturnType<typeof taskPermissions>, message: string) {
  const perms = taskPermissions(actor, task);
  if (!perms.canView) throw new HttpError(403, "This task isn't on a board you can open");
  if (!perms[what]) throw new HttpError(403, message);
}

/** Projects the actor may link a task to: every project for those who see them all, else ones they work on */
async function requireLinkableProject(actor: Actor, projectId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        seesAllProjects(actor.role)
          ? undefined
          : sql`(EXISTS (SELECT 1 FROM project_team_members m WHERE m.project_id = ${projects.id} AND m.user_id = ${actor.id})
              OR EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = ${projects.id} AND t.assigned_to = ${actor.id}))`
      )
    )
    .limit(1);
  if (!project) throw new HttpError(400, 'Choose one of your projects, or none');
}

/** A task can be for any active business service from Catalog → Services, or none */
async function requireService(serviceId: string): Promise<void> {
  const [row] = await db.select({ id: services.id }).from(services).where(and(eq(services.id, serviceId), eq(services.active, true))).limit(1);
  if (!row) throw new HttpError(400, 'Choose one of the listed services, or none');
}

// ─── Parsing ─────────────────────────────────────────────────────────────────

/**
 * A deadline from the sticky note's date and optional time, in the business timezone. A date alone means the end of
 * that day. Returns undefined when neither was sent (no change), null to clear.
 */
export function parseDeadline(date: unknown, time: unknown): { deadline: Date | null; hasTime: boolean } | undefined {
  if (date === undefined && time === undefined) return undefined;
  if (date === null || date === '') {
    if (time) throw new HttpError(400, 'Choose a deadline date for the time');
    return { deadline: null, hasTime: false };
  }
  if (typeof date !== 'string' || !DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new HttpError(400, 'Invalid deadline date');
  if (time === undefined || time === null || time === '') return { deadline: endOfDay(date), hasTime: false };
  const match = typeof time === 'string' ? TIME_RE.exec(time) : null;
  if (!match) throw new HttpError(400, 'Invalid deadline time');
  const at = startOfDay(date).getTime() + (Number(match[1]) * 60 + Number(match[2])) * 60_000;
  return { deadline: new Date(at), hasTime: true };
}

const isEndOfDay = (d: Date) => endOfDay(dayIn(d)).getTime() === d.getTime();

function parseText(value: unknown, field: string, max: number, required = false): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) {
    if (required) throw new HttpError(400, `${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, `Invalid ${field.toLowerCase()}`);
  const text = value.trim();
  if (required && !text) throw new HttpError(400, `${field} is required`);
  if (text.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`);
  return text || null;
}

function parsePriority(value: unknown): TaskPriority | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!(TASK_PRIORITIES as readonly string[]).includes(value as string)) throw new HttpError(400, 'Invalid priority');
  return value as TaskPriority;
}

// ─── Activity history and notifications ──────────────────────────────────────

type ActivityEntry = { action: string; field?: string; from?: unknown; to?: unknown; note?: string | null; [key: string]: unknown };

async function logTaskActivity(conn: Tx | typeof db, task: { id: string; projectId: string | null }, actorId: string, entries: ActivityEntry[]) {
  if (!entries.length) return;
  // Entries logged together keep their order in the history (a millisecond apart)
  const base = Date.now();
  await conn.insert(activities).values(
    entries.map(({ action, ...metadata }, i) => ({ projectId: task.projectId, action, entityType: 'TASK', entityId: task.id, actorId, metadata, createdAt: new Date(base + i) }))
  );
}

const boardLink = (taskId: string, assigneeId: string | null, viewer: string) =>
  assigneeId === viewer ? `/my-tasks?task=${taskId}` : `/tasks/team?user=${assigneeId}&task=${taskId}`;

/** Notifications go out after the response; a failure is logged, never shown to the person acting */
function notifyLater(label: string, work: () => Promise<unknown>) {
  void background(work(), `Employee tasks: ${label}`);
}

async function nameOf(id: string): Promise<string> {
  return (await person(id))?.name ?? 'Someone';
}

const fmt = (d: Date | null, hasTime: boolean) =>
  d ? d.toLocaleString('en-IN', { timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', ...(hasTime && { hour: 'numeric', minute: '2-digit' }) }) : 'no deadline';

// ─── Reading ─────────────────────────────────────────────────────────────────

const assignee = alias(users, 'assignee');
const assigner = alias(users, 'assigner');
const completer = alias(users, 'completer');

export type ReasonSummary = {
  id: string; reason: string; notes: string | null; proposedDeadline: string | null; missedDeadline: string | null;
  status: OverdueReasonStatus; createdAt: string; reviewNote: string | null; userName: string | null;
};

/** The latest reason the employee gave (a blocker, or why a deadline was missed), shown under the task */
const latestReason = sql<ReasonSummary | null>`(
  SELECT json_build_object('id', r.id, 'reason', r.reason, 'notes', r.notes, 'proposedDeadline', r.proposed_deadline,
    'missedDeadline', r.missed_deadline, 'status', r.status, 'createdAt', r.created_at, 'reviewNote', r.review_note,
    'userName', u.name)
  FROM task_overdue_reasons r LEFT JOIN users u ON u.id = r.user_id
  WHERE r.task_id = ${tasks.id} ORDER BY r.created_at DESC LIMIT 1
)`;
const reasonCount = sql<number>`(SELECT count(*)::int FROM task_overdue_reasons r WHERE r.task_id = ${tasks.id})`;
const hasReason = sql<boolean>`EXISTS (SELECT 1 FROM task_overdue_reasons r WHERE r.task_id = ${tasks.id})`;

/**
 * The deadline was missed (now, or before the task was completed) and no reason has been given for it yet. Tasks
 * completed before the board existed (no completedBy) aren't asked about.
 */
export const reasonRequiredSql = sql<boolean>`(${tasks.deadline} IS NOT NULL
  AND ${tasks.archivedAt} IS NULL
  AND (${tasks.status} <> 'COMPLETED' AND ${tasks.deadline} < now()
    OR ${tasks.status} = 'COMPLETED' AND ${tasks.completedBy} IS NOT NULL AND ${tasks.completedAt} > ${tasks.deadline})
  AND NOT EXISTS (SELECT 1 FROM task_overdue_reasons r WHERE r.task_id = ${tasks.id} AND r.missed_deadline = ${tasks.deadline}))`;

function taskSelect() {
  return db
    .select({
      task: tasks,
      projectName: projects.projectName,
      assigneeName: assignee.name,
      assigneeRoleNow: assignee.role,
      assignerId: assigner.id,
      assignerName: assigner.name,
      completedByName: completer.name,
      serviceName: services.name,
      reason: latestReason,
      reasonCount,
      reasonRequired: reasonRequiredSql,
    })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(services, eq(services.id, tasks.serviceId))
    .leftJoin(assignee, eq(assignee.id, tasks.assignedTo))
    // Assigned by: who gave it (older tasks: who created it)
    .leftJoin(assigner, eq(assigner.id, sql`coalesce(${tasks.assignedBy}, ${tasks.createdBy})`))
    .leftJoin(completer, eq(completer.id, tasks.completedBy));
}

type SelectedRow = Awaited<ReturnType<ReturnType<typeof taskSelect>['execute']>>[number];

function shapeTask(row: SelectedRow, actor: Actor, now = Date.now()) {
  const t = row.task;
  const done = t.status === 'COMPLETED';
  const due = t.deadline?.getTime();
  const perms = taskPermissions(actor, { assignedTo: t.assignedTo, createdBy: t.createdBy, assigneeRoleNow: row.assigneeRoleNow });
  const reasonRequired = !!row.reasonRequired;
  return {
    id: t.id,
    description: t.title,
    notes: t.description,
    priority: t.priority,
    status: t.status,
    completed: done,
    completedAt: t.completedAt,
    completedBy: t.completedBy ? { id: t.completedBy, name: row.completedByName } : null,
    deadline: t.deadline,
    deadlineHasTime: t.deadlineHasTime,
    originalDeadline: t.originalDeadline,
    project: t.projectId ? { id: t.projectId, projectName: row.projectName } : null,
    service: t.serviceId ? { id: t.serviceId, name: row.serviceName } : null,
    assignedTo: t.assignedTo ? { id: t.assignedTo, name: row.assigneeName, role: row.assigneeRoleNow } : null,
    assignedBy: row.assignerId ? { id: row.assignerId, name: row.assignerName } : null,
    selfCreated: !!t.createdBy && t.createdBy === t.assignedTo,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    archivedAt: t.archivedAt,
    overdue: !done && due !== undefined && due < now,
    dueSoon: !done && due !== undefined && due >= now && due - now <= DUE_SOON_HOURS * 3_600_000,
    reasonRequired,
    reason: row.reason,
    reasonCount: row.reasonCount,
    permissions: {
      ...perms,
      /** Add Reason: on any pending task, and on a completed one while a missed deadline still needs explaining */
      canAddReason: perms.canSubmitReason && !t.archivedAt && (!done || reasonRequired),
    },
  };
}

export type EmployeeTaskApi = ReturnType<typeof shapeTask>;

function todayBounds() {
  const today = todayLocal();
  return { start: startOfDay(today), end: endOfDay(today) };
}

/** Counts for the top of the board: always the whole board, whatever filter the list shows */
async function boardStats(userId: string) {
  const { start, end } = todayBounds();
  const pending = sql`${tasks.status} <> 'COMPLETED'`;
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      pending: sql<number>`count(*) FILTER (WHERE ${pending})::int`,
      dueToday: sql<number>`count(*) FILTER (WHERE ${pending} AND ${tasks.deadline} BETWEEN ${start} AND ${end})::int`,
      completed: sql<number>`count(*) FILTER (WHERE ${tasks.status} = 'COMPLETED')::int`,
      overdue: sql<number>`count(*) FILTER (WHERE ${pending} AND ${tasks.deadline} < now())::int`,
      reasonsPending: sql<number>`count(*) FILTER (WHERE ${reasonRequiredSql})::int`,
    })
    .from(tasks)
    .where(and(eq(tasks.assignedTo, userId), isGeneral, isNull(tasks.archivedAt)));
  return row;
}

export type BoardQuery = { filter?: EmployeeTaskFilter; from?: string; to?: string; projectId?: string; serviceId?: string; includeArchived?: boolean };

export async function getBoard(actor: Actor, userId: string, query: BoardQuery) {
  const employee = await requireBoardAccess(actor, userId);
  const { start, end } = todayBounds();
  const pending = ne(tasks.status, 'COMPLETED');
  const conditions: (SQL | undefined)[] = [eq(tasks.assignedTo, userId), isGeneral];
  conditions.push(query.includeArchived && canManageRole(actor.role, employee.role) ? isNotNull(tasks.archivedAt) : isNull(tasks.archivedAt));
  switch (query.filter ?? 'all') {
    case 'pending': conditions.push(pending); break;
    case 'due_today': conditions.push(pending, gte(tasks.deadline, start), lte(tasks.deadline, end)); break;
    case 'upcoming': conditions.push(pending, sql`${tasks.deadline} > ${end}`); break;
    case 'overdue': conditions.push(pending, sql`${tasks.deadline} < now()`); break;
    case 'completed': conditions.push(eq(tasks.status, 'COMPLETED')); break;
    case 'no_deadline': conditions.push(isNull(tasks.deadline)); break;
    case 'reason_required': conditions.push(reasonRequiredSql); break;
    case 'reason_submitted': conditions.push(hasReason); break;
  }
  // Date range on the deadline (a task without one: the day it was created)
  if (query.from) {
    if (!DATE_RE.test(query.from)) throw new HttpError(400, 'Invalid "from" date');
    conditions.push(sql`coalesce(${tasks.deadline}, ${tasks.createdAt}) >= ${startOfDay(query.from)}`);
  }
  if (query.to) {
    if (!DATE_RE.test(query.to)) throw new HttpError(400, 'Invalid "to" date');
    conditions.push(sql`coalesce(${tasks.deadline}, ${tasks.createdAt}) <= ${endOfDay(query.to)}`);
  }
  if (query.from && query.to && query.from > query.to) throw new HttpError(400, '"From" must be on or before "To"');
  if (query.projectId === 'none') conditions.push(isNull(tasks.projectId));
  else if (query.projectId) conditions.push(eq(tasks.projectId, optionalId(query.projectId, 'projectId')!));
  if (query.serviceId === 'none') conditions.push(isNull(tasks.serviceId));
  else if (query.serviceId) conditions.push(eq(tasks.serviceId, optionalId(query.serviceId, 'serviceId')!));

  const [rows, stats, roleName] = await Promise.all([
    taskSelect()
      .where(and(...conditions))
      // Open tasks first (earliest deadline first, no deadline last), then the latest completed
      .orderBy(
        sql`(${tasks.status} = 'COMPLETED')`,
        sql`CASE WHEN ${tasks.status} = 'COMPLETED' THEN NULL ELSE ${tasks.deadline} END ASC NULLS LAST`,
        desc(sql`coalesce(${tasks.completedAt}, ${tasks.createdAt})`)
      )
      .limit(BOARD_LIMIT),
    boardStats(userId),
    roleLabel(employee.role),
  ]);
  const now = Date.now();
  return {
    employee: { id: employee.id, name: employee.name, role: employee.role, roleName, isActive: employee.isActive },
    stats,
    tasks: rows.map((r) => shapeTask(r, actor, now)),
    truncated: rows.length === BOARD_LIMIT,
    permissions: {
      canAddTask: actor.id === employee.id || canManageRole(actor.role, employee.role),
      isManager: canManageRole(actor.role, employee.role),
    },
  };
}

async function readTask(actor: Actor, id: string) {
  const [row] = await taskSelect().where(and(eq(tasks.id, id), isGeneral)).limit(1);
  if (!row) throw new HttpError(404, 'Task not found');
  return shapeTask(row, actor);
}

export async function getTaskDetail(actor: Actor, id: string) {
  const task = await loadTask(id);
  requireTaskPermission(actor, task, 'canView', '');
  const reviewer = alias(users, 'reviewer');
  const [shaped, timing, statuses, reasons, history] = await Promise.all([
    readTask(actor, id),
    timingForTasks([id]),
    statusHistory(id),
    db
      .select({
        id: taskOverdueReasons.id,
        missedDeadline: taskOverdueReasons.missedDeadline,
        reason: taskOverdueReasons.reason,
        notes: taskOverdueReasons.notes,
        proposedDeadline: taskOverdueReasons.proposedDeadline,
        status: taskOverdueReasons.status,
        createdAt: taskOverdueReasons.createdAt,
        reviewedAt: taskOverdueReasons.reviewedAt,
        reviewNote: taskOverdueReasons.reviewNote,
        userId: taskOverdueReasons.userId,
        userName: users.name,
        reviewerName: reviewer.name,
      })
      .from(taskOverdueReasons)
      .leftJoin(users, eq(users.id, taskOverdueReasons.userId))
      .leftJoin(reviewer, eq(reviewer.id, taskOverdueReasons.reviewedBy))
      .where(eq(taskOverdueReasons.taskId, id))
      .orderBy(desc(taskOverdueReasons.createdAt)),
    db
      .select({ id: activities.id, action: activities.action, metadata: activities.metadata, createdAt: activities.createdAt, actorName: users.name })
      .from(activities)
      .leftJoin(users, eq(users.id, activities.actorId))
      .where(and(eq(activities.entityType, 'TASK'), eq(activities.entityId, id)))
      .orderBy(desc(activities.createdAt))
      .limit(200),
  ]);
  return { ...shaped, timeTracking: timing.get(id), statusHistory: statuses, reasons, history };
}

/** Role names from the roles table, falling back to the slug */
async function roleLabel(slug: string): Promise<string> {
  const [row] = await db.select({ name: roles.name }).from(roles).where(eq(roles.slug, slug)).limit(1);
  return row?.name ?? roleSlugLabel(slug);
}

/** Step 1 of Assign Task: every role active employees hold (from the database, so new roles appear by themselves) */
export async function listRoles(actor: Actor) {
  if (!canManageTaskBoards(actor.role)) throw new HttpError(403, 'Only admins and coordination assign tasks to employees');
  const rows = await db
    .select({ slug: users.role, name: roles.name, employees: sql<number>`count(*)::int` })
    .from(users)
    .leftJoin(roles, eq(roles.slug, users.role))
    .where(and(eq(users.isActive, true), ne(users.role, 'CLIENT')))
    .groupBy(users.role, roles.name);
  return rows
    .filter((r) => hasOwnTaskBoard(r.slug) && canManageRole(actor.role, r.slug))
    .map((r) => ({ slug: r.slug, name: r.name ?? roleSlugLabel(r.slug), employees: r.employees }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Step 2: the active employees of one role, with their open and overdue counts */
export async function listEmployees(actor: Actor, role: string) {
  if (!canManageTaskBoards(actor.role)) throw new HttpError(403, 'Only admins and coordination assign tasks to employees');
  if (!role || !hasOwnTaskBoard(role) || !canManageRole(actor.role, role)) throw new HttpError(403, "You can't assign tasks to this role");
  return db
    .select({
      id: users.id,
      name: users.name,
      initials: users.initials,
      role: users.role,
      pending: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.assigned_to = ${users.id} AND t.workflow_step IS NULL AND t.archived_at IS NULL AND t.status <> 'COMPLETED')`,
      overdue: sql<number>`(SELECT count(*)::int FROM tasks t WHERE t.assigned_to = ${users.id} AND t.workflow_step IS NULL AND t.archived_at IS NULL AND t.status <> 'COMPLETED' AND t.deadline < now())`,
    })
    .from(users)
    .where(and(eq(users.role, role as never), eq(users.isActive, true)))
    .orderBy(asc(users.name));
}

/** Active projects a task can be linked to */
export async function projectOptions(actor: Actor) {
  return db
    .select({ id: projects.id, projectName: projects.projectName })
    .from(projects)
    .where(
      and(
        eq(projects.projectStatus, 'ACTIVE'),
        seesAllProjects(actor.role)
          ? undefined
          : sql`(EXISTS (SELECT 1 FROM project_team_members m WHERE m.project_id = ${projects.id} AND m.user_id = ${actor.id})
              OR EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = ${projects.id} AND t.assigned_to = ${actor.id}))`
      )
    )
    .orderBy(asc(projects.projectName));
}

/** Active business services (Catalog → Services) a task can be for */
export async function serviceOptions() {
  return db
    .select({ id: services.id, name: services.name })
    .from(services)
    .where(eq(services.active, true))
    .orderBy(asc(services.sortOrder), asc(services.name));
}

/** Extension requests waiting for a decision, on the boards the actor manages */
export async function pendingExtensions(actor: Actor) {
  if (!canManageTaskBoards(actor.role)) throw new HttpError(403, 'Only admins and coordination approve deadline extensions');
  const rows = await db
    .select({
      id: taskOverdueReasons.id,
      taskId: tasks.id,
      description: tasks.title,
      missedDeadline: taskOverdueReasons.missedDeadline,
      proposedDeadline: taskOverdueReasons.proposedDeadline,
      reason: taskOverdueReasons.reason,
      createdAt: taskOverdueReasons.createdAt,
      employeeId: users.id,
      employeeName: users.name,
      employeeRole: users.role,
    })
    .from(taskOverdueReasons)
    .innerJoin(tasks, eq(tasks.id, taskOverdueReasons.taskId))
    .innerJoin(users, eq(users.id, tasks.assignedTo))
    .where(and(eq(taskOverdueReasons.status, 'PENDING'), isNull(tasks.archivedAt)))
    .orderBy(asc(taskOverdueReasons.createdAt))
    .limit(200);
  return rows.filter((r) => r.employeeId !== actor.id && canManageRole(actor.role, r.employeeRole));
}

// ─── Writing ─────────────────────────────────────────────────────────────────

export async function createTask(actor: Actor, body: Record<string, unknown>) {
  const assigneeId = optionalId(body.assignedTo, 'assignedTo') ?? actor.id;
  const target = await person(assigneeId);
  if (!target || !target.isActive || target.role === 'CLIENT') throw new HttpError(400, 'Choose an active employee');
  if (!hasOwnTaskBoard(target.role)) throw new HttpError(403, 'Tasks are not assigned to Super Admin or Admin');
  if (target.id !== actor.id && !canManageRole(actor.role, target.role)) {
    throw new HttpError(403, 'You can add tasks only to your own board');
  }
  const title = parseText(body.description ?? body.title, 'Task description', MAX_TITLE, true)!;
  const notes = parseText(body.notes, 'Notes', MAX_NOTES) ?? null;
  const priority = parsePriority(body.priority) ?? 'MEDIUM';
  const projectId = optionalId(body.projectId, 'projectId') ?? null;
  if (projectId) await requireLinkableProject(actor, projectId);
  const serviceId = optionalId(body.serviceId, 'serviceId') ?? null;
  if (serviceId) await requireService(serviceId);
  const due = parseDeadline(body.deadlineDate, body.deadlineTime);

  const { id, created } = await db.transaction(async (tx) => {
    // The same note saved twice in a row (double click, a retried request) is the same task
    const [dup] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.assignedTo, target.id),
          eq(tasks.createdBy, actor.id),
          eq(tasks.title, title),
          isGeneral,
          isNull(tasks.archivedAt),
          gte(tasks.createdAt, new Date(Date.now() - DUPLICATE_WINDOW_MS))
        )
      )
      .limit(1);
    if (dup) return { id: dup.id, created: false };
    const now = new Date();
    const [row] = await tx
      .insert(tasks)
      .values({
        title,
        description: notes,
        priority,
        projectId,
        serviceId,
        assignedTo: target.id,
        assigneeRole: target.role,
        assignedAt: now,
        assignedBy: actor.id,
        createdBy: actor.id,
        status: 'TO_DO',
        deadline: due?.deadline ?? null,
        deadlineHasTime: due?.hasTime ?? false,
        originalDeadline: due?.deadline ?? null,
      })
      .returning({ id: tasks.id, projectId: tasks.projectId });
    await logTaskActivity(tx, row, actor.id, [
      { action: 'task.created', description: title, deadline: due?.deadline ?? null, projectId, serviceId },
      ...(target.id !== actor.id ? [{ action: 'task.assigned', to: target.id, toName: target.name }] : []),
    ]);
    return { id: row.id, created: true };
  });

  if (created) {
    emitKanbanUpdated({ id });
    if (target.id !== actor.id) {
      notifyLater('assignment', async () =>
        notifyUsers([target.id], {
          title: 'New task assigned',
          body: `${await nameOf(actor.id)} added "${title}" to your task board${due?.deadline ? ` · due ${fmt(due.deadline, due.hasTime)}` : ''}`,
          type: 'task-assigned',
          link: `/my-tasks?task=${id}`,
          dedupeKey: `etask-assigned:${id}:${target.id}`,
        })
      );
    }
  }
  return { task: await readTask(actor, id), created };
}

export async function updateTask(actor: Actor, id: string, body: Record<string, unknown>) {
  const result = await db.transaction(async (tx) => {
    const task = await loadTask(id, tx, true);
    const perms = taskPermissions(actor, task);
    if (!perms.canView) throw new HttpError(403, "This task isn't on a board you can open");
    if (!perms.canEdit) throw new HttpError(403, 'Only the person who gave you this task (or an admin) can change it. You can still complete it.');

    const updates: Partial<typeof tasks.$inferInsert> = {};
    const log: ActivityEntry[] = [];
    const title = parseText(body.description ?? body.title, 'Task description', MAX_TITLE, true);
    if (title !== undefined && title !== task.title) {
      updates.title = title!;
      log.push({ action: 'task.updated', field: 'description', from: task.title, to: title });
    }
    const notes = parseText(body.notes, 'Notes', MAX_NOTES);
    if (notes !== undefined && notes !== task.description) {
      updates.description = notes;
      log.push({ action: 'task.updated', field: 'notes', from: task.description, to: notes });
    }
    const priority = parsePriority(body.priority);
    if (priority && priority !== task.priority) {
      updates.priority = priority;
      log.push({ action: 'task.updated', field: 'priority', from: task.priority, to: priority });
    }
    if (body.projectId !== undefined) {
      const projectId = optionalId(body.projectId, 'projectId') ?? null;
      if (projectId !== task.projectId) {
        if (projectId) await requireLinkableProject(actor, projectId);
        updates.projectId = projectId;
        log.push({ action: 'task.updated', field: 'project', from: task.projectId, to: projectId });
      }
    }
    if (body.serviceId !== undefined) {
      const serviceId = optionalId(body.serviceId, 'serviceId') ?? null;
      if (serviceId !== task.serviceId) {
        if (serviceId) await requireService(serviceId);
        updates.serviceId = serviceId;
        log.push({ action: 'task.updated', field: 'service', from: task.serviceId, to: serviceId });
      }
    }
    const due = parseDeadline(body.deadlineDate, body.deadlineTime);
    let deadlineChanged = false;
    if (due && (due.deadline?.getTime() ?? null) !== (task.deadline?.getTime() ?? null)) {
      updates.deadline = due.deadline;
      updates.deadlineHasTime = due.hasTime;
      // The first deadline is kept; later changes are in the history
      if (!task.originalDeadline && due.deadline) updates.originalDeadline = due.deadline;
      deadlineChanged = true;
      log.push({ action: 'task.deadline_changed', field: 'deadline', from: task.deadline, to: due.deadline });
    } else if (due && due.hasTime !== task.deadlineHasTime) {
      updates.deadlineHasTime = due.hasTime;
    }

    let reassigned: Person | null = null;
    const newAssignee = optionalId(body.assignedTo, 'assignedTo');
    if (newAssignee && newAssignee !== task.assignedTo) {
      if (!perms.canReassign) throw new HttpError(403, 'Only admins and coordination reassign tasks');
      const target = await person(newAssignee);
      if (!target || !target.isActive || target.role === 'CLIENT') throw new HttpError(400, 'Choose an active employee');
      if (!hasOwnTaskBoard(target.role)) throw new HttpError(403, 'Tasks are not assigned to Super Admin or Admin');
      if (target.id !== actor.id && !canManageRole(actor.role, target.role)) throw new HttpError(403, "You can't assign tasks to this employee");
      Object.assign(updates, { assignedTo: target.id, assigneeRole: target.role, assignedAt: new Date(), assignedBy: actor.id });
      reassigned = target;
      log.push({ action: 'task.reassigned', from: task.assignedTo, to: target.id, toName: target.name });
    }

    if (!Object.keys(updates).length) return { task, changed: false, deadlineChanged: false, reassigned: null };
    await tx.update(tasks).set({ ...updates, updatedAt: new Date() }).where(eq(tasks.id, id));
    await logTaskActivity(tx, { id, projectId: updates.projectId !== undefined ? updates.projectId ?? null : task.projectId }, actor.id, log);
    return { task, changed: true, deadlineChanged, reassigned, newDeadline: updates.deadline ?? null, hasTime: updates.deadlineHasTime ?? task.deadlineHasTime };
  });

  if (result.changed) {
    emitKanbanUpdated({ id });
    const { task, reassigned } = result;
    if (reassigned && reassigned.id !== actor.id) {
      notifyLater('reassignment', async () => {
        const who = await nameOf(actor.id);
        await notifyUsers([reassigned.id], {
          title: 'Task reassigned to you',
          body: `${who} moved "${task.title}" to your task board`,
          type: 'task-assigned',
          link: `/my-tasks?task=${id}`,
          dedupeKey: `etask-assigned:${id}:${reassigned.id}:${Date.now()}`,
        });
        if (task.assignedTo && task.assignedTo !== actor.id) {
          await notifyUsers([task.assignedTo], { title: 'Task reassigned', body: `${who} gave "${task.title}" to ${reassigned.name}`, type: 'task-reassigned', link: '/my-tasks' });
        }
      });
    } else if (result.deadlineChanged && task.assignedTo && task.assignedTo !== actor.id) {
      notifyLater('deadline change', async () =>
        notifyUsers([task.assignedTo!], {
          title: 'Task deadline changed',
          body: `${await nameOf(actor.id)} changed the deadline of "${task.title}" to ${fmt(result.newDeadline ?? null, !!result.hasTime)}`,
          type: 'task-deadline-changed',
          link: `/my-tasks?task=${id}`,
        })
      );
    }
  }
  return readTask(actor, id);
}

const TASK_STATUSES = ['BACKLOG', 'TO_DO', 'IN_PROGRESS', 'REVIEW', 'REVISION', 'COMPLETED'] as const;

export function parseStatus(value: unknown): TaskStatus {
  if (!(TASK_STATUSES as readonly unknown[]).includes(value)) throw new HttpError(400, 'Choose a status');
  return value as TaskStatus;
}

/** The columns a status change writes; the completion goes with the status */
export const statusValues = (status: TaskStatus, actorId: string, now: Date) => ({
  status,
  completedAt: status === 'COMPLETED' ? now : null,
  completedBy: status === 'COMPLETED' ? actorId : null,
  updatedAt: now,
});

/** Tells whoever gave the task that it is done */
export function notifyCompleted(actor: Actor, task: { id: string; title: string; assignedTo: string | null; assignedBy: string | null; createdBy: string | null }, at: Date) {
  const giver = task.assignedBy ?? task.createdBy;
  if (!giver || giver === actor.id) return;
  notifyLater('completion', async () =>
    notifyUsers([giver], {
      title: 'Task completed',
      body: `${await nameOf(actor.id)} completed "${task.title}"`,
      type: 'task-completed',
      link: boardLink(task.id, task.assignedTo, giver),
      dedupeKey: `etask-done:${task.id}:${at.toISOString()}`,
    })
  );
}

/** Sets a general task's status; every board shows it in the column of that status */
async function changeStatus(actor: Actor, id: string, next: (current: TaskStatus) => TaskStatus) {
  const outcome = await db.transaction(async (tx) => {
    const task = await loadTask(id, tx, true);
    requireTaskPermission(actor, task, 'canComplete', "You can't change this task's status");
    if (task.archivedAt) throw new HttpError(409, 'This task is archived');
    const status = next(task.status);
    if (status === task.status) return null;
    const now = new Date();
    await tx.update(tasks).set(statusValues(status, actor.id, now)).where(eq(tasks.id, id));
    await logTaskActivity(tx, task, actor.id, [
      status === 'COMPLETED'
        ? { action: 'task.completed', at: now, late: !!task.deadline && task.deadline < now }
        : task.status === 'COMPLETED'
          ? { action: 'task.reopened', from: task.completedAt, previousCompletedBy: task.completedBy, to: status }
          : { action: 'task.status_changed', from: task.status, to: status },
    ]);
    return { task, status, now };
  });
  if (outcome) {
    emitKanbanUpdated({ id });
    if (outcome.status === 'COMPLETED') notifyCompleted(actor, outcome.task, outcome.now);
  }
  return readTask(actor, id);
}

/** Ticking a task completes it; unticking a completed one puts it back in To-Do */
export const setCompleted = (actor: Actor, id: string, completed: boolean) =>
  changeStatus(actor, id, (current) => (completed ? 'COMPLETED' : current === 'COMPLETED' ? 'TO_DO' : current));

/**
 * Anyone but admins and coordination moves only their own tasks, and only the status. A production step keeps My
 * Production's rules: it can be started here (same checks and clock as the Start button), while handing work in and
 * approval happen on the task's own page, where the deliverable is attached and coordination reviews it.
 */
export async function moveOwnTask(
  actor: Actor,
  task: { id: string; status: string; assignedTo: string | null; projectId: string | null; workflowStep: string | null },
  value: unknown
): Promise<void> {
  if (task.assignedTo !== actor.id) throw new HttpError(403, 'This task is not assigned to you');
  const status = parseStatus(value);
  if (status === task.status) return;
  if (isProductionStep(task.workflowStep)) {
    if (status === 'IN_PROGRESS') return startTask(actor, task.id);
    throw new HttpError(409, 'Open the task to hand in your work: coordination reviews and approves it from there.');
  }
  await db.update(tasks).set(statusValues(status, actor.id, new Date())).where(eq(tasks.id, task.id));
  await syncProjectFromTasks(task.projectId, actor.id);
}

// ─── The four-column Task Board ──────────────────────────────────────────────

/** Finished tasks stay in Completed this long, or until a missed deadline has been explained */
const COMPLETED_VISIBLE_DAYS = 30;

/** Everything assigned to the actor: their personal tasks and any project step they were given */
export async function getStatusBoard(actor: Actor) {
  const cutoff = new Date(Date.now() - COMPLETED_VISIBLE_DAYS * 86_400_000);
  const rows = await taskSelect()
    .where(
      and(
        eq(tasks.assignedTo, actor.id),
        isNull(tasks.archivedAt),
        sql`(${tasks.status} <> 'COMPLETED' OR coalesce(${tasks.completedAt}, ${tasks.updatedAt}) >= ${cutoff} OR (${isGeneral} AND ${reasonRequiredSql}))`
      )
    )
    .orderBy(
      sql`CASE WHEN ${tasks.status} = 'COMPLETED' THEN NULL ELSE ${tasks.deadline} END ASC NULLS LAST`,
      desc(sql`coalesce(${tasks.completedAt}, ${tasks.createdAt})`)
    )
    .limit(BOARD_LIMIT);
  const timing = await timingForTasks(rows.map((r) => r.task.id));
  const now = Date.now();
  return {
    canAddTask: hasOwnTaskBoard(actor.role),
    tasks: rows.map((r) => {
      const { workflowStep: step } = r.task;
      const shaped = shapeTask(r, actor, now);
      return {
        ...shaped,
        // Reasons belong to personal tasks; a project step has none
        reasonRequired: !step && shaped.reasonRequired,
        step,
        stepLabel: step ? STEP_LABELS[step] ?? step : null,
        /** Production steps are handed in on their own page */
        productionStep: isProductionStep(step),
        timeTracking: timing.get(r.task.id)!,
      };
    }),
  };
}

/** Moves one of the board's cards: a personal task, or the actor's own project step */
export async function setStatus(actor: Actor, id: string, value: unknown) {
  const status = parseStatus(value);
  const [task] = await db
    .select({ id: tasks.id, status: tasks.status, assignedTo: tasks.assignedTo, projectId: tasks.projectId, workflowStep: tasks.workflowStep })
    .from(tasks)
    .where(eq(tasks.id, id))
    .limit(1);
  if (!task) throw new HttpError(404, 'Task not found');
  if (task.workflowStep) {
    await moveOwnTask(actor, task, status);
    emitKanbanUpdated({ id });
  } else await changeStatus(actor, id, () => status);
  return { id, status };
}

/**
 * The employee explains why a task isn't done: a blocker on a pending task at any time, or the reason a missed
 * deadline requires. Optional expected completion date and notes. Every submission is kept (updates never overwrite
 * earlier ones) and none changes the task's status or deadline: an expected date after the deadline waits for an
 * authorized decision (decideExtension).
 */
export async function submitReason(actor: Actor, id: string, body: Record<string, unknown>) {
  const reason = parseText(body.reason, 'Reason', MAX_REASON, true)!;
  const notes = parseText(body.notes, 'Notes', MAX_NOTES) ?? null;
  const expected = parseDeadline(body.expectedDate ?? body.proposedDeadlineDate, body.expectedTime ?? body.proposedDeadlineTime);
  const saved = await db.transaction(async (tx) => {
    const task = await loadTask(id, tx, true);
    requireTaskPermission(actor, task, 'canSubmitReason', 'Only the employee the task belongs to can give the reason');
    if (task.archivedAt) throw new HttpError(409, 'This task is archived');
    const now = new Date();
    const done = task.status === 'COMPLETED';
    // The deadline counts as missed if it passed before now (or before the task was completed)
    const missed = task.deadline && task.deadline < (done ? task.completedAt ?? now : now) ? task.deadline : null;
    if (done) {
      // A completed task takes a reason only while its missed deadline is still unexplained
      const [given] = missed
        ? await tx.select({ id: taskOverdueReasons.id }).from(taskOverdueReasons)
            .where(and(eq(taskOverdueReasons.taskId, id), eq(taskOverdueReasons.missedDeadline, missed))).limit(1)
        : [];
      if (!missed || given || !task.completedBy) throw new HttpError(409, 'This task is completed; no reason is needed');
    }
    const date = expected?.deadline ?? null;
    if (date && date <= now) throw new HttpError(400, 'The expected completion date must be in the future');
    // A date beyond the deadline asks for more time; it applies only once an authorized user approves it
    const asksExtension = !!date && !!task.deadline && date > task.deadline;
    if (asksExtension) {
      await tx
        .update(taskOverdueReasons)
        .set({ status: 'SUPERSEDED' })
        .where(and(eq(taskOverdueReasons.taskId, id), eq(taskOverdueReasons.status, 'PENDING')));
    }
    const [row] = await tx
      .insert(taskOverdueReasons)
      .values({
        taskId: id,
        userId: actor.id,
        missedDeadline: missed,
        reason,
        notes,
        proposedDeadline: date,
        status: asksExtension ? 'PENDING' : 'NO_EXTENSION',
        createdAt: now,
      })
      .returning({ id: taskOverdueReasons.id });
    await logTaskActivity(tx, task, actor.id, [
      { action: 'task.reason_submitted', kind: missed ? 'missed_deadline' : 'blocker', reason, notes, missedDeadline: missed, proposedDeadline: date },
    ]);
    return { task, reasonId: row.id, missed, date, asksExtension };
  });
  emitKanbanUpdated({ id });
  const { task } = saved;
  notifyLater('reason submitted', async () => {
    const giver = task.assignedBy ?? task.createdBy;
    // Whoever gave the task hears; for a task the employee gave themselves, the super admins do
    const recipients = giver && giver !== actor.id
      ? [giver]
      : (await db.select({ id: users.id }).from(users).where(and(eq(users.role, 'SUPER_ADMIN'), eq(users.isActive, true)))).map((u) => u.id).filter((u) => u !== actor.id);
    await notifyUsers(recipients, {
      title: saved.asksExtension ? 'Deadline extension requested' : saved.missed ? 'Reason submitted for a missed deadline' : 'Blocker reported on a task',
      body: `${await nameOf(actor.id)} on "${task.title}": ${reason.slice(0, 140)}${saved.date ? ` · expects to finish ${fmt(saved.date, !isEndOfDay(saved.date))}` : ''}`,
      type: 'task-reason-submitted',
      link: boardLink(id, task.assignedTo, ''),
      dedupeKey: `etask-reason:${saved.reasonId}`,
    });
  });
  return readTask(actor, id);
}

/** An admin approves (the proposed deadline becomes the task's) or rejects an extension request */
export async function decideExtension(actor: Actor, reasonId: string, body: Record<string, unknown>) {
  if (typeof body.approve !== 'boolean') throw new HttpError(400, 'Approve or reject the request');
  const approve = body.approve;
  const note = parseText(body.note, 'Note', MAX_REASON) ?? null;
  const outcome = await db.transaction(async (tx) => {
    const [request] = await tx.select().from(taskOverdueReasons).where(eq(taskOverdueReasons.id, reasonId)).for('update').limit(1);
    if (!request) throw new HttpError(404, 'Request not found');
    const task = await loadTask(request.taskId, tx, true);
    requireTaskPermission(actor, task, 'canDecideExtension', 'Only admins and coordination approve deadline extensions');
    if (request.status !== 'PENDING' || !request.proposedDeadline) throw new HttpError(409, 'This request has already been decided');
    const now = new Date();
    await tx
      .update(taskOverdueReasons)
      .set({ status: approve ? 'APPROVED' : 'REJECTED', reviewedBy: actor.id, reviewedAt: now, reviewNote: note })
      .where(eq(taskOverdueReasons.id, reasonId));
    if (approve) {
      // The original deadline and the missed one stay in originalDeadline and the reason's history
      await tx
        .update(tasks)
        .set({ deadline: request.proposedDeadline, deadlineHasTime: !isEndOfDay(request.proposedDeadline), updatedAt: now })
        .where(eq(tasks.id, task.id));
    }
    await logTaskActivity(tx, task, actor.id, [
      approve
        ? { action: 'task.extension_approved', field: 'deadline', from: task.deadline, to: request.proposedDeadline, note }
        : { action: 'task.extension_rejected', proposedDeadline: request.proposedDeadline, note },
    ]);
    return { task, proposed: request.proposedDeadline };
  });
  emitKanbanUpdated({ id: outcome.task.id });
  const { task } = outcome;
  if (task.assignedTo && task.assignedTo !== actor.id) {
    notifyLater('extension decision', async () =>
      notifyUsers([task.assignedTo!], {
        title: approve ? 'Deadline extension approved' : 'Deadline extension not approved',
        body: approve
          ? `"${task.title}" is now due ${fmt(outcome.proposed, !isEndOfDay(outcome.proposed))}`
          : `"${task.title}" keeps its deadline${note ? `: ${note}` : ''}`,
        type: 'task-deadline-changed',
        link: `/my-tasks?task=${task.id}`,
        dedupeKey: `etask-extension:${reasonId}`,
      })
    );
  }
  return readTask(actor, task.id);
}

/** Archiving takes a task off the board; it stays in the database for reports and history */
export async function setArchived(actor: Actor, id: string, archived: boolean) {
  await db.transaction(async (tx) => {
    const task = await loadTask(id, tx, true);
    requireTaskPermission(actor, task, 'canArchive', 'Only admins, coordination or the person who created the task can archive it');
    if (!!task.archivedAt === archived) return;
    const now = new Date();
    await tx
      .update(tasks)
      .set(archived ? { archivedAt: now, archivedBy: actor.id, updatedAt: now } : { archivedAt: null, archivedBy: null, updatedAt: now })
      .where(eq(tasks.id, id));
    await logTaskActivity(tx, task, actor.id, [{ action: archived ? 'task.archived' : 'task.restored' }]);
  });
  emitKanbanUpdated({ id });
  return readTask(actor, id);
}
