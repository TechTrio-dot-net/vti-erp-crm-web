import { Router } from 'express';
import { and, asc, eq, gte, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index';
import { projects, tasks, users } from '../db/schema';
import { authMiddleware, requireRole, AuthRequest } from '../lib/auth';
import { HttpError, optionalId, pickColumns, sendError, uuidParam } from '../lib/http';
import { canManageTasks, requireTaskAccess, requireTaskManager, seesAllProjects, type ScopedRequest } from '../lib/menuAccess';
import { inBdmProjects, inClientProjects, pick } from '../lib/scopes';
import { toApi } from '../lib/serialize';
import { emitKanbanUpdated } from '../lib/realtime';
import { background } from '../lib/background';
import { itemDeadline, projectOfTask, syncProjectFromTasks } from '../lib/projectSync';
import { statusHistory, timingForTasks, withTiming } from '../lib/taskTiming';
import { notifyUsers } from '../services/activityService';
import { taskNotificationLink } from '../lib/notificationLinks';
import { approveTask, startTask, stepCrew } from '../services/production';
import { PRODUCTION_ROLE_LABELS, isProductionStep, rolesForStep } from '../../lib/production';
import { STEP_LABELS } from '../../lib/projectWorkflow';
import {
  sendEmail,
  taskAssignedTemplate,
  taskCompletedTemplate,
  approvalRequiredTemplate,
  approvalApprovedTemplate,
  approvalRejectedTemplate,
} from '../services/emailService';

const router = Router();
router.use(authMiddleware);
router.param('id', uuidParam);

const EDITABLE_FIELDS = [
  'projectId',
  'title',
  'description',
  'assignedTo',
  'priority',
  'deadline',
  'status',
  'tags',
  'position',
  'attachments',
] as const;

const listRelations = { assignee: pick.userNameEmail, project: pick.projectName } as const;

function findTaskWithRelations(id: string) {
  return db.query.tasks.findFirst({ where: eq(tasks.id, id), with: listRelations });
}

async function userName(id: string): Promise<string | undefined> {
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, id)).limit(1);
  return u?.name;
}

/**
 * On a production task, Completed means approved: moving it there on the board runs the production approval, so the
 * hand-in becomes the approved version later stages work from (the approved script on the shoot and edit tasks)
 * and the team is notified. Returns true when it handled the completion.
 */
async function completeProductionTask(req: AuthRequest, task: { id: string; status: string; workflowStep: string | null }, status: unknown) {
  if (status !== 'COMPLETED' || task.status === 'COMPLETED' || !isProductionStep(task.workflowStep)) return false;
  await approveTask({ id: req.user!.id, role: req.user!.role }, task.id, { fromBoard: true });
  return true;
}

/** The employee a production step task is given to must hold a role that works that step */
async function requireStepAssignee(step: string, userId: string): Promise<void> {
  const allowed = rolesForStep(step);
  if (!allowed.length) return; // post, ads, design…: not a production step, anyone may take it
  const [person] = await db.select({ role: users.role, isActive: users.isActive }).from(users).where(eq(users.id, userId)).limit(1);
  if (!person || !person.isActive) throw new HttpError(400, 'Choose an active team member');
  if (!allowed.includes(person.role as never)) {
    throw new HttpError(400, `${STEP_LABELS[step] ?? step} needs a ${allowed.map((r) => PRODUCTION_ROLE_LABELS[r]).join(' or ')}`);
  }
}

const BOARD_STATUSES = ['BACKLOG', 'TO_DO', 'IN_PROGRESS', 'REVIEW', 'REVISION', 'COMPLETED'] as const;

/**
 * Anyone but admins and coordination (requireTaskAccess) moves only their own tasks, and only the status. A production step keeps My Production's rules: it can be started
 * here (same checks and clock as the Start button), while handing work in and approval happen on the
 * task's own page, where the deliverable is attached and coordination reviews it.
 */
async function moveOwnTask(
  req: ScopedRequest,
  task: { id: string; status: string; assignedTo: string | null; projectId: string | null; workflowStep: string | null },
  status: unknown
): Promise<void> {
  if (task.assignedTo !== req.user!.id) throw new HttpError(403, 'This task is not assigned to you');
  if (typeof status !== 'string' || !(BOARD_STATUSES as readonly string[]).includes(status)) throw new HttpError(400, 'Choose a status');
  if (status === task.status) return;
  if (isProductionStep(task.workflowStep)) {
    if (status === 'IN_PROGRESS') return startTask({ id: req.user!.id, role: req.user!.role }, task.id);
    throw new HttpError(409, 'Open the task to hand in your work: coordination reviews and approves it from there.');
  }
  await db
    .update(tasks)
    .set({ status: status as (typeof BOARD_STATUSES)[number], completedAt: status === 'COMPLETED' ? new Date() : null, completedBy: status === 'COMPLETED' ? req.user!.id : null, updatedAt: new Date() })
    .where(eq(tasks.id, task.id));
  await syncProjectFromTasks(task.projectId, req.user!.id);
}

/** On the project's team, or holding one of its tasks */
async function hasWorkOn(projectId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        sql`(EXISTS (SELECT 1 FROM project_team_members m WHERE m.project_id = ${projects.id} AND m.user_id = ${userId})
          OR EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = ${projects.id} AND t.assigned_to = ${userId}))`
      )
    )
    .limit(1);
  return !!row;
}

/** Side effects run after the response is sent; failures are logged, never surfaced to the caller */
function inBackground(label: string, work: () => Promise<unknown>) {
  void background(work(), `Tasks: ${label}`);
}

router.get('/', requireTaskAccess('read'), async (req: ScopedRequest, res) => {
  try {
    const role = req.user!.role;
    // Archived employee tasks stay for reports and history, off every board
    const conditions: (SQL | undefined)[] = [isNull(tasks.archivedAt)];
    // Everyone but admins, coordination and clients sees just the tasks assigned to them
    if (req.ownWorkOnly) conditions.push(eq(tasks.assignedTo, req.user!.id));
    else if (role === 'CLIENT') conditions.push(inClientProjects(tasks.projectId, req.user!.clientId));
    // Admins and coordination see every task

    const { status, priority } = req.query;
    // projectId=none: the manual tasks that belong to no project
    const noProject = req.query.projectId === 'none';
    const projectId = noProject ? undefined : optionalId(req.query.projectId, 'projectId');
    const assignedTo = optionalId(req.query.assignedTo, 'assignedTo');
    if (noProject) conditions.push(isNull(tasks.projectId));
    // Role-wise board: the tasks of everyone holding a role (the person filter narrows it to one of them)
    const assigneeRole = typeof req.query.assigneeRole === 'string' ? req.query.assigneeRole.trim() : '';
    if (assigneeRole) conditions.push(sql`${tasks.assignedTo} IN (SELECT u.id FROM users u WHERE u.role = ${assigneeRole})`);
    if (projectId) conditions.push(eq(tasks.projectId, projectId));
    if (assignedTo) conditions.push(eq(tasks.assignedTo, assignedTo));
    if (typeof status === 'string' && status) conditions.push(eq(tasks.status, status as typeof tasks.$inferSelect.status));
    if (typeof priority === 'string' && priority) conditions.push(eq(tasks.priority, priority as typeof tasks.$inferSelect.priority));

    // Hide COMPLETED tasks older than 24 hours (keep in DB, just don't show)
    if (!status) {
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      conditions.push(
        or(
          ne(tasks.status, 'COMPLETED'),
          gte(tasks.completedAt, cutoff),
          and(isNull(tasks.completedAt), gte(tasks.updatedAt, cutoff))
        )
      );
    }

    const rows = await db.query.tasks.findMany({
      where: and(...conditions),
      with: listRelations,
      orderBy: [asc(tasks.position), asc(tasks.createdAt)],
    });
    res.json(toApi(await withTiming(rows)));
  } catch (err) {
    sendError(res, err, 'Failed to fetch tasks');
  }
});

router.get('/:id', requireTaskAccess('read'), async (req: ScopedRequest, res) => {
  try {
    const task = await db.query.tasks.findFirst({
      where: eq(tasks.id, req.params.id as string),
      with: { assignee: pick.userNameEmail, project: pick.projectNameClient, creator: pick.userName },
    });
    if (!task) return res.status(404).json({ message: 'Task not found' });
    if (req.ownWorkOnly && task.assignedTo !== req.user!.id) return res.status(403).json({ message: 'This task is not assigned to you' });
    if (req.user?.role === 'CLIENT' && task.project?.clientId !== req.user.clientId) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    if (req.user?.role === 'SALES' && task.projectId) {
      const [own] = await db.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.id, task.projectId), inBdmProjects(projects.id, req.user.id))).limit(1);
      if (!own) return res.status(403).json({ message: 'Forbidden' });
    }
    const [timing, history, crew] = await Promise.all([timingForTasks([task.id]), statusHistory(task.id), stepCrew(db, task)]);
    // Production step tasks are assigned per role (videographer + optional artist on a shoot), not to anyone
    const slot = (role: string, t: { id: string; status: string; assignedTo: string | null; assigneeName: string | null } | null) => ({
      role,
      label: PRODUCTION_ROLE_LABELS[role] ?? role,
      taskId: t?.id ?? null,
      status: t?.status ?? null,
      assignedTo: t?.assignedTo ?? null,
      assigneeName: t?.assigneeName ?? null,
    });
    // stepCrew is null for a task with no project, so a crew always comes with one
    const [owner] = crew && task.projectId
      ? await db
          .select({ endDate: projects.endDate, itemDeadlines: projects.itemDeadlines, itemCount: projects.itemCount, itemLabel: projects.itemLabel })
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .limit(1)
      : [];
    const itemNo = task.itemNo ?? 1;
    const production = crew && {
      // The item's delivery date in a bulk order: its own, or the project end date when it has none
      item: owner && {
        label: owner.itemCount > 1 ? `${owner.itemLabel} ${itemNo}` : owner.itemLabel,
        deadline: itemDeadline(owner, itemNo),
        own: !!owner.itemDeadlines[String(itemNo)],
      },
      step: task.workflowStep,
      stepLabel: STEP_LABELS[task.workflowStep!] ?? task.workflowStep,
      itemNo: task.itemNo,
      main: slot(crew.rule.role, crew.main),
      extras: crew.extras.map((e) => slot(e.role, e.task)),
    };
    // canEdit: false for someone working their own task, where only the status moves
    res.json({ ...toApi(task), timeTracking: timing.get(task.id), statusHistory: history, production: production || null, canEdit: !req.ownWorkOnly });
  } catch (err) {
    sendError(res, err, 'Failed to fetch task');
  }
});

/**
 * A new task. Admins, project managers and coordination give it to anyone; everyone else adds tasks for
 * themselves only. The project is optional: a manual task can stand on its own. Someone adding their own
 * task can link only a project they can see.
 */
router.post('/', requireTaskAccess('read'), async (req, res) => {
  try {
    const authReq = req as ScopedRequest;
    const me = authReq.user!;
    const values = pickColumns(tasks, req.body, EDITABLE_FIELDS);
    if (typeof values.title !== 'string' || !values.title.trim()) throw new HttpError(400, 'Give the task a title');
    values.title = values.title.trim();
    if (!canManageTasks(me.role)) values.assignedTo = me.id;
    if (!values.projectId) values.projectId = null;
    else {
      const projectId = optionalId(values.projectId, 'projectId')!;
      const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
      if (!project) throw new HttpError(400, 'Project not found');
      if (!seesAllProjects(me.role) && !(await hasWorkOn(projectId, me.id))) throw new HttpError(403, 'Choose one of your own projects, or none');
    }
    let assigneeRole: string | null = null;
    if (values.assignedTo) {
      const assigneeId = optionalId(values.assignedTo, 'assignedTo')!;
      const [person] = await db.select({ id: users.id, role: users.role }).from(users).where(and(eq(users.id, assigneeId), eq(users.isActive, true))).limit(1);
      if (!person) throw new HttpError(400, 'Choose an active team member');
      assigneeRole = person.role;
    }
    if (!values.status) values.status = 'TO_DO';
    const [created] = await db
      .insert(tasks)
      .values({
        ...values,
        createdBy: authReq.user!.id,
        originalDeadline: values.deadline ?? null,
        assigneeRole,
        ...(values.assignedTo && { assignedAt: new Date(), assignedBy: authReq.user!.id }),
      } as typeof tasks.$inferInsert)
      .returning({ id: tasks.id });
    const task = (await findTaskWithRelations(created.id))!;
    await syncProjectFromTasks(task.projectId, authReq.user!.id);
    res.status(201).json(toApi(task));
    emitKanbanUpdated({ id: task.id });

    // Nobody to tell about a task you gave yourself
    if (task.assignee && task.assignee.id !== me.id) {
      const assignee = task.assignee;
      inBackground('assignment notification', async () => {
        const creatorName = (await userName(authReq.user!.id)) || 'Someone';
        const projectName = task.project?.projectName || '';
        await notifyUsers([assignee.id], {
          title: 'New task assigned',
          body: `${creatorName} assigned you "${task.title}"${projectName ? ` in ${projectName}` : ''}`,
          type: 'task-assigned',
          link: taskNotificationLink(task, assignee.id),
        });
        if (assignee.email) {
          await sendEmail(
            assignee.email,
            'New Task Assigned',
            taskAssignedTemplate({
              taskName: task.title,
              projectName,
              deadline: task.deadline?.toLocaleString(),
              assignedBy: creatorName === 'Someone' ? 'Team' : creatorName,
            }),
            'task-assigned'
          );
        }
      });
    }
  } catch (err) {
    sendError(res, err, 'Failed to create task');
  }
});

router.patch('/:id', requireTaskAccess('update'), async (req, res) => {
  try {
    const authReq = req as ScopedRequest;
    const id = req.params.id as string;
    const [prev] = await db
      .select({ id: tasks.id, status: tasks.status, assignedTo: tasks.assignedTo, projectId: tasks.projectId, workflowStep: tasks.workflowStep })
      .from(tasks)
      .where(eq(tasks.id, id))
      .limit(1);
    if (!prev) return res.status(404).json({ message: 'Task not found' });
    if (authReq.ownWorkOnly) {
      await moveOwnTask(authReq, prev, req.body?.status);
      const task = await findTaskWithRelations(id);
      res.json(toApi(task!));
      emitKanbanUpdated({ id });
      return;
    }

    const updates: Partial<typeof tasks.$inferInsert> = pickColumns(tasks, req.body, EDITABLE_FIELDS);
    // A production step goes only to an employee of a role that works it (no developer on a shoot)
    if (updates.assignedTo && updates.assignedTo !== prev.assignedTo && prev.workflowStep) {
      await requireStepAssignee(prev.workflowStep, optionalId(updates.assignedTo, 'assignedTo')!);
    }
    // Clearing the project turns it into a manual task (production steps always keep theirs)
    if (updates.projectId === ('' as unknown) || updates.projectId === null) {
      if (prev.workflowStep) delete updates.projectId;
      else updates.projectId = null;
    }
    // The approval sets the status (and checks who may approve) before the other fields are saved
    if (await completeProductionTask(authReq, prev, updates.status)) delete updates.status;
    const becameCompleted = updates.status === 'COMPLETED' && prev.status !== 'COMPLETED';
    // (production completions were handled above and announced by the production approval)
    const enteredReview = updates.status === 'REVIEW' && prev.status !== 'REVIEW';
    const reassignedTo = updates.assignedTo && updates.assignedTo !== prev.assignedTo ? updates.assignedTo : null;
    if (becameCompleted) {
      updates.completedAt = new Date();
      updates.completedBy = authReq.user!.id;
    } else if (updates.status && updates.status !== 'COMPLETED') {
      updates.completedAt = null;
      updates.completedBy = null;
    }
    if (reassignedTo) {
      updates.assignedAt = new Date();
      updates.assignedBy = authReq.user!.id;
    }

    if (Object.keys(updates).length > 0) {
      await db.update(tasks).set(updates).where(eq(tasks.id, id));
    }
    const task = await findTaskWithRelations(id);
    if (!task) return res.status(404).json({ message: 'Task not found' });
    // Status or project changes move the follow-up step and can complete (or reopen) the project
    if (updates.status || updates.projectId) {
      await syncProjectFromTasks(task.projectId, authReq.user!.id);
      if (updates.projectId && prev.projectId !== updates.projectId) await syncProjectFromTasks(prev.projectId, authReq.user!.id);
    }
    res.json(toApi(task));
    emitKanbanUpdated({ id });

    const projectName = task.project?.projectName || '';
    if (becameCompleted) {
      inBackground('completion notification', async () => {
        const [completedByName, admins] = await Promise.all([
          userName(authReq.user!.id),
          db.select({ id: users.id, email: users.email }).from(users).where(eq(users.role, 'SUPER_ADMIN')),
        ]);
        await notifyUsers(
          admins.map((a) => a.id),
          {
            title: 'Task completed',
            body: `${completedByName || 'Someone'} completed "${task.title}" in ${projectName}`,
            type: 'task-completed',
            link: taskNotificationLink(task, null),
          }
        );
        const html = taskCompletedTemplate({
          taskName: task.title,
          projectName,
          completedBy: completedByName || 'Unknown',
          completedAt: new Date().toLocaleString(),
        });
        await Promise.all(admins.flatMap((a) => (a.email ? [sendEmail(a.email, 'Task Completed', html, 'task-completed')] : [])));
      });
    }

    // Notify new assignee when task is reassigned
    if (reassignedTo) {
      inBackground('reassignment notification', async () => {
        const assignerName = await userName(authReq.user!.id);
        await notifyUsers([reassignedTo], {
          title: 'Task assigned to you',
          body: `${assignerName || 'Someone'} assigned you "${task.title}" in ${projectName}`,
          type: 'task-assigned',
          link: taskNotificationLink(task, reassignedTo),
        });
        if (task.assignee?.email) {
          await sendEmail(
            task.assignee.email,
            'Task Assigned to You',
            taskAssignedTemplate({
              taskName: task.title,
              projectName,
              deadline: task.deadline?.toLocaleString(),
              assignedBy: assignerName || 'Team',
            }),
            'task-assigned'
          );
        }
      });
    }

    if (enteredReview && task.projectId) {
      const projectId = task.projectId;
      inBackground('approval request email', async () => {
        const [proj] = await db
          .select({ clientEmail: projects.clientEmail })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1);
        if (proj?.clientEmail) {
          await sendEmail(
            proj.clientEmail,
            'Client Approval Required',
            approvalRequiredTemplate({ taskName: task.title, projectName }),
            'approval-required'
          );
        }
      });
    }
  } catch (err) {
    sendError(res, err, 'Failed to update task');
  }
});

router.patch('/:id/reorder', requireTaskAccess('update'), async (req, res) => {
  try {
    const status = req.body?.status as typeof tasks.$inferSelect.status;
    const position = typeof req.body?.position === 'number' ? req.body.position : undefined;
    const [current] = await db
      .select({ id: tasks.id, status: tasks.status, workflowStep: tasks.workflowStep, assignedTo: tasks.assignedTo, projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, req.params.id as string))
      .limit(1);
    if (!current) return res.status(404).json({ message: 'Task not found' });
    if ((req as ScopedRequest).ownWorkOnly) {
      await moveOwnTask(req as ScopedRequest, current, status);
      const task = await findTaskWithRelations(current.id);
      res.json(toApi(task!));
      emitKanbanUpdated({ id: current.id });
      return;
    }
    if (await completeProductionTask(req as AuthRequest, current, status)) {
      if (position !== undefined) await db.update(tasks).set({ position }).where(eq(tasks.id, current.id));
      const done = await db.query.tasks.findFirst({ where: eq(tasks.id, current.id), with: { assignee: pick.userName, project: pick.projectName } });
      return res.json(toApi(done!));
    }
    // Single write; completedAt follows the target status only
    const [moved] = await db
      .update(tasks)
      .set({ status, position, completedAt: status === 'COMPLETED' ? new Date() : null, completedBy: status === 'COMPLETED' ? (req as AuthRequest).user!.id : null })
      .where(eq(tasks.id, req.params.id as string))
      .returning({ id: tasks.id });
    if (!moved) return res.status(404).json({ message: 'Task not found' });
    const task = await db.query.tasks.findFirst({
      where: eq(tasks.id, moved.id),
      with: { assignee: pick.userName, project: pick.projectName },
    });
    await syncProjectFromTasks(task?.projectId, (req as AuthRequest).user!.id);
    res.json(toApi(task!));
    emitKanbanUpdated({ id: moved.id });
  } catch (err) {
    sendError(res, err, 'Failed to reorder task');
  }
});

/** Loads a task for a client approval decision, enforcing that it belongs to the client's project */
async function loadForClientDecision(req: AuthRequest, res: import('express').Response) {
  const task = await db.query.tasks.findFirst({
    where: eq(tasks.id, req.params.id as string),
    columns: { id: true, title: true },
    with: { project: pick.projectNameClient, assignee: pick.userNameEmail },
  });
  if (!task) {
    res.status(404).json({ message: 'Task not found' });
    return null;
  }
  if (!req.user!.clientId || task.project?.clientId !== req.user!.clientId) {
    res.status(403).json({ message: 'Forbidden' });
    return null;
  }
  return task;
}

router.post('/:id/approve', requireRole('CLIENT'), async (req, res) => {
  try {
    const authReq = req as AuthRequest;
    const task = await loadForClientDecision(authReq, res);
    if (!task) return;
    await db
      .update(tasks)
      .set({ approvalStatus: 'APPROVED', approvedBy: authReq.user!.id, approvedAt: new Date() })
      .where(eq(tasks.id, task.id));
    res.json({ ok: true });

    if (task.assignee?.email) {
      void sendEmail(
        task.assignee.email,
        'Deliverable Approved',
        approvalApprovedTemplate({ taskName: task.title, projectName: task.project?.projectName || '' }),
        'approval-approved'
      );
    }
  } catch (err) {
    sendError(res, err, 'Failed to approve');
  }
});

router.post('/:id/reject', requireRole('CLIENT'), async (req, res) => {
  try {
    const authReq = req as AuthRequest;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const task = await loadForClientDecision(authReq, res);
    if (!task) return;
    await db
      .update(tasks)
      .set({
        approvalStatus: 'REJECTED',
        approvedBy: authReq.user!.id,
        approvedAt: new Date(),
        rejectionReason: reason,
        status: 'IN_PROGRESS',
        completedAt: null,
      })
      .where(eq(tasks.id, task.id));
    await syncProjectFromTasks(await projectOfTask(task.id));
    res.json({ ok: true });
    emitKanbanUpdated({ id: task.id });

    if (task.assignee?.email) {
      void sendEmail(
        task.assignee.email,
        'Deliverable Rejected',
        approvalRejectedTemplate({ taskName: task.title, projectName: task.project?.projectName || '', reason }),
        'approval-rejected'
      );
    }
  } catch (err) {
    sendError(res, err, 'Failed to reject');
  }
});

router.delete('/:id', requireTaskManager, async (req, res) => {
  try {
    const [deleted] = await db
      .delete(tasks)
      .where(eq(tasks.id, req.params.id as string))
      .returning({ id: tasks.id, projectId: tasks.projectId });
    if (!deleted) return res.status(404).json({ message: 'Task not found' });
    await syncProjectFromTasks(deleted.projectId);
    res.json({ ok: true });
    emitKanbanUpdated({ id: deleted.id });
  } catch (err) {
    sendError(res, err, 'Failed to delete task');
  }
});

export default router;
