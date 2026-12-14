import { beforeEach, describe, expect, it } from 'vitest';
import { and } from 'drizzle-orm';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';
import { leads, notifications, tasks } from '../src/server/db/schema';
import { notifyUsers } from '../src/server/services/activityService';
import { notifyAssignees } from '../src/server/services/leadAssignment';
import { runDeadlineReminders } from '../src/server/jobs/deadlineReminder';
import { taskNotificationLink } from '../src/server/lib/notificationLinks';

/** Background notifications are sent after the response */
const settle = () => new Promise((r) => setTimeout(r, 300));

async function mine(actor: Actor, type?: string) {
  return db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, actor.userId), type ? eq(notifications.type, type) : undefined));
}

describe('Notifications: only your own', () => {
  let alice: Actor;
  let bob: Actor;

  beforeEach(async () => {
    await resetDb();
    alice = await actingAsRole('SCRIPT_WRITER', { name: 'Alice' });
    bob = await actingAsRole('VIDEO_EDITOR', { name: 'Bob' });
    await notifyUsers([alice.userId], { title: 'For Alice', link: '/my-tasks' });
    await notifyUsers([bob.userId], { title: 'For Bob', link: '/my-tasks' });
  });

  it('lists only the signed-in user’s notifications, here and on the dashboard', async () => {
    const { body } = await as(alice).get('/api/notifications').expect(200);
    expect(body.map((n: { title: string }) => n.title)).toEqual(['For Alice']);
    const { body: dash } = await as(bob).get('/api/dashboard/me').expect(200);
    expect(dash.recentNotifs.map((n: { title: string }) => n.title)).toEqual(['For Bob']);
  });

  it('never lets anyone read, mark or delete another person’s notification', async () => {
    const [bobs] = await mine(bob);
    await as(alice).patch(`/api/notifications/${bobs.id}/read`).expect(404);
    await as(alice).delete(`/api/notifications/${bobs.id}`).expect(404);
    await as(alice).patch('/api/notifications/read-all').expect(200);
    const [after] = await mine(bob);
    expect(after.read).toBe(false);
    // …while your own is marked read
    const [alices] = await mine(alice);
    await as(alice).patch(`/api/notifications/${alices.id}/read`).expect(200);
    expect((await mine(alice))[0].read).toBe(true);
  });
});

describe('Notifications open what they are about', () => {
  let coordinator: Actor;
  let writer: Actor;

  beforeEach(async () => {
    await resetDb();
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
  });

  it('links each person to a page they can open for that task', () => {
    const general = { id: 't1', workflowStep: null, assignedTo: 'u1' };
    expect(taskNotificationLink(general, 'u1')).toBe('/my-tasks?task=t1');
    expect(taskNotificationLink(general, 'boss')).toBe('/tasks/team?user=u1&task=t1');
    expect(taskNotificationLink({ id: 't2', workflowStep: 'script', assignedTo: 'u1' }, 'u1')).toBe('/production/tasks/t2');
    expect(taskNotificationLink({ id: 't3', workflowStep: 'unknown_step', assignedTo: 'u1' }, 'u1')).toBe('/tasks?task=t3');
  });

  it('an employee-board assignment opens the task on the employee’s own board', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Write the reel script' }).expect(201);
    await settle();
    const [n] = await mine(writer, 'task-assigned');
    expect(n.link).toBe(`/my-tasks?task=${task.id}`);
    // Completing it tells the coordinator, linking to the writer's board in Assign Task
    await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    await settle();
    const [done] = await mine(coordinator, 'task-completed');
    expect(done.link).toBe(`/tasks/team?user=${writer.userId}&task=${task.id}`);
  });

  it('a task given through the older tasks API opens that task, not just the board', async () => {
    const { body: task } = await as(coordinator).post('/api/tasks').send({ title: 'Call the client', assignedTo: writer.userId }).expect(201);
    await settle();
    const [n] = await mine(writer, 'task-assigned');
    expect(n.link).toBe(`/my-tasks?task=${task.id}`);
  });

  it('a missed deadline links the employee and whoever gave the task to it', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Late one', deadlineDate: '2099-01-01' }).expect(201);
    await db.update(tasks).set({ deadline: new Date(Date.now() - 3_600_000) }).where(eq(tasks.id, task.id));
    await runDeadlineReminders();
    expect((await mine(writer, 'task-reason-required'))[0].link).toBe(`/my-tasks?task=${task.id}`);
    expect((await mine(coordinator, 'task-overdue'))[0].link).toBe(`/tasks/team?user=${writer.userId}&task=${task.id}`);
  });

  it('one new lead opens that lead; a batch opens the lead list', async () => {
    const bdm = await actingAsRole('SALES', { name: 'Bea BDM' });
    const [lead] = await db.insert(leads).values({ companyName: 'Asha Traders', phone: '9876543210', phoneNormalized: '9876543210', assignedTo: bdm.userId }).returning();
    await notifyAssignees([{ userId: bdm.userId, count: 1, sample: 'Asha Traders', leadId: lead.id }]);
    await notifyAssignees([{ userId: bdm.userId, count: 5 }]);
    const links = (await mine(bdm, 'lead-assigned')).map((n) => n.link).sort();
    expect(links).toEqual(['/crm/leads', `/crm/leads?lead=${lead.id}`]);
  });
});
