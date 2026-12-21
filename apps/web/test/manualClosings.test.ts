import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { manualClosings, roles, salesReportAudit } from '../src/server/db/schema';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';

/**
 * Closings won on WhatsApp, in an offline meeting or elsewhere: Super Admin, Admin and Coordination add, edit and
 * remove them for a BDM; they count in the Business Report on their date; BDMs cannot touch them.
 */
describe('Business Reports: manual closings', () => {
  const DAY = '2026-06-10';
  const query = `tab=daily&date=${DAY}`;
  let admin: Actor;
  let coordination: Actor;
  let bdm: Actor;

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    admin = await actingAsRole('SUPER_ADMIN', { name: 'Boss' });
    await db
      .insert(roles)
      .values({ name: 'Coordination', slug: 'COORDINATION', permissions: ['business_report.view_all', 'business_report.manage_targets'] })
      .onConflictDoUpdate({ target: roles.slug, set: { permissions: sql`array_cat(${roles.permissions}, ARRAY['business_report.view_all', 'business_report.manage_targets'])` } });
    coordination = await actingAsRole('COORDINATION', { name: 'Coord' });
    bdm = await actingAsRole('SALES', { name: 'Ankit' });
  });

  const closingOf = async (actor: Actor, q = query) => {
    const data = (await as(actor).get(`/api/v1/sales-performance?${q}`).expect(200)).body.data;
    return data.rows.find((r: { user_id: string }) => r.user_id === bdm.userId)?.closing ?? 0;
  };
  const add = (actor: Actor, body: Record<string, unknown> = {}) =>
    as(actor).post('/api/v1/sales-performance/manual-closings').send({ owner_id: bdm.userId, amount: 4500, closed_on: DAY, channel: 'whatsapp', client_name: 'Asha', ...body });

  it('counts a closing added by coordination on its date, and lets it be edited and removed with a reason', async () => {
    const created = (await add(coordination).expect(201)).body.data;
    expect(await closingOf(admin)).toBe(4500);
    expect(await closingOf(admin, 'tab=daily&date=2026-06-11')).toBe(0);

    const list = (await as(admin).get(`/api/v1/sales-performance/closings?${query}&bdm=${bdm.userId}`).expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ source: 'manual', channel: 'whatsapp', client_name: 'Asha', amount: 4500 });

    await as(admin).patch(`/api/v1/sales-performance/manual-closings/${created.id}`).send({ amount: 6000 }).expect(422);
    await as(admin).patch(`/api/v1/sales-performance/manual-closings/${created.id}`).send({ amount: 6000, channel: 'meeting', reason: 'Client paid more' }).expect(200);
    expect(await closingOf(admin)).toBe(6000);

    await as(coordination).delete(`/api/v1/sales-performance/manual-closings/${created.id}`).send({ reason: 'Duplicate' }).expect(204);
    expect(await closingOf(admin)).toBe(0);
    const [row] = await db.select().from(manualClosings).where(eq(manualClosings.id, created.id));
    expect(row.status).toBe('cancelled');
    const audit = await db.select().from(salesReportAudit).where(eq(salesReportAudit.entityId, created.id));
    expect(audit.map((a) => a.action).sort()).toEqual(['added', 'edited', 'removed']);
  });

  it('refuses BDMs, future dates and missing details', async () => {
    await add(bdm).expect(403);
    await add(admin, { closed_on: '2999-01-01' }).expect(422);
    await add(admin, { amount: 0, client_name: '' }).expect(422);
    expect(await db.select().from(manualClosings)).toHaveLength(0);
    expect((await db.select().from(roles).where(eq(roles.slug, 'COORDINATION'))).length).toBe(1);
  });
});
