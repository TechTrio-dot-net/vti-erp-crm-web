import { beforeEach, describe, expect, it } from 'vitest';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';
import { clients, tasks } from '../src/server/db/schema';

type Task = { id: string; title: string; status: string; workflowStep: string | null; itemNo: number | null };

describe('Projects with several items', () => {
  let pm: Actor;
  let clientId: string;

  beforeEach(async () => {
    await resetDb();
    pm = await actingAsRole('VTI_COORDINATION');
    const [client] = await db
      .insert(clients)
      .values({ companyName: 'Asha Studios', contactName: 'Asha', contactEmail: 'asha@example.test', portalLogin: 'asha-studios' })
      .returning({ id: clients.id });
    clientId = client.id;
  });

  const create = (body: Record<string, unknown>) => as(pm).post('/api/projects').send({ projectName: 'Bulk order', clientId, ...body });
  const tasksOf = async (projectId: string) => (await as(pm).get(`/api/projects/${projectId}`).expect(200)).body.tasks as Task[];
  const find = (list: Task[], step: string, item: number) => list.find((t) => t.workflowStep === step && t.itemNo === item)!;
  const move = (taskId: string, status: string) => as(pm).patch(`/api/tasks/${taskId}`).send({ status }).expect(200);

  it('creates one task per item for every step, named by item', async () => {
    const res = await create({ workflow: ['shoot', 'video_edit'], projectType: 'video', itemCount: 3 }).expect(201);
    expect(res.body).toMatchObject({ itemCount: 3, itemLabel: 'Video', projectType: 'video' });
    const list = await tasksOf(res.body.id);
    expect(list).toHaveLength(6);
    expect(list.map((t) => t.title)).toEqual(expect.arrayContaining(['Video 1 · Shoot', 'Video 3 · Video Edit']));
    expect(list.every((t) => t.status === 'BACKLOG')).toBe(true);
  });

  it("moves an item's next step to To Do when it finishes a step, independently of other items", async () => {
    const { body: project } = await create({ workflow: ['shoot', 'video_edit'], itemCount: 2 }).expect(201);
    let list = await tasksOf(project.id);

    // Video 1 is shot; video 2's shoot has only started
    await move(find(list, 'shoot', 1).id, 'COMPLETED');
    await move(find(list, 'shoot', 2).id, 'IN_PROGRESS');
    list = await tasksOf(project.id);
    expect(find(list, 'video_edit', 1).status).toBe('TO_DO');
    expect(find(list, 'video_edit', 2).status).toBe('BACKLOG');

    // Video 1's edit can run while video 2 is still being shot
    await move(find(list, 'video_edit', 1).id, 'IN_PROGRESS');
    const detail = (await as(pm).get(`/api/projects/${project.id}`).expect(200)).body;
    const shoot = detail.workflow.find((s: { key: string }) => s.key === 'shoot');
    expect(shoot).toMatchObject({ status: 'IN_PROGRESS', done: 1, total: 2 });
    expect(detail.projectStatus).toBe('ACTIVE');
  });

  it('keeps the project active once every item has finished every step, until coordination completes it', async () => {
    const { body: project } = await create({ workflow: ['script', 'recording'], projectType: 'voiceover', itemCount: 2 }).expect(201);
    expect(project.itemLabel).toBe('Voice over');
    for (const t of await tasksOf(project.id)) await move(t.id, 'COMPLETED');
    let detail = (await as(pm).get(`/api/projects/${project.id}`).expect(200)).body;
    expect(detail.projectStatus).toBe('ACTIVE');
    await as(pm).post(`/api/project-board/${project.id}/complete`).send({ confirmIncomplete: true }).expect(200);
    detail = (await as(pm).get(`/api/projects/${project.id}`).expect(200)).body;
    expect(detail.projectStatus).toBe('COMPLETED');
  });

  it('adds items later, and only removes items nobody has started', async () => {
    const { body: project } = await create({ workflow: ['shoot', 'video_edit'], itemCount: 1 }).expect(201);
    expect((await tasksOf(project.id)).map((t) => t.title).sort()).toEqual(['Shoot', 'Video Edit']);

    await as(pm).put(`/api/projects/${project.id}/items`).send({ itemCount: 4 }).expect(200);
    let list = await tasksOf(project.id);
    expect(list).toHaveLength(8);
    // The original single-item tasks are renamed to item 1
    expect(find(list, 'shoot', 1).title).toBe('Video 1 · Shoot');

    await move(find(list, 'shoot', 4).id, 'IN_PROGRESS');
    await as(pm).put(`/api/projects/${project.id}/items`).send({ itemCount: 2 }).expect(400);
    await move(find(list, 'shoot', 4).id, 'BACKLOG');
    await as(pm).put(`/api/projects/${project.id}/items`).send({ itemCount: 2 }).expect(200);
    list = await tasksOf(project.id);
    expect(list).toHaveLength(4);
  });

  it('treats tasks from before items existed as item 1', async () => {
    const { body: project } = await create({ workflow: ['shoot'], itemCount: 1 }).expect(201);
    await db.update(tasks).set({ itemNo: null }).where(eq(tasks.projectId, project.id));
    await as(pm).put(`/api/projects/${project.id}/items`).send({ itemCount: 2 }).expect(200);
    const list = await tasksOf(project.id);
    expect(list).toHaveLength(2);
    expect(list.map((t) => t.title).sort()).toEqual(['Video 1 · Shoot', 'Video 2 · Shoot']);
  });

  it('refuses unknown steps and item counts out of range', async () => {
    await create({ workflow: ['teleport'] }).expect(400);
    await create({ workflow: ['shoot'], itemCount: 0 }).expect(400);
    await create({ workflow: ['shoot'], itemCount: 5000 }).expect(400);
  });

  it('gives every item of a bulk order its own deadline, which its tasks follow', async () => {
    const { body: project } = await create({ workflow: ['script', 'shoot', 'video_edit'], projectType: 'video', itemCount: 3, endDate: '2026-12-31' }).expect(201);
    const deadlines = (body: object) => as(pm).put(`/api/production/projects/${project.id}/item-deadlines`).send({ deadlines: body });
    const day = (t: { deadline?: string | Date | null }) => (t.deadline ? new Date(t.deadline).toISOString().slice(0, 10) : null);
    const rows = async () => db.select().from(tasks).where(eq(tasks.projectId, project.id));
    const of = async (step: string, item: number) => (await rows()).find((t) => t.workflowStep === step && t.itemNo === item)!;

    // Everything starts on the project end date
    expect(new Set((await rows()).map(day))).toEqual(new Set(['2026-12-31']));

    // Video 1 due on the 10th, video 2 on the 20th, video 3 stays on the project end date
    const { body: saved } = await deadlines({ 1: '2026-12-10', 2: '2026-12-20' }).expect(200);
    expect(saved.updatedTasks).toBe(6);
    for (const step of ['script', 'shoot', 'video_edit']) {
      expect([day(await of(step, 1)), day(await of(step, 2)), day(await of(step, 3))]).toEqual(['2026-12-10', '2026-12-20', '2026-12-31']);
    }
    // The task details show each task's item delivery date
    const detailItem = async (step: string, item: number) => (await as(pm).get(`/api/tasks/${(await of(step, item)).id}`).expect(200)).body.production.item;
    expect(await detailItem('shoot', 2)).toMatchObject({ label: 'Video 2', own: true });
    expect(day(await detailItem('shoot', 2))).toBe('2026-12-20');
    expect(await detailItem('shoot', 3)).toMatchObject({ label: 'Video 3', own: false });
    const { body: pipeline } = await as(pm).get(`/api/production/projects/${project.id}/pipeline`).expect(200);
    expect(Object.keys(pipeline.project.itemDeadlines).sort()).toEqual(['1', '2']);

    // A stage due earlier keeps its own date; a finished one is left alone
    const script2 = await of('script', 2);
    await as(pm).patch(`/api/production/tasks/${script2.id}`).send({ deadline: '2026-12-05' }).expect(200);
    await deadlines({ 2: '2026-12-25' }).expect(200);
    expect(day(await of('script', 2))).toBe('2026-12-05');
    expect(day(await of('shoot', 2))).toBe('2026-12-25');
    // Brought forward before that stage date, it follows
    await deadlines({ 2: '2026-12-03' }).expect(200);
    expect([day(await of('script', 2)), day(await of('video_edit', 2))]).toEqual(['2026-12-03', '2026-12-03']);

    // Cleared, an item goes back to the project end date
    await deadlines({ 1: null }).expect(200);
    expect(day(await of('shoot', 1))).toBe('2026-12-31');

    // New tasks for an item (a stage added later) start on that item's deadline
    await as(pm).put(`/api/projects/${project.id}/workflow`).send({ steps: ['script', 'shoot', 'video_edit', 'recording'] }).expect(200);
    expect(day(await of('recording', 2))).toBe('2026-12-03');

    // Out of range items and non-coordinators are refused
    await deadlines({ 4: '2026-12-01' }).expect(400);
    const writer = await actingAsRole('SCRIPT_WRITER');
    await as(writer).put(`/api/production/projects/${project.id}/item-deadlines`).send({ deadlines: { 1: '2026-12-01' } }).expect(403);
  });
});
