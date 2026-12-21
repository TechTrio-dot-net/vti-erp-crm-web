import { beforeEach, describe, expect, it } from 'vitest';
import { and, sql } from 'drizzle-orm';
import { actingAsRole, as, db, eq, resetDb, type Actor } from './harness';
import { activities, clients, projectDeliverables, projectStageTransitions, projects, tasks } from '../src/server/db/schema';
import { PROJECT_BOARD_STAGES } from '../src/lib/projectBoard';

/**
 * The Project Task Board with a card per deliverable (video 3 of 20), a project card for a bulk order's untouched
 * items, manual task cards, manual-only project completion, and who may see what. Numbers in the test names are
 * the scenarios of the bulk order / role visibility change request.
 */

type Card = { kind: 'group' | 'deliverable' | 'task'; key: string; id?: string; projectId: string | null; stage: string; [k: string]: unknown };

async function newClient(name: string) {
  const [client] = await db
    .insert(clients)
    .values({ companyName: name, contactName: name, contactEmail: `${name.replace(/\W/g, '').toLowerCase()}@example.test`, portalLogin: name.replace(/\W/g, '-').toLowerCase() })
    .returning({ id: clients.id });
  return client.id;
}

describe('Project Task Board: deliverables, manual tasks and role visibility', () => {
  let superAdmin: Actor;
  let coordinator: Actor;
  let writer: Actor;
  let videographer: Actor;
  let editor: Actor;
  let developer: Actor;
  let bdm: Actor;

  beforeEach(async () => {
    await resetDb();
    superAdmin = await actingAsRole('SUPER_ADMIN');
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
    videographer = await actingAsRole('VIDEOGRAPHER', { name: 'Vic Camera' });
    editor = await actingAsRole('VIDEO_EDITOR', { name: 'Eddie Editor' });
    developer = await actingAsRole('DEVELOPER', { name: 'Aditi Dev' });
    bdm = await actingAsRole('SALES', { name: 'Bina BDM' });
  });

  async function newProject(name: string, itemCount = 1, workflow = ['script', 'shoot', 'video_edit'], projectType = 'video') {
    const clientId = await newClient(`${name} Co`);
    const { body } = await as(superAdmin).post('/api/projects').send({ projectName: name, clientId, workflow, projectType, itemCount }).expect(201);
    return body as { id: string };
  }
  const board = async (who: Actor, query = '') => (await as(who).get(`/api/project-board${query}`).expect(200)).body as { canMove: boolean; scope: string; cards: Card[] };
  const cardsOf = async (who: Actor, projectId: string) => (await board(who)).cards.filter((c) => c.projectId === projectId);
  const deliverables = (projectId: string) =>
    db.select().from(projectDeliverables).where(eq(projectDeliverables.projectId, projectId)).orderBy(projectDeliverables.itemNo);
  const deliverable = async (projectId: string, itemNo: number) => (await deliverables(projectId)).find((d) => d.itemNo === itemNo)!;
  const start = (projectId: string, body: object, who = coordinator) => as(who).post(`/api/project-board/${projectId}/start`).send(body);
  const moveItem = (id: string, stage: string, who = coordinator, fromStage?: string) =>
    as(who).patch(`/api/project-board/deliverables/${id}/stage`).send({ stage, ...(fromStage && { fromStage }) });
  const stepTask = async (projectId: string, step: string, itemNo: number) =>
    (await db.select().from(tasks).where(and(eq(tasks.projectId, projectId), eq(tasks.workflowStep, step), sql`coalesce(${tasks.itemNo}, 1) = ${itemNo}`)))[0];
  const assign = async (projectId: string, step: string, itemNo: number, who: Actor) =>
    db.update(tasks).set({ assignedTo: who.userId }).where(eq(tasks.id, (await stepTask(projectId, step, itemNo)).id));

  it('keeps the seven columns in order', () => {
    expect(PROJECT_BOARD_STAGES.map((s) => s.label)).toEqual(['To-Do', 'Script', 'Shoot', 'Edit', 'Client Approval', 'Changes', 'Completed']);
  });

  it('1: a single video is one numbered card in To-Do', async () => {
    const project = await newProject('Single Video');
    expect(await deliverables(project.id)).toHaveLength(1);
    const cards = await cardsOf(coordinator, project.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'deliverable', stage: 'TO_DO', label: 'Video 01', itemNo: 1 });
  });

  it('2: a 20-video order is one project card with 20 remaining, each video with its own permanent record', async () => {
    const project = await newProject('Ashish Garg', 20);
    const rows = await deliverables(project.id);
    expect(rows.map((d) => d.itemNo)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(new Set(rows.map((d) => d.id)).size).toBe(20);
    const cards = await cardsOf(coordinator, project.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'group', stage: 'TO_DO', remaining: 20, itemCount: 20, delivered: 0 });
  });

  it('3 & 4: items of one project in different columns and several in the same column are separate cards', async () => {
    const project = await newProject('Hotel Campaign', 20);
    const { body } = await start(project.id, { stage: 'EDIT', count: 3 }).expect(200);
    expect(body.itemNos).toEqual([1, 2, 3]);
    await start(project.id, { stage: 'SCRIPT', itemNos: [10] }).expect(200);
    const cards = await cardsOf(coordinator, project.id);
    const inEdit = cards.filter((c) => c.stage === 'EDIT');
    expect(inEdit.map((c) => c.label).sort()).toEqual(['Video 01 / 20', 'Video 02 / 20', 'Video 03 / 20']);
    expect(cards.filter((c) => c.stage === 'SCRIPT').map((c) => c.label)).toEqual(['Video 10 / 20']);
    expect(cards.find((c) => c.kind === 'group')).toMatchObject({ remaining: 16 });
  });

  it('5: moving one video changes only that video, never its tasks or the other videos', async () => {
    const project = await newProject('Travel Campaign', 5);
    await start(project.id, { stage: 'SCRIPT', count: 2 }).expect(200);
    const tasksBefore = await db.select().from(tasks).where(eq(tasks.projectId, project.id)).orderBy(tasks.id);
    const v1 = await deliverable(project.id, 1);
    await moveItem(v1.id, 'EDIT').expect(200);
    expect((await deliverable(project.id, 1)).boardStage).toBe('EDIT');
    expect((await deliverable(project.id, 2)).boardStage).toBe('SCRIPT');
    expect((await deliverables(project.id)).filter((d) => d.boardStage === 'TO_DO')).toHaveLength(3);
    const tasksAfter = await db.select().from(tasks).where(eq(tasks.projectId, project.id)).orderBy(tasks.id);
    expect(tasksAfter.map((t) => [t.id, t.status, t.assignedTo])).toEqual(tasksBefore.map((t) => [t.id, t.status, t.assignedTo]));
    const [project_] = await db.select({ stage: projects.boardStage, status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(project_).toMatchObject({ status: 'ACTIVE' });
    // The move is in the video's own history, with who did it
    const history = await db.select().from(projectStageTransitions).where(eq(projectStageTransitions.deliverableId, v1.id));
    expect(history.map((h) => `${h.fromStage}>${h.toStage}`)).toEqual(['TO_DO>SCRIPT', 'SCRIPT>EDIT']);
    expect(history.every((h) => h.movedBy === coordinator.userId)).toBe(true);
  });

  it('6: counts what is left, what is in each column and the completion percentage', async () => {
    const project = await newProject('Count Check', 20);
    await start(project.id, { stage: 'SHOOT', count: 5 }).expect(200);
    for (const n of [1, 2, 3, 4, 5]) await moveItem((await deliverable(project.id, n)).id, 'COMPLETED').expect(200);
    await start(project.id, { stage: 'EDIT', count: 2 }).expect(200);
    const { body } = await as(coordinator).get(`/api/project-board/${project.id}`).expect(200);
    expect(body.stages).toMatchObject({ total: 20, TO_DO: 13, EDIT: 2, COMPLETED: 5, percent: 25 });
    const group = (await cardsOf(coordinator, project.id)).find((c) => c.kind === 'group');
    expect(group).toMatchObject({ remaining: 13, delivered: 5 });
    // Asking for more than are left is refused, nothing moves
    await start(project.id, { stage: 'EDIT', count: 14 }).expect(409);
    expect((await deliverables(project.id)).filter((d) => d.boardStage === 'TO_DO')).toHaveLength(13);
  });

  it('7: a manual task with no project is on the production board and the employee board as the same record', async () => {
    const { body: task } = await as(coordinator).post('/api/employee-tasks').send({ assignedTo: writer.userId, description: 'Submit the monthly report', priority: 'HIGH' }).expect(201);
    const card = (await board(coordinator)).cards.find((c) => c.kind === 'task' && c.id === task.id)!;
    expect(card).toMatchObject({ stage: 'TO_DO', projectId: null, priority: 'HIGH', completed: false, assignee: { id: writer.userId } });
    expect((await board(writer)).cards.map((c) => c.id)).toContain(task.id);
    const { body: mine } = await as(writer).get('/api/employee-tasks/board').expect(200);
    expect(mine.tasks.map((t: { id: string }) => t.id)).toEqual([task.id]);
    expect(await db.select().from(tasks).where(sql`${tasks.workflowStep} IS NULL`)).toHaveLength(1);

    // Any column; the assignee and coordination move it, nobody else; completing it moves the card to Completed
    expect(card.allowedStages).toEqual(['TO_DO', 'SCRIPT', 'SHOOT', 'EDIT', 'CLIENT_APPROVAL', 'CHANGES', 'COMPLETED']);
    for (const stage of ['SCRIPT', 'SHOOT', 'EDIT']) await as(coordinator).patch(`/api/project-board/tasks/${task.id}/stage`).send({ stage }).expect(200);
    await as(coordinator).patch(`/api/project-board/tasks/${task.id}/stage`).send({ stage: 'NOWHERE' }).expect(400);
    await as(editor).patch(`/api/project-board/tasks/${task.id}/stage`).send({ stage: 'CLIENT_APPROVAL' }).expect(403);
    await as(writer).patch(`/api/project-board/tasks/${task.id}/stage`).send({ stage: 'CHANGES' }).expect(200);
    await as(coordinator).patch(`/api/project-board/tasks/${task.id}/stage`).send({ stage: 'CLIENT_APPROVAL' }).expect(200);
    await as(writer).post(`/api/employee-tasks/${task.id}/complete`).expect(200);
    const after = (await board(coordinator)).cards.find((c) => c.id === task.id)!;
    expect(after).toMatchObject({ stage: 'COMPLETED', completed: true });
  });

  it('8: a website project uses To-Do, Client Approval, Changes and Completed, never Script, Shoot or Edit', async () => {
    const site = await newProject('Company Website', 1, ['design', 'development', 'launch'], 'website');
    const [card] = await cardsOf(coordinator, site.id);
    expect(card.allowedStages).toEqual(['TO_DO', 'CLIENT_APPROVAL', 'CHANGES', 'COMPLETED']);
    await moveItem(card.id!, 'SCRIPT').expect(400);
    await moveItem(card.id!, 'CLIENT_APPROVAL').expect(200);
  });

  it('9: a developer with no assigned work sees no projects anywhere (board, details, search, dashboard)', async () => {
    const project = await newProject('SHREE TRIPADA', 2);
    expect((await board(developer)).cards).toEqual([]);
    await as(developer).get(`/api/project-board/${project.id}`).expect(403);
    const d1 = await deliverable(project.id, 1);
    await as(developer).get(`/api/project-board/deliverables/${d1.id}`).expect(403);
    const { body: found } = await as(developer).get('/api/search?q=TRIPADA').expect(200);
    expect(found.projects).toEqual([]);
    expect(found.tasks).toEqual([]);
    const { body: team } = await as(developer).get('/api/dashboard/team').expect(200);
    expect(team).toMatchObject({ activeProjects: 0, tasksDueToday: 0, overdueTasks: 0, teamWorkload: [] });
  });

  it('9b: a developer can no longer be given a shoot or edit task (the SHREE TRIPADA root cause)', async () => {
    const project = await newProject('SHREE TRIPADA');
    const shoot = await stepTask(project.id, 'shoot', 1);
    const res = await as(coordinator).patch(`/api/tasks/${shoot.id}`).send({ assignedTo: developer.userId }).expect(400);
    expect(res.body.message).toMatch(/Videographer/);
    await as(coordinator).patch(`/api/tasks/${shoot.id}`).send({ assignedTo: videographer.userId }).expect(200);
  });

  it('10: an editor with 2 of 20 videos sees only those 2, never the rest of the order', async () => {
    const project = await newProject('Fashion Campaign', 20);
    await assign(project.id, 'video_edit', 3, editor);
    await assign(project.id, 'video_edit', 4, editor);
    await start(project.id, { stage: 'EDIT', itemNos: [3] }).expect(200);
    const { cards, canMove, scope } = await board(editor);
    expect({ canMove, scope }).toEqual({ canMove: true, scope: 'own' });
    expect(cards.map((c) => [c.kind, c.label, c.stage]).sort()).toEqual([
      ['deliverable', 'Video 03 / 20', 'EDIT'],
      ['deliverable', 'Video 04 / 20', 'TO_DO'],
    ]);
    const { body: details } = await as(editor).get(`/api/project-board/${project.id}`).expect(200);
    expect(details.deliverables.map((d: { itemNo: number }) => d.itemNo)).toEqual([3, 4]);
    expect(details.productionTasks.every((t: { title: string }) => /0?[34]\b/.test(t.title) || t.title.includes('3') || t.title.includes('4'))).toBe(true);
    expect(details.productionTasks).toHaveLength(2);
    expect(details.progress).toBeNull();
    await as(editor).get(`/api/project-board/deliverables/${(await deliverable(project.id, 5)).id}`).expect(403);
    await as(editor).get(`/api/project-board/deliverables/${(await deliverable(project.id, 3)).id}`).expect(200);
  });

  it('11: coordinators and admins see every project; a BDM sees only their own projects; all can drag what they see', async () => {
    const a = await newProject('Alpha', 3);
    const b = await newProject('Beta');
    for (const who of [coordinator, superAdmin]) {
      const { cards, canMove } = await board(who);
      expect(canMove).toBe(true);
      expect(new Set(cards.map((c) => c.projectId))).toEqual(new Set([a.id, b.id]));
    }
    const { cards, canMove } = await board(bdm);
    expect(canMove).toBe(true);
    expect(cards).toEqual([]);
  });

  it('12: staff move only their own cards; refuses other changes and direct links to work they may not see', async () => {
    const project = await newProject('Locked', 4);
    await assign(project.id, 'script', 1, writer);
    const d1 = await deliverable(project.id, 1);
    const d2 = await deliverable(project.id, 2);
    await moveItem(d2.id, 'SCRIPT', writer).expect(403);
    await start(project.id, { stage: 'SCRIPT', itemNos: [2] }, writer).expect(403);
    await start(project.id, { stage: 'SCRIPT', itemNos: [1, 2] }, writer).expect(403);
    await as(writer).post(`/api/project-board/${project.id}/complete`).send({ confirmIncomplete: true }).expect(403);
    await as(writer).get(`/api/project-board/deliverables/${d2.id}`).expect(403);
    await as(writer).get(`/api/project-board/deliverables/${d1.id}`).expect(200);
    const other = await stepTask(project.id, 'shoot', 2);
    await as(writer).get(`/api/tasks/${other.id}`).expect(403);
    await as(developer).get(`/api/project-board/deliverables/00000000-0000-4000-8000-000000000000`).expect(404);
    expect((await deliverable(project.id, 1)).boardStage).toBe('TO_DO');
    // Their own item: dragged on their own board
    await moveItem(d1.id, 'SCRIPT', writer).expect(200);
    expect((await deliverable(project.id, 1)).boardStage).toBe('SCRIPT');
    expect((await deliverable(project.id, 2)).boardStage).toBe('TO_DO');
    // The grouped card starts only their own items
    await assign(project.id, 'script', 3, writer);
    await start(project.id, { stage: 'SCRIPT', count: 2 }, writer).expect(409);
    await start(project.id, { stage: 'SCRIPT', count: 1 }, writer).expect(200);
    expect((await deliverables(project.id)).map((d) => d.boardStage)).toEqual(['SCRIPT', 'TO_DO', 'SCRIPT', 'TO_DO']);
  });

  it('13: reassigning a video moves who can see it, and keeps the card where it is', async () => {
    const project = await newProject('Handover', 3);
    await assign(project.id, 'video_edit', 2, editor);
    await start(project.id, { stage: 'EDIT', itemNos: [2] }).expect(200);
    const editor2 = await actingAsRole('VIDEO_EDITOR', { name: 'Second Editor' });
    const edit2 = await stepTask(project.id, 'video_edit', 2);
    await as(coordinator).patch(`/api/tasks/${edit2.id}`).send({ assignedTo: editor2.userId }).expect(200);
    expect((await board(editor)).cards).toEqual([]);
    expect((await board(editor2)).cards.map((c) => [c.label, c.stage])).toEqual([['Video 02 / 03', 'EDIT']]);
    await as(coordinator).patch(`/api/tasks/${edit2.id}`).send({ assignedTo: writer.userId }).expect(400);
  });

  it('14: goes through client approval and changes as often as needed, counting each revision', async () => {
    const project = await newProject('Approval Loop');
    const d = await deliverable(project.id, 1);
    for (const stage of ['EDIT', 'CLIENT_APPROVAL', 'CHANGES', 'EDIT', 'CLIENT_APPROVAL', 'CHANGES', 'CLIENT_APPROVAL']) await moveItem(d.id, stage).expect(200);
    let { body } = await as(coordinator).get(`/api/project-board/deliverables/${d.id}`).expect(200);
    expect(body.deliverable).toMatchObject({ stage: 'CLIENT_APPROVAL', clientApproval: 'AWAITING', revisions: 2 });
    await moveItem(d.id, 'COMPLETED').expect(200);
    ({ body } = await as(coordinator).get(`/api/project-board/deliverables/${d.id}`).expect(200));
    expect(body.deliverable).toMatchObject({ stage: 'COMPLETED', clientApproval: 'APPROVED', revisions: 2 });
    expect(body.deliverable.completedAt).toBeTruthy();
    expect(body.history).toHaveLength(8);
  });

  it('15: keeps existing data: resizing never drops a started video, and deliverables are not duplicated', async () => {
    const project = await newProject('Keep Data', 5);
    await start(project.id, { stage: 'SCRIPT', itemNos: [5] }).expect(200);
    // The video above the new count is on the board, so the order cannot shrink below it
    await as(coordinator).put(`/api/projects/${project.id}/items`).send({ itemCount: 4 }).expect(400);
    expect(await deliverables(project.id)).toHaveLength(5);
    await as(coordinator).put(`/api/projects/${project.id}/items`).send({ itemCount: 7 }).expect(200);
    const rows = await deliverables(project.id);
    expect(rows.map((d) => d.itemNo)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.find((d) => d.itemNo === 5)!.boardStage).toBe('SCRIPT');
    // Loading the board again (which makes any missing records) never adds copies
    await board(coordinator);
    await board(coordinator);
    expect(await deliverables(project.id)).toHaveLength(7);
  });

  it('16: never completes a project by itself; coordination confirms it, with a warning while work is open', async () => {
    const project = await newProject('Finish Line', 2);
    await db.update(tasks).set({ status: 'COMPLETED', completedAt: new Date() }).where(eq(tasks.projectId, project.id));
    for (const t of await db.select().from(tasks).where(eq(tasks.projectId, project.id))) {
      await as(coordinator).patch(`/api/tasks/${t.id}/reorder`).send({ status: 'COMPLETED' }).expect(200);
    }
    let [row] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(row.status).toBe('ACTIVE');

    // Videos still on the board: asked to confirm
    const refused = await as(coordinator).post(`/api/project-board/${project.id}/complete`).send({}).expect(409);
    expect(refused.body).toMatchObject({ code: 'INCOMPLETE', itemsTotal: 2, itemsDone: 0, pendingItems: 2 });
    for (const n of [1, 2]) await moveItem((await deliverable(project.id, n)).id, 'COMPLETED').expect(200);
    const { body: details } = await as(coordinator).get(`/api/project-board/${project.id}`).expect(200);
    expect(details).toMatchObject({ readyToComplete: true, canComplete: true });
    await as(writer).post(`/api/project-board/${project.id}/complete`).send({}).expect(403);
    await as(coordinator).post(`/api/project-board/${project.id}/complete`).send({}).expect(200);
    [row] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(row.status).toBe('COMPLETED');
    const [logged] = await db.select().from(activities).where(and(eq(activities.projectId, project.id), eq(activities.action, 'project_completed')));
    expect(logged.actorId).toBe(coordinator.userId);

    await as(coordinator).post(`/api/project-board/${project.id}/reopen`).expect(200);
    [row] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(row.status).toBe('ACTIVE');
  });

  it('17: two people moving the same items at once: one wins, the other is told, nothing is moved twice', async () => {
    const project = await newProject('Race', 20);
    const results = await Promise.all([start(project.id, { stage: 'SCRIPT', count: 15 }), start(project.id, { stage: 'EDIT', count: 15 })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const rows = await deliverables(project.id);
    expect(rows.filter((d) => d.boardStage === 'TO_DO')).toHaveLength(5);
    expect(rows).toHaveLength(20);

    const d = rows.find((r) => r.boardStage !== 'TO_DO')!;
    const moves = await Promise.all([moveItem(d.id, 'CLIENT_APPROVAL', coordinator, d.boardStage), moveItem(d.id, 'CHANGES', superAdmin, d.boardStage)]);
    expect(moves.map((r) => r.status).sort()).toEqual([200, 409]);
    const history = await db.select().from(projectStageTransitions).where(eq(projectStageTransitions.deliverableId, d.id));
    expect(history).toHaveLength(2);
  });
});
