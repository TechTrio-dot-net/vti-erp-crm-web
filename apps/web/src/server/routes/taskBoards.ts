import { Router, type Response } from 'express';
import { authMiddleware, type AuthRequest } from '../lib/auth';
import { sendError, uuidParam } from '../lib/http';
import { isEmployeeTaskFilter } from '../../lib/projectBoard';
import * as board from '../services/projectBoard';
import * as employeeTasks from '../services/employeeTasks';

/**
 * /api/project-board: the main Project Task Board (a card per deliverable and per manual task, moved only by hand).
 * /api/employee-tasks: every employee's own task board (sticky-note tasks, overdue reasons, extensions).
 * Permissions are checked in the services; every route needs a signed-in staff member.
 */

const actor = (req: AuthRequest) => ({ id: req.user!.id, role: req.user!.role as string });

function fail(res: Response, err: unknown, fallback: string) {
  // A move to Completed with open work answers with what is outstanding, for the confirmation dialog
  const details = (err as { details?: Record<string, unknown> })?.details;
  if (details && (err as { status?: number }).status) {
    res.status((err as { status: number }).status).json({ message: (err as Error).message, ...details });
    return;
  }
  sendError(res, err, fallback);
}

function staffOnly(req: AuthRequest, res: Response, next: () => void) {
  if (req.user?.role === 'CLIENT') {
    res.status(403).json({ message: 'Forbidden' });
    return;
  }
  next();
}

const q = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export const projectBoardRouter = Router();
projectBoardRouter.use(authMiddleware, staffOnly);
projectBoardRouter.param('id', uuidParam);

projectBoardRouter.get('/', async (req: AuthRequest, res) => {
  try {
    res.json(await board.getBoard(actor(req), { search: q(req.query.search) }));
  } catch (err) {
    fail(res, err, 'Failed to load the project board');
  }
});

projectBoardRouter.get('/deliverables/:id', async (req: AuthRequest, res) => {
  try {
    res.json(await board.getDeliverableDetails(actor(req), req.params.id as string));
  } catch (err) {
    fail(res, err, 'Failed to load the deliverable');
  }
});

/** Moves one deliverable card (only that item changes) */
projectBoardRouter.patch('/deliverables/:id/stage', async (req: AuthRequest, res) => {
  try {
    res.json(await board.moveDeliverable(actor(req), req.params.id as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to move the deliverable');
  }
});

/** Moves a manual task card, which sets its status */
projectBoardRouter.patch('/tasks/:id/stage', async (req: AuthRequest, res) => {
  try {
    res.json(await board.moveTask(actor(req), req.params.id as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to move the task');
  }
});

projectBoardRouter.get('/:id', async (req: AuthRequest, res) => {
  try {
    res.json(await board.getProjectDetails(actor(req), req.params.id as string));
  } catch (err) {
    fail(res, err, 'Failed to load the project');
  }
});

/** Dragging the grouped To-Do card: starts the chosen items (or the next `count`) in a production column */
projectBoardRouter.post('/:id/start', async (req: AuthRequest, res) => {
  try {
    res.json(await board.startDeliverables(actor(req), req.params.id as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to move the items');
  }
});

/** The only way a project becomes Completed: an authorized user confirms it */
projectBoardRouter.post('/:id/complete', async (req: AuthRequest, res) => {
  try {
    res.json(await board.completeProject(actor(req), req.params.id as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to complete the project');
  }
});

projectBoardRouter.post('/:id/reopen', async (req: AuthRequest, res) => {
  try {
    res.json(await board.reopenProject(actor(req), req.params.id as string));
  } catch (err) {
    fail(res, err, 'Failed to reopen the project');
  }
});

export const employeeTasksRouter = Router();
employeeTasksRouter.use(authMiddleware, staffOnly);
employeeTasksRouter.param('id', uuidParam);
employeeTasksRouter.param('reasonId', uuidParam);

/** Assign Task, step 1: roles that have active employees */
employeeTasksRouter.get('/roles', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.listRoles(actor(req)));
  } catch (err) {
    fail(res, err, 'Failed to load roles');
  }
});

/** Step 2: the active employees of a role */
employeeTasksRouter.get('/employees', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.listEmployees(actor(req), q(req.query.role) ?? ''));
  } catch (err) {
    fail(res, err, 'Failed to load employees');
  }
});

employeeTasksRouter.get('/project-options', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.projectOptions(actor(req)));
  } catch (err) {
    fail(res, err, 'Failed to load projects');
  }
});

/** Business services a task can be for (Catalog → Services, from the database) */
employeeTasksRouter.get('/service-options', async (_req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.serviceOptions());
  } catch (err) {
    fail(res, err, 'Failed to load services');
  }
});

employeeTasksRouter.get('/extension-requests',async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.pendingExtensions(actor(req)));
  } catch (err) {
    fail(res, err, 'Failed to load extension requests');
  }
});

/** Step 3: an employee's board (yours when no userId is given) with its statistics */
employeeTasksRouter.get('/board', async (req: AuthRequest, res) => {
  try {
    const me = actor(req);
    const filter = q(req.query.filter);
    res.json(
      await employeeTasks.getBoard(me, q(req.query.userId) && req.query.userId !== 'me' ? (req.query.userId as string) : me.id, {
        filter: isEmployeeTaskFilter(filter) ? filter : 'all',
        from: q(req.query.from),
        to: q(req.query.to),
        projectId: q(req.query.projectId),
        serviceId: q(req.query.serviceId),
        includeArchived: req.query.archived === '1',
      })
    );
  } catch (err) {
    fail(res, err, 'Failed to load the task board');
  }
});

/** Your own Task Board in four columns: To-Do, In Progress, Review and Completed */
employeeTasksRouter.get('/status-board', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.getStatusBoard(actor(req)));
  } catch (err) {
    fail(res, err, 'Failed to load the task board');
  }
});

employeeTasksRouter.patch('/:id/status', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.setStatus(actor(req), req.params.id as string, req.body?.status));
  } catch (err) {
    fail(res, err, 'Failed to move the task');
  }
});

/** Step 4: Add Task (the sticky note) */
employeeTasksRouter.post('/', async (req: AuthRequest, res) => {
  try {
    const { task, created } = await employeeTasks.createTask(actor(req), req.body ?? {});
    res.status(created ? 201 : 200).json(task);
  } catch (err) {
    fail(res, err, 'Failed to add the task');
  }
});

employeeTasksRouter.get('/:id', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.getTaskDetail(actor(req), req.params.id as string));
  } catch (err) {
    fail(res, err, 'Failed to load the task');
  }
});

employeeTasksRouter.patch('/:id', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.updateTask(actor(req), req.params.id as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to update the task');
  }
});

employeeTasksRouter.post('/:id/complete', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.setCompleted(actor(req), req.params.id as string, true));
  } catch (err) {
    fail(res, err, 'Failed to complete the task');
  }
});

employeeTasksRouter.post('/:id/reopen', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.setCompleted(actor(req), req.params.id as string, false));
  } catch (err) {
    fail(res, err, 'Failed to reopen the task');
  }
});

employeeTasksRouter.post('/:id/reason', async (req: AuthRequest, res) => {
  try {
    res.status(201).json(await employeeTasks.submitReason(actor(req), req.params.id as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to save the reason');
  }
});

employeeTasksRouter.post('/reasons/:reasonId/decision', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.decideExtension(actor(req), req.params.reasonId as string, req.body ?? {}));
  } catch (err) {
    fail(res, err, 'Failed to save the decision');
  }
});

employeeTasksRouter.post('/:id/archive', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.setArchived(actor(req), req.params.id as string, true));
  } catch (err) {
    fail(res, err, 'Failed to archive the task');
  }
});

employeeTasksRouter.post('/:id/restore', async (req: AuthRequest, res) => {
  try {
    res.json(await employeeTasks.setArchived(actor(req), req.params.id as string, false));
  } catch (err) {
    fail(res, err, 'Failed to restore the task');
  }
});
