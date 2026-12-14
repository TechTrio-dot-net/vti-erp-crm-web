import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';
import { activities, clients, notifications, projectStageTransitions, projects, services, taskOverdueReasons, tasks } from '../src/server/db/schema';
import { PROJECT_BOARD_STAGES } from '../src/lib/projectBoard';
import { runDeadlineReminders } from '../src/server/jobs/deadlineReminder';

async function newClient(name = 'Garg Furnishings') {
  const [client] = await db
    .insert(clients)
    .values({ companyName: name, contactName: 'Ashish', contactEmail: `${name.replace(/\W/g, '').toLowerCase()}@example.test`, portalLogin: name.replace(/\W/g, '-').toLowerCase() })
    .returning({ id: clients.id });
  return client.id;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysFromNow = (n: number) => ymd(new Date(Date.now() + n * 86_400_000));

describe('Project Task Board', () => {
  let superAdmin: Actor;
  let coordinator: Actor;
  let writer: Actor;
  let bdm: Actor;

  beforeEach(async () => {
    await resetDb();
    superAdmin = await actingAsRole('SUPER_ADMIN');
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
    bdm = await actingAsRole('SALES', { name: 'Bina BDM' });
  });

  async function newProject(name: string, itemCount = 1) {
    const clientId = await newClient(`${name} Co`);
    const { body } = await as(superAdmin)
      .post('/api/projects')
      .send({ projectName: name, clientId, workflow: ['script', 'shoot', 'video_edit'], projectType: 'video', itemCount })
      .expect(201);
    return body as { id: string };
  }

  it('has the seven columns in order and no Backlog', () => {
    expect(PROJECT_BOARD_STAGES.map((s) => s.label)).toEqual(['To-Do', 'Script', 'Shoot', 'Edit', 'Client Approval', 'Changes', 'Completed']);
    expect(PROJECT_BOARD_STAGES.some((s) => s.key === ('BACKLOG' as string))).toBe(false);
  });

  it('shows a project with Script, Shoot and Edit tasks once, in To-Do', async () => {
    const project = await newProject('Ashish Garg');
    const stepTasks = await db.select().from(tasks).where(eq(tasks.projectId, project.id));
    expect(stepTasks.map((t) => t.workflowStep).sort()).toEqual(['script', 'shoot', 'video_edit']);

    const { body } = await as(coordinator).get('/api/project-board').expect(200);
    const cards = body.projects.filter((p: { id: string }) => p.id === project.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ projectName: 'Ashish Garg', boardStage: 'TO_DO' });
    expect(body.canMove).toBe(true);
  });

  it('hides on-hold projects and keeps one card per bulk order', async () => {
    const bulk = await newProject('Bulk Order', 20);
    const paused = await newProject('Paused');
    await db.update(projects).set({ projectStatus: 'ON_HOLD' }).where(eq(projects.id, paused.id));
    const { body } = await as(coordinator).get('/api/project-board').expect(200);
    const ids = body.projects.map((p: { id: string }) => p.id);
    expect(ids.filter((id: string) => id === bulk.id)).toHaveLength(1);
    expect(ids).not.toContain(paused.id);
    const card = body.projects.find((p: { id: string }) => p.id === bulk.id);
    expect(card.progress).toMatchObject({ itemsTotal: 20, itemsDone: 0 });
    expect(card.progress.steps.map((s: { label: string }) => s.label)).toEqual(['Script', 'Shoot', 'Video Edit']);
  });

  it('never moves the card when production work completes', async () => {
    const project = await newProject('Hotel Campaign', 2);
    // Every production task done (all 2 videos delivered)
    await db.update(tasks).set({ status: 'COMPLETED', completedAt: new Date() }).where(eq(tasks.projectId, project.id));
    for (const t of await db.select().from(tasks).where(eq(tasks.projectId, project.id))) {
      await as(coordinator).patch(`/api/tasks/${t.id}/reorder`).send({ status: 'COMPLETED' }).expect(200);
    }
    const [row] = await db.select({ stage: projects.boardStage }).from(projects).where(eq(projects.id, project.id));
    expect(row.stage).toBe('TO_DO');
    const { body } = await as(coordinator).get(`/api/project-board/${project.id}`).expect(200);
    expect(body.progress).toMatchObject({ itemsTotal: 2, itemsDone: 2, openTasks: 0 });
  });

  it('moves any column to any column by hand, with the history and progress recorded', async () => {
    const project = await newProject('Travel Campaign');
    await as(coordinator).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'EDIT' }).expect(200);
    await as(coordinator).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'SCRIPT' }).expect(200);
    await as(superAdmin).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'CLIENT_APPROVAL' }).expect(200);
    await as(superAdmin).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'CHANGES' }).expect(200);
    const history = await db.select().from(projectStageTransitions).where(eq(projectStageTransitions.projectId, project.id));
    expect(history.map((h) => `${h.fromStage}>${h.toStage}`).sort()).toEqual(['CLIENT_APPROVAL>CHANGES', 'EDIT>SCRIPT', 'SCRIPT>CLIENT_APPROVAL', 'TO_DO>EDIT'].sort());
    expect(history.every((h) => h.movedBy && (h.progress as { itemsTotal?: number }).itemsTotal === 1)).toBe(true);
    const { body } = await as(coordinator).get(`/api/project-board/${project.id}`).expect(200);
    expect(body.transitions[0]).toMatchObject({ fromStage: 'CLIENT_APPROVAL', toStage: 'CHANGES' });
  });

  it('asks before completing a project with open work, and leaves its tasks alone either way', async () => {
    const project = await newProject('Fashion Campaign', 20);
    // 15 of 20 videos fully done
    await db.execute(sql`UPDATE tasks SET status = 'COMPLETED', completed_at = now() WHERE project_id = ${project.id} AND item_no <= 15`);
    const refused = await as(coordinator).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'COMPLETED' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'INCOMPLETE', itemsTotal: 20, itemsDone: 15, pendingItems: 5 });

    await as(coordinator).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'COMPLETED', confirmIncomplete: true }).expect(200);
    const open = await db.select().from(tasks).where(sql`${tasks.projectId} = ${project.id} AND ${tasks.status} <> 'COMPLETED'`);
    expect(open).toHaveLength(15); // 5 items × 3 steps, untouched

    // Back out of Completed: nothing reopens
    await db.update(tasks).set({ status: 'COMPLETED' }).where(eq(tasks.projectId, project.id));
    await as(coordinator).patch(`/api/project-board/${project.id}/stage`).send({ stage: 'EDIT' }).expect(200);
    const stillDone = await db.select().from(tasks).where(sql`${tasks.projectId} = ${project.id} AND ${tasks.status} = 'COMPLETED'`);
    expect(stillDone).toHaveLength(60);
  });

  it('lets only coordination and admins move cards, and shows staff only their own projects', async () => {
    const mine = await newProject('Writer Project');
    const other = await newProject('Other Project');
    const [script] = await db.select().from(tasks).where(sql`${tasks.projectId} = ${mine.id} AND ${tasks.workflowStep} = 'script'`);
    await db.update(tasks).set({ assignedTo: writer.userId }).where(eq(tasks.id, script.id));

    await as(writer).patch(`/api/project-board/${mine.id}/stage`).send({ stage: 'SCRIPT' }).expect(403);
    await as(bdm).patch(`/api/project-board/${mine.id}/stage`).send({ stage: 'SCRIPT' }).expect(403);
    const { body } = await as(writer).get('/api/project-board').expect(200);
    expect(body.canMove).toBe(false);
    expect(body.projects.map((p: { id: string }) => p.id)).toEqual([mine.id]);
    await as(writer).get(`/api/project-board/${other.id}`).expect(403);
    await as(coordinator).patch(`/api/project-board/${mine.id}/stage`).send({ stage: 'BACKLOG' }).expect(400);
  });
});

describe('Employee task boards', () => {
  let superAdmin: Actor;
  let admin: Actor;
  let coordinator: Actor;
  let writer: Actor;
  let writer2: Actor;
  let editor: Actor;

  beforeEach(async () => {
    await resetDb();
    superAdmin = await actingAsRole('SUPER_ADMIN', { name: 'Super' });
    admin = await actingAsRole('VTI_ADMIN', { name: 'Ada Admin' });
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
    writer2 = await actingAsRole('SCRIPT_WRITER', { name: 'Sia Writer' });
    editor = await actingAsRole('VIDEO_EDITOR', { name: 'Eddie Editor' });
    await actingAsRole('SCRIPT_WRITER', { name: 'Gone Writer', isActive: false });
  });

  it('lists roles from the database, then only the active employees of the chosen role', async () => {
    await actingAsRole('GRAPHIC_DESIGNER', { name: 'Gia Designer' });
    const { body: roles } = await as(coordinator).get('/api/employee-tasks/roles').expect(200);
    const slugs = roles.map((r: { slug: string }) => r.slug);
    expect(slugs).toEqual(expect.arrayContaining(['SCRIPT_WRITER', 'VIDEO_EDITOR', 'GRAPHIC_DESIGNER']));
    // An admin's scope stops below Super Admin
    expect(slugs).not.toContain('SUPER_ADMIN');
    expect(roles.find((r: { slug: string }) => r.slug === 'GRAPHIC_DESIGNER').name).toBe('Graphic Designer');

    const { body: people } = await as(coordinator).get('/api/employee-tasks/employees?role=SCRIPT_WRITER').expect(200);
    expect(people.map((p: { name: string }) => p.name)).toEqual(['Sam Writer', 'Sia Writer']);
    await as(writer).get('/api/employee-tasks/roles').expect(403);
    await as(admin).get('/api/employee-tasks/employees?role=SUPER_ADMIN').expect(403);
  });

  it('adds a sticky note with only a description, on the chosen board, and notifies the employee', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: "Complete Ashish Garg's script" }).expect(201);
    expect(task).toMatchObject({
      description: "Complete Ashish Garg's script",
      deadline: null,
      completed: false,
      overdue: false,
      reasonRequired: false,
      assignedBy: { id: coordinator.userId, name: 'Coord' },
      assignedTo: { id: writer.userId },
    });
    const { body: board } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(board.tasks.map((t: { id: string }) => t.id)).toEqual([task.id]);
    expect(board.stats).toMatchObject({ total: 1, pending: 1, completed: 0, overdue: 0, reasonsPending: 0 });
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(row).toMatchObject({ workflowStep: null, assigneeRole: 'SCRIPT_WRITER', createdBy: coordinator.userId, assignedBy: coordinator.userId });

    await new Promise((r) => setTimeout(r, 300));
    const notes = await db.select().from(notifications).where(eq(notifications.userId, writer.userId));
    expect(notes.some((n) => n.type === 'task-assigned')).toBe(true);
  });

  it('does not create the same note twice from a double click', async () => {
    const send = () => as(writer).post('/api/employee-tasks').send({ description: 'Submit daily report' });
    const [a, b] = [await send(), await send()];
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
  });

  it('lets employees add tasks only to their own board', async () => {
    await as(writer).post('/api/employee-tasks').send({ description: 'Storyboard' }).expect(201);
    await as(writer).post('/api/employee-tasks').send({ assignedTo: writer2.userId, description: 'Do my work' }).expect(403);
    // …and an admin can't hand tasks to the super admin
    await as(admin).post('/api/employee-tasks').send({ assignedTo: superAdmin.userId, description: 'Review' }).expect(403);
    await as(superAdmin).post('/api/employee-tasks').send({ assignedTo: admin.userId, description: 'Review quotations' }).expect(201);
  });

  it('keeps other boards private', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Private' }).expect(201);
    await as(writer2).get(`/api/employee-tasks/board?userId=${writer.userId}`).expect(403);
    await as(writer2).get(`/api/employee-tasks/${task.id}`).expect(403);
    await as(writer2).post(`/api/employee-tasks/${task.id}/complete`).expect(403);
    await as(writer2).patch(`/api/employee-tasks/${task.id}`).send({ description: 'Hacked' }).expect(403);
    await as(admin).get(`/api/employee-tasks/board?userId=${superAdmin.userId}`).expect(403);
    await as(coordinator).get(`/api/employee-tasks/board?userId=${writer.userId}`).expect(200);
  });

  it('completes on tick, records who and when, and reopens with history', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Script' }).expect(201);
    const { body: done } = await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    expect(done).toMatchObject({ completed: true, completedBy: { id: writer.userId } });
    expect(done.completedAt).toBeTruthy();
    const { body: board } = await as(coordinator).get(`/api/employee-tasks/board?userId=${writer.userId}&filter=completed`).expect(200);
    expect(board.tasks).toHaveLength(1);
    expect(board.stats).toMatchObject({ completed: 1, pending: 0 });

    const { body: reopened } = await as(writer).post(`/api/employee-tasks/${task.id}/reopen`).expect(200);
    expect(reopened).toMatchObject({ completed: false, completedBy: null });
    const { body: detail } = await as(writer).get(`/api/employee-tasks/${task.id}`).expect(200);
    expect(detail.history.map((h: { action: string }) => h.action)).toEqual(['task.reopened', 'task.completed', 'task.assigned', 'task.created']);
  });

  it('completing an employee task linked to a project never moves the project', async () => {
    const clientId = await newClient();
    const { body: project } = await as(superAdmin).post('/api/projects').send({ projectName: 'Linked', clientId, workflow: ['script'], projectType: 'video' }).expect(201);
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Brief call', projectId: project.id }).expect(201);
    await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    const [p] = await db.select({ stage: projects.boardStage, status: projects.projectStatus, workflow: projects.workflow }).from(projects).where(eq(projects.id, project.id));
    expect(p.stage).toBe('TO_DO');
    expect(p.status).toBe('ACTIVE');
    expect(p.workflow[0].status).toBe('PENDING');
  });

  it('treats a date-only deadline as the end of that day and never makes a task without one overdue', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const { body: dueToday } = await as(writer).post('/api/employee-tasks').send({ description: 'Due today', deadlineDate: today }).expect(201);
    expect(dueToday.overdue).toBe(false);
    expect(dueToday.deadlineHasTime).toBe(false);
    expect(new Date(dueToday.deadline).toISOString()).toBe(new Date(`${today}T23:59:59.999+05:30`).toISOString());
    const { body: timed } = await as(writer).post('/api/employee-tasks').send({ description: 'At 3pm', deadlineDate: daysFromNow(3), deadlineTime: '15:00' }).expect(201);
    expect(timed.deadlineHasTime).toBe(true);
    const { body: none } = await as(writer).post('/api/employee-tasks').send({ description: 'Someday' }).expect(201);
    await db.update(tasks).set({ createdAt: new Date('2020-01-01') }).where(eq(tasks.id, none.id));

    const { body: board } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(board.stats).toMatchObject({ total: 3, pending: 3, dueToday: 1, overdue: 0, reasonsPending: 0 });
    const filter = async (f: string) => (await as(writer).get(`/api/employee-tasks/board?filter=${f}`).expect(200)).body.tasks.map((t: { description: string }) => t.description);
    expect(await filter('due_today')).toEqual(['Due today']);
    expect(await filter('upcoming')).toEqual(['At 3pm']);
    expect(await filter('no_deadline')).toEqual(['Someday']);
    expect(await filter('overdue')).toEqual([]);
  });

  it('requires the employee’s own reason after a missed deadline, keeps the original deadline, and lets an admin approve the extension', async () => {
    const { body: task } = await as(coordinator)
      .post('/api/employee-tasks')
      .send({ assignedTo: editor.userId, description: "Complete Ashish Garg's video editing", deadlineDate: daysFromNow(2) })
      .expect(201);
    const missed = new Date(Date.now() - 3_600_000);
    await db.update(tasks).set({ deadline: missed, originalDeadline: missed }).where(eq(tasks.id, task.id));

    const { body: board } = await as(editor).get('/api/employee-tasks/board').expect(200);
    expect(board.tasks[0]).toMatchObject({ overdue: true, reasonRequired: true, completed: false });
    expect(board.stats).toMatchObject({ overdue: 1, reasonsPending: 1 });

    // The hourly job asks the employee once, and tells whoever gave the task
    await runDeadlineReminders();
    await runDeadlineReminders();
    const asked = await db.select().from(notifications).where(eq(notifications.type, 'task-reason-required'));
    expect(asked.map((n) => n.userId)).toEqual([editor.userId]);
    const told = await db.select().from(notifications).where(sql`${notifications.userId} = ${coordinator.userId} AND ${notifications.type} = 'task-overdue'`);
    expect(told).toHaveLength(1);

    // Only the employee writes the reason, and it can't be empty
    await as(coordinator).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: 'For them' }).expect(403);
    await as(editor).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: '  ' }).expect(400);
    const proposed = daysFromNow(1);
    const { body: explained } = await as(editor)
      .post(`/api/employee-tasks/${task.id}/reason`)
      .send({ reason: 'Raw footage was not received from the videographer.', proposedDeadlineDate: proposed })
      .expect(201);
    expect(explained).toMatchObject({ reasonRequired: false, completed: false, overdue: true });
    expect(explained.reason).toMatchObject({ status: 'PENDING', reason: 'Raw footage was not received from the videographer.' });
    // A later update is added, never overwriting the first reason
    await as(editor).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: 'Update: the footage arrives tonight' }).expect(201);

    // Admins see it; the deadline doesn't change until someone approves
    const { body: requests } = await as(admin).get('/api/employee-tasks/extension-requests').expect(200);
    expect(requests).toHaveLength(1);
    const [stillMissed] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(stillMissed.deadline!.getTime()).toBe(missed.getTime());

    await as(editor).post(`/api/employee-tasks/reasons/${requests[0].id}/decision`).send({ approve: true }).expect(403);
    const { body: approved } = await as(admin).post(`/api/employee-tasks/reasons/${requests[0].id}/decision`).send({ approve: true }).expect(200);
    expect(approved).toMatchObject({ overdue: false, reasonRequired: false });
    const [extended] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(extended.originalDeadline!.getTime()).toBe(missed.getTime());
    expect(ymd(new Date(extended.deadline!.getTime() + 5.5 * 3_600_000))).toBe(proposed);
    const reasons = await db.select().from(taskOverdueReasons).where(eq(taskOverdueReasons.taskId, task.id));
    expect(reasons).toHaveLength(2);
    expect(reasons.find((r) => r.status === 'APPROVED')).toMatchObject({ missedDeadline: missed, reason: 'Raw footage was not received from the videographer.' });
    const { body: detail } = await as(admin).get(`/api/employee-tasks/${task.id}`).expect(200);
    expect(detail.reasons.map((r: { reason: string }) => r.reason)).toEqual(['Update: the footage arrives tonight', 'Raw footage was not received from the videographer.']);
    expect(detail.reasons[1]).toMatchObject({ userName: 'Eddie Editor', reviewerName: 'Ada Admin' });
    expect(detail.history.map((h: { action: string }) => h.action)).toContain('task.extension_approved');
  });

  it('lets an overdue task be completed while the reason stays required', async () => {
    const { body: task } = await as(writer).post('/api/employee-tasks').send({ description: 'Late one', deadlineDate: daysFromNow(1) }).expect(201);
    await db.update(tasks).set({ deadline: new Date(Date.now() - 60_000) }).where(eq(tasks.id, task.id));
    const { body: done } = await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    expect(done).toMatchObject({ completed: true, overdue: false, reasonRequired: true });
    expect(done.permissions.canAddReason).toBe(true);
    const { body: explained } = await as(writer).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: 'Client call ran late' }).expect(201);
    expect(explained).toMatchObject({ completed: true, reasonRequired: false });
    expect(explained.permissions.canAddReason).toBe(false);
    // Once explained, a completed task takes no more reasons
    await as(writer).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: 'More' }).expect(409);
    const { body: board } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(board.stats.reasonsPending).toBe(0);
  });

  it('takes a voluntary reason on any pending task, before the deadline or without one, without changing it', async () => {
    const { body: dated } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Fix payment gateway integration', deadlineDate: daysFromNow(5) }).expect(201);
    const { body: open } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Update client SEO keywords' }).expect(201);
    const { body: done } = await as(writer).post('/api/employee-tasks').send({ description: 'Finished early' }).expect(201);
    await as(writer).post(`/api/employee-tasks/${done.id}/complete`).expect(200);
    expect(dated.permissions.canAddReason).toBe(false); // the coordinator isn't the assignee
    const { body: mine } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(Object.fromEntries(mine.tasks.map((t: { description: string; permissions: { canAddReason: boolean } }) => [t.description, t.permissions.canAddReason]))).toEqual({
      'Fix payment gateway integration': true,
      'Update client SEO keywords': true,
      'Finished early': false,
    });

    // Before the deadline: optional, and an expected date within the deadline is just information
    const { body: blocked } = await as(writer)
      .post(`/api/employee-tasks/${dated.id}/reason`)
      .send({ reason: 'Waiting for the payment provider keys', expectedDate: daysFromNow(3), notes: 'Asked the client twice' })
      .expect(201);
    expect(blocked).toMatchObject({ completed: false, overdue: false, reasonRequired: false, reasonCount: 1 });
    expect(blocked.reason).toMatchObject({ reason: 'Waiting for the payment provider keys', notes: 'Asked the client twice', status: 'NO_EXTENSION', missedDeadline: null });
    expect(new Date(blocked.deadline).getTime()).toBe(new Date(dated.deadline).getTime());
    // No deadline: never overdue, the reason is optional and the date never becomes a deadline
    const { body: noDeadline } = await as(writer).post(`/api/employee-tasks/${open.id}/reason`).send({ reason: 'Client has not shared access', expectedDate: daysFromNow(2) }).expect(201);
    expect(noDeadline).toMatchObject({ deadline: null, overdue: false, reasonRequired: false });
    expect(noDeadline.reason.status).toBe('NO_EXTENSION');
    // On-time completed tasks take no reason; past dates are refused
    await as(writer).post(`/api/employee-tasks/${done.id}/reason`).send({ reason: 'x' }).expect(409);
    await as(writer).post(`/api/employee-tasks/${open.id}/reason`).send({ reason: 'x', expectedDate: daysFromNow(-2) }).expect(400);

    // Admins find them with the Reason Submitted filter; nothing needs a mandatory reason
    const list = async (f: string) => (await as(admin).get(`/api/employee-tasks/board?userId=${writer.userId}&filter=${f}`).expect(200)).body.tasks.map((t: { description: string }) => t.description).sort();
    expect(await list('reason_submitted')).toEqual(['Fix payment gateway integration', 'Update client SEO keywords']);
    expect(await list('reason_required')).toEqual([]);
    const log = await db.select().from(activities).where(eq(activities.entityId, dated.id));
    expect(log.find((a) => a.action === 'task.reason_submitted')!.metadata).toMatchObject({ kind: 'blocker' });
  });

  it('sends an expected date past the deadline for approval, and a newer request replaces an undecided one', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: editor.userId, description: 'Design a social media creative', deadlineDate: daysFromNow(2) }).expect(201);
    const { body: first } = await as(editor).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: 'Brand assets missing', expectedDate: daysFromNow(4) }).expect(201);
    expect(first.reason.status).toBe('PENDING');
    await as(editor).post(`/api/employee-tasks/${task.id}/reason`).send({ reason: 'Still missing', expectedDate: daysFromNow(6) }).expect(201);
    const rows = await db.select().from(taskOverdueReasons).where(eq(taskOverdueReasons.taskId, task.id));
    expect(rows.map((r) => r.status).sort()).toEqual(['PENDING', 'SUPERSEDED']);
    const { body: requests } = await as(admin).get('/api/employee-tasks/extension-requests').expect(200);
    expect(requests.map((r: { reason: string }) => r.reason)).toEqual(['Still missing']);
    const [unchanged] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(unchanged.deadline!.getTime()).toBe(new Date(task.deadline).getTime());
    const superseded = rows.find((r) => r.status === 'SUPERSEDED')!;
    await as(admin).post(`/api/employee-tasks/reasons/${superseded.id}/decision`).send({ approve: true }).expect(409);
  });

  it('lets any task be for any business service from the database, optionally', async () => {
    const [web, seo, retired] = await db
      .insert(services)
      .values([
        { name: 'Website Development', slug: 'website-dev', sortOrder: 1 },
        { name: 'SEO', slug: 'seo', sortOrder: 2 },
        { name: 'Old Service', slug: 'old', active: false },
      ])
      .returning({ id: services.id });
    const { body: options } = await as(writer).get('/api/employee-tasks/service-options').expect(200);
    expect(options.map((o: { name: string }) => o.name)).toEqual(expect.arrayContaining(['Website Development', 'SEO']));
    expect(options.map((o: { name: string }) => o.name)).not.toContain('Old Service');

    // A script writer can hold a website task, and a task needs neither a service nor a project
    const { body: homepage } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: "Develop homepage for the client's website", serviceId: web.id }).expect(201);
    expect(homepage.service).toEqual({ id: web.id, name: 'Website Development' });
    const { body: plain } = await as(writer).post('/api/employee-tasks').send({ description: 'Follow up with a potential client' }).expect(201);
    expect(plain.service).toBeNull();
    await as(writer).post('/api/employee-tasks').send({ description: 'Retired', serviceId: retired.id }).expect(400);

    const { body: moved } = await as(coordinator).patch(`/api/employee-tasks/${homepage.id}`).send({ serviceId: seo.id }).expect(200);
    expect(moved.service.name).toBe('SEO');
    const { body: bySeo } = await as(writer).get(`/api/employee-tasks/board?serviceId=${seo.id}`).expect(200);
    expect(bySeo.tasks.map((t: { id: string }) => t.id)).toEqual([homepage.id]);
    const { body: noneBoard } = await as(writer).get('/api/employee-tasks/board?serviceId=none').expect(200);
    expect(noneBoard.tasks.map((t: { id: string }) => t.id)).toEqual([plain.id]);
  });

  it('keeps one status: reopening clears the completion but the history keeps every event', async () => {
    const { body: task } = await as(writer).post('/api/employee-tasks').send({ description: 'Generate monthly performance report' }).expect(201);
    await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    // A repeated tick (double click, retry) changes nothing
    await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    await as(writer).post(`/api/employee-tasks/${task.id}/reopen`).expect(200);
    await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    const { body: detail } = await as(writer).get(`/api/employee-tasks/${task.id}`).expect(200);
    expect(detail).toMatchObject({ completed: true, status: 'COMPLETED' });
    expect(detail.history.map((h: { action: string }) => h.action)).toEqual(['task.completed', 'task.reopened', 'task.completed', 'task.created']);
    await as(writer).post(`/api/employee-tasks/${task.id}/reopen`).expect(200);
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(row).toMatchObject({ status: 'TO_DO', completedAt: null, completedBy: null });
    const { body: board } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(board.stats).toMatchObject({ pending: 1, completed: 0 });
    expect(board.tasks[0]).toMatchObject({ completed: false, status: 'TO_DO' });
  });

  it('restricts editing and archiving of assigned tasks, and keeps archived tasks for history', async () => {
    const { body: given } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Given' }).expect(201);
    const { body: own } = await as(writer).post('/api/employee-tasks').send({ description: 'Mine' }).expect(201);
    await as(writer).patch(`/api/employee-tasks/${given.id}`).send({ description: 'Changed' }).expect(403);
    await as(writer).post(`/api/employee-tasks/${given.id}/archive`).expect(403);
    await as(writer).patch(`/api/employee-tasks/${own.id}`).send({ description: 'Mine, edited', deadlineDate: daysFromNow(4) }).expect(200);
    await as(writer).post(`/api/employee-tasks/${own.id}/archive`).expect(200);

    const { body: edited } = await as(coordinator).patch(`/api/employee-tasks/${given.id}`).send({ description: 'Given, edited', assignedTo: writer2.userId }).expect(200);
    expect(edited.assignedTo.id).toBe(writer2.userId);
    const { body: board } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(board.tasks).toHaveLength(0);
    const [archived] = await db.select().from(tasks).where(eq(tasks.id, own.id));
    expect(archived.archivedAt).toBeTruthy();
    const log = await db.select().from(activities).where(eq(activities.entityId, given.id));
    expect(log.map((a) => a.action)).toEqual(expect.arrayContaining(['task.updated', 'task.reassigned']));
    const change = log.find((a) => a.action === 'task.updated')!;
    expect(change.metadata).toMatchObject({ field: 'description', from: 'Given', to: 'Given, edited' });
  });
});
