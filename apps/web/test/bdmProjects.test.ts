import { beforeEach, describe, expect, it } from 'vitest';
import { actingAsRole, as, db, resetDb, type Actor } from './harness';
import { clients, leads } from '../src/server/db/schema';

type Listed = { id: string; projectName: string };
const allListed = (body: Record<string, Listed[]>) => Object.values(body).flat().map((p) => p.projectName).sort();

describe('BDMs see only their own projects', () => {
  let coordinator: Actor;
  let bdm: Actor;
  let otherBdm: Actor;
  let mine: string;
  let theirs: string;
  let viaLead: string;

  const client = async (name: string) =>
    (await db
      .insert(clients)
      .values({ companyName: name, contactName: name, contactEmail: `${name.toLowerCase()}@example.test`, portalLogin: name.toLowerCase() })
      .returning({ id: clients.id }))[0].id;

  beforeEach(async () => {
    await resetDb();
    coordinator = await actingAsRole('VTI_COORDINATION');
    bdm = await actingAsRole('SALES');
    otherBdm = await actingAsRole('SALES');
    const [a, b, c] = [await client('Asha'), await client('Bala'), await client('Chitra')];
    // Chitra is one of the BDM's leads; the coordinator opened her project
    await db.insert(leads).values({ companyName: 'Chitra', phone: '9876543210', phoneNormalized: '9876543210', assignedTo: bdm.userId, clientId: c });

    mine = (await as(bdm).post('/api/projects').send({ projectName: 'Mine', clientId: a, workflow: ['shoot'] }).expect(201)).body.id;
    theirs = (await as(otherBdm).post('/api/projects').send({ projectName: 'Theirs', clientId: b, workflow: ['shoot'] }).expect(201)).body.id;
    viaLead = (await as(coordinator).post('/api/projects').send({ projectName: 'Via lead', clientId: c }).expect(201)).body.id;
  });

  it('lists only projects they created or whose client is their lead', async () => {
    expect(allListed((await as(bdm).get('/api/projects').expect(200)).body)).toEqual(['Mine', 'Via lead']);
    expect(allListed((await as(otherBdm).get('/api/projects').expect(200)).body)).toEqual(['Theirs']);
    expect(allListed((await as(coordinator).get('/api/projects').expect(200)).body)).toEqual(['Mine', 'Theirs', 'Via lead']);
  });

  it("can't open or change another BDM's project", async () => {
    await as(bdm).get(`/api/projects/${mine}`).expect(200);
    await as(bdm).get(`/api/projects/${viaLead}`).expect(200);
    await as(bdm).get(`/api/projects/${theirs}`).expect(403);
    await as(bdm).get(`/api/projects/${theirs}/timeline`).expect(403);
    await as(bdm).patch(`/api/projects/${theirs}`).send({ projectName: 'Hijacked' }).expect(403);
    await as(bdm).patch(`/api/projects/${theirs}/stage`).send({ stage: 'ON_HOLD' }).expect(403);
  });

  it("doesn't show another BDM's project tasks", async () => {
    const { body } = await as(bdm).get('/api/tasks').expect(200);
    const items = (Array.isArray(body) ? body : body.items ?? body.tasks ?? []) as { projectId: string }[];
    expect(items.some((t) => t.projectId === theirs)).toBe(false);
    const theirTask = (await as(coordinator).get(`/api/projects/${theirs}`).expect(200)).body.tasks[0];
    await as(bdm).get(`/api/tasks/${theirTask.id}`).expect(403);
    // Tasks are each person's own: not even the BDM who owns the project sees one that isn't assigned to them
    expect((await as(otherBdm).get(`/api/projects/${theirs}`).expect(200)).body.tasks).toEqual([]);
    await as(otherBdm).get(`/api/tasks/${theirTask.id}`).expect(403);
  });
});
