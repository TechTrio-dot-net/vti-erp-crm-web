import { and, asc, desc, eq, gte, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index';
import { activities, projectStageTransitions, projectTeamMembers, projects, tasks, users, type ProjectBoardStage } from '../db/schema';
import { HttpError } from '../lib/http';
import { emitKanbanUpdated } from '../lib/realtime';
import { inBdmProjects } from '../lib/scopes';
import { BDM_ROLE } from '../lib/crm';
import { seesAllProjects } from '../lib/menuAccess';
import { PRODUCTION_ROLE_LABELS } from '../../lib/production';
import { STEP_LABELS, orderSteps } from '../../lib/projectWorkflow';
import { PROJECT_BOARD_STAGE_LABELS, canManageTaskBoards, isProjectBoardStage } from '../../lib/projectBoard';

/**
 * The main Project Task Board: one card per project, in the column of its `boardStage`.
 *
 * Two things are kept apart on purpose:
 *  - boardStage: moved only by an authorized user dragging the card (moveProject). Any column to any column.
 *  - production progress: computed from the project's production tasks every time it is read. Completing scripts,
 *    shoots, edits or approvals updates the progress, never the stage. Moving the card never touches the tasks.
 */

export type Actor = { id: string; role: string };

/** Completed cards older than this are left out unless all are asked for, so the column stays usable */
const RECENT_COMPLETED_DAYS = 30;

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

/** Projects the actor sees on the board */
function visibleTo(actor: Actor): SQL | undefined {
  if (actor.role === 'CLIENT') return sql`false`;
  if (canManageTaskBoards(actor.role)) return undefined;
  if (actor.role === BDM_ROLE) return inBdmProjects(projects.id, actor.id);
  if (seesAllProjects(actor.role)) return undefined;
  return sql`${projects.id} IN (SELECT m.project_id FROM project_team_members m WHERE m.user_id = ${actor.id}
    UNION SELECT t.project_id FROM tasks t WHERE t.assigned_to = ${actor.id} AND t.project_id IS NOT NULL)`;
}

export const canMoveProjects = (role: string) => canManageTaskBoards(role);

/**
 * Production progress per project from its production step tasks. An item (video 3) counts once per step however
 * many people hold a task on it (a shoot's videographer and artist): it is done when all of them are.
 */
export async function progressFor(rows: Array<{ id: string; itemCount: number; itemLabel: string; workflow: Array<{ key: string }> }>): Promise<Map<string, ProjectProgress>> {
  const ids = rows.map((r) => r.id);
  const out = new Map<string, ProjectProgress>();
  if (!ids.length) return out;

  const idList = sql.join(ids.map((pid) => sql`${pid}::uuid`), sql`, `);
  // One row per (project, step, item): an item's step is done when every task on it is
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
    db.execute<{ project_id: string; step: string; total: number; done: number; in_review: number; revision: number; open: number }>(sql`
      SELECT project_id, step, count(*)::int AS total, count(*) FILTER (WHERE done)::int AS done,
        count(*) FILTER (WHERE in_review)::int AS in_review, count(*) FILTER (WHERE revision)::int AS revision, sum(open)::int AS open
      FROM (${perItemStep}) s GROUP BY 1, 2`),
    db.execute<{ project_id: string; items: number; items_done: number; approved: number; changes: number }>(sql`
      SELECT project_id, count(*)::int AS items,
        -- An item is delivered once every one of its steps is done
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
    const steps = orderSteps(p.workflow).map((s) => {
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

export async function getBoard(actor: Actor, options: { completed?: 'recent' | 'all'; search?: string }) {
  if (actor.role === 'CLIENT') throw new HttpError(403, 'Forbidden');
  const recentCutoff = new Date(Date.now() - RECENT_COMPLETED_DAYS * 86_400_000);
  const search = options.search?.trim();
  const rows = await db
    .select({
      id: projects.id,
      projectName: projects.projectName,
      clientName: projects.clientName,
      projectStatus: projects.projectStatus,
      boardStage: projects.boardStage,
      boardStageUpdatedAt: projects.boardStageUpdatedAt,
      endDate: projects.endDate,
      itemCount: projects.itemCount,
      itemLabel: projects.itemLabel,
      projectType: projects.projectType,
      workflow: projects.workflow,
    })
    .from(projects)
    .where(
      and(
        visibleTo(actor),
        // On-hold projects are paused: not on the board
        ne(projects.projectStatus, 'ON_HOLD'),
        options.completed === 'all'
          ? undefined
          : or(ne(projects.boardStage, 'COMPLETED'), gte(projects.boardStageUpdatedAt, recentCutoff), isNull(projects.boardStageUpdatedAt)),
        search ? sql`${projects.projectName} ILIKE ${'%' + search.replace(/[%_\\]/g, (c) => '\\' + c) + '%'}` : undefined
      )
    )
    .orderBy(desc(projects.boardStageUpdatedAt), desc(projects.updatedAt));
  const progress = await progressFor(rows);
  const [hidden] =
    options.completed === 'all'
      ? [{ n: 0 }]
      : await db
          .select({ n: sql<number>`count(*)::int` })
          .from(projects)
          .where(and(visibleTo(actor), ne(projects.projectStatus, 'ON_HOLD'), eq(projects.boardStage, 'COMPLETED'), sql`${projects.boardStageUpdatedAt} < ${recentCutoff}`));
  return {
    canMove: canMoveProjects(actor.role),
    hiddenCompleted: hidden?.n ?? 0,
    projects: rows.map(({ workflow: _workflow, ...p }) => ({ ...p, progress: progress.get(p.id)! })),
  };
}

async function requireVisibleProject(actor: Actor, id: string) {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, id), visibleTo(actor)))
    .limit(1);
  if (!row) {
    const [exists] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).limit(1);
    throw new HttpError(exists ? 403 : 404, exists ? "You can't open this project" : 'Project not found');
  }
}

/** Project details from the board: team, production tasks, progress, employee tasks, stage history and activity */
export async function getProjectDetails(actor: Actor, id: string) {
  await requireVisibleProject(actor, id);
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
      projectType: projects.projectType,
      description: projects.description,
      workflow: projects.workflow,
    })
    .from(projects)
    .where(eq(projects.id, id))
    .limit(1);
  const mover = users;
  const [progress, team, taskRows, transitions, activity] = await Promise.all([
    progressFor([project]),
    db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(projectTeamMembers)
      .innerJoin(users, eq(users.id, projectTeamMembers.userId))
      .where(eq(projectTeamMembers.projectId, id)),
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
      .where(eq(tasks.projectId, id))
      .orderBy(asc(sql`coalesce(${tasks.itemNo}, 1)`), asc(tasks.position), asc(tasks.createdAt)),
    db
      .select({
        id: projectStageTransitions.id,
        fromStage: projectStageTransitions.fromStage,
        toStage: projectStageTransitions.toStage,
        progress: projectStageTransitions.progress,
        note: projectStageTransitions.note,
        createdAt: projectStageTransitions.createdAt,
        movedByName: mover.name,
      })
      .from(projectStageTransitions)
      .leftJoin(mover, eq(mover.id, projectStageTransitions.movedBy))
      .where(eq(projectStageTransitions.projectId, id))
      .orderBy(desc(projectStageTransitions.createdAt))
      .limit(100),
    db
      .select({ id: activities.id, action: activities.action, metadata: activities.metadata, entityType: activities.entityType, createdAt: activities.createdAt, actorName: users.name })
      .from(activities)
      .leftJoin(users, eq(users.id, activities.actorId))
      .where(eq(activities.projectId, id))
      .orderBy(desc(activities.createdAt))
      .limit(50),
  ]);

  const productionTasks = taskRows.filter((t) => t.workflowStep);
  // Everyone holding a task on the project, plus the team list
  const people = new Map<string, { id: string; name: string; role: string; work: string[] }>();
  for (const m of team) people.set(m.id, { ...m, work: [] });
  for (const t of taskRows) {
    if (!t.assigneeId || t.archivedAt) continue;
    const entry = people.get(t.assigneeId) ?? { id: t.assigneeId, name: t.assigneeName ?? '', role: t.assigneeRole ?? '', work: [] };
    const label = t.workflowStep ? STEP_LABELS[t.workflowStep] ?? t.workflowStep : 'Tasks';
    if (!entry.work.includes(label)) entry.work.push(label);
    people.set(t.assigneeId, entry);
  }
  const { workflow: _workflow, ...info } = project;
  return {
    project: info,
    canMove: canMoveProjects(actor.role),
    progress: progress.get(id)!,
    assignees: [...people.values()].map((p) => ({ ...p, roleLabel: PRODUCTION_ROLE_LABELS[p.role] ?? p.role })),
    productionTasks: productionTasks.map(({ archivedAt: _a, ...t }) => ({ ...t, stepLabel: STEP_LABELS[t.workflowStep!] ?? t.workflowStep })),
    employeeTasks: taskRows.filter((t) => !t.workflowStep && !t.archivedAt).map(({ archivedAt: _a, workflowStep: _w, itemNo: _i, productionRole: _p, ...t }) => t),
    transitions,
    activity,
  };
}

/**
 * Moves a project card. The only way a project's board stage changes. Moving to Completed while production work is
 * still open needs `confirmIncomplete` (the board shows what is outstanding first); tasks are never changed.
 */
export async function moveProject(actor: Actor, id: string, body: { stage?: unknown; confirmIncomplete?: unknown; note?: unknown }) {
  if (!canMoveProjects(actor.role)) throw new HttpError(403, 'Only coordination, admins and super admins move projects on the board');
  const stage = body.stage;
  if (!isProjectBoardStage(stage)) throw new HttpError(400, 'Choose a column');
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) || null : null;

  const result = await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: projects.id, boardStage: projects.boardStage, itemCount: projects.itemCount, itemLabel: projects.itemLabel, workflow: projects.workflow, projectName: projects.projectName })
      .from(projects)
      .where(eq(projects.id, id))
      .for('update')
      .limit(1);
    if (!project) throw new HttpError(404, 'Project not found');
    if (project.boardStage === stage) return { moved: false as const, from: stage, progress: null };
    const progress = (await progressFor([project])).get(id)!;
    const pendingItems = Math.max(0, progress.itemsTotal - progress.itemsDone);
    if (stage === 'COMPLETED' && (pendingItems > 0 || progress.openTasks > 0) && body.confirmIncomplete !== true) {
      throw Object.assign(new HttpError(409, 'This project still has production work open'), {
        details: { code: 'INCOMPLETE', itemsTotal: progress.itemsTotal, itemsDone: progress.itemsDone, pendingItems, openTasks: progress.openTasks, itemLabel: project.itemLabel },
      });
    }
    const now = new Date();
    await tx.update(projects).set({ boardStage: stage as ProjectBoardStage, boardStageUpdatedAt: now, boardStageUpdatedBy: actor.id }).where(eq(projects.id, id));
    const snapshot = {
      itemsTotal: progress.itemsTotal,
      itemsDone: progress.itemsDone,
      openTasks: progress.openTasks,
      steps: progress.steps.map(({ key, label, done, total }) => ({ key, label, done, total })),
    };
    await tx.insert(projectStageTransitions).values({ projectId: id, fromStage: project.boardStage, toStage: stage as ProjectBoardStage, movedBy: actor.id, progress: snapshot, note });
    await tx.insert(activities).values({
      projectId: id,
      action: 'project.board_stage_moved',
      entityType: 'PROJECT',
      entityId: id,
      actorId: actor.id,
      metadata: { from: project.boardStage, to: stage, fromLabel: PROJECT_BOARD_STAGE_LABELS[project.boardStage], toLabel: PROJECT_BOARD_STAGE_LABELS[stage], progress: snapshot, ...(note && { note }) },
    });
    return { moved: true as const, from: project.boardStage, progress: snapshot };
  });
  if (result.moved) emitKanbanUpdated({ projectId: id });
  return { id, stage, from: result.from, moved: result.moved };
}
