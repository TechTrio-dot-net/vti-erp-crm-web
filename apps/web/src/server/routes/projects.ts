import { Router } from 'express';
import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index';
import { activities, clients, leads, projects, projectTeamMembers, quotationItems, quotations, services, tasks, type ProjectWorkflowStep, type WorkflowStatus } from '../db/schema';
import { authMiddleware, requirePermission, AuthRequest } from '../lib/auth';
import { HttpError, isUuid, pickColumns, sendError, uuidParam } from '../lib/http';
import { inBdmProjects, inMemberProjects, isProjectMember, pick } from '../lib/scopes';
import { ensureDeliverables, trimDeliverables } from '../services/projectBoard';
import { canManageTasks, requireAccessOrMenu, type ScopedRequest } from '../lib/menuAccess';

/** Inside a project only admins, coordination and the client see every task; others see their own */
const ownTasks = <T extends { assignedTo: string | null }>(req: ScopedRequest, rows: T[]): T[] =>
  canManageTasks(req.user!.role) || req.user!.role === 'CLIENT' ? rows : rows.filter((t) => t.assignedTo === req.user!.id);
import { BDM_ROLE } from '../lib/crm';
import { toApi } from '../lib/serialize';
import { emitKanbanUpdated } from '../lib/realtime';
import { createStepTasks, retitleStepTasks, setStepTasks, syncProjectFromTasks } from '../lib/projectSync';
import { MAX_ITEMS, PROJECT_TYPES, STEP_LABELS, WORKFLOW_STEPS as STEP_CATALOG, isStepKey } from '../../lib/projectWorkflow';

const router = Router();
router.use(authMiddleware);
router.param('id', uuidParam);

// The Ads Team runs ads for every project, so it sees them all (its tasks are still only its own)
const MEMBER_SCOPED_ROLES = ['DEVELOPER', 'DESIGNER', 'TEAM_MEMBER', 'MARKETING', 'SUPPORT'];
const EDITABLE_FIELDS = ['projectName', 'clientId', 'startDate', 'endDate', 'projectStatus', 'description'] as const;
const projectRelations = { client: pick.clientName, members: pick.teamMembers, creator: pick.userName } as const;

/** Production follow-ups a project can track (src/lib/projectWorkflow.ts) */
const WORKFLOW_STATUSES: WorkflowStatus[] = ['PENDING', 'IN_PROGRESS', 'DONE'];

function parseWorkflow(value: unknown): ProjectWorkflowStep[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every(isStepKey)) throw new HttpError(400, 'Invalid follow-up steps');
  return STEP_CATALOG.filter((s) => value.includes(s.key)).map((s) => ({
    key: s.key, label: STEP_LABELS[s.key], status: 'PENDING', updatedAt: null, updatedBy: null,
  }));
}

function parseItemCount(value: unknown, fallback = 1): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ITEMS) throw new HttpError(400, `Number of items must be between 1 and ${MAX_ITEMS}`);
  return n;
}

function parseProjectType(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (!PROJECT_TYPES.some((t) => t.key === value)) throw new HttpError(400, 'Invalid project type');
  return value as string;
}

function parseItemLabel(value: unknown, type: string | null): string {
  const given = typeof value === 'string' ? value.trim().slice(0, 40) : '';
  return given || PROJECT_TYPES.find((t) => t.key === type)?.unit || 'Video';
}

function parseTeamMembers(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(isUuid)) throw new HttpError(400, 'Invalid teamMembers');
  return [...new Set(value)];
}

function findProject(id: string) {
  return db.query.projects.findFirst({ where: eq(projects.id, id), with: projectRelations });
}

/** Enforces the same visibility rules as the project list for a single project */
/**
 * `column IN (projects the user has work on)`: on the team, or a task of theirs. What someone who reaches
 * Projects through the menu grant only (production staff) sees.
 */
function inOwnWorkProjects(column: typeof projects.id, userId: string): SQL {
  return sql`${column} IN (SELECT m.project_id FROM project_team_members m WHERE m.user_id = ${userId}
    UNION SELECT t.project_id FROM tasks t WHERE t.assigned_to = ${userId})`;
}

async function canViewProject(req: ScopedRequest, project: { id: string; clientId: string }): Promise<boolean> {
  const role = req.user!.role;
  if (req.ownWorkOnly) {
    const [row] = await db.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.id, project.id), inOwnWorkProjects(projects.id, req.user!.id))).limit(1);
    return !!row;
  }
  if (role === 'CLIENT') return !!req.user!.clientId && project.clientId === req.user!.clientId;
  if (MEMBER_SCOPED_ROLES.includes(role)) return isProjectMember(project.id, req.user!.id);
  if (role === BDM_ROLE) return isBdmProject(project.id, req.user!.id);
  return true;
}

async function isBdmProject(projectId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), inBdmProjects(projects.id, userId)))
    .limit(1);
  return !!row;
}

/** A BDM changes only their own projects; 404 when the project doesn't exist */
async function requireEditableProject(req: AuthRequest, projectId: string): Promise<void> {
  if (req.user!.role !== BDM_ROLE) return;
  if (!(await isBdmProject(projectId, req.user!.id))) {
    const [exists] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
    throw new HttpError(exists ? 403 : 404, exists ? 'Forbidden' : 'Project not found');
  }
}

router.get('/', requireAccessOrMenu('projects', 'read', 'nav.projects'), async (req: ScopedRequest, res) => {
  try {
    let where: SQL | undefined;
    if (req.ownWorkOnly) {
      where = inOwnWorkProjects(projects.id, req.user!.id);
    } else if (req.user!.role === 'CLIENT') {
      where = req.user!.clientId ? eq(projects.clientId, req.user!.clientId) : sql`false`;
    } else if (MEMBER_SCOPED_ROLES.includes(req.user!.role)) {
      where = inMemberProjects(projects.id, req.user!.id);
    } else if (req.user!.role === BDM_ROLE) {
      // A BDM sees only their own projects (created by them, their leads' clients, or on the team)
      where = inBdmProjects(projects.id, req.user!.id);
    }
    // MANAGEMENT, SUPER_ADMIN, PROJECT_MANAGER, coordination see all projects

    const rows = toApi(
      await db.query.projects.findMany({ where, with: projectRelations, orderBy: [desc(projects.updatedAt)] })
    );
    res.json({
      ACTIVE: rows.filter((p) => p.projectStatus === 'ACTIVE'),
      ON_HOLD: rows.filter((p) => p.projectStatus === 'ON_HOLD'),
      COMPLETED: rows.filter((p) => p.projectStatus === 'COMPLETED'),
    });
  } catch (err) {
    sendError(res, err, 'Failed to fetch projects');
  }
});

/**
 * What the client bought, to pre-fill a new project: quotation lines for the client's leads, and accepted
 * quotations written for the same customer without a lead (same email, phone or name), newest first,
 * with the project type each service suggests and the quantity ordered.
 */
router.get('/suggestions', requirePermission('projects', 'create'), async (req, res) => {
  try {
    const clientId = typeof req.query.clientId === 'string' && isUuid(req.query.clientId) ? req.query.clientId : null;
    if (!clientId) return res.status(400).json({ message: 'clientId is required' });
    const rows = await db
      .select({
        quotationId: quotations.id,
        quotationNumber: quotations.quotationNumber,
        quotationStatus: quotations.status,
        createdAt: quotations.createdAt,
        serviceSlug: services.slug,
        serviceName: services.name,
        quantity: quotationItems.quantity,
        description: quotationItems.description,
      })
      .from(quotationItems)
      .innerJoin(quotations, eq(quotations.id, quotationItems.quotationId))
      .leftJoin(leads, eq(leads.id, quotations.leadId))
      .innerJoin(services, eq(services.id, quotationItems.serviceId))
      .where(
        and(
          sql`${quotations.deletedAt} IS NULL`,
          sql`(${leads.clientId} = ${clientId} OR (${quotations.leadId} IS NULL AND ${quotations.status} = 'accepted' AND EXISTS (
            SELECT 1 FROM clients c WHERE c.id = ${clientId} AND (
              (nullif(trim(${quotations.clientEmail}), '') IS NOT NULL AND lower(c.contact_email) = lower(trim(${quotations.clientEmail})))
              OR (length(regexp_replace(coalesce(${quotations.clientPhone}, ''), '[^0-9]', '', 'g')) >= 10
                  AND right(regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(${quotations.clientPhone}, '[^0-9]', '', 'g'), 10))
              OR lower(trim(c.company_name)) = lower(trim(coalesce(nullif(trim(${quotations.clientCompany}), ''), ${quotations.clientName})))))))`
        )
      )
      .orderBy(desc(quotations.createdAt), asc(quotationItems.sortOrder))
      .limit(50);
    res.json(
      rows.map((r) => ({
        ...r,
        projectType: PROJECT_TYPES.find((t) => (t.services as readonly string[]).includes(r.serviceSlug))?.key ?? null,
      }))
    );
  } catch (err) {
    sendError(res, err, 'Failed to load what the client ordered');
  }
});

router.get('/:id', requireAccessOrMenu('projects', 'read', 'nav.projects'), async (req: ScopedRequest, res) => {
  try {
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, req.params.id as string),
      with: { ...projectRelations, tasks: { with: { assignee: pick.userName }, orderBy: [asc(tasks.position)] } },
    });
    if (!project) return res.status(404).json({ message: 'Project not found' });
    if (!(await canViewProject(req, project))) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    const visible = ownTasks(req, project.tasks);
    res.json({ ...toApi(project), tasks: toApi(visible) });
  } catch (err) {
    sendError(res, err, 'Failed to fetch project');
  }
});

router.patch('/:id', requirePermission('projects', 'update'), async (req: AuthRequest, res) => {
  try {
    const id = req.params.id as string;
    await requireEditableProject(req, id);
    const updates: Partial<typeof projects.$inferInsert> = pickColumns(projects, req.body, EDITABLE_FIELDS);
    const teamMembers = parseTeamMembers(req.body?.teamMembers);

    const found = await db.transaction(async (tx) => {
      if (updates.clientId) {
        const [client] = await tx
          .select({ contactName: clients.contactName, contactEmail: clients.contactEmail })
          .from(clients)
          .where(eq(clients.id, updates.clientId))
          .limit(1);
        if (!client) throw new HttpError(400, 'Client not found');
        updates.clientName = client.contactName;
        updates.clientEmail = client.contactEmail;
      }
      // updatedAt is always set so the statement is valid even when only teamMembers changed
      const [row] = await tx
        .update(projects)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(projects.id, id))
        .returning({ id: projects.id });
      if (!row) return false;
      if (teamMembers) {
        await tx.delete(projectTeamMembers).where(eq(projectTeamMembers.projectId, id));
        if (teamMembers.length) {
          await tx.insert(projectTeamMembers).values(teamMembers.map((userId) => ({ projectId: id, userId })));
        }
      }
      return true;
    });
    if (!found) return res.status(404).json({ message: 'Project not found' });
    res.json(toApi((await findProject(id))!));
    emitKanbanUpdated({ projectId: id });
  } catch (err) {
    sendError(res, err, 'Failed to update project');
  }
});

router.delete('/:id', requirePermission('projects', 'delete'), async (req: AuthRequest, res) => {
  try {
    await requireEditableProject(req, req.params.id as string);
    const [deleted] = await db
      .delete(projects)
      .where(eq(projects.id, req.params.id as string))
      .returning({ id: projects.id });
    if (!deleted) return res.status(404).json({ message: 'Project not found' });
    res.json({ ok: true });
    emitKanbanUpdated({ projectId: deleted.id });
  } catch (err) {
    sendError(res, err, 'Failed to delete project');
  }
});

router.get('/:id/timeline', requireAccessOrMenu('projects', 'read', 'nav.projects'), async (req: ScopedRequest, res) => {
  try {
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, req.params.id as string),
      columns: { id: true, projectName: true, clientId: true },
      with: { tasks: { with: { assignee: pick.userName }, orderBy: [asc(tasks.deadline)] } },
    });
    if (!project) return res.status(404).json({ message: 'Project not found' });
    if (!(await canViewProject(req, project))) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    const visible = ownTasks(req, project.tasks);
    res.json({ project: { id: project.id, projectName: project.projectName }, tasks: toApi(visible) });
  } catch (err) {
    sendError(res, err, 'Failed to fetch timeline');
  }
});

router.get('/:id/activity', requireAccessOrMenu('projects', 'read', 'nav.projects'), async (req: ScopedRequest, res) => {
  try {
    const id = req.params.id as string;
    const [project] = await db
      .select({ id: projects.id, clientId: projects.clientId })
      .from(projects)
      .where(eq(projects.id, id))
      .limit(1);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    if (!(await canViewProject(req, project))) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    const rows = await db.query.activities.findMany({
      // Through the menu grant only: what they did themselves
      where: req.ownWorkOnly ? and(eq(activities.projectId, id), eq(activities.actorId, req.user!.id)) : eq(activities.projectId, id),
      with: { actor: pick.userName },
      orderBy: [desc(activities.createdAt)],
      limit: 50,
    });
    res.json(toApi(rows));
  } catch (err) {
    sendError(res, err, 'Failed to fetch activity');
  }
});

router.patch('/:id/stage', requirePermission('projects', 'update'), async (req: AuthRequest, res) => {
  try {
    await requireEditableProject(req, req.params.id as string);
    const { projectStatus } = pickColumns(projects, { projectStatus: req.body?.stage }, ['projectStatus']);
    if (!projectStatus || !['ACTIVE', 'ON_HOLD', 'COMPLETED'].includes(projectStatus)) {
      return res.status(400).json({ message: 'Invalid stage' });
    }
    const [updated] = await db
      .update(projects)
      .set({ projectStatus })
      .where(eq(projects.id, req.params.id as string))
      .returning({ id: projects.id });
    if (!updated) return res.status(404).json({ message: 'Project not found' });
    res.json(toApi((await findProject(updated.id))!));
    emitKanbanUpdated({ projectId: updated.id });
  } catch (err) {
    sendError(res, err, 'Failed to update project');
  }
});

/** Moves one follow-up step (shoot, video edit, post, ads) to Pending, In progress or Done */
router.patch('/:id/workflow/:key', requirePermission('projects', 'update'), async (req: AuthRequest, res) => {
  try {
    await requireEditableProject(req, req.params.id as string);
    const status = req.body?.status as WorkflowStatus;
    if (!WORKFLOW_STATUSES.includes(status)) return res.status(400).json({ message: 'Invalid status' });
    const id = req.params.id as string;
    const [project] = await db.select({ workflow: projects.workflow }).from(projects).where(eq(projects.id, id)).limit(1);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    if (!project.workflow.some((step) => step.key === req.params.key)) return res.status(404).json({ message: 'Step not found' });

    const workflow = project.workflow.map((step) =>
      step.key === req.params.key ? { ...step, status, updatedAt: new Date().toISOString(), updatedBy: req.user!.id } : step
    );
    await db.update(projects).set({ workflow, updatedAt: new Date() }).where(eq(projects.id, id));
    // The step's task follows it on the board, and the project completes once every task is done
    await setStepTasks(id, req.params.key as string, status);
    await syncProjectFromTasks(id, req.user!.id);
    res.json(toApi((await findProject(id))!));
    emitKanbanUpdated({ projectId: id });
  } catch (err) {
    sendError(res, err, 'Failed to update follow-up');
  }
});

/** Adds or removes follow-up steps on an existing project; steps kept keep their status */
router.put('/:id/workflow', requirePermission('projects', 'update'), async (req: AuthRequest, res) => {
  try {
    await requireEditableProject(req, req.params.id as string);
    const id = req.params.id as string;
    const wanted = parseWorkflow(req.body?.steps);
    const [project] = await db
      .select({ workflow: projects.workflow, itemCount: projects.itemCount, itemLabel: projects.itemLabel, endDate: projects.endDate, itemDeadlines: projects.itemDeadlines })
      .from(projects)
      .where(eq(projects.id, id))
      .limit(1);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    const workflow = wanted.map((step) => project.workflow.find((s) => s.key === step.key) ?? step);
    const removed = project.workflow.filter((s) => !workflow.some((w) => w.key === s.key)).map((s) => s.key);
    await db.transaction(async (tx) => {
      await tx.update(projects).set({ workflow, updatedAt: new Date() }).where(eq(projects.id, id));
      if (removed.length) await tx.delete(tasks).where(and(eq(tasks.projectId, id), inArray(tasks.workflowStep, removed)));
      await createStepTasks(tx, { id, createdBy: req.user!.id, endDate: project.endDate, itemDeadlines: project.itemDeadlines, itemCount: project.itemCount, itemLabel: project.itemLabel }, workflow);
    });
    await syncProjectFromTasks(id, req.user!.id);
    res.json(toApi((await findProject(id))!));
    emitKanbanUpdated({ projectId: id });
  } catch (err) {
    sendError(res, err, 'Failed to update follow-ups');
  }
});

/**
 * Changes how many items the project has. Adding items creates their step tasks; removing items is only
 * allowed for items nobody has started (all their tasks still in Backlog or To Do).
 */
router.put('/:id/items', requirePermission('projects', 'update'), async (req: AuthRequest, res) => {
  try {
    await requireEditableProject(req, req.params.id as string);
    const id = req.params.id as string;
    const [project] = await db
      .select({ workflow: projects.workflow, itemCount: projects.itemCount, itemLabel: projects.itemLabel, projectType: projects.projectType, endDate: projects.endDate, itemDeadlines: projects.itemDeadlines })
      .from(projects)
      .where(eq(projects.id, id))
      .limit(1);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    const itemCount = parseItemCount(req.body?.itemCount, project.itemCount);
    const itemLabel = req.body?.itemLabel !== undefined ? parseItemLabel(req.body.itemLabel, project.projectType) : project.itemLabel;

    await db.transaction(async (tx) => {
      if (itemCount < project.itemCount) {
        const [started] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(tasks)
          .where(and(eq(tasks.projectId, id), sql`coalesce(${tasks.itemNo}, 1) > ${itemCount}`, sql`${tasks.status} NOT IN ('BACKLOG', 'TO_DO')`));
        if (started.n) throw new HttpError(400, `Items above ${itemCount} have work in progress or done. Move those tasks back first.`);
        await tx.delete(tasks).where(and(eq(tasks.projectId, id), sql`${tasks.workflowStep} IS NOT NULL`, sql`coalesce(${tasks.itemNo}, 1) > ${itemCount}`));
      }
      // Removed items take their deadlines with them
      const itemDeadlines = Object.fromEntries(Object.entries(project.itemDeadlines).filter(([n]) => Number(n) <= itemCount));
      // Deliverables above the new count go too (only ones still in To-Do on the task board)
      if (itemCount < project.itemCount) await trimDeliverables(tx, id, itemCount);
      await tx.update(projects).set({ itemCount, itemLabel, itemDeadlines, updatedAt: new Date() }).where(eq(projects.id, id));
      await createStepTasks(tx, { id, createdBy: req.user!.id, endDate: project.endDate, itemDeadlines, itemCount, itemLabel }, project.workflow);
      await retitleStepTasks(tx, id, itemCount, itemLabel);
      await ensureDeliverables(tx, [id]);
    });
    await syncProjectFromTasks(id, req.user!.id);
    res.json(toApi((await findProject(id))!));
    emitKanbanUpdated({ projectId: id });
  } catch (err) {
    sendError(res, err, 'Failed to update the number of items');
  }
});

router.post('/', requirePermission('projects', 'create'), async (req, res) => {
  try {
    const values = pickColumns(projects, req.body, ['projectName', 'clientId', 'startDate', 'endDate', 'description']);
    const teamMembers = parseTeamMembers(req.body?.teamMembers ?? []) ?? [];
    const workflow = parseWorkflow(req.body?.workflow);
    const projectType = parseProjectType(req.body?.projectType);
    const itemCount = parseItemCount(req.body?.itemCount);
    const itemLabel = parseItemLabel(req.body?.itemLabel, projectType);
    if (!values.projectName?.trim()) return res.status(400).json({ message: 'Project name is required' });
    if (!values.clientId) return res.status(400).json({ message: 'Client not found' });

    const [client] = await db
      .select({ contactName: clients.contactName, contactEmail: clients.contactEmail })
      .from(clients)
      .where(eq(clients.id, values.clientId))
      .limit(1);
    if (!client) return res.status(400).json({ message: 'Client not found' });

    const id = await db.transaction(async (tx) => {
      const [project] = await tx
        .insert(projects)
        .values({
          ...values,
          clientId: values.clientId!,
          projectName: values.projectName!,
          clientName: client.contactName,
          clientEmail: client.contactEmail,
          workflow,
          projectType,
          itemCount,
          itemLabel,
          createdBy: (req as AuthRequest).user!.id,
        })
        .returning({ id: projects.id });
      // Each follow-up step starts as a task in the Backlog
      await createStepTasks(tx, { id: project.id, endDate: values.endDate ?? null, createdBy: (req as AuthRequest).user!.id, itemCount, itemLabel }, workflow);
      if (teamMembers.length) {
        await tx.insert(projectTeamMembers).values(teamMembers.map((userId) => ({ projectId: project.id, userId })));
      }
      // One deliverable per item, each in To-Do on the task board
      await ensureDeliverables(tx, [project.id]);
      return project.id;
    });
    await syncProjectFromTasks(id, (req as AuthRequest).user!.id);

    res.status(201).json(toApi((await findProject(id))!));
    emitKanbanUpdated({ projectId: id });
  } catch (err) {
    sendError(res, err, 'Failed to create project');
  }
});

export default router;
