import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  businessReportRuns,
  businessReportSnapshots,
  leadQualityHistory,
  leads,
  quotationPayments,
  quotations,
  roles,
} from '../src/server/db/schema';
import { startOfDay } from '../src/server/erp/time';
import { parseFilters, presetRange } from '../src/server/services/businessReport/filters';
import { dueDays, runScheduledSnapshots } from '../src/server/services/businessReport/snapshots';
import { actingAsRole, as, db, resetDb, seedTestCatalog, voiceOverItem, type Actor } from './harness';

/**
 * Daily Business Report: what counts as business, when quotation events count, lead quality and its
 * history, who sees what, and the end-of-day snapshots.
 */
describe('Daily Business Report', () => {
  const DAY = '2026-06-10';
  const PREV = '2026-06-09';
  /** An instant on a business-timezone day, `hour` hours after midnight IST */
  const at = (day: string, hour = 11) => new Date(startOfDay(day).getTime() + hour * 3600_000);
  const range = (from: string, to = from) => `preset=custom&from=${from}&to=${to}`;

  let admin: Actor;
  let bdm: Actor;
  let otherBdm: Actor;

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    admin = await actingAsRole('SUPER_ADMIN', { name: 'Boss' });
    bdm = await actingAsRole('SALES', { name: 'Manan' });
    otherBdm = await actingAsRole('SALES', { name: 'Hasti' });
  });

  const addLead = async (values: Partial<typeof leads.$inferInsert> = {}) => {
    const [lead] = await db
      .insert(leads)
      .values({ companyName: 'Asha Traders', phone: '9876543210', phoneNormalized: '9876543210', source: 'Meta Ads', assignedTo: bdm.userId, ...values })
      .returning();
    if (values.createdAt) await db.execute(sql`UPDATE leads SET created_at = ${values.createdAt} WHERE id = ${lead.id}`);
    return lead;
  };

  /** A quotation stored directly, with its status times */
  const addQuote = async (values: Partial<typeof quotations.$inferInsert> & { createdAt?: Date }) => {
    const { createdAt, ...rest } = values;
    const [q] = await db
      .insert(quotations)
      .values({ clientName: 'Asha', clientPhone: '9876543210', subtotal: '10000', taxAmount: '1800', grandTotal: '11800', createdBy: bdm.userId, ...rest })
      .returning();
    if (createdAt) await db.execute(sql`UPDATE quotations SET created_at = ${createdAt} WHERE id = ${q.id}`);
    return q;
  };

  const report = async (actor: Actor, query: string) => (await as(actor).get(`/api/v1/business-report?${query}`).expect(200)).body.data;

  describe('business generated', () => {
    it('counts only quotations accepted in the period that are still accepted', async () => {
      // Business: accepted today
      await addQuote({ status: 'accepted', acceptedAt: at(DAY), sentAt: at(DAY, 9), dealOwnerId: bdm.userId, createdAt: at(DAY, 8) });
      // Not business: only created or sent today
      await addQuote({ status: 'draft', createdAt: at(DAY) });
      await addQuote({ status: 'sent', sentAt: at(DAY), createdAt: at(DAY) });
      // Not business: rejected today
      await addQuote({ status: 'rejected', rejectedAt: at(DAY), createdAt: at(DAY) });
      // Not business: accepted today, cancelled later
      await addQuote({ status: 'cancelled', acceptedAt: at(DAY, 12), cancelledAt: at(DAY, 13), dealOwnerId: bdm.userId, createdAt: at(DAY) });
      // Not business today: accepted yesterday
      await addQuote({ status: 'accepted', acceptedAt: at(PREV), dealOwnerId: bdm.userId, createdAt: at(PREV) });
      // Not business: deleted
      await addQuote({ status: 'accepted', acceptedAt: at(DAY), dealOwnerId: bdm.userId, deletedAt: at(DAY, 14) });

      const s = await report(admin, range(DAY));
      expect(s.business).toMatchObject({ deals: 1, unique_clients: 1, value_excl_gst: 10000, gst: 1800, value_incl_gst: 11800 });
      expect(s.quotations.accepted.count).toBe(2); // both acceptance events happened today
      expect(s.quotations.accepted_then_cancelled).toBe(1);
    });

    it('counts two purchases by one client as two deals and one unique client', async () => {
      const lead = await addLead();
      await addQuote({ status: 'accepted', leadId: lead.id, acceptedAt: at(DAY, 10), dealOwnerId: bdm.userId });
      await addQuote({ status: 'accepted', leadId: lead.id, acceptedAt: at(DAY, 15), dealOwnerId: bdm.userId, subtotal: '5000', taxAmount: '900', grandTotal: '5900' });
      // Same client by phone, written without the lead
      await addQuote({ status: 'accepted', clientPhone: '+91 98765 43210', acceptedAt: at(DAY, 16), dealOwnerId: bdm.userId, subtotal: '1000', taxAmount: '0', grandTotal: '1000' });

      const s = await report(admin, range(DAY));
      expect(s.business.deals).toBe(3);
      expect(s.business.unique_clients).toBe(1);
      expect(s.business.value_excl_gst).toBe(16000);
    });

    it('keeps payments received apart from business and reports what is outstanding', async () => {
      const deal = await addQuote({ status: 'accepted', acceptedAt: at(DAY), dealOwnerId: bdm.userId, amountPaid: '5000' });
      const old = await addQuote({ status: 'accepted', acceptedAt: at('2026-05-01'), dealOwnerId: bdm.userId });
      await db.insert(quotationPayments).values([
        { quotationId: deal.id, amount: '5000', receivedBy: 'cash', method: 'cash', paidOn: DAY },
        { quotationId: old.id, amount: '3000', receivedBy: 'cash', method: 'cash', paidOn: DAY },
      ]);
      const s = await report(admin, range(DAY));
      expect(s.business).toMatchObject({ deals: 1, value_incl_gst: 11800, received_on_deals: 5000, outstanding_on_deals: 6800, payments_received_in_period: 8000 });
    });

    it('credits the BDM who owned the lead at acceptance, even after the lead is reassigned', async () => {
      const lead = await addLead({ assignedTo: bdm.userId });
      const { body } = await as(admin)
        .post('/api/v1/quotations')
        .send({ client_name: 'Asha', lead_id: lead.id, items: [await voiceOverItem()] })
        .expect(201);
      const id = body.data.id;
      await as(admin).patch(`/api/v1/quotations/${id}/status`).send({ status: 'sent' }).expect(200);
      await db.update(leads).set({ leadQuality: 'hot' }).where(eq(leads.id, lead.id));
      await as(admin).patch(`/api/v1/quotations/${id}/status`).send({ status: 'accepted' }).expect(200);

      const [row] = await db.select().from(quotations).where(eq(quotations.id, id));
      expect(row.dealOwnerId).toBe(bdm.userId);
      expect(row.leadQualityAtClose).toBe('hot');
      expect(row.sentAt).not.toBeNull();
      expect(row.acceptedAt).not.toBeNull();

      // Reassigned and reclassified afterwards: the credit and the snapshot stay
      await db.update(leads).set({ assignedTo: otherBdm.userId, leadQuality: 'cold' }).where(eq(leads.id, lead.id));
      const s = await report(admin, 'preset=today');
      const manan = s.employees.find((e: { id: string }) => e.id === bdm.userId);
      const hasti = s.employees.find((e: { id: string }) => e.id === otherBdm.userId);
      expect(manan.deals).toBe(1);
      expect(hasti.deals).toBe(0);

      const deals = (await as(admin).get('/api/v1/business-report/lists/deals?preset=today').expect(200)).body.data;
      expect(deals[0]).toMatchObject({ owner_id: bdm.userId, lead_quality_at_close: 'hot', lead_source: 'Meta Ads' });
    });

    it('lists every sales employee, even with nothing to show', async () => {
      const s = await report(admin, range(DAY));
      const names = s.employees.map((e: { name: string }) => e.name).sort();
      expect(names).toEqual(['Hasti', 'Manan']);
      expect(s.employees[0]).toMatchObject({ deals: 0, value_excl_gst: 0, not_recorded: ['Discount', 'Meetings'] });
    });
  });

  describe('quotation dates', () => {
    it('counts a quotation created yesterday and accepted today in today’s acceptances, not today’s creations', async () => {
      await addQuote({ status: 'accepted', createdAt: at(PREV), sentAt: at(PREV, 12), acceptedAt: at(DAY), dealOwnerId: bdm.userId });

      const today = await report(admin, range(DAY));
      expect(today.quotations.created.count).toBe(0);
      expect(today.quotations.accepted.count).toBe(1);
      expect(today.business.deals).toBe(1);

      const yesterday = await report(admin, range(PREV));
      expect(yesterday.quotations.created.count).toBe(1);
      expect(yesterday.quotations.sent.count).toBe(1);
      expect(yesterday.quotations.accepted.count).toBe(0);
      // Current status of what was created yesterday
      expect(yesterday.quotations.created_by_status.find((r: { status: string }) => r.status === 'accepted').count).toBe(1);
    });

    it('buckets by the business timezone, not UTC', async () => {
      // 00:30 IST on DAY is still PREV in UTC
      await addQuote({ status: 'draft', createdAt: at(DAY, 0.5) });
      expect((await report(admin, range(DAY))).quotations.created.count).toBe(1);
      expect((await report(admin, range(PREV))).quotations.created.count).toBe(0);
    });

    it('editing a quotation never counts it again', async () => {
      const { body } = await as(admin).post('/api/v1/quotations').send({ client_name: 'Asha', items: [await voiceOverItem()] }).expect(201);
      await as(admin).put(`/api/v1/quotations/${body.data.id}`).send({ client_name: 'Asha M', items: [await voiceOverItem({ quantity: 2 })] }).expect(200);
      expect((await report(admin, 'preset=today')).quotations.created.count).toBe(1);
    });

    it('resolves presets in the business timezone', () => {
      expect(presetRange('yesterday', '2026-11-30')).toEqual({ from: '2026-11-29', to: '2026-11-29' });
      expect(presetRange('this_week', '2026-11-30')).toEqual({ from: '2026-11-30', to: '2026-11-30' }); // a Monday
      expect(presetRange('last_week', '2026-11-30')).toEqual({ from: '2026-11-23', to: '2026-11-29' });
      expect(presetRange('last_month', '2026-03-15')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
      expect(parseFilters({}, '2026-11-30')).toMatchObject({ preset: 'today', from: '2026-11-30', to: '2026-11-30' });
      expect(() => parseFilters({ preset: 'custom', from: '2026-02-01', to: '2026-01-01' })).toThrow();
    });
  });

  describe('lead quality', () => {
    it('starts unclassified and records every change with who, when, old → new and remarks', async () => {
      const lead = await addLead();
      expect(lead.leadQuality).toBeNull();

      await as(bdm).put(`/api/v1/leads/${lead.id}/quality`).send({ quality: 'medium', remarks: 'Asked for a sample' }).expect(200);
      await as(admin).put(`/api/v1/leads/${lead.id}/quality`).send({ quality: 'hot' }).expect(200);

      const history = await db.select().from(leadQualityHistory).where(eq(leadQualityHistory.leadId, lead.id)).orderBy(leadQualityHistory.createdAt);
      expect(history.map((h) => [h.oldQuality, h.newQuality, h.changedBy, h.remarks])).toEqual([
        [null, 'medium', bdm.userId, 'Asked for a sample'],
        ['medium', 'hot', admin.userId, null],
      ]);
      const { body } = await as(bdm).get(`/api/v1/leads/${lead.id}/quality`).expect(200);
      expect(body.data).toMatchObject({ quality: 'hot', can_update: true });
      expect(body.data.history).toHaveLength(2);

      const s = await report(admin, 'preset=today');
      expect(s.quality).toMatchObject({ upgrades: 1, downgrades: 0, newly_classified: 1 });
      expect(s.quality.distribution.find((d: { quality: string }) => d.quality === 'hot').open_leads).toBe(1);
    });

    it('lets a BDM change only their own leads, and rejects invalid values', async () => {
      const theirs = await addLead({ assignedTo: otherBdm.userId });
      await as(bdm).put(`/api/v1/leads/${theirs.id}/quality`).send({ quality: 'hot' }).expect(403);
      await as(otherBdm).put(`/api/v1/leads/${theirs.id}/quality`).send({ quality: 'warm' }).expect(422);
      const coordinator = await actingAsRole('VTI_COORDINATION');
      await as(coordinator).put(`/api/v1/leads/${theirs.id}/quality`).send({ quality: 'hot' }).expect(403);
      await as(coordinator).get(`/api/v1/leads/${theirs.id}/quality`).expect(403);
      await as(bdm).get(`/api/v1/leads/${theirs.id}/quality`).expect(403);
    });

    it('snapshots the quality when the lead is won', async () => {
      const lead = await addLead({ leadQuality: 'medium' });
      await db.update(leads).set({ stage: 'WON', closedAt: new Date() }).where(eq(leads.id, lead.id));
      await db.update(leads).set({ leadQuality: 'cold' }).where(eq(leads.id, lead.id));
      const [row] = await db.select().from(leads).where(eq(leads.id, lead.id));
      expect(row.leadQualityAtConversion).toBe('medium');
    });

    it('highlights Hot leads whose follow-up is overdue, and never counts pipeline as business', async () => {
      await addLead({ leadQuality: 'hot', nextFollowupAt: new Date(Date.now() - 3600_000), estimatedValue: 50000, stage: 'CONTACTED' });
      const s = await report(admin, 'preset=today');
      expect(s.quality.hot_overdue).toBe(1);
      expect(s.quality.distribution[0].pipeline_value).toBe(50000);
      expect(s.business.value_excl_gst).toBe(0);
      const list = (await as(admin).get('/api/v1/business-report/lists/hot_overdue?preset=today').expect(200)).body;
      expect(list.meta.total).toBe(1);
    });
  });

  describe('lost opportunities', () => {
    it('counts a lost lead with a rejected quotation once', async () => {
      const lead = await addLead({ stage: 'LOST', closedAt: at(DAY), lostReason: 'Price too high', estimatedValue: 20000 });
      await addQuote({ status: 'rejected', leadId: lead.id, rejectedAt: at(DAY), grandTotal: '30000' });
      await addQuote({ status: 'rejected', rejectedAt: at(DAY), grandTotal: '7000', clientPhone: '9000000000' });
      const s = await report(admin, range(DAY));
      expect(s.lost).toMatchObject({ leads_lost: 1, rejected_quotations: 2, opportunities: 2, potential_value_lost: 37000 });
      expect(s.business.value_excl_gst).toBe(0);
    });
  });

  describe('access', () => {
    it('shows a BDM only their own figures, whatever they ask for', async () => {
      await addQuote({ status: 'accepted', acceptedAt: at(DAY), dealOwnerId: bdm.userId });
      await addQuote({ status: 'accepted', acceptedAt: at(DAY), dealOwnerId: otherBdm.userId, createdBy: otherBdm.userId, subtotal: '99000' });

      const own = await report(bdm, `${range(DAY)}&employee=${otherBdm.userId}`);
      expect(own.scope).toBe('own');
      expect(own.business.value_excl_gst).toBe(10000);
      expect(own.employees.map((e: { id: string }) => e.id)).toEqual([bdm.userId]);

      const deals = (await as(bdm).get(`/api/v1/business-report/lists/deals?${range(DAY)}&owner=${otherBdm.userId}`).expect(200)).body;
      expect(deals.meta.total).toBe(0);

      const company = await report(admin, range(DAY));
      expect(company.business.value_excl_gst).toBe(109000);
    });

    it('gives an Admin role with business_report.view_all the company view, and nothing to roles without it', async () => {
      await db.insert(roles).values({ slug: 'VTI_ADMIN', name: 'Admin (VTI)', permissions: ['business_report.view_all'] });
      const vtiAdmin = await actingAsRole('VTI_ADMIN');
      expect((await report(vtiAdmin, range(DAY))).scope).toBe('company');

      const coordinator = await actingAsRole('VTI_COORDINATION');
      await as(coordinator).get('/api/v1/business-report').expect(403);
      await as(coordinator).get('/api/v1/business-report/lists/deals').expect(403);
      await as(coordinator).get('/api/v1/business-report/export').expect(403);
      const employee = await actingAsRole('TEAM_MEMBER');
      await as(employee).get('/api/v1/business-report').expect(403);
    });

    it('lets only a Super Admin change the snapshot schedule; BDMs see no snapshots', async () => {
      await db.insert(roles).values({ slug: 'VTI_ADMIN', name: 'Admin (VTI)', permissions: ['business_report.view_all'] });
      const vtiAdmin = await actingAsRole('VTI_ADMIN');
      const management = await actingAsRole('MANAGEMENT');
      await as(vtiAdmin).put('/api/v1/business-report/schedule').send({ time: '22:00' }).expect(403);
      await as(management).put('/api/v1/business-report/schedule').send({ time: '22:00' }).expect(403);
      await as(admin).put('/api/v1/business-report/schedule').send({ time: '25:00' }).expect(422);
      const { body } = await as(admin).put('/api/v1/business-report/schedule').send({ time: '22:30', email_enabled: false }).expect(200);
      expect(body.data).toMatchObject({ time: '22:30', enabled: true, email_enabled: false });
      await as(bdm).get('/api/v1/business-report/snapshots').expect(403);
      await as(bdm).post('/api/v1/business-report/snapshots').send({ date: DAY }).expect(403);
    });
  });

  describe('snapshots', () => {
    it('finalizes each due day once, however often the scheduler runs', async () => {
      const now = new Date(startOfDay(DAY).getTime() + (23 * 60 + 59.5) * 60_000); // 23:59:30 IST
      expect(dueDays(now, '23:59')).toEqual([PREV, DAY]);
      expect(dueDays(new Date(startOfDay(DAY).getTime() + 3600_000), '23:59')).toEqual([PREV]);

      await addQuote({ status: 'accepted', acceptedAt: at(DAY), dealOwnerId: bdm.userId });
      await runScheduledSnapshots(now);
      await runScheduledSnapshots(now);
      const rows = await db.select().from(businessReportSnapshots).where(eq(businessReportSnapshots.trigger, 'scheduled'));
      expect(rows.map((r) => r.reportDate).sort()).toEqual([PREV, DAY]);
      const today = rows.find((r) => r.reportDate === DAY)!;
      expect(today.version).toBe(1);
      expect((today.data as { summary: { business: { deals: number } } }).summary.business.deals).toBe(1);

      // A second scheduled insert for the same day is refused by the database itself
      await expect(db.insert(businessReportSnapshots).values({ reportDate: DAY, version: 9, trigger: 'scheduled', data: {} })).rejects.toThrow();
    });

    it('regenerates as a new version and logs every run', async () => {
      await as(admin).post('/api/v1/business-report/snapshots').send({ date: DAY }).expect(201);
      const { body } = await as(admin).post('/api/v1/business-report/snapshots').send({ date: DAY }).expect(201);
      expect(body.data.version).toBe(2);
      await as(admin).post('/api/v1/business-report/snapshots').send({ date: '2999-01-01' }).expect(422);

      const list = (await as(admin).get(`/api/v1/business-report/snapshots?date=${DAY}`).expect(200)).body.data;
      expect(list.map((s: { version: number }) => s.version)).toEqual([2, 1]);
      const runs = await db.select().from(businessReportRuns);
      expect(runs.filter((r) => r.status === 'success')).toHaveLength(2);
    });

    it('does nothing when a Super Admin turned the schedule off', async () => {
      await as(admin).put('/api/v1/business-report/schedule').send({ enabled: false }).expect(200);
      expect(await runScheduledSnapshots(new Date(startOfDay(DAY).getTime() + 86_000_000))).toEqual([]);
    });
  });

  describe('exports', () => {
    it('exports a ten-sheet workbook and CSV sections, scoped like the page', async () => {
      await addQuote({ status: 'accepted', acceptedAt: at(DAY), dealOwnerId: bdm.userId, clientName: '=HYPERLINK("x")' });
      const xlsx = await as(admin).get(`/api/v1/business-report/export?${range(DAY)}`).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      }).expect(200);
      expect(xlsx.headers['content-type']).toContain('spreadsheetml');
      const file = xlsx.body as Buffer;
      expect(file.subarray(0, 2).toString()).toBe('PK');
      expect((file.toString('latin1').match(/xl\/worksheets\/sheet\d+\.xml/g) ?? []).filter((v, i, a) => a.indexOf(v) === i)).toHaveLength(10);

      const csv = await as(admin).get(`/api/v1/business-report/export?${range(DAY)}&format=csv&section=deals`).expect(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text).toContain('Value excl. GST');
      expect(csv.text).toContain(`"'=HYPERLINK(""x"")"`); // formula injection neutralised

      const ownCsv = await as(otherBdm).get(`/api/v1/business-report/export?${range(DAY)}&format=csv&section=deals`).expect(200);
      expect(ownCsv.text).not.toContain('HYPERLINK');
    });
  });
});
