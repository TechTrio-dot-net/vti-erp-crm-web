import { beforeEach, describe, expect, it } from 'vitest';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';
import { sql } from 'drizzle-orm';
import { clients, taskStatusPeriods, tasks } from '../src/server/db/schema';

const HOUR = 3_600_000;

describe('Task time tracking (In Progress / Review)', () => {
  let pm: Actor;
  let taskId: string;

  beforeEach(async () => {
    await resetDb();
    pm = await actingAsRole('VTI_COORDINATION');
    const [client] = await db
      .insert(clients)
      .values({ companyName: 'Asha Studios', contactName: 'Asha', contactEmail: 'asha@example.test', portalLogin: 'asha-studios' })
      .returning({ id: clients.id });
    const { body: project } = await as(pm)
      .post('/api/projects')
      .send({ projectName: 'Promo video', clientId: client.id, workflow: ['video_edit'] })
      .expect(201);
    const [task] = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, project.id));
    taskId = task.id;
  });

  /** Pretends `ms` has passed in the current status, by moving the task's whole history back */
  const elapse = (ms: number) =>
    db.execute(sql`UPDATE task_status_periods SET started_at = started_at - ${`${ms} milliseconds`}::interval,
      ended_at = ended_at - ${`${ms} milliseconds`}::interval WHERE task_id = ${taskId}`);
  const move = (status: string) => as(pm).patch(`/api/tasks/${taskId}`).send({ status }).expect(200);
  const drag = (status: string) => as(pm).patch(`/api/tasks/${taskId}/reorder`).send({ status }).expect(200);
  const detail = async () => (await as(pm).get(`/api/tasks/${taskId}`).expect(200)).body;
  const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(60_000);

  it('records a period for the starting status of new tasks', async () => {
    const periods = await db.select().from(taskStatusPeriods).where(eq(taskStatusPeriods.taskId, taskId));
    expect(periods).toHaveLength(1);
    expect(periods[0]).toMatchObject({ status: 'BACKLOG', endedAt: null });
  });

  it('adds up work and review across rounds of changes', async () => {
    await move('IN_PROGRESS');
    await elapse(24 * HOUR); // 1 day of editing
    await drag('REVIEW');
    await elapse(4 * HOUR); // 4 hours in review
    await move('IN_PROGRESS'); // changes requested
    await elapse(3 * HOUR); // 3 hours of changes
    await drag('REVIEW');
    await elapse(1 * HOUR); // 1 hour re-review
    await move('COMPLETED');
    await elapse(10 * HOUR); // time after completion counts for neither

    const task = await detail();
    near(task.timeTracking.inProgressMs, 27 * HOUR);
    near(task.timeTracking.reviewMs, 5 * HOUR);
    expect(task.timeTracking).toMatchObject({ inProgressRounds: 2, reviewRounds: 2 });
    expect(task.statusHistory.map((p: { status: string }) => p.status)).toEqual([
      'BACKLOG',
      'IN_PROGRESS',
      'REVIEW',
      'IN_PROGRESS',
      'REVIEW',
      'COMPLETED',
    ]);
    expect(task.statusHistory.filter((p: { endedAt: string | null }) => !p.endedAt)).toHaveLength(1);
  });

  it('counts the running status up to now, on the board list too', async () => {
    await move('IN_PROGRESS');
    await elapse(2 * HOUR);
    await move('REVIEW');
    await elapse(30 * 60_000);

    const list = (await as(pm).get('/api/tasks').expect(200)).body as Array<{ id: string; timeTracking: Record<string, number | string> }>;
    const row = list.find((t) => t.id === taskId)!;
    near(row.timeTracking.inProgressMs as number, 2 * HOUR);
    near(row.timeTracking.reviewMs as number, 0.5 * HOUR);
    expect(row.timeTracking.statusSince).toBeTruthy();
  });

  it('ignores saves that do not change the status', async () => {
    await move('IN_PROGRESS');
    await as(pm).patch(`/api/tasks/${taskId}`).send({ status: 'IN_PROGRESS', title: 'Renamed' }).expect(200);
    await as(pm).patch(`/api/tasks/${taskId}`).send({ priority: 'HIGH' }).expect(200);
    expect((await detail()).timeTracking.inProgressRounds).toBe(1);
  });
});
