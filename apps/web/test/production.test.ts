import { beforeEach, describe, expect, it } from 'vitest';
import { and, sql } from 'drizzle-orm';
import { actingAsRole, api, as, db, eq, resetDb, type Actor } from './harness';
import { activities, clients, notifications, projects, roles, tasks } from '../src/server/db/schema';
import { invalidateRoleCache } from '../src/server/erp/context';
import { signAccessToken } from '../src/server/lib/auth';

const MIN = 60_000;

/** Pretends `ms` passed in the task's current status by moving its whole status history back */
const elapse = (taskId: string, ms: number) =>
  db.execute(sql`UPDATE task_status_periods SET started_at = started_at - ${`${ms} milliseconds`}::interval,
    ended_at = ended_at - ${`${ms} milliseconds`}::interval WHERE task_id = ${taskId}`);

const near = (actual: number, expected: number, slack = 30_000) => expect(Math.abs(actual - expected)).toBeLessThan(slack);

async function newClient(name = 'Asha Studios') {
  const [client] = await db
    .insert(clients)
    .values({ companyName: name, contactName: 'Asha', contactEmail: `${name.replace(/\W/g, '').toLowerCase()}@example.test`, portalLogin: name.replace(/\W/g, '-').toLowerCase() })
    .returning({ id: clients.id });
  return client.id;
}

async function stepTask(projectId: string, step: string, role?: string) {
  const rows = await db.select().from(tasks).where(eq(tasks.projectId, projectId));
  const found = rows.find((t) => t.workflowStep === step && (!role || t.productionRole === role));
  if (!found) throw new Error(`No ${step} task`);
  return found;
}

describe('Production workflow', () => {
  let coordinator: Actor;
  let superAdmin: Actor;
  let admin: Actor;
  let bdm: Actor;
  let writer: Actor;
  let writer2: Actor;
  let videographer: Actor;
  let artist: Actor;
  let editor: Actor;

  beforeEach(async () => {
    await resetDb();
    // As migration 0030 grants it: the Admin roles manage attendance
    await db.insert(roles).values({ slug: 'VTI_ADMIN', name: 'Admin (VTI)', permissions: ['attendance.manage'] }).onConflictDoNothing();
    invalidateRoleCache();
    coordinator = await actingAsRole('VTI_COORDINATION', { name: 'Coord' });
    superAdmin = await actingAsRole('SUPER_ADMIN');
    admin = await actingAsRole('VTI_ADMIN');
    bdm = await actingAsRole('SALES', { name: 'Bina BDM' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
    writer2 = await actingAsRole('SCRIPT_WRITER', { name: 'Sia Writer' });
    videographer = await actingAsRole('VIDEOGRAPHER', { name: 'Vic Camera' });
    artist = await actingAsRole('ARTIST', { name: 'Ari Artist' });
    editor = await actingAsRole('VIDEO_EDITOR', { name: 'Eddie Editor' });
  });

  const start = (who: Actor, taskId: string) => as(who).post(`/api/production/tasks/${taskId}/start`);
  const submit = (who: Actor, taskId: string, body: object) => as(who).post(`/api/production/tasks/${taskId}/submit`).send(body);
  const approve = (taskId: string, body: object = {}) => as(coordinator).post(`/api/production/tasks/${taskId}/approve`).send(body);
  /** Coordination confirms completion on the task board (nothing completes a project by itself) */
  const completeProject = async (projectId: string) => {
    await as(coordinator).post(`/api/project-board/${projectId}/complete`).send({ confirmIncomplete: true }).expect(200);
    const [p] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, projectId));
    expect(p.status).toBe('COMPLETED');
  };
  const revise = (taskId: string, feedback: string) => as(coordinator).post(`/api/production/tasks/${taskId}/request-revision`).send({ feedback });
  const detail = async (who: Actor, taskId: string) => (await as(who).get(`/api/production/tasks/${taskId}`).expect(200)).body;
  const uploadTo = (who: Actor, projectId: string, taskId: string | null, filename: string, contentType: string, body = 'demo bytes') => {
    const req = as(who).post('/api/production/files').field('projectId', projectId);
    if (taskId) req.field('taskId', taskId);
    return req.attach('file', Buffer.from(body), { filename, contentType });
  };

  it('Scenario 1: runs a complete video production with revisions and accumulates time correctly', async () => {
    const clientId = await newClient();
    // BDM creates the project and uploads client data
    const { body: project } = await as(bdm)
      .post('/api/projects')
      .send({ projectName: 'Launch film', clientId, workflow: ['script', 'shoot', 'video_edit'], projectType: 'video' })
      .expect(201);
    await as(bdm).post(`/api/production/projects/${project.id}/raw-data`).send({ kind: 'brief', title: 'Brief', content: 'A 60s launch film' }).expect(201);
    const { body: refFile } = await uploadTo(bdm, project.id, null, 'brand guide.pdf', 'application/pdf').expect(201);
    await as(bdm).post(`/api/production/projects/${project.id}/raw-data`).send({ kind: 'brand', title: 'Brand guide', fileId: refFile.id }).expect(201);
    // Coordinator adds more
    await as(coordinator).post(`/api/production/projects/${project.id}/raw-data`).send({ kind: 'website', title: 'Site', url: 'https://example.com' }).expect(201);
    const { body: raw } = await as(coordinator).get(`/api/production/projects/${project.id}/raw-data`).expect(200);
    expect(raw.items).toHaveLength(3);
    expect(raw.items.map((i: { uploaderRole: string }) => i.uploaderRole).sort()).toEqual(['SALES', 'SALES', 'VTI_COORDINATION']);

    // Coordinator sees the script writers with workload and assigns one
    const { body: writers } = await as(coordinator).get('/api/production/employees?step=script').expect(200);
    expect(writers.map((w: { name: string }) => w.name).sort()).toEqual(['Sam Writer', 'Sia Writer']);
    await as(coordinator)
      .post(`/api/production/projects/${project.id}/assign`)
      .send({ step: 'script', assignedTo: writer.userId, priority: 'HIGH', deadline: new Date(Date.now() + 86_400_000).toISOString(), instructions: 'Keep it punchy' })
      .expect(201);
    const script = await stepTask(project.id, 'script');
    expect(script).toMatchObject({ assignedTo: writer.userId, status: 'TO_DO', priority: 'HIGH', productionRole: 'SCRIPT_WRITER' });
    // Assigning the same writer again is refused, not duplicated
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer.userId }).expect(409);

    // The task appears on the writer's dashboard with the client raw data
    const { body: dash } = await as(writer).get('/api/production/me/dashboard').expect(200);
    expect(dash.counts).toMatchObject({ total: 1, pending: 1 });
    const writerView = await detail(writer, script.id);
    expect(writerView.rawData).toHaveLength(3);
    expect(writerView.task.description).toBe('Keep it punchy');
    expect(writerView.can).toMatchObject({ start: true, submit: false, review: false });
    // The writer may open the BDM's brand guide
    await as(writer).get(`/api/production/files/${refFile.id}`).expect(200);

    // Production 60m → review 30m → revision → production 25m → review 15m → revision → production 10m
    await start(writer, script.id).expect(200);
    await start(writer, script.id).expect(409); // a second start never opens a second session
    await elapse(script.id, 60 * MIN);
    await submit(writer, script.id, { content: 'Script v1' }).expect(201);
    await elapse(script.id, 30 * MIN);
    await revise(script.id, 'x').expect(400); // feedback is mandatory
    await revise(script.id, 'Shorter opening').expect(200);
    expect((await detail(writer, script.id)).task).toMatchObject({ status: 'REVISION', revisionCount: 1 });
    await submit(writer, script.id, { content: 'too early' }).expect(409);
    await start(writer, script.id).expect(200);
    await elapse(script.id, 25 * MIN);
    await submit(writer, script.id, { content: 'Script v2' }).expect(201);
    await elapse(script.id, 15 * MIN);
    await revise(script.id, 'Fix the ending').expect(200);
    await start(writer, script.id).expect(200);
    await elapse(script.id, 10 * MIN);
    await submit(writer, script.id, { content: 'Script v3 final' }).expect(201);
    await approve(script.id).expect(200);

    const scriptDone = await detail(coordinator, script.id);
    near(scriptDone.milestones.productionMs, 95 * MIN);
    near(scriptDone.milestones.reviewMs, 45 * MIN);
    near(scriptDone.milestones.totalTrackedMs, 140 * MIN);
    expect(scriptDone.milestones).toMatchObject({ productionSessions: 3, reviewSessions: 3 });
    expect(scriptDone.milestones.revisionRequests).toHaveLength(2);
    expect(scriptDone.milestones.productionStartedAt).toBeTruthy();
    expect(scriptDone.milestones.revisionProductionStartedAt).toBeTruthy();
    expect(scriptDone.milestones.completedAt).toBeTruthy();
    expect(scriptDone.submissions.map((s: { version: number; reviewStatus: string }) => [s.version, s.reviewStatus])).toEqual([
      [3, 'APPROVED'],
      [2, 'REVISION_REQUESTED'],
      [1, 'REVISION_REQUESTED'],
    ]);

    // Videographer and artist on the shoot, each with their own task; the editor pre-assigned and waiting
    await as(coordinator)
      .post(`/api/production/projects/${project.id}/assign`)
      .send({ step: 'shoot', assignedTo: videographer.userId, details: { shootDate: '2026-12-05 10:00', shootLocation: 'Studio 2' } })
      .expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'shoot', assignedTo: artist.userId }).expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'shoot', assignedTo: writer.userId }).expect(400); // wrong role
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'video_edit', assignedTo: editor.userId, instructions: 'Fast cuts' }).expect(201);
    const shoot = await stepTask(project.id, 'shoot', 'VIDEOGRAPHER');
    const artistShoot = await stepTask(project.id, 'shoot', 'ARTIST');
    const edit = await stepTask(project.id, 'video_edit');
    expect([shoot.status, artistShoot.status, edit.status]).toEqual(['TO_DO', 'TO_DO', 'BACKLOG']);
    await start(editor, edit.id).expect(409); // waiting for the shoot

    // Both receive the approved script and shoot details
    const camView = await detail(videographer, shoot.id);
    expect(camView.approvedScripts.map((s: { content: string }) => s.content)).toEqual(['Script v3 final']);
    expect(camView.task.details).toMatchObject({ shootLocation: 'Studio 2' });
    expect((await detail(artist, artistShoot.id)).approvedScripts).toHaveLength(1);

    await start(videographer, shoot.id).expect(200);
    await start(artist, artistShoot.id).expect(200);
    await submit(artist, artistShoot.id, { remarks: 'Done my part' }).expect(201);
    // One employee finishing doesn't finish the other
    expect((await stepTask(project.id, 'shoot', 'VIDEOGRAPHER')).status).toBe('IN_PROGRESS');
    await approve(artistShoot.id).expect(200);
    await submit(videographer, shoot.id, { storagePath: 'NAS://shoots/launch', externalLink: 'https://drive.example.com/f/1', handoverConfirmed: true, remarks: 'All takes' }).expect(201);
    await approve(shoot.id).expect(400); // handover must be confirmed
    await approve(shoot.id, { handoverConfirmed: true }).expect(200);

    // The editor is ready and sees footage location and remarks from the shoot
    const editView = await detail(editor, edit.id);
    expect(editView.task.status).toBe('TO_DO');
    expect(editView.upstream.find((u: { storagePath: string }) => u.storagePath === 'NAS://shoots/launch')).toMatchObject({ remarks: 'All takes' });
    await start(editor, edit.id).expect(200);
    const { body: cut1 } = await uploadTo(editor, project.id, edit.id, 'cut 1.mp4', 'video/mp4', 'video-one').expect(201);
    await submit(editor, edit.id, {}).expect(400); // a deliverable is required
    await submit(editor, edit.id, { fileIds: [cut1.id] }).expect(201);
    await revise(edit.id, 'Colour grade the intro').expect(200);
    await start(editor, edit.id).expect(200);
    const { body: cut2 } = await uploadTo(editor, project.id, edit.id, 'cut 2.mp4', 'video/mp4', 'video-two').expect(201);
    await submit(editor, edit.id, { fileIds: [cut2.id] }).expect(201);
    await approve(edit.id).expect(200);

    // Coordinator downloads the final video; the project is complete
    const download = await as(coordinator).get(`/api/production/files/${cut2.id}?download=1`).buffer(true).expect(200);
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(Buffer.from(download.body).toString()).toBe('video-two');
    // Every task is done, but only coordination completes the project, and coordination is told it is ready
    const [ready] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(ready.status).toBe('ACTIVE');
    const [readyNote] = await db.select().from(notifications).where(and(eq(notifications.userId, coordinator.userId), eq(notifications.type, 'project-ready')));
    expect(readyNote?.link).toBe(`/tasks?project=${project.id}`);
    await completeProject(project.id);
    const [done] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(done.status).toBe('COMPLETED');

    // Admin and Super Admin see the whole timeline
    for (const who of [admin, superAdmin]) {
      const { body: timeline } = await as(who).get(`/api/production/projects/${project.id}/activity?pageSize=200`).expect(200);
      const actions = timeline.rows.map((r: { action: string }) => r.action);
      for (const a of ['raw_data_uploaded', 'task_assigned', 'task_started', 'script_submitted', 'revision_requested', 'production_resumed', 'script_approved', 'shoot_started', 'participation_completed', 'shoot_completed', 'footage_handover_confirmed', 'video_uploaded', 'deliverable_approved', 'task_completed', 'project_completed']) {
        expect(actions, a).toContain(a);
      }
      const entry = timeline.rows.find((r: { action: string }) => r.action === 'revision_requested');
      expect(entry.metadata).toMatchObject({ actorName: 'Coord', actorRole: 'VTI_COORDINATION', fromStatus: 'REVIEW', toStatus: 'REVISION' });
      await as(who).get(`/api/production/files/${cut2.id}`).expect(200);
      const { body: overview } = await as(who).get('/api/production/overview').expect(200);
      expect(overview.totals).toMatchObject({ total: 4, completed: 4, revisions: 3 });
    }
    // Admin monitors but doesn't approve
    await as(admin).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer2.userId }).expect(403);

    // Notifications went to the right people, once each
    const writerNotes = await db.select().from(notifications).where(eq(notifications.userId, writer.userId));
    expect(writerNotes.map((n) => n.title)).toEqual(expect.arrayContaining(['New task assigned', 'Revision requested', 'Script approved']));
    const coordNotes = await db.select().from(notifications).where(eq(notifications.userId, coordinator.userId));
    expect(coordNotes.filter((n) => n.title === 'Script submitted for review')).toHaveLength(3);
    expect(coordNotes.map((n) => n.title)).toEqual(expect.arrayContaining(['Shoot completed', 'Video submitted']));
  });

  it('Scenario 2: completes a voice over without shoot or editing tasks', async () => {
    const clientId = await newClient('Voice Co');
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'IVR prompts', clientId, workflow: ['script', 'recording', 'audio_edit'], projectType: 'voiceover' })
      .expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/steps/script/skip`).send({ remarks: 'Client sent the script' }).expect(200);
    await as(coordinator).post(`/api/production/projects/${project.id}/steps/audio_edit/skip`).send({ remarks: 'Editing not required' }).expect(200);
    await as(coordinator).post(`/api/production/projects/${project.id}/steps/recording/skip`).send({}).expect(400); // required
    await as(coordinator)
      .post(`/api/production/projects/${project.id}/assign`)
      .send({ step: 'recording', assignedTo: artist.userId, details: { language: 'Hindi', voiceRequirements: 'Warm female' } })
      .expect(201);
    const rec = await stepTask(project.id, 'recording');
    await start(artist, rec.id).expect(200);
    const { body: take } = await uploadTo(artist, project.id, rec.id, 'take1.mp3', 'audio/mpeg', 'audio').expect(201);
    await submit(artist, rec.id, { fileIds: [take.id] }).expect(201);
    // Coordinator can play it
    await as(coordinator).get(`/api/production/files/${take.id}`).expect('Content-Type', /audio\/mpeg/).expect(200);
    await approve(rec.id).expect(200);

    const all = await db.select().from(tasks).where(eq(tasks.projectId, project.id));
    expect(all.map((t) => t.workflowStep)).toEqual(['recording']);
    const [p] = await db.select({ status: projects.projectStatus, workflow: projects.workflow }).from(projects).where(eq(projects.id, project.id));
    expect(p.status).toBe('ACTIVE');
    await completeProject(project.id);
    expect(p.workflow.map((s) => s.key)).toEqual(['recording']);
  });

  it('Scenario 3: completes dubbing with an editing stage', async () => {
    const clientId = await newClient('Dub Co');
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'Ad dub', clientId, workflow: ['translation', 'dubbing', 'mixing'], projectType: 'dubbing' })
      .expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/steps/translation/skip`).send({}).expect(200);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'dubbing', assignedTo: artist.userId }).expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'mixing', assignedTo: editor.userId }).expect(201);
    const dub = await stepTask(project.id, 'dubbing');
    const mix = await stepTask(project.id, 'mixing');
    await start(artist, dub.id).expect(200);
    const { body: rec } = await uploadTo(artist, project.id, dub.id, 'dub.wav', 'audio/wav').expect(201);
    await submit(artist, dub.id, { fileIds: [rec.id] }).expect(201);
    // The editor can't open the recording until it is approved
    await as(editor).get(`/api/production/files/${rec.id}`).expect(403);
    await approve(dub.id).expect(200);
    const mixView = await detail(editor, mix.id);
    expect(mixView.upstream[0].files[0].id).toBe(rec.id);
    await as(editor).get(`/api/production/files/${rec.id}`).expect(200);
    await start(editor, mix.id).expect(200);
    const { body: final } = await uploadTo(editor, project.id, mix.id, 'final.mp3', 'audio/mpeg').expect(201);
    await submit(editor, mix.id, { fileIds: [final.id] }).expect(201);
    await approve(mix.id).expect(200);
    const [p] = await db.select({ status: projects.projectStatus }).from(projects).where(eq(projects.id, project.id));
    expect(p.status).toBe('ACTIVE');
    await completeProject(project.id);
  });

  it('Scenario 4: gives each of several employees only their own tasks and counts them right', async () => {
    const clientId = await newClient('Multi Co');
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'Series', clientId, workflow: ['script'], itemCount: 3, itemLabel: 'Episode' })
      .expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer.userId, itemNos: [1, 2] }).expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer2.userId, itemNos: [3], deadline: new Date(Date.now() - 3_600_000).toISOString() }).expect(201);

    const mine = (await as(writer).get('/api/production/tasks').expect(200)).body;
    const theirs = (await as(writer2).get('/api/production/tasks').expect(200)).body;
    expect(mine.total).toBe(2);
    expect(theirs.total).toBe(1);
    expect(mine.rows.every((t: { assignedTo: string }) => t.assignedTo === writer.userId)).toBe(true);
    await as(writer).get(`/api/production/tasks/${theirs.rows[0].id}`).expect(403);
    await start(writer, theirs.rows[0].id).expect(403);
    await as(writer).get('/api/production/tasks?scope=all').expect(403);

    await start(writer, mine.rows[0].id).expect(200);
    const { body: d1 } = await as(writer).get('/api/production/me/dashboard').expect(200);
    expect(d1.counts).toMatchObject({ total: 2, pending: 1, ongoing: 1, overdue: 0 });
    expect(d1.activeTasks).toHaveLength(1);
    const { body: d2 } = await as(writer2).get('/api/production/me/dashboard').expect(200);
    expect(d2.counts).toMatchObject({ total: 1, pending: 1, overdue: 1 });

    // Attendance and workload are visible before assigning; attendance stays separate from timers
    await as(writer2).post('/api/attendance/check-in').expect(201);
    await as(writer2).post('/api/attendance/check-in').expect(409);
    const { body: staff } = await as(coordinator).get('/api/production/employees?roles=SCRIPT_WRITER').expect(200);
    const sam = staff.find((s: { name: string }) => s.name === 'Sam Writer');
    const sia = staff.find((s: { name: string }) => s.name === 'Sia Writer');
    expect(sam).toMatchObject({ total: 2, ongoing: 1, available: false, attendanceStatus: null });
    expect(sia).toMatchObject({ total: 1, overdue: 1, available: true, attendanceStatus: 'PRESENT' });
    const { body: att } = await as(admin).get('/api/attendance?role=SCRIPT_WRITER').expect(200);
    expect(att.rows.find((r: { name: string }) => r.name === 'Sam Writer').status).toBe('NOT_CHECKED_IN'); // a running timer doesn't mark anyone present
    await as(admin).put(`/api/attendance/${writer.userId}/${att.from}`).send({ status: 'LEAVE', note: 'Sick' }).expect(200);
    await as(writer).get('/api/attendance').expect(403);
    await as(writer2).post('/api/attendance/check-out').expect(200);
  });

  it('Scenario 5: keeps the timer on the server across refresh and a new sign-in', async () => {
    const clientId = await newClient('Timer Co');
    const { body: project } = await as(coordinator).post('/api/projects').send({ projectName: 'Timer', clientId, workflow: ['script'] }).expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer.userId }).expect(201);
    const t = await stepTask(project.id, 'script');
    await start(writer, t.id).expect(200);
    await elapse(t.id, 20 * MIN);
    // "Refresh": the task reads the same running total
    near((await detail(writer, t.id)).timeTracking.inProgressMs, 20 * MIN);
    // A new sign-in (fresh token) sees the session still running
    const relogin = { token: signAccessToken({ userId: writer.userId, role: 'SCRIPT_WRITER' as never }), userId: writer.userId };
    const { body: dash } = await as(relogin).get('/api/production/me/dashboard').expect(200);
    near(dash.activeTasks[0].timeTracking.inProgressMs, 20 * MIN);
    await submit(relogin, t.id, { content: 'v1' }).expect(201);
    await elapse(t.id, 5 * MIN);
    for (let round = 0; round < 3; round++) {
      await revise(t.id, `Round ${round + 1}`).expect(200);
      await start(relogin, t.id).expect(200);
      await elapse(t.id, 10 * MIN);
      await submit(relogin, t.id, { content: `v${round + 2}` }).expect(201);
      await elapse(t.id, 5 * MIN);
    }
    const final = await detail(coordinator, t.id);
    near(final.milestones.productionMs, 50 * MIN);
    near(final.milestones.reviewMs, 20 * MIN);
    expect(final.task.revisionCount).toBe(3);
  });

  it('Scenario 6: rejects unauthorized access, approvals and files', async () => {
    const clientId = await newClient('Secure Co');
    const { body: project } = await as(coordinator).post('/api/projects').send({ projectName: 'Secret', clientId, workflow: ['script', 'video_edit'] }).expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer.userId }).expect(201);
    const t = await stepTask(project.id, 'script');

    await api().get(`/api/production/tasks/${t.id}`).expect(401);
    await as(writer2).get(`/api/production/tasks/${t.id}`).expect(403);
    await as(writer2).get(`/api/production/projects/${project.id}/raw-data`).expect(403);
    await as(editor).get(`/api/production/projects/${project.id}/pipeline`).expect(403);
    await as(writer).get(`/api/production/projects/${project.id}/activity`).expect(403);
    await as(writer).get('/api/production/overview').expect(403);
    // Another BDM can't add data to a project that isn't theirs
    const otherBdm = await actingAsRole('SALES');
    await as(otherBdm).post(`/api/production/projects/${project.id}/raw-data`).send({ kind: 'text', title: 'x', content: 'y' }).expect(403);

    await start(writer, t.id).expect(200);
    const { body: draft } = await uploadTo(writer, project.id, t.id, 'draft.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document').expect(201);
    await uploadTo(writer, project.id, t.id, 'evil.exe', 'application/octet-stream').expect(400);
    await uploadTo(writer, project.id, t.id, 'fake.mp3', 'text/html').expect(400);
    await uploadTo(writer2, project.id, t.id, 'x.pdf', 'application/pdf').expect(403);
    await submit(writer, t.id, { fileIds: [draft.id], externalLink: 'javascript:alert(1)' }).expect(400);
    await submit(writer, t.id, { fileIds: [draft.id] }).expect(201);
    // Nobody but coordination approves; the writer can't approve their own script
    await as(writer).post(`/api/production/tasks/${t.id}/approve`).send({}).expect(403);
    await as(writer).post(`/api/production/tasks/${t.id}/request-revision`).send({ feedback: 'self' }).expect(403);
    await as(admin).post(`/api/production/tasks/${t.id}/approve`).send({}).expect(403);
    // Files under review stay with the writer and coordination
    await as(writer2).get(`/api/production/files/${draft.id}`).expect(403);
    await as(editor).get(`/api/production/files/${draft.id}`).expect(403);
    await as(writer).get(`/api/production/files/${draft.id}`).expect(200);
    // Production staff can't use the generic file and task endpoints
    await as(writer).get(`/api/files?projectId=${project.id}`).expect(403);
    await as(writer).get('/api/tasks').expect(403);
    await as(writer).get(`/api/projects/${project.id}`).expect(403);
    // Filenames are sanitized
    const { body: odd } = await uploadTo(coordinator, project.id, null, '../../etc/pa*ss<wd>.pdf', 'application/pdf').expect(201);
    expect(odd.filename).toBe('pa_ss_wd_.pdf');

    const logged = await db.select().from(activities).where(eq(activities.projectId, project.id));
    expect(logged.some((a) => a.action === 'script_submitted')).toBe(true);
  });

  it('reassigns a task keeping its history, and skips only unstarted optional stages', async () => {
    const clientId = await newClient('Swap Co');
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'Swap', clientId, workflow: ['script', 'shoot', 'video_edit'], projectType: 'video' })
      .expect(201);
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer.userId }).expect(201);
    const t = await stepTask(project.id, 'script');
    await start(writer, t.id).expect(200);
    await as(coordinator).post(`/api/production/tasks/${t.id}/reassign`).send({ assignedTo: editor.userId }).expect(400);
    await as(coordinator).post(`/api/production/tasks/${t.id}/reassign`).send({ assignedTo: writer2.userId, remarks: 'Sam is on leave' }).expect(200);
    const after = await detail(coordinator, t.id);
    expect(after.task).toMatchObject({ assignedTo: writer2.userId, status: 'TO_DO' });
    expect(after.statusHistory.map((p: { status: string }) => p.status)).toEqual(['BACKLOG', 'TO_DO', 'IN_PROGRESS', 'TO_DO']);
    await as(writer).get(`/api/production/tasks/${t.id}`).expect(403);
    await start(writer2, t.id).expect(200);
    // The script has been worked on, so it can't be skipped; the shoot can't (required for video)
    await as(coordinator).post(`/api/production/projects/${project.id}/steps/script/skip`).send({}).expect(409);
    await as(coordinator).post(`/api/production/projects/${project.id}/steps/shoot/skip`).send({}).expect(400);
    const { body: pipeline } = await as(coordinator).get(`/api/production/projects/${project.id}/pipeline`).expect(200);
    expect(pipeline.stages.map((s: { key: string; canSkip: boolean }) => [s.key, s.canSkip])).toEqual([
      ['script', false],
      ['shoot', false],
      ['video_edit', false],
    ]);
    expect(pipeline.stages[1].tasks[0].next.text).toMatch(/Assign a Videographer/);
  });

  it('sets a shoot crew from the task board: videographer always, artist only for videos that need one', async () => {
    const clientId = await newClient('Crew Co');
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'Crew', clientId, workflow: ['script', 'shoot', 'video_edit'], projectType: 'video', itemCount: 2 })
      .expect(201);
    const all = async () => db.select().from(tasks).where(eq(tasks.projectId, project.id));
    const of = async (step: string, itemNo: number, role?: string) =>
      (await all()).find((t) => t.workflowStep === step && (t.itemNo ?? 1) === itemNo && (!role || t.productionRole === role));
    const crew = (taskId: string, body: object) => as(coordinator).put(`/api/production/tasks/${taskId}/crew`).send(body);
    const board = async (taskId: string) => (await as(coordinator).get(`/api/tasks/${taskId}`).expect(200)).body.production;

    // Editor and videographer are on both videos before the scripts are approved
    const shoot1 = (await of('shoot', 1))!;
    const shoot2 = (await of('shoot', 2))!;
    expect(await board(shoot1.id)).toMatchObject({ step: 'shoot', main: { role: 'VIDEOGRAPHER', assignedTo: null }, extras: [{ role: 'ARTIST', taskId: null }] });
    await crew(shoot1.id, { main: videographer.userId, extras: { ARTIST: artist.userId } }).expect(200);
    await crew(shoot2.id, { main: videographer.userId, extras: { ARTIST: null } }).expect(200); // no artist on this one
    await crew(shoot2.id, { extras: { ARTIST: writer.userId } }).expect(400); // wrong role for the slot
    for (const n of [1, 2]) await crew((await of('video_edit', n))!.id, { main: editor.userId }).expect(200);

    expect((await of('shoot', 1, 'VIDEOGRAPHER'))?.assignedTo).toBe(videographer.userId);
    const artistTask = (await of('shoot', 1, 'ARTIST'))!;
    expect(artistTask.assignedTo).toBe(artist.userId);
    expect(await of('shoot', 2, 'ARTIST')).toBeUndefined();
    // Opened from the artist's own task, the board shows the whole crew
    expect(await board(artistTask.id)).toMatchObject({ main: { assignedTo: videographer.userId, assigneeName: 'Vic Camera' }, extras: [{ assignedTo: artist.userId }] });

    // Video 1's script approved: everyone on its later stages is told, video 2's crew is not
    await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step: 'script', assignedTo: writer.userId, itemNos: [1] }).expect(201);
    const script1 = (await of('script', 1))!;
    await start(writer, script1.id).expect(200);
    await submit(writer, script1.id, { content: 'Green screen script' }).expect(201);
    await approve(script1.id).expect(200);
    await new Promise((r) => setTimeout(r, 300)); // notifications go out after the response
    const ready = await db.select().from(notifications).where(eq(notifications.type, 'script-ready'));
    expect(ready.map((n) => n.userId).sort()).toEqual([videographer.userId, artist.userId, editor.userId].sort());
    expect(ready.every((n) => !n.link?.includes(shoot2.id))).toBe(true);
    for (const [who, id] of [[videographer, shoot1.id], [artist, artistTask.id], [editor, (await of('video_edit', 1))!.id]] as const) {
      expect((await detail(who, id)).approvedScripts.map((s: { content: string }) => s.content)).toEqual(['Green screen script']);
    }

    // Artist turns out not to be needed: an unstarted artist task is removed; a started one stays
    await start(artist, artistTask.id).expect(200);
    await crew(artistTask.id, { extras: { ARTIST: null } }).expect(409);
    await as(coordinator).post(`/api/production/tasks/${artistTask.id}/reassign`).send({ assignedTo: videographer.userId }).expect(400);
    await crew(shoot2.id, { extras: { ARTIST: artist.userId } }).expect(200);
    await crew(shoot2.id, { extras: { ARTIST: null } }).expect(200);
    expect(await of('shoot', 2, 'ARTIST')).toBeUndefined();
  });

  it('treats moving a production task to Completed on the board as its approval', async () => {
    const clientId = await newClient('Board Co');
    const { body: project } = await as(coordinator)
      .post('/api/projects')
      .send({ projectName: 'Board', clientId, workflow: ['script', 'shoot', 'video_edit'], projectType: 'video' })
      .expect(201);
    for (const [step, who] of [['script', writer], ['shoot', videographer], ['shoot', artist], ['video_edit', editor]] as const) {
      await as(coordinator).post(`/api/production/projects/${project.id}/assign`).send({ step, assignedTo: who.userId }).expect(201);
    }
    const script = await stepTask(project.id, 'script');
    const shoot = await stepTask(project.id, 'shoot', 'VIDEOGRAPHER');
    const drag = (who: Actor, id: string, status = 'COMPLETED') => as(who).patch(`/api/tasks/${id}/reorder`).send({ status });

    // The shoot can't be signed off before the script, and only coordination approves
    await drag(coordinator, shoot.id).expect(409);
    await start(writer, script.id).expect(200);
    await submit(writer, script.id, { content: 'Board script' }).expect(201);
    await drag(writer, script.id).expect(403);
    await drag(superAdmin, script.id).expect(200);

    // Same as approving it: the hand-in is the approved script for the shoot and edit, and their crew is told
    const done = await detail(coordinator, script.id);
    expect(done.task.status).toBe('COMPLETED');
    expect(done.submissions[0].reviewStatus).toBe('APPROVED');
    expect((await detail(videographer, shoot.id)).approvedScripts.map((s: { content: string }) => s.content)).toEqual(['Board script']);
    expect((await detail(videographer, shoot.id)).task.status).toBe('TO_DO');
    await new Promise((r) => setTimeout(r, 300));
    const ready = await db.select().from(notifications).where(eq(notifications.type, 'script-ready'));
    expect(ready.map((n) => n.userId).sort()).toEqual([videographer.userId, artist.userId, editor.userId].sort());
    const timeline = await db.select().from(activities).where(eq(activities.entityId, script.id));
    expect(timeline.map((a) => a.action)).toEqual(expect.arrayContaining(['script_approved', 'task_completed']));

    // The dialog's Status field takes the same path; a shoot nobody handed in is still signed off by coordination
    await as(coordinator).patch(`/api/tasks/${shoot.id}`).send({ status: 'COMPLETED', priority: 'HIGH' }).expect(200);
    const shootDone = await detail(coordinator, shoot.id);
    expect(shootDone.task).toMatchObject({ status: 'COMPLETED', priority: 'HIGH' });
    // Non-production tasks keep moving freely
    const { body: plain } = await as(coordinator).post('/api/tasks').send({ title: 'Book studio', projectId: project.id }).expect(201);
    await drag(coordinator, plain.id).expect(200);
  });
});
