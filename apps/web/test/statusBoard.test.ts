import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';
import { notifications, tasks, taskStatusPeriods } from '../src/server/db/schema';
import { NAV, showsProjectBoard } from '../src/lib/nav';
import { navSlug } from '../src/lib/navPages';
import { columnOfStatus, showsStageTimes } from '../src/lib/projectBoard';

/** The one Task Board: four columns that are the task's status, and production columns that follow it */
describe('Task Board', () => {
  let coordinator: Actor;
  let developer: Actor;
  let other: Actor;

  beforeEach(async () => {
    await resetDb();
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    developer = await actingAsRole('DEVELOPER', { name: 'Aditi Dev' });
    other = await actingAsRole('DEVELOPER', { name: 'Other Dev' });
  });

  const add = async (who: Actor, description: string, assignedTo = who) =>
    (await as(who).post('/api/employee-tasks').send({ description, assignedTo: assignedTo.userId }).expect(201)).body as { id: string };
  const mine = async (who: Actor) => (await as(who).get('/api/employee-tasks/status-board').expect(200)).body.tasks as Array<{ id: string; status: string; timeTracking: { inProgressMs: number; reviewMs: number } }>;
  const stageOf = async (id: string) => (await as(coordinator).get('/api/project-board').expect(200)).body.cards.find((c: { id?: string }) => c.id === id)?.stage;
  const setStatus = (who: Actor, id: string, status: unknown) => as(who).patch(`/api/employee-tasks/${id}/status`).send({ status });
  const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0];

  it('holds only your own tasks, and you add tasks only for yourself', async () => {
    const task = await add(developer, 'Fix the login page');
    await add(other, 'Somebody else');
    const given = await add(coordinator, 'Given by coordination', developer);
    expect((await mine(developer)).map((t) => t.id).sort()).toEqual([task.id, given.id].sort());
    await as(developer).post('/api/employee-tasks').send({ description: 'For you', assignedTo: other.userId }).expect(403);
    await setStatus(other, task.id, 'REVIEW').expect(403);
    await setStatus(developer, task.id, 'NOWHERE').expect(400);
    expect((await row(task.id)).status).toBe('TO_DO');
  });

  it('moves through To-Do, In Progress, Review and Completed, keeping the time of each stage', async () => {
    const task = await add(coordinator, 'Homepage', developer);
    for (const status of ['IN_PROGRESS', 'REVIEW', 'COMPLETED']) await setStatus(developer, task.id, status).expect(200);
    // Two hours of work, 30 minutes of review
    await db.update(taskStatusPeriods).set({ startedAt: sql`ended_at - interval '2 hours'` }).where(sql`task_id = ${task.id} AND status = 'IN_PROGRESS'`);
    await db.update(taskStatusPeriods).set({ startedAt: sql`ended_at - interval '30 minutes'` }).where(sql`task_id = ${task.id} AND status = 'REVIEW'`);
    const [card] = await mine(developer);
    expect(card).toMatchObject({ status: 'COMPLETED', timeTracking: { inProgressMs: 7_200_000, reviewMs: 1_800_000 } });
    expect(await row(task.id)).toMatchObject({ completedBy: developer.userId });
    const { body: detail } = await as(developer).get(`/api/employee-tasks/${task.id}`).expect(200);
    expect(detail.timeTracking.inProgressMs).toBe(7_200_000);
    expect(detail.statusHistory.map((p: { status: string }) => p.status).sort()).toEqual(['COMPLETED', 'IN_PROGRESS', 'REVIEW', 'TO_DO']);
    // Whoever gave it hears it is done
    await expect.poll(async () => (await db.select().from(notifications).where(eq(notifications.userId, coordinator.userId))).map((n) => n.type)).toContain('task-completed');
    // Reopening by moving it back clears the completion
    await setStatus(developer, task.id, 'IN_PROGRESS').expect(200);
    expect(await row(task.id)).toMatchObject({ status: 'IN_PROGRESS', completedAt: null, completedBy: null });
  });

  it('moves the card when the status is changed by hand, and changes the status when the card is dragged', async () => {
    const task = await add(coordinator, 'Ginger kheda', developer);
    const save = (status: string) => as(coordinator).patch(`/api/tasks/${task.id}`).send({ status }).expect(200);
    const expected = [['IN_PROGRESS', 'EDIT'], ['REVIEW', 'CLIENT_APPROVAL'], ['REVISION', 'CHANGES'], ['COMPLETED', 'COMPLETED'], ['TO_DO', 'TO_DO']];
    for (const [status, stage] of expected) {
      await save(status);
      expect(await stageOf(task.id), status).toBe(stage);
      expect((await mine(developer))[0].status).toBe(status);
    }
    const drag = (stage: string, fromStage?: string) => as(coordinator).patch(`/api/project-board/tasks/${task.id}/stage`).send({ stage, fromStage });
    for (const [stage, status] of [['SHOOT', 'IN_PROGRESS'], ['CLIENT_APPROVAL', 'REVIEW'], ['CHANGES', 'REVISION'], ['COMPLETED', 'COMPLETED']]) {
      await drag(stage).expect(200);
      expect(await stageOf(task.id)).toBe(stage);
      expect((await row(task.id)).status, stage).toBe(status);
    }
    expect((await row(task.id)).completedBy).toBe(coordinator.userId);
    await drag('EDIT', 'TO_DO').expect(409);
  });

  it('gives cards dragged before the change the status of their column, and leaves hand-set statuses alone', async () => {
    const make = async (title: string, set: object) => {
      const { id } = await add(developer, title);
      await db.update(tasks).set(set).where(eq(tasks.id, id));
      return id;
    };
    const dragged = await make('dragged', { boardStage: 'CLIENT_APPROVAL' });
    const doneByDrag = await make('done by drag', { boardStage: 'COMPLETED', boardStageUpdatedAt: new Date('2026-12-01T00:00:00Z') });
    const doneByHand = await make('done by hand', { boardStage: 'EDIT', status: 'COMPLETED', completedAt: new Date() });
    const untouched = await make('untouched', { boardStage: null });
    await db.execute(sql.raw(readFileSync('drizzle/0034_task_status_follows_column.sql', 'utf8')));
    expect((await row(dragged)).status).toBe('REVIEW');
    expect(await row(doneByDrag)).toMatchObject({ status: 'COMPLETED', completedAt: new Date('2026-12-01T00:00:00Z'), completedBy: null });
    expect((await row(doneByHand)).status).toBe('COMPLETED');
    expect((await row(untouched)).status).toBe('TO_DO');
  });

  it('is one menu entry, with production columns only for those who run or produce projects', () => {
    const boards = NAV.flatMap((g) => g.items).filter((i) => /task board/i.test(i.label));
    expect(boards.map((i) => [i.href, i.label])).toEqual([['/tasks', 'Task Board']]);
    const ticked = [navSlug('/tasks')];
    for (const slug of ['DEVELOPER', 'ADS_TEAM', 'MARKETING', 'HR']) expect(showsProjectBoard([{ slug, permissions: ticked }]), slug).toBe(false);
    for (const slug of ['SUPER_ADMIN', 'VTI_ADMIN', 'VTI_COORDINATION']) expect(showsProjectBoard([{ slug, permissions: [] }]), slug).toBe(true);
    expect(showsProjectBoard([{ slug: 'VIDEO_EDITOR', permissions: ticked }])).toBe(true);
    expect(showsProjectBoard([{ slug: 'VIDEO_EDITOR', permissions: [navSlug('/search')] }])).toBe(false);
    expect(['DEVELOPER', 'ADS_TEAM', 'MARKETING', 'SOCIAL_MEDIA'].every(showsStageTimes)).toBe(true);
    expect(showsStageTimes('VIDEO_EDITOR')).toBe(false);
    expect([columnOfStatus('BACKLOG'), columnOfStatus('REVISION'), columnOfStatus('REVIEW')]).toEqual(['TO_DO', 'TO_DO', 'REVIEW']);
  });
});
