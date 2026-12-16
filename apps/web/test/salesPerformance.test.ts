import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { crmClosings, leaveApplications, leaveTypes, leads, quotations, salesReportAudit, salesTargets } from '../src/server/db/schema';
import { startOfDay } from '../src/server/erp/time';
import { resolvePeriod } from '../src/server/services/salesPerformance/periods';
import { targetStatus } from '../src/server/services/salesPerformance/report';
import { csv } from '../src/server/services/businessReport/xlsx';
import { visibleGroups } from '../src/lib/nav';
import { takesPersonalLeave } from '../src/lib/leaveRoles';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';

/**
 * Business Reports (Today / This Week / Monthly / Overall): closings from accepted quotations and from leads won
 * without one, counted once per deal; BDM targets with their audit trail; reasons; approved leave; CSV exports;
 * and who sees what. Also the attendance CSV downloads and the Super Admin / Admin leave rule.
 */
describe('Business Reports: closings, targets and exports', () => {
  const DAY = '2026-06-10'; // a Wednesday
  const MONDAY = '2026-06-08';
  const at = (day: string, hour = 11) => new Date(startOfDay(day).getTime() + hour * 3600_000);

  let admin: Actor;
  let bdm: Actor;
  let otherBdm: Actor;

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    admin = await actingAsRole('SUPER_ADMIN', { name: 'Boss' });
    bdm = await actingAsRole('SALES', { name: 'Ankit Kumar' });
    otherBdm = await actingAsRole('SALES', { name: 'Hasti' });
  });

  const wonLead = async (values: Partial<typeof leads.$inferInsert> = {}) => {
    const [lead] = await db
      .insert(leads)
      .values({ companyName: 'Asha Traders', phone: '9876543210', phoneNormalized: '9876543210', source: 'Meta Ads', assignedTo: bdm.userId, stage: 'WON', closedAt: at(DAY), ...values })
      .returning();
    return lead;
  };
  const acceptedQuote = async (values: Partial<typeof quotations.$inferInsert> = {}) => {
    const [q] = await db
      .insert(quotations)
      .values({ clientName: 'Asha', clientPhone: '9876543210', subtotal: '10000', taxAmount: '1800', grandTotal: '11800', createdBy: bdm.userId, dealOwnerId: bdm.userId, status: 'accepted', acceptedAt: at(DAY), ...values })
      .returning();
    return q;
  };
  const report = async (actor: Actor, query: string) => (await as(actor).get(`/api/v1/sales-performance?${query}`).expect(200)).body.data;
  const rowOf = (data: { rows: Array<{ user_id: string }> }, actor: Actor) => data.rows.find((r) => r.user_id === actor.userId) as Record<string, unknown>;

  it('works out Monday–Sunday weeks, months and when a period has ended', () => {
    expect(resolvePeriod({ tab: 'weekly', date: DAY }, DAY)).toMatchObject({ from: MONDAY, to: '2026-06-14', periodStart: MONDAY, ended: false, fileKey: '2026-06-08-to-2026-06-14' });
    expect(resolvePeriod({ tab: 'monthly', month: '2026-05' }, DAY)).toMatchObject({ from: '2026-05-01', to: '2026-05-31', ended: true, fileKey: '2026-05' });
    expect(resolvePeriod({ tab: 'daily', date: DAY }, DAY)).toMatchObject({ from: DAY, to: DAY, ended: false, fileKey: DAY });
  });

  it('never divides by zero and keeps leave and missing targets apart', () => {
    expect(targetStatus(5000, 0, false, true)).toBe('no_target');
    expect(targetStatus(0, 1000, true, true)).toBe('leave');
    expect(targetStatus(1000, 1000, false, false)).toBe('achieved');
    expect(targetStatus(1500, 1000, false, false)).toBe('exceeded');
    expect(targetStatus(500, 1000, false, false)).toBe('in_progress');
    expect(targetStatus(500, 1000, false, true)).toBe('not_achieved');
  });

  it('counts a lead won without a quotation and a quotation once each, and never twice', async () => {
    // Won on a call, no quotation: a CRM closing
    const crmOnly = await wonLead({ estimatedValue: 5000 });
    // Won with a quotation for the same deal: the quotation counts, the lead's own closing does not
    const quoted = await wonLead({ estimatedValue: 9000, companyName: 'Quoted Co' });
    await acceptedQuote({ leadId: quoted.id });
    // A second, separate order from the same client is a second deal
    await acceptedQuote({ subtotal: '2000', taxAmount: '360', grandTotal: '2360' });
    // Repeated saves of the won lead (follow-ups, notes) never add a closing
    await db.update(leads).set({ notes: 'called again', estimatedValue: 5000 }).where(eq(leads.id, crmOnly.id));
    await db.update(leads).set({ notes: 'called once more' }).where(eq(leads.id, crmOnly.id));
    expect(await db.select().from(crmClosings).where(eq(crmClosings.leadId, crmOnly.id))).toHaveLength(1);

    const data = await report(admin, `tab=daily&date=${DAY}`);
    expect(rowOf(data, bdm)).toMatchObject({ closing: 17000, deals: 3, quotation_deals: 2, crm_deals: 1 });
    expect(rowOf(data, otherBdm)).toMatchObject({ closing: 0, status: 'no_target' });
    expect(data.summary.business).toBe(17000);

    // The closing amount follows the lead's value; un-winning it takes the closing out
    await db.update(leads).set({ estimatedValue: 6000 }).where(eq(leads.id, crmOnly.id));
    expect(rowOf(await report(admin, `tab=daily&date=${DAY}`), bdm).closing).toBe(18000);
    await db.update(leads).set({ stage: 'NEGOTIATION' }).where(eq(leads.id, crmOnly.id));
    expect(rowOf(await report(admin, `tab=daily&date=${DAY}`), bdm).closing).toBe(12000);

    const { body } = await as(admin).get(`/api/v1/sales-performance/closings?tab=daily&date=${DAY}&bdm=${bdm.userId}`).expect(200);
    expect(body.data).toHaveLength(2);
    expect(body.data.every((c: { source: string }) => c.source === 'quotation')).toBe(true);
  });

  it('lets management assign targets in bulk, needs a reason to change one, and audits every change', async () => {
    await wonLead({ estimatedValue: 5000 });
    // A BDM never assigns targets
    await as(bdm).post('/api/v1/sales-performance/targets').send({ user_ids: [bdm.userId], period_type: 'monthly', date: '2026-06', amount: 1 }).expect(403);
    // Only BDMs can be given a target, and only BDMs are offered
    const editor = await actingAsRole('VIDEO_EDITOR', { name: 'Vikas Editor' });
    await as(admin).post('/api/v1/sales-performance/targets').send({ user_ids: [editor.userId], period_type: 'monthly', date: '2026-06', amount: 1000 }).expect(422);
    const { body: options } = await as(admin).get('/api/v1/sales-performance/options').expect(200);
    expect((options.data.assignable as { role: string }[]).every((p) => p.role === 'SALES')).toBe(true);
    expect((options.data.assignable as { id: string }[]).map((p) => p.id)).toEqual(expect.arrayContaining([bdm.userId, otherBdm.userId]));

    const { body } = await as(admin).post('/api/v1/sales-performance/targets')
      .send({ user_ids: [bdm.userId, otherBdm.userId], period_type: 'monthly', date: '2026-06', amount: 4000 }).expect(201);
    expect(body.data).toMatchObject({ created: 2, updated: 0 });
    await as(admin).post('/api/v1/sales-performance/targets').send({ user_ids: [bdm.userId], period_type: 'monthly', date: '2026-06', amount: 8000 }).expect(422);
    await as(admin).post('/api/v1/sales-performance/targets').send({ user_ids: [bdm.userId], period_type: 'monthly', date: '2026-06', amount: 8000, reason: 'Revised' }).expect(201);

    const audit = await db.select().from(salesReportAudit).where(eq(salesReportAudit.subjectUserId, bdm.userId));
    expect(audit.map((a) => [a.action, a.previousAmount && Number(a.previousAmount), Number(a.newAmount)]).sort()).toEqual([['created', null, 4000], ['updated', 4000, 8000]]);
    expect(audit.find((a) => a.action === 'updated')?.reason).toBe('Revised');

    const month = await report(admin, 'tab=monthly&month=2026-06');
    expect(rowOf(month, bdm)).toMatchObject({ closing: 5000, target: 8000, remaining: 3000, achievement_pct: 62.5 });
    expect(rowOf(month, otherBdm)).toMatchObject({ target: 4000, closing: 0 });
    expect(month.totals).toMatchObject({ closing: 5000, target: 12000 });

    // A daily run of targets: one per day
    await as(admin).post('/api/v1/sales-performance/targets').send({ user_ids: [bdm.userId], period_type: 'daily', date: MONDAY, until_date: '2026-06-12', amount: 1000 }).expect(201);
    expect(await db.select().from(salesTargets).where(sql`${salesTargets.userId} = ${bdm.userId} AND ${salesTargets.periodType} = 'daily'`)).toHaveLength(5);
  });

  it('asks for a reason once a period ends short of the target, and shows a BDM only their own figures', async () => {
    await as(admin).post('/api/v1/sales-performance/targets').send({ user_ids: [bdm.userId, otherBdm.userId], period_type: 'monthly', date: '2026-05', amount: 4000 }).expect(201);
    const may = await report(admin, 'tab=monthly&month=2026-05');
    expect(rowOf(may, bdm)).toMatchObject({ status: 'not_achieved', reason: 'Reason Not Submitted' });

    // The BDM gives their own reason, never someone else's
    await as(bdm).post('/api/v1/sales-performance/reasons').send({ user_id: otherBdm.userId, period_type: 'monthly', period_start: '2026-05-01', reason_code: 'client_on_hold' }).expect(403);
    await as(bdm).post('/api/v1/sales-performance/reasons').send({ period_type: 'monthly', period_start: '2026-05-01', reason_code: 'other' }).expect(422);
    await as(bdm).post('/api/v1/sales-performance/reasons').send({ period_type: 'monthly', period_start: '2026-05-01', reason_code: 'client_on_hold', details: 'Pushed to July' }).expect(201);

    const own = await report(bdm, `tab=monthly&month=2026-05&bdm=${otherBdm.userId}`);
    expect(own.rows.map((r: { user_id: string }) => r.user_id)).toEqual([bdm.userId]);
    expect(own.rows[0].reason).toMatch(/Client on hold.*Pushed to July/);
  });

  it('zeroes the daily target for approved full-day leave only, keeping the assigned target and the closings', async () => {
    await wonLead({ estimatedValue: 700 });
    await as(admin).post('/api/v1/sales-performance/targets').send({ user_ids: [bdm.userId, otherBdm.userId], period_type: 'daily', date: DAY, amount: 2000 }).expect(201);
    const [type] = await db.select().from(leaveTypes).where(eq(leaveTypes.code, 'CASUAL'));
    const leave = { leaveTypeId: type.id, isPaid: true, durationType: 'FULL_DAY' as const, fromDate: DAY, toDate: DAY, totalDays: 1, reason: 'Family' };
    await db.insert(leaveApplications).values([{ ...leave, userId: bdm.userId, status: 'APPROVED' as const }, { ...leave, userId: otherBdm.userId, status: 'PENDING' as const }]);

    const day = await report(admin, `tab=daily&date=${DAY}`);
    expect(rowOf(day, bdm)).toMatchObject({ status: 'leave', reason: 'Leave', target: 0, assigned_target: 2000, closing: 700 });
    // Pending leave changes nothing
    expect(rowOf(day, otherBdm)).toMatchObject({ target: 2000 });
    expect(day.summary.on_leave).toBe(1);
  });

  it('downloads the summary and the detailed closings as safe UTF-8 CSV with the agreed file names', async () => {
    await wonLead({ estimatedValue: 5000, companyName: '=HYPERLINK("http://x")', phone: '+91 98765 43210' });
    const summary = await as(admin).get('/api/v1/sales-performance/export?tab=monthly&month=2026-06&kind=summary&format=csv').expect(200);
    expect(summary.headers['content-disposition']).toContain('business-report-monthly-2026-06.csv');
    expect(summary.text.charCodeAt(0)).toBe(0xfeff);
    const lines = summary.text.trim().split('\r\n');
    expect(lines[0].replace('﻿', '')).toBe('Employee Name,Total Closing,Target,Reason');
    expect(lines.at(-1)).toMatch(/^Grand Total,5000,0,/);

    const closings = await as(admin).get(`/api/v1/sales-performance/export?tab=monthly&month=2026-06&kind=closings&format=csv&bdm=${bdm.userId}`).expect(200);
    expect(closings.headers['content-disposition']).toContain('business-report-closings-ankit-kumar-2026-06.csv');
    expect(closings.text).toContain(`'=HYPERLINK`);
    expect(closings.text).toContain('+91 98765 43210');
    expect(closings.text).toContain(',5000,');

    const week = await as(admin).get(`/api/v1/sales-performance/export?tab=weekly&date=${DAY}&kind=summary&format=csv`).expect(200);
    expect(week.headers['content-disposition']).toContain('business-report-weekly-2026-06-08-to-2026-06-14.csv');
    // A BDM's download holds only their own line
    const mine = await as(otherBdm).get('/api/v1/sales-performance/export?tab=monthly&month=2026-06&kind=summary&format=csv').expect(200);
    expect(mine.text).not.toContain('Ankit');
    expect(csv([['=1+1', 5, '-x']])).toBe("﻿'=1+1,5,'-x\r\n");
  });
});

describe('Attendance downloads and personal leave for Super Admin / Admin', () => {
  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
  });

  it('lets employees download only their own attendance, managers their team and HR everyone', async () => {
    const hr = await actingAsRole('HR', { name: 'Harini HR' });
    const dev = await actingAsRole('DEVELOPER', { name: 'Rahul Sharma' });
    const other = await actingAsRole('DEVELOPER', { name: 'Priya' });

    const own = await as(dev).get('/api/attendance/export?kind=detailed&overall=1').expect(200);
    expect(own.headers['content-disposition']).toContain('attendance-rahul-sharma-overall.csv');
    expect(own.text.charCodeAt(0)).toBe(0xfeff);
    expect(own.text).toContain('Employee ID,Employee Name,Department,Designation / Role,Date,Day,Punch In,Punch Out');
    expect(own.text).not.toContain('Priya');
    await as(dev).get(`/api/attendance/export?kind=detailed&userId=${other.userId}`).expect(403);

    const summary = await as(hr).get('/api/attendance/export?kind=summary&month=2026-06').expect(200);
    expect(summary.headers['content-disposition']).toContain('attendance-summary-2026-06.csv');
    expect(summary.text).toContain('Employee Name,Department,Total Working Days,Present,Absent,Leave,Half Days,Late Arrivals,Total Working Hours,Total Overtime (hours),Attendance %');
    const detailed = await as(hr).get('/api/attendance/export?kind=detailed&month=2026-06').expect(200);
    expect(detailed.headers['content-disposition']).toContain('attendance-overall-2026-06.csv');
    // Nothing in the future yet
    await as(hr).get('/api/attendance/export?kind=detailed&from=2099-01-01&to=2099-01-02').expect(400);
  });

  it('gives Super Admin and Admin no My Leaves, and everyone else theirs', () => {
    const can = () => true;
    const hrefs = (role: string) => visibleGroups(role, can, false).flatMap((g) => g.items.map((i) => i.href));
    for (const role of ['SUPER_ADMIN', 'VTI_ADMIN', 'ADMIN']) {
      expect(takesPersonalLeave(role)).toBe(false);
      expect(hrefs(role)).not.toContain('/leave');
      expect(hrefs(role)).toContain('/leave/manage');
    }
    for (const role of ['SALES', 'HR', 'DEVELOPER', 'VTI_MANAGER']) {
      expect(takesPersonalLeave(role)).toBe(true);
      expect(hrefs(role)).toContain('/leave');
    }
  });
});
