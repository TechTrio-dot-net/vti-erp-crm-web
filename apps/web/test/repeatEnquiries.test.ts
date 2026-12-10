import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { leadImports, leadSources, leads } from '../src/server/db/schema';
import { syncSource } from '../src/server/services/leadSources';
import { actingAsRole, as, db, resetDb } from './harness';

const SHEET = 'https://docs.google.com/spreadsheets/d/1fiV5duOEZ_bVEZhijWrBTk8kxTneFKmC3lrqmTlUXlg/edit';
const DAY = 86_400_000;

/** A sheet enquiry from a number that already has an open lead anywhere in the CRM is a new lead for the sheet's team */
describe('Repeat enquiries from a Google Sheet', () => {
  let rows: string[];
  beforeEach(async () => {
    await resetDb();
    rows = ['Old row,9800000001'];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      if (String(input).includes('/htmlview')) return new Response('items.push({name: "Tab 0", pageUrl: "x", gid: "0",initialSheet: false})');
      return new Response(['full_name,phone_number', ...rows].join('\n'));
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const leadsOf = async (phone: string) =>
    (await db.execute<{ name: string; owner: string | null; notes: string | null }>(sql`
      SELECT l.company_name AS name, u.username AS owner, l.notes FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
      WHERE l.phone_normalized = ${phone} ORDER BY l.created_at`)).rows;

  async function connect() {
    const admin = await actingAsRole('SUPER_ADMIN');
    const manan = await actingAsRole('SALES', { username: 'manan' });
    const hasti = await actingAsRole('SALES', { username: 'hasti' });
    await as(manan).post(`/api/crm/bdms/${manan.userId}/start`).send({}).expect(200);
    const created = await as(admin).post('/api/integrations/sources').send({ name: 'Tour and Travels', sheetUrl: SHEET, sheetTabGids: ['0'] }).expect(201);
    await as(admin).put(`/api/integrations/sources/${created.body.id}/team`).send({ userIds: [manan.userId] }).expect(200);
    const source = async () => (await db.select().from(leadSources).where(sql`${leadSources.id} = ${created.body.id}`))[0];
    await syncSource(await source()); // remembers the existing rows
    return { admin, manan, hasti, source, sourceId: created.body.id as string };
  }

  it("goes to the sheet's team even when another BDM has the number open", async () => {
    const { hasti, source } = await connect();
    await db.insert(leads).values({ companyName: 'Hasti customer', phone: '9800000077', phoneNormalized: '9800000077', assignedTo: hasti.userId, stage: 'PROPOSAL', createdAt: new Date(Date.now() - 30 * DAY) });

    rows.push('Asked again,9800000077');
    const summary = await syncSource(await source());
    expect(summary.imported).toBe(1);

    const found = await leadsOf('9800000077');
    expect(found.map(({ name, owner }) => ({ name, owner }))).toEqual([
      { name: 'Hasti customer', owner: 'hasti' },
      { name: 'Asked again', owner: 'manan' },
    ]);
    expect(found[0].notes).toContain('given out as a new lead');
    expect(found[1].notes).toContain('Repeat enquiry');
  });

  it('treats the same form sent twice within a day as one enquiry', async () => {
    const { source } = await connect();
    rows.push('Twice,9800000088');
    await syncSource(await source());
    rows.push('Twice again,9800000088');
    const summary = await syncSource(await source());
    expect(summary.duplicate).toBe(1);
    expect((await leadsOf('9800000088')).map((l) => l.name)).toEqual(['Twice']);
  });

  it('hands recorded repeat enquiries out as new leads', async () => {
    const { admin, hasti, sourceId } = await connect();
    const [lead] = await db
      .insert(leads)
      .values({ companyName: 'Hasti customer', phone: '9800000066', phoneNormalized: '9800000066', assignedTo: hasti.userId, stage: 'AWARENESS' })
      .returning();
    // Recorded as a repeat before repeats became new leads
    await db.insert(leadImports).values({ sourceId, externalId: 'row:old-repeat', status: 'duplicate', leadId: lead.id, raw: { full_name: 'Asked before', phone_number: '9800000066' } });

    const { body } = await as(admin).post(`/api/integrations/sources/${sourceId}/repeats-to-leads`).expect(200);
    expect(body.imported).toBe(1);
    expect((await leadsOf('9800000066')).map(({ name, owner }) => ({ name, owner }))).toEqual([
      { name: 'Hasti customer', owner: 'hasti' },
      { name: 'Asked before', owner: 'manan' },
    ]);
    const [row] = await db.select().from(leadImports).where(sql`${leadImports.externalId} = 'row:old-repeat'`);
    expect(row.status).toBe('imported');
  });
});
