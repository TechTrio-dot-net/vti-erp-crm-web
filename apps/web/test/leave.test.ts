import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';
import { attendance, departments, employees, leaveApplications, leaveBalances, leaveEvents, leaveHolidays, leaveTypes, notifications, roles } from '../src/server/db/schema';
import { addDays, todayLocal } from '../src/server/lib/crm';
import { invalidateRoleCache } from '../src/server/erp/context';

/** The next date on or after `from` that falls on the weekday (0 = Sunday) */
function nextWeekday(from: string, weekday: number): string {
  let d = from;
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== weekday) d = addDays(d, 1);
  return d;
}

async function typeId(code: string): Promise<string> {
  const [t] = await db.select({ id: leaveTypes.id }).from(leaveTypes).where(eq(leaveTypes.code, code));
  return t.id;
}

async function notificationsOf(actor: Actor, type: string) {
  return db.select().from(notifications).where(and(eq(notifications.userId, actor.userId), eq(notifications.type, type)));
}

function apply(actor: Actor, body: Record<string, unknown>) {
  return as(actor).post('/api/leave/applications').send(body);
}

describe('Leave management', () => {
  let superAdmin: Actor;
  let admin: Actor;
  let hr: Actor;
  let manager: Actor;
  let otherManager: Actor;
  let developer: Actor;
  let adsTeam: Actor;
  let scriptWriter: Actor;
  let monday: string;

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    // The Admin test role is a custom role: give it leave approval the way Roles & Permissions would
    await db.update(roles).set({ permissions: ['leave.approve_all'] }).where(eq(roles.slug, 'ADMIN'));
    await db.insert(roles).values({ slug: 'SCRIPT_WRITER', name: 'Script Writer', permissions: ['attendance.punch'] }).onConflictDoNothing();
    invalidateRoleCache();

    superAdmin = await actingAsRole('SUPER_ADMIN', { name: 'Super' });
    admin = await actingAsRole('ADMIN', { name: 'Admin' });
    hr = await actingAsRole('HR', { name: 'Harini HR' });
    manager = await actingAsRole('PROJECT_MANAGER', { name: 'Manish Manager' });
    otherManager = await actingAsRole('PROJECT_MANAGER', { name: 'Other Manager' });
    developer = await actingAsRole('DEVELOPER', { name: 'Rahul Sharma' });
    adsTeam = await actingAsRole('ADS_TEAM', { name: 'Ads Person' });
    scriptWriter = await actingAsRole('SCRIPT_WRITER', { name: 'Script Writer' });

    const [dev] = await db.insert(departments).values({ name: 'Development', managerId: manager.userId }).returning();
    await db.insert(employees).values([
      { name: 'Rahul Sharma', userId: developer.userId, departmentId: dev.id },
      { name: 'Ads Person', userId: adsTeam.userId, reportingManagerId: otherManager.userId },
    ]);
    monday = nextWeekday(addDays(todayLocal(), 7), 1);
  });

  it('lets every role but Super Admin and Admin apply, fetching name, department and designation automatically', async () => {
    for (const actor of [developer, adsTeam, scriptWriter, manager, hr]) {
      const { body: me } = await as(actor).get('/api/leave/me').expect(200);
      expect(me.types.map((t: { code: string }) => t.code)).toEqual(['PRIVILEGE', 'CASUAL', 'SICK']);
      await apply(actor, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Personal work' }).expect(201);
    }
    // Super Admin and Admin don't take personal leave: the API refuses them and stores nothing
    for (const actor of [admin, superAdmin]) {
      const { body } = await apply(actor, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Personal work' }).expect(403);
      expect(body.message).toMatch(/do not apply for personal leave/);
      expect(await db.select().from(leaveApplications).where(eq(leaveApplications.userId, actor.userId))).toHaveLength(0);
    }
    const { body: me } = await as(developer).get('/api/leave/me').expect(200);
    expect(me.profile).toMatchObject({ name: 'Rahul Sharma', department: 'Development', designation: 'Developer' });
    const [app] = await db.select().from(leaveApplications).where(eq(leaveApplications.userId, developer.userId));
    expect(app).toMatchObject({ departmentName: 'Development', status: 'PENDING', totalDays: 1 });
  });

  it('counts days without weekly offs and holidays, and validates the form', async () => {
    const casual = await typeId('CASUAL');
    await db.insert(leaveHolidays).values({ date: addDays(monday, 1), name: 'Festival' });
    // Monday to next Monday: Sunday is a weekly off and Tuesday a holiday → 6 days
    const { body } = await apply(developer, { leaveTypeId: casual, durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 7), reason: 'Trip' }).expect(201);
    expect(body.totalDays).toBe(6);

    const sunday = addDays(monday, 13);
    const { body: off } = await apply(adsTeam, { leaveTypeId: casual, durationType: 'FULL_DAY', fromDate: sunday, reason: 'Rest' }).expect(400);
    expect(off.message).toMatch(/Weekly off/);
    await apply(adsTeam, { leaveTypeId: casual, durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, -2), reason: 'x y z' }).expect(400);
    await apply(adsTeam, { leaveTypeId: casual, durationType: 'HALF_DAY', fromDate: monday, reason: 'Doctor' }).expect(400);
    const { body: half } = await apply(adsTeam, { leaveTypeId: casual, durationType: 'HALF_DAY', halfDaySession: 'FIRST_HALF', fromDate: monday, reason: 'Doctor' }).expect(201);
    expect(half.totalDays).toBe(0.5);
  });

  it('refuses overlapping applications and leave beyond the balance', async () => {
    const casual = await typeId('CASUAL');
    await apply(developer, { leaveTypeId: casual, durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 2), reason: 'Trip' }).expect(201);
    const { body } = await apply(developer, { leaveTypeId: await typeId('SICK'), durationType: 'FULL_DAY', fromDate: addDays(monday, 1), reason: 'Fever' }).expect(409);
    expect(body.message).toMatch(/already have a pending application/);
    // Two halves of the same day are fine
    const thursday = addDays(monday, 3);
    await apply(developer, { leaveTypeId: casual, durationType: 'HALF_DAY', halfDaySession: 'FIRST_HALF', fromDate: thursday, reason: 'Bank' }).expect(201);
    await apply(developer, { leaveTypeId: casual, durationType: 'HALF_DAY', halfDaySession: 'SECOND_HALF', fromDate: thursday, reason: 'Bank' }).expect(201);
    await apply(developer, { leaveTypeId: casual, durationType: 'HALF_DAY', halfDaySession: 'SECOND_HALF', fromDate: thursday, reason: 'Bank' }).expect(409);
    // Balances are kept per year, so with 2 days a year five working days are too many even across New Year
    await db.update(leaveTypes).set({ annualQuota: 2 }).where(eq(leaveTypes.code, 'SICK'));
    const { body: over } = await apply(adsTeam, { leaveTypeId: await typeId('SICK'), durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 4), reason: 'Family' }).expect(400);
    expect(over.message).toMatch(/Not enough Sick Leave balance/);
    await db.update(leaveTypes).set({ annualQuota: 7 }).where(eq(leaveTypes.code, 'SICK'));
    await apply(adsTeam, { leaveTypeId: await typeId('SICK'), durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 4), reason: 'Family' }).expect(201);
  });

  it('notifies Super Admin, Admin, HR and the assigned manager only, with a pop-up until dismissed', async () => {
    await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Personal Work' }).expect(201);
    for (const approver of [superAdmin, admin, hr, manager]) {
      const [n] = await notificationsOf(approver, 'leave-applied');
      expect(n?.title).toBe('New Leave Application');
      expect(n.body).toContain('Rahul Sharma (Development)');
      const { body: popups } = await as(approver).get('/api/leave/popups').expect(200);
      expect(popups).toHaveLength(1);
      expect(popups[0].application.actions.approve).toBe(true);
    }
    for (const outsider of [otherManager, adsTeam, scriptWriter, developer]) {
      expect(await notificationsOf(outsider, 'leave-applied')).toHaveLength(0);
    }
    // Dismissed: gone from pop-ups for good, still in the notification centre
    const { body: popups } = await as(hr).get('/api/leave/popups');
    await as(hr).post(`/api/leave/popups/${popups[0].notificationId}/dismiss`).expect(200);
    expect((await as(hr).get('/api/leave/popups')).body).toHaveLength(0);
    const { body: centre } = await as(hr).get('/api/notifications').expect(200);
    expect(centre.some((n: { type: string }) => n.type === 'leave-applied')).toBe(true);
  });

  it('keeps managers to their own reporting line and nobody approves their own leave', async () => {
    const { body: app } = await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Personal' }).expect(201);
    // The other manager sees nothing of the Development department
    await as(otherManager).get(`/api/leave/applications/${app.id}`).expect(404);
    await as(otherManager).post(`/api/leave/applications/${app.id}/approve`).send({}).expect(403);
    const { body: list } = await as(otherManager).get('/api/leave/applications').expect(200);
    expect(list).toHaveLength(0);
    // Employees can't approve or see the management screens, and see only their own applications
    await as(adsTeam).post(`/api/leave/applications/${app.id}/approve`).send({}).expect(403);
    await as(adsTeam).get('/api/leave/applications').expect(403);
    await as(adsTeam).get(`/api/leave/applications/${app.id}`).expect(404);
    expect((await as(adsTeam).get('/api/leave/my-applications')).body).toHaveLength(0);

    const { body: own } = await apply(hr, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Personal' }).expect(201);
    const { body: refused } = await as(hr).post(`/api/leave/applications/${own.id}/approve`).send({}).expect(403);
    expect(refused.message).toMatch(/your own leave/);
    await as(admin).post(`/api/leave/applications/${own.id}/approve`).send({}).expect(200);
  });

  it('approves once: a second approver is told who decided, and the employee is notified', async () => {
    const { body: app } = await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 1), reason: 'Personal' }).expect(201);
    const [first, second] = await Promise.all([
      as(hr).post(`/api/leave/applications/${app.id}/approve`).send({ remarks: 'Enjoy' }),
      as(manager).post(`/api/leave/applications/${app.id}/approve`).send({}),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const loser = first.status === 409 ? first : second;
    expect(loser.body.message).toMatch(/already approved by/);
    const events = await db.select().from(leaveEvents).where(and(eq(leaveEvents.applicationId, app.id), eq(leaveEvents.action, 'APPROVED')));
    expect(events).toHaveLength(1);

    const [n] = await notificationsOf(developer, 'leave-approved');
    expect(n.title).toBe('Your Leave Has Been Approved');
    // Other approvers' pop-ups close: the application is no longer pending
    expect((await as(superAdmin).get('/api/leave/popups')).body).toHaveLength(0);
    const { body: detail } = await as(superAdmin).get(`/api/leave/applications/${app.id}`).expect(200);
    expect(detail.status).toBe('APPROVED');
    expect(detail.actions.approve).toBe(false);
  });

  it('rejects only with a reason and tells the employee who and why', async () => {
    const { body: app } = await apply(adsTeam, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Personal' }).expect(201);
    await as(hr).post(`/api/leave/applications/${app.id}/reject`).send({}).expect(400);
    await as(hr).post(`/api/leave/applications/${app.id}/reject`).send({ reason: 'Project delivery scheduled during the requested dates.' }).expect(200);
    const [n] = await notificationsOf(adsTeam, 'leave-rejected');
    expect(n.title).toBe('Your Leave Has Been Rejected');
    expect(n.body).toContain('Harini HR');
    expect(n.body).toContain('Project delivery scheduled');
    const { body: popups } = await as(adsTeam).get('/api/leave/popups').expect(200);
    expect(popups[0].application.status).toBe('REJECTED');
    expect(await db.select().from(attendance).where(eq(attendance.userId, adsTeam.userId))).toHaveLength(0);
  });

  it('updates attendance and balance on approval, and puts both back when cancelled', async () => {
    const today = todayLocal();
    const tuesday = addDays(monday, 1);
    // Already worked Tuesday (checked in): a full-day leave must not overwrite it
    await db.insert(attendance).values({ userId: developer.userId, date: tuesday, checkInAt: new Date(), status: 'PRESENT' });
    const casual = await typeId('CASUAL');
    const { body: app } = await apply(developer, { leaveTypeId: casual, durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 2), reason: 'Trip' }).expect(201);
    // Pending leave changes nothing
    expect(await db.select().from(attendance).where(and(eq(attendance.userId, developer.userId), eq(attendance.date, monday)))).toHaveLength(0);

    await as(manager).post(`/api/leave/applications/${app.id}/approve`).send({}).expect(200);
    const days = await db.select().from(attendance).where(eq(attendance.userId, developer.userId));
    const status = (d: string) => days.find((x) => x.date === d)?.status;
    expect(status(monday)).toBe('LEAVE');
    expect(status(tuesday)).toBe('PRESENT');
    expect(status(addDays(monday, 2))).toBe('LEAVE');
    expect(days.find((x) => x.date === monday)?.note).toMatch(/^Paid leave · Casual Leave/);
    const year = Number(monday.slice(0, 4));
    const [bal] = await db.select().from(leaveBalances).where(and(eq(leaveBalances.userId, developer.userId), eq(leaveBalances.leaveTypeId, casual), eq(leaveBalances.year, year)));
    expect(bal.used).toBe(3);

    // Employee asks; approver cancels
    await as(developer).post(`/api/leave/applications/${app.id}/withdraw`).expect(409);
    await as(developer).post(`/api/leave/applications/${app.id}/request-cancel`).send({ reason: 'Trip postponed' }).expect(200);
    expect(await notificationsOf(hr, 'leave-cancel-requested')).toHaveLength(1);
    await as(hr).post(`/api/leave/applications/${app.id}/cancel`).send({ reason: 'As requested' }).expect(200);
    const after = await db.select().from(attendance).where(eq(attendance.userId, developer.userId));
    expect(after.map((d) => d.date)).toEqual([tuesday]);
    const [restored] = await db.select().from(leaveBalances).where(and(eq(leaveBalances.userId, developer.userId), eq(leaveBalances.leaveTypeId, casual), eq(leaveBalances.year, year)));
    expect(restored.used).toBe(0);
    expect((await notificationsOf(developer, 'leave-cancelled'))[0].title).toBe('Your Leave Has Been Cancelled');
    expect(today).toBeTruthy();
  });

  it('marks a half day without losing the employee’s check-in', async () => {
    const { body: half } = await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'HALF_DAY', halfDaySession: 'SECOND_HALF', fromDate: monday, reason: 'Doctor' }).expect(201);
    await as(hr).post(`/api/leave/applications/${half.id}/approve`).send({}).expect(200);
    const [day] = await db.select().from(attendance).where(and(eq(attendance.userId, developer.userId), eq(attendance.date, monday)));
    expect(day.status).toBe('HALF_DAY');

    const { body: full } = await apply(adsTeam, { leaveTypeId: await typeId('PRIVILEGE'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Family' }).expect(201);
    await as(superAdmin).post(`/api/leave/applications/${full.id}/approve`).send({}).expect(200);
    const { body } = await as(hr).get(`/api/attendance?from=${monday}&to=${monday}`).expect(200);
    const row = body.rows.find((r: { userId: string }) => r.userId === adsTeam.userId);
    expect(row).toMatchObject({ status: 'LEAVE', leavePaid: true, leaveType: 'Privilege Leave' });

    // Checking in for the other half of a half-day leave keeps the day a half day
    const today = todayLocal();
    if (new Date(`${today}T00:00:00Z`).getUTCDay() !== 0) {
      const { body: todayHalf } = await apply(scriptWriter, { leaveTypeId: await typeId('CASUAL'), durationType: 'HALF_DAY', halfDaySession: 'FIRST_HALF', fromDate: today, reason: 'Morning off' }).expect(201);
      await as(hr).post(`/api/leave/applications/${todayHalf.id}/approve`).send({}).expect(200);
      await as(scriptWriter).post('/api/attendance/check-in').expect(201);
      const [checked] = await db.select().from(attendance).where(and(eq(attendance.userId, scriptWriter.userId), eq(attendance.date, today)));
      expect(checked.status).toBe('HALF_DAY');
      expect(checked.checkInAt).toBeTruthy();
    }
  });

  it('lets an employee withdraw a pending application, and shows approved leave to task assigners without the reason', async () => {
    const { body: app } = await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Secret reason' }).expect(201);
    await as(adsTeam).post(`/api/leave/applications/${app.id}/withdraw`).expect(404);
    await as(developer).post(`/api/leave/applications/${app.id}/withdraw`).expect(200);
    await as(hr).post(`/api/leave/applications/${app.id}/approve`).send({}).expect(409);

    const { body: again } = await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: monday, reason: 'Secret reason' }).expect(201);
    await as(hr).post(`/api/leave/applications/${again.id}/approve`).send({}).expect(200);
    const coordinator = await actingAsRole('VTI_COORDINATION');
    const { body } = await as(coordinator).get('/api/leave/staff').expect(200);
    expect(body.leaves).toHaveLength(1);
    expect(body.leaves[0]).toMatchObject({ userId: developer.userId, fromDate: monday });
    expect(JSON.stringify(body)).not.toContain('Secret reason');
    await as(adsTeam).get('/api/leave/staff').expect(403);
  });

  it('lets HR configure entitlements, holidays and weekly offs, and nobody else', async () => {
    await as(developer).get('/api/leave/settings').expect(403);
    await as(manager).put('/api/leave/settings/policy').send({ weeklyOffs: [0, 6] }).expect(403);
    await as(hr).put('/api/leave/settings/policy').send({ weeklyOffs: [0, 6] }).expect(200);
    const saturday = addDays(monday, 5);
    const { body } = await apply(developer, { leaveTypeId: await typeId('CASUAL'), durationType: 'FULL_DAY', fromDate: saturday, reason: 'Rest day' }).expect(400);
    expect(body.message).toMatch(/Weekly off/);

    const sick = await typeId('SICK');
    await as(hr).put(`/api/leave/types/${sick}`).send({ annualQuota: 10 }).expect(200);
    await apply(adsTeam, { leaveTypeId: sick, durationType: 'MULTI_DAY', fromDate: monday, toDate: addDays(monday, 8), reason: 'Family' }).expect(201);
    const year = Number(monday.slice(0, 4));
    await as(hr).put('/api/leave/balances').send({ userId: developer.userId, leaveTypeId: sick, year, allocated: 0 }).expect(200);
    await apply(developer, { leaveTypeId: sick, durationType: 'FULL_DAY', fromDate: monday, reason: 'Family' }).expect(400);
  });

  it('counts days away without approved leave as unpaid, and a late approval takes them off', async () => {
    const today = todayLocal();
    // A past Monday–Saturday: Sunday is the weekly off, Saturday a holiday
    const mon = nextWeekday(addDays(today, -14), 1);
    const [tue, wed, thu, fri, sat] = [1, 2, 3, 4, 5].map((n) => addDays(mon, n));
    const week = `from=${mon}&to=${addDays(mon, 6)}`;
    await db.insert(leaveHolidays).values({ date: sat, name: 'Festival' });
    await db.insert(attendance).values({ userId: developer.userId, date: mon, status: 'PRESENT', checkInAt: new Date(`${mon}T04:00:00Z`) });
    const casual = await typeId('CASUAL');
    const leave = async (day: string) => (await apply(developer, { leaveTypeId: casual, durationType: 'FULL_DAY', fromDate: day, reason: 'Away' }).expect(201)).body;
    const approvedTue = await leave(tue);
    await as(hr).post(`/api/leave/applications/${approvedTue.id}/approve`).send({}).expect(200);
    const rejectedWed = await leave(wed);
    await as(hr).post(`/api/leave/applications/${rejectedWed.id}/reject`).send({ reason: 'Busy week' }).expect(200);
    const pendingThu = await leave(thu);
    await as(hr).put(`/api/attendance/${developer.userId}/${fri}`).send({ status: 'HALF_DAY' }).expect(200);

    // Nothing counts before the start date HR sets (it defaults to the day the rule went live)
    await as(hr).put('/api/leave/settings/policy').send({ unpaidFrom: today }).expect(200);
    expect((await as(hr).get(`/api/leave/unpaid?${week}`).expect(200)).body.people).toEqual([]);
    await as(hr).put('/api/leave/settings/policy').send({ unpaidFrom: addDays(today, 1) }).expect(400);
    await as(hr).put('/api/leave/settings/policy').send({ unpaidFrom: addDays(mon, -7) }).expect(200);

    const { body } = await as(hr).get(`/api/leave/unpaid?${week}`).expect(200);
    expect(body.people).toHaveLength(1);
    expect(body.people[0]).toMatchObject({ userId: developer.userId, days: 2.5 });
    expect(body.people[0].items).toEqual([
      { date: wed, days: 1, reason: 'REJECTED', applicationId: rejectedWed.id },
      { date: thu, days: 1, reason: 'PENDING', applicationId: pendingThu.id },
      { date: fri, days: 0.5, reason: 'HALF_DAY', applicationId: null },
    ]);

    // Shown to the employee, on attendance, and only to approvers in scope
    const { body: me } = await as(developer).get('/api/leave/me').expect(200);
    expect(me.unpaid.map((d: { date: string }) => d.date)).toEqual(expect.arrayContaining([wed, thu, fri]));
    expect(me.stats.unpaid).toBeGreaterThanOrEqual(2.5);
    const { body: att } = await as(hr).get(`/api/attendance?from=${wed}&to=${wed}`).expect(200);
    expect(att.rows.find((r: { userId: string }) => r.userId === developer.userId)).toMatchObject({ status: 'ABSENT', unpaidDays: 1, unpaidReason: 'REJECTED' });
    expect((await as(manager).get(`/api/leave/unpaid?${week}`).expect(200)).body.people).toHaveLength(1);
    expect((await as(otherManager).get(`/api/leave/unpaid?${week}`).expect(200)).body.people).toEqual([]);
    await as(developer).get(`/api/leave/unpaid?${week}`).expect(403);

    // Approving Thursday's leave afterwards makes it paid leave
    await as(hr).post(`/api/leave/applications/${pendingThu.id}/approve`).send({}).expect(200);
    const { body: after } = await as(hr).get(`/api/leave/unpaid?${week}`).expect(200);
    expect(after.people[0].days).toBe(1.5);
  });
});
