import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { actingAsRole, as, db, resetDb, seedTestCatalog, voiceOverItem, type Actor } from './harness';
import { clients, leads } from '../src/server/db/schema';

type Row = { id: string; source: string; quotationId: string | null; quotationNumber: string | null; companyName: string; dealValue: number };

describe('Coordination dashboard: clients awaiting a project', () => {
  let admin: Actor;

  const awaiting = async (): Promise<Row[]> => (await as(admin).get('/api/coordination/dashboard').expect(200)).body.awaitingProject;

  /** An accepted quotation, written with or without a CRM lead */
  const acceptedQuotation = async (body: Record<string, unknown>) => {
    const { body: created } = await as(admin).post('/api/v1/quotations').send({ items: [await voiceOverItem()], ...body }).expect(201);
    await as(admin).patch(`/api/v1/quotations/${created.data.id}/status`).send({ status: 'sent' }).expect(200);
    await as(admin).patch(`/api/v1/quotations/${created.data.id}/status`).send({ status: 'accepted' }).expect(200);
    return created.data as { id: string; quotation_number: string };
  };

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    admin = await actingAsRole('SUPER_ADMIN');
  });

  it('lists an accepted quotation written without a lead, and turns it into a client for the project', async () => {
    const q = await acceptedQuotation({ client_name: 'Test Social Media Client', client_phone: '98765 43210' });
    const [row] = (await awaiting()).filter((r) => r.source === 'quotation');
    expect(row).toMatchObject({ quotationId: q.id, quotationNumber: q.quotation_number, companyName: 'Test Social Media Client', dealValue: 6900 });

    // Creating the project first finds or creates the client; asking twice gives the same one
    const { body: client } = await as(admin).post(`/api/coordination/quotations/${q.id}/client`).expect(200);
    expect((await as(admin).post(`/api/coordination/quotations/${q.id}/client`).expect(200)).body.id).toBe(client.id);
    expect(await db.select().from(clients).where(eq(clients.id, client.id))).toHaveLength(1);

    // The project form is offered what the quotation sold
    const { body: suggestions } = await as(admin).get(`/api/projects/suggestions?clientId=${client.id}`).expect(200);
    expect(suggestions[0]).toMatchObject({ quotationId: q.id, serviceName: 'Voice Over' });

    await as(admin).post('/api/projects').send({ projectName: 'Ads', clientId: client.id }).expect(201);
    expect((await awaiting()).some((r) => r.quotationId === q.id)).toBe(false);
  });

  it('uses an existing client with the same phone, and lists every won client, not only 20', async () => {
    const [existing] = await db
      .insert(clients)
      .values({ companyName: 'Acme Media', contactName: 'Asha', phone: '+91 98765 11111', portalLogin: 'acme' })
      .returning();
    const q = await acceptedQuotation({ client_name: 'Asha', client_phone: '9876511111' });
    expect((await as(admin).post(`/api/coordination/quotations/${q.id}/client`).expect(200)).body.id).toBe(existing.id);

    for (let i = 0; i < 25; i++) {
      const [c] = await db.insert(clients).values({ companyName: `Won ${i}`, contactName: `Won ${i}`, portalLogin: `won-${i}` }).returning();
      await db.insert(leads).values({ companyName: `Won ${i}`, phone: `90000000${String(i).padStart(2, '0')}`, phoneNormalized: `90000000${String(i).padStart(2, '0')}`, stage: 'WON', clientId: c.id, closedAt: new Date() });
    }
    const rows = await awaiting();
    expect(rows.filter((r) => r.source === 'crm')).toHaveLength(25);
    expect(rows.some((r) => r.quotationId === q.id)).toBe(true);
  });

  it('refuses a quotation that is not accepted', async () => {
    const { body } = await as(admin).post('/api/v1/quotations').send({ items: [await voiceOverItem()], client_name: 'Draft Co' }).expect(201);
    await as(admin).post(`/api/coordination/quotations/${body.data.id}/client`).expect(404);
  });
});
