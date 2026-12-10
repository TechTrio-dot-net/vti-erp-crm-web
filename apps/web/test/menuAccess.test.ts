import { beforeEach, describe, expect, it } from 'vitest';
import { clients, roles, tasks, timeEntries } from '../src/server/db/schema';
import { invalidateRoleCache } from '../src/server/erp/context';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';

/**
 * Projects, Tasks and Time Tracking ticked under "Menu" for a production role open those pages' APIs,
 * limited to the person's own work.
 */
describe('Menu grants: production staff on Projects, Tasks and Time Tracking', () => {
  let coordinator: Actor;
  let writer: Actor;
  let writer2: Actor;
  let projectId: string;
  let scriptId: string;
  let otherTaskId: string;

  const grant = async (permissions: string[]) => {
    await db.insert(roles).values({ slug: 'SCRIPT_WRITER', name: 'Script Writer', permissions }).onConflictDoUpdate({ target: roles.slug, set: { permissions } });
    invalidateRoleCache();
  };

  beforeEach(async () => {
    await resetDb();
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
    writer2 = await actingAsRole('SCRIPT_WRITER', { name: 'Sia Writer' });
    const [client] = await db
      .insert(clients)
      .values({ companyName: 'Asha Studios', contactName: 'Asha', contactEmail: 'asha@example.test', portalLogin: 'asha-studios' })
      .returning({ id: clients.id });
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'Launch film', clientId: client.id, workflow: ['script', 'shoot', 'video_edit'], projectType: 'video' })
      .expect(201);
    projectId = project.id;
    await as(coordinator).post(`/api/production/projects/${projectId}/assign`).send({ step: 'script', assignedTo: writer.userId }).expect(201);
    const rows = await db.select().from(tasks).where(eq(tasks.projectId, projectId));
    scriptId = rows.find((t) => t.workflowStep === 'script')!.id;
    const [other] = await db.insert(tasks).values({ projectId, title: 'Someone else’s task', assignedTo: writer2.userId, status: 'TO_DO' }).returning({ id: tasks.id });
    otherTaskId = other.id;
  });

  it('stays closed without the menu grant', async () => {
    await as(writer).get('/api/tasks').expect(403);
    await as(writer).get('/api/projects').expect(403);
  });

  it('shows only their own tasks and the projects they have work on', async () => {
    await grant(['nav.tasks', 'nav.projects', 'nav.time_tracking']);

    const { body: list } = await as(writer).get('/api/tasks').expect(200);
    expect(list.map((t: { id: string }) => t.id)).toEqual([scriptId]);
    const { body: detail } = await as(writer).get(`/api/tasks/${scriptId}`).expect(200);
    expect(detail.canEdit).toBe(false);
    await as(writer).get(`/api/tasks/${otherTaskId}`).expect(403);
    // Adding a task gives it to themselves, whoever they name
    const { body: own } = await as(writer).post('/api/tasks').send({ projectId, title: 'Research references', assignedTo: writer2.userId }).expect(201);
    expect(own.assignedTo).toMatchObject({ id: writer.userId });

    const { body: projects } = await as(writer).get('/api/projects').expect(200);
    expect(projects.ACTIVE.map((p: { id: string }) => p.id)).toEqual([projectId]);
    const { body: project } = await as(writer).get(`/api/projects/${projectId}`).expect(200);
    // Their own tasks only: the script and the one they just added, not writer 2's
    expect(project.tasks.map((t: { id: string }) => t.id).sort()).toEqual([scriptId, own.id].sort());

    // Writer 2 has a task of their own on the project, but none of the writer's
    const { body: theirs } = await as(writer2).get('/api/tasks').expect(200);
    expect(theirs.map((t: { id: string }) => t.id)).toEqual([otherTaskId]);
  });

  it('starts a production task from the board, but hands work in on the task page', async () => {
    await grant(['nav.tasks']);
    await as(writer).patch(`/api/tasks/${otherTaskId}/reorder`).send({ status: 'IN_PROGRESS' }).expect(403);
    await as(writer).patch(`/api/tasks/${scriptId}/reorder`).send({ status: 'IN_PROGRESS' }).expect(200);
    const [script] = await db.select().from(tasks).where(eq(tasks.id, scriptId));
    expect(script.status).toBe('IN_PROGRESS');
    // The same task My Production counts as ongoing
    const { body: dash } = await as(writer).get('/api/production/me/dashboard').expect(200);
    expect(dash.counts.ongoing).toBe(1);

    await as(writer).patch(`/api/tasks/${scriptId}/reorder`).send({ status: 'REVIEW' }).expect(409);
    await as(writer).patch(`/api/tasks/${scriptId}`).send({ status: 'COMPLETED', title: 'Renamed' }).expect(409);
  });

  it('shows their own time only, including production sessions', async () => {
    await grant(['nav.tasks', 'nav.time_tracking']);
    const start = new Date(Date.now() - 3_600_000);
    await db.insert(timeEntries).values({ userId: writer2.userId, projectId, taskId: otherTaskId, startTime: start, endTime: new Date(), totalMinutes: 60 });
    await as(writer).patch(`/api/tasks/${scriptId}/reorder`).send({ status: 'IN_PROGRESS' }).expect(200);

    const { body: entries } = await as(writer).get('/api/time-entries').expect(200);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source: 'production', taskId: { id: scriptId }, projectId: { id: projectId } });
  });

  it('lets the Ads Team see every project but only its own tasks, and only admins and coordination assign', async () => {
    const ads = await actingAsRole('ADS_TEAM', { name: 'Adarsh' });
    const { body: projects } = await as(ads).get('/api/projects').expect(200);
    expect(projects.ACTIVE.map((p: { id: string }) => p.id)).toEqual([projectId]);
    expect((await as(ads).get(`/api/projects/${projectId}`).expect(200)).body.tasks).toEqual([]);
    expect((await as(ads).get('/api/tasks').expect(200)).body).toEqual([]);

    // Coordination assigns one to them: now it is theirs to see and move
    const { body: task } = await as(coordinator).post('/api/tasks').send({ projectId, title: 'Run ads', assignedTo: ads.userId }).expect(201);
    expect((await as(ads).get('/api/tasks').expect(200)).body.map((t: { id: string }) => t.id)).toEqual([task.id]);
    await as(ads).patch(`/api/tasks/${task.id}/reorder`).send({ status: 'IN_PROGRESS' }).expect(200);
    await as(ads).patch(`/api/tasks/${task.id}`).send({ assignedTo: writer.userId, status: 'IN_PROGRESS' }).expect(200);
    const [after] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(after).toMatchObject({ status: 'IN_PROGRESS', assignedTo: ads.userId });
    await as(ads).delete(`/api/tasks/${task.id}`).expect(403);

    // Coordination still sees every task
    expect((await as(coordinator).get('/api/tasks').expect(200)).body.length).toBeGreaterThanOrEqual(3);
  });

  it('lets project managers see and assign every task, like coordination', async () => {
    const pm = await actingAsRole('PROJECT_MANAGER');
    const seen = (await as(pm).get('/api/tasks').expect(200)).body.map((t: { id: string }) => t.id);
    expect(seen).toEqual(expect.arrayContaining([scriptId, otherTaskId]));
    const { body: task } = await as(pm).post('/api/tasks').send({ projectId, title: 'Brief the editor', assignedTo: writer2.userId }).expect(201);
    expect(task.assignedTo).toMatchObject({ id: writer2.userId });
    expect((await as(pm).get(`/api/tasks/${task.id}`).expect(200)).body.canEdit).toBe(true);
  });

  it('lets anyone add their own tasks, with or without a project', async () => {
    await grant(['nav.tasks', 'nav.projects']);
    const ads = await actingAsRole('ADS_TEAM');

    // A manual task with no project, for themselves
    const { body: todo } = await as(ads).post('/api/tasks').send({ title: 'Check ad spend' }).expect(201);
    expect(todo).toMatchObject({ title: 'Check ad spend', status: 'TO_DO', assignedTo: { id: ads.userId } });
    expect(todo.projectId ?? null).toBeNull();
    // The Ads Team sees every project, so it may link any of them
    await as(ads).post('/api/tasks').send({ title: 'Plan campaign', projectId }).expect(201);
    await as(ads).post('/api/tasks').send({ title: '   ' }).expect(400);

    // Production staff link only projects they have work on
    const [client] = await db
      .insert(clients)
      .values({ companyName: 'Other Co', contactName: 'O', contactEmail: 'other@example.test', portalLogin: 'other-co' })
      .returning({ id: clients.id });
    const { body: elsewhere } = await as(coordinator).post('/api/projects').send({ projectName: 'Elsewhere', clientId: client.id }).expect(201);
    await as(writer).post('/api/tasks').send({ title: 'Peek', projectId: elsewhere.id }).expect(403);
    await as(writer).post('/api/tasks').send({ title: 'Mine', projectId }).expect(201);
    await as(writer).post('/api/tasks').send({ title: 'Personal note' }).expect(201);
  });

  it('lets admins, project managers and coordination hand out manual tasks with no project', async () => {
    await grant(['nav.tasks']);
    const { body: manual } = await as(coordinator).post('/api/tasks').send({ title: 'Clean the studio', assignedTo: writer2.userId }).expect(201);
    expect(manual.assignedTo).toMatchObject({ id: writer2.userId });

    const { body: mine } = await as(writer2).get('/api/tasks').expect(200);
    expect(mine.map((t: { id: string }) => t.id)).toEqual(expect.arrayContaining([manual.id, otherTaskId]));
    const { body: noProject } = await as(writer2).get('/api/tasks?projectId=none').expect(200);
    expect(noProject.map((t: { id: string }) => t.id)).toEqual([manual.id]);
    await as(writer2).patch(`/api/tasks/${manual.id}/reorder`).send({ status: 'COMPLETED' }).expect(200);
  });

  it('times a manual task with no project', async () => {
    const ads = await actingAsRole('ADS_TEAM');
    const { body: todo } = await as(ads).post('/api/tasks').send({ title: 'Weekly report' }).expect(201);
    await as(ads).post('/api/time-entries/start').send({ taskId: todo.id }).expect((r) => expect(r.status).toBeLessThan(300));
    await as(ads).post('/api/time-entries/stop').expect((r) => expect(r.status).toBeLessThan(300));
    const { body: entries } = await as(ads).get('/api/time-entries').expect(200);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ taskId: { id: todo.id } });
  });

  it('filters the board role-wise: a role, then one of its people', async () => {
    const ads = await actingAsRole('ADS_TEAM');
    const { body: adsTask } = await as(coordinator).post('/api/tasks').send({ title: 'Boost post', assignedTo: ads.userId }).expect(201);
    const ids = async (query: string) => ((await as(coordinator).get(`/api/tasks?${query}`).expect(200)).body as { id: string }[]).map((t) => t.id).sort();

    expect(await ids('assigneeRole=SCRIPT_WRITER')).toEqual([scriptId, otherTaskId].sort());
    expect(await ids(`assigneeRole=SCRIPT_WRITER&assignedTo=${writer2.userId}`)).toEqual([otherTaskId]);
    expect(await ids('assigneeRole=ADS_TEAM')).toEqual([adsTask.id]);
    expect(await ids('assigneeRole=VIDEO_EDITOR')).toEqual([]);
  });
});
