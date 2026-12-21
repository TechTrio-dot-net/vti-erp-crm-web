import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index';
import {
  activities,
  comments,
  projectDeliverables,
  projectStageTransitions,
  projectTeamMembers,
  projects,
  services,
  taskOverdueReasons,
  tasks,
  users,
  type ProjectBoardStage,
  type ProjectWorkflowStep,
} from '../db/schema';
import { HttpError } from '../lib/http';
import { emitKanbanUpdated } from '../lib/realtime';
import { inBdmProjects } from '../lib/scopes';
import { itemDeadline } from '../lib/projectSync';
import { visibleProjects, workScopeOf, type WorkScope } from '../lib/workScope';
import { notifyUsers } from './activityService';
import { notifyCompleted, reasonRequiredSql, statusValues } from './employeeTasks';
import { PRODUCTION_ROLE_LABELS, rolesForStep } from '../../lib/production';
import { STEP_LABELS, orderSteps } from '../../lib/projectWorkflow';
import {
  MANUAL_TASK_STAGES,
  PROJECT_BOARD_STAGES,
  PROJECT_BOARD_STAGE_LABELS,
  STAGE_STEPS,
  STAGE_TASK_STATUS,
  TOP_ROLES,
  canManageRole,
  canManageTaskBoards,
  deliverableLabel,
  isProjectBoardStage,
  stagesForSteps,
  type ProjectBoardStageKey,
} from '../../lib/projectBoard';

/**
 * The main Project Task Board, at deliverable level.
 *
 *  - Every item of a project (video 3 of 20) is a deliverable with a permanent number and its own column. Items still
 *    in To-Do are shown as one project card with the remaining quantity; an item moved into production becomes its
 *    own card. Several items of one project in the same column are separate cards.
 *  - Manual tasks (no production step), with or without a project, are cards of their own.
 *  - Only coordination and admins move cards. Moving video 1 never changes video 2 or the project, and finishing
 *    tasks never moves a card: progress and columns are kept apart.
 *  - A project is completed only when an authorized user confirms it (completeProject); finishing every video only
 *    tells coordination it is ready.
 *  - Visibility comes from lib/workScope: managers see everything, a BDM their clients' projects, everybody else only
 *    the deliverables and tasks assigned to them. Every query below applies it; nothing is filtered in the browser.
 */

export type Actor = { id: string; role: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Conn = Tx | typeof db;

/** A card stays in the Completed column for this long after it got there, then leaves the board (it is still in the project's details) */
const COMPLETED_VISIBLE_HOURS = 24;
/** Most items one "start production" may move at once (a bulk order is at most this big anyway) */
const MAX_START = 1000;

/** Coordination, admins and super admins: move any card, and complete or reopen projects */
export const canMoveCards = (role: string) => canManageTaskBoards(role);

function scopeFor(actor: Actor): WorkScope {
  if (actor.role === 'CLIENT') throw new HttpError(403, 'Forbidden');
  return workScopeOf(actor.role);
}

/**
 * The column of a manual task follows its status, however that was changed (the task dialog, a tick, another board).
 * Only work in progress has a choice of columns: where the card was dragged, else the assignee's kind of work.
 */
const taskStageSql = (assigneeRole: SQL) => sql<ProjectBoardStageKey>`(CASE ${tasks.status}
  WHEN 'COMPLETED' THEN 'COMPLETED'
  WHEN 'REVIEW' THEN 'CLIENT_APPROVAL'
  WHEN 'REVISION' THEN 'CHANGES'
  WHEN 'IN_PROGRESS' THEN CASE
    WHEN ${tasks.boardStage} IN ('SCRIPT', 'SHOOT', 'EDIT') THEN ${tasks.boardStage}
    WHEN ${assigneeRole} = 'SCRIPT_WRITER' THEN 'SCRIPT'
    WHEN ${assigneeRole} IN ('VIDEOGRAPHER', 'ARTIST') THEN 'SHOOT'
    ELSE 'EDIT' END
  ELSE 'TO_DO' END)`;

const escapeLike = (s: string) => s.replace(/[%_\\]/g, (c) => '\\' + c);

// ─── Progress ────────────────────────────────────────────────────────────────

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

/**
 * Production progress per project from its production step tasks. An item (video 3) counts once per step however
 * many people hold a task on it (a shoot's videographer and artist): it is done when all of them are.
 */
export async function progressFor(rows: Array<{ id: string; itemCount: number; itemLabel: string; workflow: Array<{ key: string }> }>, conn: Conn = db): Promise<Map<string, ProjectProgress>> {
  const ids = rows.map((r) => r.id);
  const out = new Map<string, ProjectProgress>();
  if (!ids.length) return out;

  const idList = sql.join(ids.map((pid) => sql`${pid}::uuid`), sql`, `);
  const perItemStep = sql`SELECT project_id, workflow_step AS step, coalesce(item_no, 1) AS item,
      bool_and(status = 'COMPLETED') AS done,
      bool_or(status = 'REVIEW') AS in_review,
      bool_or(status = 'REVISION') AS revision,
      count(*) FILTER (WHERE status <> 'COMPLETED')::int AS open,
      bool_or(approval_status = 'APPROVED') AS approved,
      bool_or(approval_status = 'REJECTED') AS rejected
    FROM tasks
    WHERE project_id IN (${idList}) AND workflow_step IS NOT NULL
    GROUP BY 1, 2, 3`;

  const [stepResult, itemResult] = await Promise.all([
    conn.execute<{ project_id: string; step: string; total: number; done: number; in_review: number; revision: number; open: number }>(sql`
      SELECT project_id, step, count(*)::int AS total, count(*) FILTER (WHERE done)::int AS done,
        count(*) FILTER (WHERE in_review)::int AS in_review, count(*) FILTER (WHERE revision)::int AS revision, sum(open)::int AS open
      FROM (${perItemStep}) s GROUP BY 1, 2`),
    conn.execute<{ project_id: string; items: number; items_done: number; approved: number; changes: number }>(sql`
      SELECT project_id, count(*)::int AS items,
        count(*) FILTER (WHERE all_done)::int AS items_done,
        count(*) FILTER (WHERE any_approved)::int AS approved,
        count(*) FILTER (WHERE any_change)::int AS changes
      FROM (SELECT project_id, item, bool_and(done) AS all_done, bool_or(approved) AS any_approved, bool_or(rejected OR revision) AS any_change
            FROM (${perItemStep}) s GROUP BY 1, 2) x
      GROUP BY 1`),
  ]);
  const stepRows = stepResult.rows.map((r) => ({ projectId: r.project_id, step: r.step, total: r.total, done: r.done, inReview: r.in_review, revision: r.revision, open: r.open }));
  const itemsBy = new Map(itemResult.rows.map((r) => [r.project_id, { items: r.items, itemsDone: r.items_done, approved: r.approved, changes: r.changes }]));
  for (const p of rows) {
    const steps = orderSteps(p.workflow as ProjectWorkflowStep[]).map((s) => {
      const r = stepRows.find((x) => x.projectId === p.id && x.step === s.key);
      return { key: s.key, label: STEP_LABELS[s.key] ?? s.key, done: r?.done ?? 0, total: r?.total ?? 0, inReview: r?.inReview ?? 0, revision: r?.revision ?? 0 };
    });
    const items = itemsBy.get(p.id);
    out.set(p.id, {
      itemsTotal: items ? Math.max(items.items, p.itemCount) : 0,
      itemsDone: items?.itemsDone ?? 0,
      itemLabel: p.itemLabel,
      openTasks: stepRows.filter((x) => x.projectId === p.id).reduce((n, x) => n + (x.open ?? 0), 0),
      clientApproved: items?.approved ?? 0,
      changesRequested: items?.changes ?? 0,
      steps,
    });
  }
  return out;
}

/** Deliverables per column, for a project's progress summary */
export type StageCounts = Record<ProjectBoardStageKey, number> & { total: number; percent: number };

function stageCounts(stages: string[], total: number): StageCounts {
  const counts = Object.fromEntries(PROJECT_BOARD_STAGES.map((s) => [s.key, 0])) as Record<ProjectBoardStageKey, number>;
  for (const s of stages) if (s in counts) counts[s as ProjectBoardStageKey]++;
  const t = Math.max(total, stages.length);
  return { ...counts, total: t, percent: t ? Math.round((counts.COMPLETED / t) * 100) : 0 };
}

// ─── Deliverable records ─────────────────────────────────────────────────────

/**
 * Makes sure every item of the given projects (all projects when none are given) has its deliverable row. New rows
 * start in To-Do; the unique (project, item) index makes this safe to run at the same time from several requests.
 */
export async function ensureDeliverables(conn: Conn, projectIds?: string[]): Promise<void> {
  if (projectIds && !projectIds.length) return;
  await conn.execute(sql`
    INSERT INTO project_deliverables (project_id, item_no)
    SELECT p.id, g.n FROM projects p CROSS JOIN LATERAL generate_series(1, greatest(p.item_count, 1)) AS g(n)
    WHERE ${projectIds ? sql`p.id IN (${sql.join(projectIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`true`}
      AND NOT EXISTS (SELECT 1 FROM project_deliverables d WHERE d.project_id = p.id AND d.item_no = g.n)
    ON CONFLICT (project_id, item_no) DO NOTHING`);
}

/**
 * Removes the deliverables above a project's new (smaller) item count. Only ones nobody has moved out of To-Do; a
 * deliverable on the board in another column must be moved back first, so its history is never lost by accident.
 */
export async function trimDeliverables(tx: Tx, projectId: string, itemCount: number): Promise<void> {
  const placed = await tx
    .select({ itemNo: projectDeliverables.itemNo, stage: projectDeliverables.boardStage })
    .from(projectDeliverables)
    .where(and(eq(projectDeliverables.projectId, projectId), sql`${projectDeliverables.itemNo} > ${itemCount}`, sql`${projectDeliverables.boardStage} <> 'TO_DO'`))
    .orderBy(asc(projectDeliverables.itemNo));
  if (placed.length) {
    const first = placed[0];
    throw new HttpError(400, `Item ${first.itemNo} is in ${PROJECT_BOARD_STAGE_LABELS[first.stage]} on the task board. Move it back to To-Do first.`);
  }
  await tx.delete(projectDeliverables).where(and(eq(projectDeliverables.projectId, projectId), sql`${projectDeliverables.itemNo} > ${itemCount}`));
}

// ─── Visibility ──────────────────────────────────────────────────────────────

/** Deliverables the actor sees, as a condition on project_deliverables (d) */
function deliverableScope(actor: Actor, scope: WorkScope): SQL {
  const own = sql`EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = ${projectDeliverables.projectId}
    AND coalesce(t.item_no, 1) = ${projectDeliverables.itemNo} AND t.workflow_step IS NOT NULL
    AND t.assigned_to = ${actor.id} AND t.archived_at IS NULL)`;
  if (scope === 'all') return sql`true`;
  if (scope === 'bdm') return sql`(${inBdmProjects(projectDeliverables.projectId, actor.id)} OR ${own})`;
  return own;
}

/** Manual tasks the actor sees: managers every board they manage, everybody else their own */
function manualTaskScope(actor: Actor, scope: WorkScope, assigneeRole: SQL): SQL {
  if (scope !== 'all') return sql`${tasks.assignedTo} = ${actor.id}`;
  if (TOP_ROLES.includes(actor.role)) return sql`true`;
  // Admins and coordination: everything but Super Admin's and Management's own tasks (as on the employee boards)
  return sql`(${tasks.assignedTo} = ${actor.id} OR ${tasks.assignedTo} IS NULL OR ${assigneeRole} IS NULL OR ${assigneeRole} NOT IN (${sql.join(TOP_ROLES.map((r) => sql`${r}`), sql`, `)}))`;
}

/** Production step tasks the actor sees on a deliverable: all of them, or only their own */
const stepTaskScope = (actor: Actor, scope: WorkScope): SQL | undefined => (scope === 'own' ? eq(tasks.assignedTo, actor.id) : undefined);

// ─── Board ───────────────────────────────────────────────────────────────────

type Person = { id: string; name: string };

export type GroupCard = {
  kind: 'group';
  key: string;
  projectId: string;
  projectName: string;
  clientName: string;
  stage: 'TO_DO';
  itemLabel: string;
  itemCount: number;
  remaining: number;
  itemNos: number[];
  delivered: number;
  dueDate: string | null;
  allowedStages: ProjectBoardStageKey[];
};

export type DeliverableCard = {
  kind: 'deliverable';
  key: string;
  id: string;
  projectId: string;
  projectName: string;
  clientName: string;
  itemNo: number;
  itemCount: number;
  itemLabel: string;
  label: string;
  stage: ProjectBoardStageKey;
  /** What is happening to it now ("Script writing", "Awaiting approval"…) */
  activity: string;
  stepsDone: number;
  stepsTotal: number;
  assignees: Person[];
  dueDate: string | null;
  needsReview: boolean;
  allowedStages: ProjectBoardStageKey[];
};

export type TaskCard = {
  kind: 'task';
  key: string;
  id: string;
  title: string;
  stage: ProjectBoardStageKey;
  status: string;
  completed: boolean;
  priority: string;
  deadline: string | null;
  assignee: (Person & { role: string; roleLabel: string }) | null;
  projectId: string | null;
  projectName: string | null;
  serviceName: string | null;
  pendingReason: string | null;
  reasonRequired: boolean;
  allowedStages: ProjectBoardStageKey[];
};

export type BoardCard = GroupCard | DeliverableCard | TaskCard;

const ACTIVITY_BY_STAGE: Record<string, string> = {
  TO_DO: 'Not started',
  CLIENT_APPROVAL: 'Awaiting approval',
  CHANGES: 'Changes requested',
  COMPLETED: 'Delivered',
};
const STEP_ACTIVITY: Record<string, string> = {
  script: 'Script writing', translation: 'Translation', shoot: 'Shooting', recording: 'Recording', dubbing: 'Dubbing',
  video_edit: 'Video editing', audio_edit: 'Audio editing', mixing: 'Mixing',
};

/** What a deliverable card says it is doing: the step of its column that is still open, or the column's meaning */
function activityOf(stage: string, items: Array<{ step: string; status: string }>): string {
  const steps = STAGE_STEPS[stage];
  if (steps) {
    const open = items.find((t) => steps.includes(t.step) && t.status !== 'COMPLETED') ?? items.find((t) => steps.includes(t.step));
    return open ? STEP_ACTIVITY[open.step] ?? STEP_LABELS[open.step] ?? open.step : PROJECT_BOARD_STAGE_LABELS[stage];
  }
  return ACTIVITY_BY_STAGE[stage] ?? PROJECT_BOARD_STAGE_LABELS[stage] ?? stage;
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export async function getBoard(actor: Actor, options: { search?: string }) {
  const scope = scopeFor(actor);
  const recentCutoff = new Date(Date.now() - COMPLETED_VISIBLE_HOURS * 3_600_000);
  const search = options.search?.trim();
  const pattern = search ? `%${escapeLike(search)}%` : null;

  // Projects created or resized elsewhere get their deliverable rows before they are read
  await ensureDeliverables(db);

  const deliverableRows = await db
    .select({
      id: projectDeliverables.id,
      projectId: projectDeliverables.projectId,
      itemNo: projectDeliverables.itemNo,
      stage: projectDeliverables.boardStage,
      needsReview: projectDeliverables.needsReview,
      projectName: projects.projectName,
      clientName: projects.clientName,
      projectStatus: projects.projectStatus,
      itemCount: projects.itemCount,
      itemLabel: projects.itemLabel,
      workflow: projects.workflow,
      endDate: projects.endDate,
      itemDeadlines: projects.itemDeadlines,
    })
    .from(projectDeliverables)
    .innerJoin(projects, eq(projects.id, projectDeliverables.projectId))
    .where(
      and(
        deliverableScope(actor, scope),
        // On-hold projects are paused: not on the board
        sql`${projects.projectStatus} <> 'ON_HOLD'`,
        sql`${projectDeliverables.itemNo} <= greatest(${projects.itemCount}, 1)`,
        // A completed order has nothing left to start
        sql`NOT (${projects.projectStatus} = 'COMPLETED' AND ${projectDeliverables.boardStage} = 'TO_DO')`,
        sql`(${projectDeliverables.boardStage} <> 'COMPLETED' OR coalesce(${projectDeliverables.boardStageUpdatedAt}, ${projectDeliverables.createdAt}) >= ${recentCutoff})`,
        pattern ? sql`(${projects.projectName} ILIKE ${pattern} OR ${projects.clientName} ILIKE ${pattern})` : undefined
      )
    )
    .orderBy(asc(projects.projectName), asc(projects.id), asc(projectDeliverables.itemNo));

  const projectIds = [...new Set(deliverableRows.map((d) => d.projectId))];
  const [stepTasks, deliveredRows] = await Promise.all([
    projectIds.length
      ? db
          .select({
            projectId: tasks.projectId,
            itemNo: sql<number>`coalesce(${tasks.itemNo}, 1)`,
            step: tasks.workflowStep,
            status: tasks.status,
            assigneeId: users.id,
            assigneeName: users.name,
          })
          .from(tasks)
          .leftJoin(users, eq(users.id, tasks.assignedTo))
          .where(and(inArray(tasks.projectId, projectIds), sql`${tasks.workflowStep} IS NOT NULL`, sql`${tasks.archivedAt} IS NULL`, stepTaskScope(actor, scope)))
          .orderBy(asc(tasks.position))
      : [],
    projectIds.length && scope !== 'own'
      ? db
          .select({ projectId: projectDeliverables.projectId, n: sql<number>`count(*)::int` })
          .from(projectDeliverables)
          .where(and(inArray(projectDeliverables.projectId, projectIds), eq(projectDeliverables.boardStage, 'COMPLETED')))
          .groupBy(projectDeliverables.projectId)
      : [],
  ]);
  const delivered = new Map(deliveredRows.map((r) => [r.projectId, r.n]));
  const tasksOf = new Map<string, typeof stepTasks>();
  for (const t of stepTasks) {
    const k = `${t.projectId}:${Number(t.itemNo)}`;
    tasksOf.set(k, [...(tasksOf.get(k) ?? []), t]);
  }

  const cards: BoardCard[] = [];
  const groups = new Map<string, GroupCard>();
  for (const d of deliverableRows) {
    const allowedStages = stagesForSteps(d.workflow.map((s) => s.key));
    const due = iso(itemDeadline(d, d.itemNo));
    // Untouched items of a bulk order collapse into one project card (managers and BDMs; staff see their own items)
    if (d.stage === 'TO_DO' && d.itemCount > 1 && scope !== 'own') {
      const group = groups.get(d.projectId);
      if (group) {
        group.remaining++;
        group.itemNos.push(d.itemNo);
      } else {
        const card: GroupCard = {
          kind: 'group',
          key: `g:${d.projectId}`,
          projectId: d.projectId,
          projectName: d.projectName,
          clientName: d.clientName,
          stage: 'TO_DO',
          itemLabel: d.itemLabel,
          itemCount: d.itemCount,
          remaining: 1,
          itemNos: [d.itemNo],
          delivered: delivered.get(d.projectId) ?? 0,
          dueDate: iso(d.endDate),
          allowedStages,
        };
        groups.set(d.projectId, card);
        cards.push(card);
      }
      continue;
    }
    const items = (tasksOf.get(`${d.projectId}:${d.itemNo}`) ?? []).map((t) => ({ step: t.step!, status: t.status }));
    const steps = new Map<string, boolean>();
    for (const t of items) steps.set(t.step, (steps.get(t.step) ?? true) && t.status === 'COMPLETED');
    const people = new Map<string, Person>();
    for (const t of tasksOf.get(`${d.projectId}:${d.itemNo}`) ?? []) if (t.assigneeId) people.set(t.assigneeId, { id: t.assigneeId, name: t.assigneeName ?? '' });
    cards.push({
      kind: 'deliverable',
      key: `d:${d.id}`,
      id: d.id,
      projectId: d.projectId,
      projectName: d.projectName,
      clientName: d.clientName,
      itemNo: d.itemNo,
      itemCount: Math.max(1, d.itemCount),
      itemLabel: d.itemLabel,
      label: deliverableLabel(d.itemLabel, d.itemNo, Math.max(1, d.itemCount)),
      stage: d.stage as ProjectBoardStageKey,
      activity: activityOf(d.stage, items),
      stepsDone: [...steps.values()].filter(Boolean).length,
      stepsTotal: steps.size,
      assignees: [...people.values()],
      dueDate: due,
      needsReview: scope === 'all' && d.needsReview,
      allowedStages,
    });
  }

  // Manual tasks: no production step, with or without a project
  const assignee = alias(users, 'assignee');
  const assigneeRole = sql`${assignee.role}`;
  const latestReason = sql<string | null>`(SELECT r.reason FROM task_overdue_reasons r WHERE r.task_id = ${tasks.id} ORDER BY r.created_at DESC LIMIT 1)`;
  const stageExpr = taskStageSql(assigneeRole);
  const manual = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      deadline: tasks.deadline,
      stage: stageExpr,
      projectId: tasks.projectId,
      projectName: projects.projectName,
      serviceName: services.name,
      assigneeId: assignee.id,
      assigneeName: assignee.name,
      assigneeRole: assignee.role,
      pendingReason: latestReason,
      reasonRequired: reasonRequiredSql,
    })
    .from(tasks)
    .leftJoin(assignee, eq(assignee.id, tasks.assignedTo))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(services, eq(services.id, tasks.serviceId))
    .where(
      and(
        sql`${tasks.workflowStep} IS NULL`,
        sql`${tasks.archivedAt} IS NULL`,
        manualTaskScope(actor, scope, assigneeRole),
        sql`(${projects.id} IS NULL OR ${projects.projectStatus} <> 'ON_HOLD')`,
        sql`(${tasks.status} <> 'COMPLETED' OR coalesce(${tasks.completedAt}, ${tasks.updatedAt}) >= ${recentCutoff}
          OR (${tasks.assignedTo} = ${actor.id} AND ${reasonRequiredSql}))`,
        pattern ? sql`(${tasks.title} ILIKE ${pattern} OR ${projects.projectName} ILIKE ${pattern} OR ${assignee.name} ILIKE ${pattern})` : undefined
      )
    )
    .orderBy(sql`${tasks.deadline} ASC NULLS LAST`, desc(tasks.createdAt))
    .limit(500);
  for (const t of manual) {
    cards.push({
      kind: 'task',
      key: `t:${t.id}`,
      id: t.id,
      title: t.title,
      stage: t.stage,
      status: t.status,
      completed: t.status === 'COMPLETED',
      priority: t.priority,
      deadline: iso(t.deadline),
      assignee: t.assigneeId ? { id: t.assigneeId, name: t.assigneeName ?? '', role: t.assigneeRole ?? '', roleLabel: PRODUCTION_ROLE_LABELS[t.assigneeRole ?? ''] ?? '' } : null,
      projectId: t.projectId,
      projectName: t.projectName,
      serviceName: t.serviceName,
      pendingReason: t.status !== 'COMPLETED' ? t.pendingReason : null,
      reasonRequired: t.reasonRequired,
      allowedStages: MANUAL_TASK_STAGES,
    });
  }


  // Everyone with the board drags the cards on it; the board only holds the cards they may see
  return { canMove: true, scope, cards };
}

// ─── Project details ─────────────────────────────────────────────────────────

async function requireVisibleProject(actor: Actor, id: string) {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, id), visibleProjects(projects.id, actor)))
    .limit(1);
  if (!row) {
    const [exists] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).limit(1);
    throw new HttpError(exists ? 403 : 404, exists ? "You can't open this project" : 'Project not found');
  }
}

/**
 * Project details from the board. Managers (and a BDM for their client) get the whole project: every deliverable's
 * column, the team, production tasks, history and activity. Everybody else gets the project's name and dates plus
 * only their own deliverables, tasks and actions.
 */
export async function getProjectDetails(actor: Actor, id: string) {
  const scope = scopeFor(actor);
  await requireVisibleProject(actor, id);
  await ensureDeliverables(db, [id]);
  const [project] = await db
    .select({
      id: projects.id,
      projectName: projects.projectName,
      clientName: projects.clientName,
      projectStatus: projects.projectStatus,
      boardStage: projects.boardStage,
      boardStageUpdatedAt: projects.boardStageUpdatedAt,
      startDate: projects.startDate,
      endDate: projects.endDate,
      itemCount: projects.itemCount,
      itemLabel: projects.itemLabel,
      itemDeadlines: projects.itemDeadlines,
      projectType: projects.projectType,
      description: projects.description,
      workflow: projects.workflow,
    })
    .from(projects)
    .where(eq(projects.id, id))
    .limit(1);
  const full = scope !== 'own';
  const mover = users;
  const [progress, team, taskRows, deliverables, transitions, activity] = await Promise.all([
    full ? progressFor([project]) : Promise.resolve(new Map<string, ProjectProgress>()),
    full
      ? db
          .select({ id: users.id, name: users.name, role: users.role })
          .from(projectTeamMembers)
          .innerJoin(users, eq(users.id, projectTeamMembers.userId))
          .where(eq(projectTeamMembers.projectId, id))
      : Promise.resolve([] as Array<{ id: string; name: string; role: string }>),
    db
      .select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        workflowStep: tasks.workflowStep,
        itemNo: tasks.itemNo,
        productionRole: tasks.productionRole,
        deadline: tasks.deadline,
        completedAt: tasks.completedAt,
        archivedAt: tasks.archivedAt,
        assigneeId: users.id,
        assigneeName: users.name,
        assigneeRole: users.role,
      })
      .from(tasks)
      .leftJoin(users, eq(users.id, tasks.assignedTo))
      .where(and(eq(tasks.projectId, id), full ? undefined : eq(tasks.assignedTo, actor.id)))
      .orderBy(asc(sql`coalesce(${tasks.itemNo}, 1)`), asc(tasks.position), asc(tasks.createdAt)),
    db
      .select({
        id: projectDeliverables.id,
        itemNo: projectDeliverables.itemNo,
        stage: projectDeliverables.boardStage,
        needsReview: projectDeliverables.needsReview,
        reviewNote: projectDeliverables.reviewNote,
        startedAt: projectDeliverables.startedAt,
        completedAt: projectDeliverables.completedAt,
      })
      .from(projectDeliverables)
      .where(and(eq(projectDeliverables.projectId, id), sql`${projectDeliverables.itemNo} <= greatest(${project.itemCount}, 1)`, deliverableScope(actor, scope)))
      .orderBy(asc(projectDeliverables.itemNo)),
    db
      .select({
        id: projectStageTransitions.id,
        deliverableId: projectStageTransitions.deliverableId,
        itemNo: projectDeliverables.itemNo,
        fromStage: projectStageTransitions.fromStage,
        toStage: projectStageTransitions.toStage,
        progress: projectStageTransitions.progress,
        note: projectStageTransitions.note,
        createdAt: projectStageTransitions.createdAt,
        movedByName: mover.name,
      })
      .from(projectStageTransitions)
      .leftJoin(mover, eq(mover.id, projectStageTransitions.movedBy))
      .leftJoin(projectDeliverables, eq(projectDeliverables.id, projectStageTransitions.deliverableId))
      .where(
        and(
          eq(projectStageTransitions.projectId, id),
          sql`${projectStageTransitions.taskId} IS NULL`,
          full ? undefined : sql`${projectStageTransitions.deliverableId} IS NOT NULL AND ${deliverableScope(actor, scope)}`
        )
      )
      .orderBy(desc(projectStageTransitions.createdAt))
      .limit(100),
    db
      .select({ id: activities.id, action: activities.action, metadata: activities.metadata, entityType: activities.entityType, createdAt: activities.createdAt, actorName: users.name })
      .from(activities)
      .leftJoin(users, eq(users.id, activities.actorId))
      .where(and(eq(activities.projectId, id), full ? undefined : eq(activities.actorId, actor.id)))
      .orderBy(desc(activities.createdAt))
      .limit(50),
  ]);

  const live = taskRows.filter((t) => !t.archivedAt);
  const productionTasks = live.filter((t) => t.workflowStep);
  const people = new Map<string, { id: string; name: string; role: string; work: string[] }>();
  for (const m of team) people.set(m.id, { ...m, work: [] });
  for (const t of live) {
    if (!t.assigneeId) continue;
    const entry = people.get(t.assigneeId) ?? { id: t.assigneeId, name: t.assigneeName ?? '', role: t.assigneeRole ?? '', work: [] };
    const label = t.workflowStep ? STEP_LABELS[t.workflowStep] ?? t.workflowStep : 'Tasks';
    if (!entry.work.includes(label)) entry.work.push(label);
    people.set(t.assigneeId, entry);
  }
  const total = full ? Math.max(1, project.itemCount) : deliverables.length;
  const counts = stageCounts(deliverables.map((d) => d.stage), total);
  const { workflow, itemDeadlines: _deadlines, ...info } = project;
  const canMove = canMoveCards(actor.role);
  return {
    project: info,
    scope,
    canMove,
    canComplete: canMove && project.projectStatus !== 'COMPLETED',
    canReopen: canMove && project.projectStatus === 'COMPLETED',
    /** Every deliverable is in Completed: coordination may now complete the project (it never happens by itself) */
    readyToComplete: full && project.projectStatus !== 'COMPLETED' && counts.COMPLETED === counts.total,
    allowedStages: stagesForSteps(workflow.map((s) => s.key)),
    stages: counts,
    progress: full ? progress.get(id)! : null,
    deliverables: deliverables.map((d) => ({
      ...d,
      label: deliverableLabel(project.itemLabel, d.itemNo, Math.max(1, project.itemCount)),
      dueDate: iso(itemDeadline(project, d.itemNo)),
      needsReview: full && d.needsReview,
      reviewNote: full ? d.reviewNote : null,
    })),
    assignees: [...people.values()].map((p) => ({ ...p, roleLabel: PRODUCTION_ROLE_LABELS[p.role] ?? p.role })),
    productionTasks: productionTasks.map(({ archivedAt: _a, ...t }) => ({
      ...t,
      stepLabel: STEP_LABELS[t.workflowStep!] ?? t.workflowStep,
      // Shown to coordination so a task given to the wrong kind of employee (a developer on a shoot) can be fixed
      roleMismatch: full && !!t.assigneeRole && rolesForStep(t.workflowStep!).length > 0 && !rolesForStep(t.workflowStep!).includes(t.assigneeRole as never),
    })),
    employeeTasks: live.filter((t) => !t.workflowStep).map(({ archivedAt: _a, workflowStep: _w, itemNo: _i, productionRole: _p, ...t }) => t),
    transitions: transitions.map((t) => ({
      ...t,
      label: t.itemNo ? deliverableLabel(project.itemLabel, t.itemNo, Math.max(1, project.itemCount)) : null,
    })),
    activity,
  };
}

// ─── Deliverable details ─────────────────────────────────────────────────────

async function loadVisibleDeliverable(actor: Actor, scope: WorkScope, id: string) {
  const [row] = await db
    .select({
      id: projectDeliverables.id,
      projectId: projectDeliverables.projectId,
      itemNo: projectDeliverables.itemNo,
      stage: projectDeliverables.boardStage,
      stageUpdatedAt: projectDeliverables.boardStageUpdatedAt,
      startedAt: projectDeliverables.startedAt,
      completedAt: projectDeliverables.completedAt,
      needsReview: projectDeliverables.needsReview,
      reviewNote: projectDeliverables.reviewNote,
    })
    .from(projectDeliverables)
    .where(and(eq(projectDeliverables.id, id), deliverableScope(actor, scope)))
    .limit(1);
  if (!row) {
    const [exists] = await db.select({ id: projectDeliverables.id }).from(projectDeliverables).where(eq(projectDeliverables.id, id)).limit(1);
    throw new HttpError(exists ? 403 : 404, exists ? "You can't open this deliverable" : 'Deliverable not found');
  }
  return row;
}

/** One deliverable: its column, dates, the tasks on it, their reasons and comments, and its own history */
export async function getDeliverableDetails(actor: Actor, id: string) {
  const scope = scopeFor(actor);
  const d = await loadVisibleDeliverable(actor, scope, id);
  const full = scope !== 'own';
  const [project] = await db
    .select({
      id: projects.id,
      projectName: projects.projectName,
      clientName: projects.clientName,
      projectStatus: projects.projectStatus,
      itemCount: projects.itemCount,
      itemLabel: projects.itemLabel,
      endDate: projects.endDate,
      itemDeadlines: projects.itemDeadlines,
      workflow: projects.workflow,
    })
    .from(projects)
    .where(eq(projects.id, d.projectId))
    .limit(1);

  const itemTasks = await db
    .select({
      id: tasks.id,
      title: tasks.title,
      step: tasks.workflowStep,
      status: tasks.status,
      deadline: tasks.deadline,
      assignedAt: tasks.assignedAt,
      completedAt: tasks.completedAt,
      approvalStatus: tasks.approvalStatus,
      revisionCount: tasks.revisionCount,
      assigneeId: users.id,
      assigneeName: users.name,
      assigneeRole: users.role,
    })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.assignedTo))
    .where(
      and(
        eq(tasks.projectId, d.projectId),
        sql`coalesce(${tasks.itemNo}, 1) = ${d.itemNo}`,
        sql`${tasks.workflowStep} IS NOT NULL`,
        sql`${tasks.archivedAt} IS NULL`,
        stepTaskScope(actor, scope)
      )
    )
    .orderBy(asc(tasks.position));
  const taskIds = itemTasks.map((t) => t.id);
  const author = alias(users, 'author');
  const [reasons, notes, history, activity] = await Promise.all([
    taskIds.length
      ? db
          .select({ id: taskOverdueReasons.id, taskId: taskOverdueReasons.taskId, reason: taskOverdueReasons.reason, status: taskOverdueReasons.status, createdAt: taskOverdueReasons.createdAt, byName: author.name })
          .from(taskOverdueReasons)
          .leftJoin(author, eq(author.id, taskOverdueReasons.userId))
          .where(inArray(taskOverdueReasons.taskId, taskIds))
          .orderBy(desc(taskOverdueReasons.createdAt))
      : [],
    taskIds.length
      ? db
          .select({ id: comments.id, taskId: comments.entityId, content: comments.content, isInternal: comments.isInternal, createdAt: comments.createdAt, byName: author.name })
          .from(comments)
          .leftJoin(author, eq(author.id, comments.authorId))
          .where(and(eq(comments.entityType, 'TASK'), inArray(comments.entityId, taskIds), full ? undefined : eq(comments.isInternal, false)))
          .orderBy(desc(comments.createdAt))
          .limit(100)
      : [],
    db
      .select({ id: projectStageTransitions.id, fromStage: projectStageTransitions.fromStage, toStage: projectStageTransitions.toStage, note: projectStageTransitions.note, createdAt: projectStageTransitions.createdAt, movedByName: users.name })
      .from(projectStageTransitions)
      .leftJoin(users, eq(users.id, projectStageTransitions.movedBy))
      .where(eq(projectStageTransitions.deliverableId, d.id))
      .orderBy(desc(projectStageTransitions.createdAt)),
    db
      .select({ id: activities.id, action: activities.action, metadata: activities.metadata, createdAt: activities.createdAt, actorName: users.name })
      .from(activities)
      .leftJoin(users, eq(users.id, activities.actorId))
      .where(
        and(
          eq(activities.projectId, d.projectId),
          taskIds.length
            ? sql`(${activities.entityId} = ${d.id} OR ${inArray(activities.entityId, taskIds)})`
            : eq(activities.entityId, d.id),
          full ? undefined : eq(activities.actorId, actor.id)
        )
      )
      .orderBy(desc(activities.createdAt))
      .limit(50),
  ]);

  const itemCount = Math.max(1, project.itemCount);
  const timesInChanges = history.filter((h) => h.toStage === 'CHANGES').length;
  // The client's answer is what the board says (a task's approvalStatus is coordination signing off a step, not
  // the client): Client Approval is waiting, Changes is the client asking for changes, Completed is accepted
  const approval = d.stage === 'COMPLETED'
    ? 'APPROVED'
    : d.stage === 'CHANGES'
      ? 'CHANGES_REQUESTED'
      : d.stage === 'CLIENT_APPROVAL'
        ? 'AWAITING'
        : 'NOT_SENT';
  return {
    deliverable: {
      id: d.id,
      itemNo: d.itemNo,
      label: deliverableLabel(project.itemLabel, d.itemNo, itemCount),
      stage: d.stage,
      stageUpdatedAt: d.stageUpdatedAt,
      startedAt: d.startedAt,
      completedAt: d.completedAt,
      dueDate: iso(itemDeadline(project, d.itemNo)),
      needsReview: full && d.needsReview,
      reviewNote: full ? d.reviewNote : null,
      clientApproval: approval,
      revisions: timesInChanges + itemTasks.reduce((n, t) => n + (t.revisionCount ?? 0), 0),
      delivered: d.stage === 'COMPLETED',
    },
    project: { id: project.id, projectName: project.projectName, clientName: project.clientName, projectStatus: project.projectStatus, itemCount, itemLabel: project.itemLabel },
    scope,
    // Whoever can open the deliverable can move it
    canMove: true,
    allowedStages: stagesForSteps(project.workflow.map((s) => s.key)),
    tasks: itemTasks.map((t) => ({
      ...t,
      stepLabel: STEP_LABELS[t.step!] ?? t.step,
      roleMismatch: full && !!t.assigneeRole && !rolesForStep(t.step!).includes(t.assigneeRole as never) && rolesForStep(t.step!).length > 0,
    })),
    reasons,
    comments: notes,
    history,
    activity,
  };
}

// ─── Moving cards ────────────────────────────────────────────────────────────

/**
 * Moving a card: coordination, admins and super admins move any card; everybody else the cards on their own board
 * (their deliverables, their own manual tasks). Returns whether the actor moves any card.
 */
function cardMover(actor: Actor): { anyCard: boolean; scope: WorkScope } {
  return { anyCard: canMoveCards(actor.role), scope: scopeFor(actor) };
}

function requireMover(actor: Actor) {
  if (!canMoveCards(actor.role)) throw new HttpError(403, 'Only coordination, admins and super admins move cards on the board');
}

function parseStage(value: unknown): ProjectBoardStageKey {
  if (!isProjectBoardStage(value)) throw new HttpError(400, 'Choose a column');
  return value;
}

const parseNote = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 1000) || null : null);

/** Item progress at the moment of a move, kept with the history entry */
async function itemSnapshot(conn: Conn, projectId: string, itemNo: number) {
  const rows = await conn
    .select({ step: tasks.workflowStep, status: tasks.status })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), sql`coalesce(${tasks.itemNo}, 1) = ${itemNo}`, sql`${tasks.workflowStep} IS NOT NULL`, sql`${tasks.archivedAt} IS NULL`));
  const steps = new Map<string, { done: number; total: number }>();
  for (const r of rows) {
    const s = steps.get(r.step!) ?? { done: 0, total: 0 };
    s.total++;
    if (r.status === 'COMPLETED') s.done++;
    steps.set(r.step!, s);
  }
  return { itemNo, steps: [...steps.entries()].map(([key, v]) => ({ key, label: STEP_LABELS[key] ?? key, ...v })) };
}

/** Applies one deliverable move inside a transaction (row already locked and checked) */
async function applyDeliverableMove(
  tx: Tx,
  actor: Actor,
  d: { id: string; projectId: string; itemNo: number; stage: ProjectBoardStage },
  project: { itemLabel: string; itemCount: number },
  stage: ProjectBoardStageKey,
  note: string | null
) {
  const now = new Date();
  await tx
    .update(projectDeliverables)
    .set({
      boardStage: stage,
      boardStageUpdatedAt: now,
      boardStageUpdatedBy: actor.id,
      startedAt: stage === 'TO_DO' ? undefined : sql`coalesce(${projectDeliverables.startedAt}, ${now})`,
      completedAt: stage === 'COMPLETED' ? now : null,
      // Moving it by hand is the coordinator's confirmation of its column
      needsReview: false,
      updatedAt: now,
    })
    .where(eq(projectDeliverables.id, d.id));
  const snapshot = await itemSnapshot(tx, d.projectId, d.itemNo);
  const label = deliverableLabel(project.itemLabel, d.itemNo, Math.max(1, project.itemCount));
  await tx.insert(projectStageTransitions).values({ projectId: d.projectId, deliverableId: d.id, fromStage: d.stage, toStage: stage, movedBy: actor.id, progress: snapshot, note });
  await tx.insert(activities).values({
    projectId: d.projectId,
    action: 'deliverable.board_stage_moved',
    entityType: 'DELIVERABLE',
    entityId: d.id,
    actorId: actor.id,
    metadata: { itemNo: d.itemNo, label, from: d.stage, to: stage, fromLabel: PROJECT_BOARD_STAGE_LABELS[d.stage], toLabel: PROJECT_BOARD_STAGE_LABELS[stage], ...(note && { note }) },
  });
}

/**
 * Moves one deliverable. Only it changes: other items of the project, the project and every task stay as they are.
 * `fromStage` (the column the card was dragged from) makes a move that crossed someone else's answer 409 instead of
 * silently undoing it.
 */
export async function moveDeliverable(actor: Actor, id: string, body: { stage?: unknown; fromStage?: unknown; note?: unknown }) {
  const { anyCard, scope } = cardMover(actor);
  const stage = parseStage(body.stage);
  if (!anyCard) await loadVisibleDeliverable(actor, scope, id);
  const note = parseNote(body.note);
  const result = await db.transaction(async (tx) => {
    const [d] = await tx
      .select({ id: projectDeliverables.id, projectId: projectDeliverables.projectId, itemNo: projectDeliverables.itemNo, stage: projectDeliverables.boardStage })
      .from(projectDeliverables)
      .where(eq(projectDeliverables.id, id))
      .for('update')
      .limit(1);
    if (!d) throw new HttpError(404, 'Deliverable not found');
    const [project] = await tx
      .select({ workflow: projects.workflow, itemLabel: projects.itemLabel, itemCount: projects.itemCount })
      .from(projects)
      .where(eq(projects.id, d.projectId))
      .limit(1);
    if (!stagesForSteps(project.workflow.map((s) => s.key)).includes(stage)) {
      throw new HttpError(400, `${PROJECT_BOARD_STAGE_LABELS[stage]} is not a stage of this project`);
    }
    if (isProjectBoardStage(body.fromStage) && body.fromStage !== d.stage) {
      throw new HttpError(409, `Someone else already moved it to ${PROJECT_BOARD_STAGE_LABELS[d.stage]}. The board has been refreshed.`);
    }
    if (d.stage === stage) return { moved: false, from: d.stage, projectId: d.projectId };
    await applyDeliverableMove(tx, actor, d, project, stage, note);
    return { moved: true, from: d.stage, projectId: d.projectId };
  });
  if (result.moved) emitKanbanUpdated({ projectId: result.projectId });
  return { id, stage, from: result.from, moved: result.moved };
}

/**
 * Starts production on items still in To-Do (dragging the grouped project card): the chosen item numbers, or the
 * lowest `count` of them. The items are locked first, so two coordinators starting items at the same time never
 * move the same item twice or more items than remain.
 */
export async function startDeliverables(actor: Actor, projectId: string, body: { stage?: unknown; itemNos?: unknown; count?: unknown; note?: unknown }) {
  const { anyCard, scope } = cardMover(actor);
  const stage = parseStage(body.stage);
  if (stage === 'TO_DO') throw new HttpError(400, 'Choose the column to move them to');
  const note = parseNote(body.note);
  const wanted = Array.isArray(body.itemNos) ? [...new Set(body.itemNos)] : null;
  if (wanted && (!wanted.length || wanted.some((n) => !Number.isInteger(n) || (n as number) < 1))) throw new HttpError(400, 'Choose which items to move');
  const count = wanted ? wanted.length : Number(body.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > MAX_START) throw new HttpError(400, 'Choose how many items to move');

  const moved = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: projects.id, workflow: projects.workflow, itemLabel: projects.itemLabel, itemCount: projects.itemCount, status: projects.projectStatus })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new HttpError(404, 'Project not found');
    if (!stagesForSteps(project.workflow.map((s) => s.key)).includes(stage)) {
      throw new HttpError(400, `${PROJECT_BOARD_STAGE_LABELS[stage]} is not a stage of this project`);
    }
    await ensureDeliverables(tx, [projectId]);
    if (!anyCard && wanted) {
      const mine = await tx
        .select({ itemNo: projectDeliverables.itemNo })
        .from(projectDeliverables)
        .where(and(eq(projectDeliverables.projectId, projectId), inArray(projectDeliverables.itemNo, wanted as number[]), deliverableScope(actor, scope)));
      if (mine.length !== wanted.length) throw new HttpError(403, "You can only move the items assigned to you");
    }
    const waiting = await tx
      .select({ id: projectDeliverables.id, projectId: projectDeliverables.projectId, itemNo: projectDeliverables.itemNo, stage: projectDeliverables.boardStage })
      .from(projectDeliverables)
      .where(
        and(
          eq(projectDeliverables.projectId, projectId),
          eq(projectDeliverables.boardStage, 'TO_DO'),
          sql`${projectDeliverables.itemNo} <= greatest(${project.itemCount}, 1)`,
          wanted ? inArray(projectDeliverables.itemNo, wanted as number[]) : undefined,
          // Only the items on the actor's own board
          anyCard ? undefined : deliverableScope(actor, scope)
        )
      )
      .orderBy(asc(projectDeliverables.itemNo))
      .for('update');
    if (wanted && waiting.length !== wanted.length) {
      const free = new Set(waiting.map((w) => w.itemNo));
      const taken = (wanted as number[]).filter((n) => !free.has(n)).sort((a, b) => a - b);
      throw new HttpError(409, `${project.itemLabel} ${taken.join(', ')} ${taken.length === 1 ? 'is' : 'are'} no longer in To-Do. The board has been refreshed.`);
    }
    if (waiting.length < count) {
      throw new HttpError(409, `Only ${waiting.length} ${project.itemLabel.toLowerCase()}${waiting.length === 1 ? ' is' : 's are'} left in To-Do`);
    }
    const chosen = waiting.slice(0, count);
    for (const d of chosen) await applyDeliverableMove(tx, actor, d, project, stage, note);
    return chosen.map((d) => d.itemNo);
  });
  emitKanbanUpdated({ projectId });
  return { projectId, stage, itemNos: moved };
}

/** Moves a manual task card and gives the task the status of that column; its assignee and deadline stay as they are. */
export async function moveTask(actor: Actor, taskId: string, body: { stage?: unknown; fromStage?: unknown; note?: unknown }) {
  const { anyCard } = cardMover(actor);
  const stage = parseStage(body.stage);
  const note = parseNote(body.note);
  const result = await db.transaction(async (tx) => {
    const [t] = await tx
      .select({ id: tasks.id, title: tasks.title, projectId: tasks.projectId, step: tasks.workflowStep, status: tasks.status, assignedTo: tasks.assignedTo, assignedBy: tasks.assignedBy, createdBy: tasks.createdBy, archivedAt: tasks.archivedAt, stage: taskStageSql(sql`(SELECT u.role FROM users u WHERE u.id = ${tasks.assignedTo})`) })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for('update')
      .limit(1);
    if (!t) throw new HttpError(404, 'Task not found');
    if (t.step) throw new HttpError(400, 'A production task moves with its deliverable');
    if (t.archivedAt) throw new HttpError(400, 'Restore the task first');
    if (!anyCard && t.assignedTo !== actor.id) throw new HttpError(403, "You can't move this person's tasks");
    if (t.assignedTo && t.assignedTo !== actor.id) {
      const [assignee] = await tx.select({ role: users.role }).from(users).where(eq(users.id, t.assignedTo)).limit(1);
      if (!canManageRole(actor.role, assignee?.role)) throw new HttpError(403, "You can't move this person's tasks");
    }
    const from = t.stage;
    if (isProjectBoardStage(body.fromStage) && body.fromStage !== from) {
      throw new HttpError(409, `Someone else already moved it to ${PROJECT_BOARD_STAGE_LABELS[from]}. The board has been refreshed.`);
    }
    if (from === stage) return { moved: false as const, from, projectId: t.projectId };
    const now = new Date();
    const status = STAGE_TASK_STATUS[stage];
    await tx
      .update(tasks)
      .set({ boardStage: stage, boardStageUpdatedAt: now, boardStageUpdatedBy: actor.id, ...(status !== t.status && statusValues(status, actor.id, now)) })
      .where(eq(tasks.id, taskId));
    await tx.insert(projectStageTransitions).values({ projectId: t.projectId, taskId, fromStage: from, toStage: stage, movedBy: actor.id, progress: {}, note });
    await tx.insert(activities).values({
      projectId: t.projectId,
      action: 'task.board_stage_moved',
      entityType: 'TASK',
      entityId: taskId,
      actorId: actor.id,
      metadata: { description: t.title, from, to: stage, fromLabel: PROJECT_BOARD_STAGE_LABELS[from], toLabel: PROJECT_BOARD_STAGE_LABELS[stage], ...(note && { note }) },
    });
    return { moved: true as const, from, projectId: t.projectId, task: t, now };
  });
  if (result.moved && stage === 'COMPLETED') notifyCompleted(actor, result.task, result.now);
  if (result.moved) emitKanbanUpdated({ id: taskId, ...(result.projectId && { projectId: result.projectId }) });
  return { id: taskId, stage, from: result.from, moved: result.moved };
}

// ─── Project completion ──────────────────────────────────────────────────────

/**
 * Completes a project: the only way a project becomes Completed. Coordination or an admin confirms it; while items
 * are not in Completed or production tasks are open it answers 409 with what is outstanding, and goes ahead only
 * with `confirmIncomplete`. Deliverables and tasks are left exactly as they are.
 */
export async function completeProject(actor: Actor, id: string, body: { confirmIncomplete?: unknown; note?: unknown }) {
  requireMover(actor);
  const note = parseNote(body.note);
  const result = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: projects.id, name: projects.projectName, status: projects.projectStatus, boardStage: projects.boardStage, itemCount: projects.itemCount, itemLabel: projects.itemLabel, workflow: projects.workflow, createdBy: projects.createdBy })
      .from(projects)
      .where(eq(projects.id, id))
      .for('update')
      .limit(1);
    if (!project) throw new HttpError(404, 'Project not found');
    if (project.status === 'COMPLETED') return { completed: false as const, project };
    await ensureDeliverables(tx, [id]);
    const rows = await tx
      .select({ stage: projectDeliverables.boardStage })
      .from(projectDeliverables)
      .where(and(eq(projectDeliverables.projectId, id), sql`${projectDeliverables.itemNo} <= greatest(${project.itemCount}, 1)`));
    const counts = stageCounts(rows.map((r) => r.stage), Math.max(1, project.itemCount));
    const progress = (await progressFor([project], tx)).get(id)!;
    const pendingItems = counts.total - counts.COMPLETED;
    if ((pendingItems > 0 || progress.openTasks > 0) && body.confirmIncomplete !== true) {
      throw Object.assign(new HttpError(409, 'This project still has work open'), {
        details: { code: 'INCOMPLETE', itemsTotal: counts.total, itemsDone: counts.COMPLETED, pendingItems, openTasks: progress.openTasks, itemLabel: project.itemLabel, stages: counts },
      });
    }
    const now = new Date();
    await tx
      .update(projects)
      .set({ projectStatus: 'COMPLETED', boardStage: 'COMPLETED', boardStageUpdatedAt: now, boardStageUpdatedBy: actor.id, updatedAt: now })
      .where(eq(projects.id, id));
    const snapshot = { itemsTotal: counts.total, itemsDone: counts.COMPLETED, openTasks: progress.openTasks, stages: counts };
    await tx.insert(projectStageTransitions).values({ projectId: id, fromStage: project.boardStage, toStage: 'COMPLETED', movedBy: actor.id, progress: snapshot, note: note ?? 'Project completed' });
    await tx.insert(activities).values({
      projectId: id,
      action: 'project_completed',
      entityType: 'PROJECT',
      entityId: id,
      actorId: actor.id,
      metadata: { fromStatus: project.status, toStatus: 'COMPLETED', progress: snapshot, confirmedIncomplete: pendingItems > 0 || progress.openTasks > 0, ...(note && { note }) },
    });
    return { completed: true as const, project };
  });
  if (result.completed) {
    emitKanbanUpdated({ projectId: id });
    const p = result.project;
    if (p.createdBy && p.createdBy !== actor.id) {
      await notifyUsers([p.createdBy], {
        title: 'Project completed',
        body: `${p.name} was marked as completed`,
        type: 'project-completed',
        link: `/projects/${id}`,
        dedupeKey: `project-completed:${id}:${Date.now()}`,
      }).catch(() => {});
    }
  }
  return { id, completed: result.completed };
}

/** Reopens a completed project (its deliverables keep their columns) */
export async function reopenProject(actor: Actor, id: string) {
  requireMover(actor);
  const [project] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, id)).limit(1);
  if (!project) throw new HttpError(404, 'Project not found');
  if (project.status !== 'COMPLETED') return { id, reopened: false };
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.update(projects).set({ projectStatus: 'ACTIVE', boardStage: 'TO_DO', boardStageUpdatedAt: now, boardStageUpdatedBy: actor.id, updatedAt: now }).where(eq(projects.id, id));
    await tx.insert(projectStageTransitions).values({ projectId: id, fromStage: 'COMPLETED', toStage: 'TO_DO', movedBy: actor.id, progress: {}, note: 'Project reopened' });
    await tx.insert(activities).values({ projectId: id, action: 'project_reopened', entityType: 'PROJECT', entityId: id, actorId: actor.id, metadata: { fromStatus: 'COMPLETED', toStatus: 'ACTIVE' } });
  });
  emitKanbanUpdated({ projectId: id });
  return { id, reopened: true };
}
