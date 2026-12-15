import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';
import { attendance, attendanceChanges, departments, designations, employees, leaveBalances, leaveTypes, notifications, roles } from '../src/server/db/schema';
import { addDays, todayLocal } from '../src/server/lib/crm';
import { invalidateRoleCache } from '../src/server/erp/context';
import { attendancePolicy, evaluateDay, runAttendanceChecks, zonedInstant, zonedTime } from '../src/server/services/attendance';

/** A past weekday that is not a Sunday (the default weekly off) */
function pastWorkday(daysBack: number): string {
  let d = addDays(todayLocal(), -daysBack);
  while (new Date(`${d}T00:00:00Z`).getUTCDay() === 0) d = addDays(d, -1);
  return d;
}

const notes = (actor: Actor, type: string) =>
  db.select().from(notifications).where(and(eq(notifications.userId, actor.userId), eq(notifications.type, type)));
const record = async (actor: Actor, date: string) =>
  (await db.select().from(attendance).where(and(eq(attendance.userId, actor.userId), eq(attendance.date, date))))[0];

describe('Attendance: punch in / out and HR entry', () => {
  let superAdmin: Actor;
  let admin: Actor;
  let hr: Actor;
  let manager: Actor;
  let developer: Actor;
  let adsTeam: Actor;
  let writer: Actor;
  let devDept: string;

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    // As migration 0030 sets them up: employee roles punch, HR and Admin manage
    await db.insert(roles).values({ slug: 'SCRIPT_WRITER', name: 'Script Writer', permissions: ['attendance.punch'] }).onConflictDoNothing();
    invalidateRoleCache();
    superAdmin = await actingAsRole('SUPER_ADMIN', { name: 'Super' });
    admin = await actingAsRole('ADMIN', { name: 'Admin' });
    hr = await actingAsRole('HR', { name: 'Harini HR' });
    manager = await actingAsRole('PROJECT_MANAGER', { name: 'Manish Manager' });
    developer = await actingAsRole('DEVELOPER', { name: 'Rahul Dev' });
    adsTeam = await actingAsRole('ADS_TEAM', { name: 'Ads Person' });
    writer = await actingAsRole('SCRIPT_WRITER', { name: 'Sam Writer' });
    const [dept] = await db.insert(departments).values({ name: 'Development', managerId: manager.userId }).returning();
    devDept = dept.id;
    const [des] = await db.insert(designations).values({ name: 'Engineer' }).onConflictDoNothing().returning();
    await db.insert(employees).values([
      { name: 'Rahul Dev', userId: developer.userId, departmentId: dept.id, designationId: des?.id },
      { name: 'Ads Person', userId: adsTeam.userId },
    ]);
  });

  it('lets every employee role punch, but not Super Admin or Admin', async () => {
    for (const actor of [developer, adsTeam, writer, hr, manager]) {
      const { body } = await as(actor).get('/api/attendance/me').expect(200);
      expect(body.canPunch).toBe(true);
    }
    for (const actor of [superAdmin, admin]) {
      const { body } = await as(actor).get('/api/attendance/me').expect(200);
      expect(body.canPunch).toBe(false);
      await as(actor).post('/api/attendance/punch-in').expect(403);
    }
  });

  it('records server time, stops duplicates, survives a reload and works out the hours', async () => {
    const before = Date.now();
    const { body: inRow } = await as(developer).post('/api/attendance/punch-in').send({ checkInAt: '2000-01-01T00:00:00Z' }).expect(201);
    expect(new Date(inRow.checkInAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(inRow.checkInSource).toBe('SELF');
    await as(developer).post('/api/attendance/punch-in').expect(409);
    const [a, b] = await Promise.all([as(developer).post('/api/attendance/punch-in'), as(developer).post('/api/attendance/punch-in')]);
    expect([a.status, b.status]).toEqual([409, 409]);

    // A reload (or a new sign-in) finds the running shift
    const { body: me } = await as(developer).get('/api/attendance/me').expect(200);
    expect(me.current).toMatchObject({ open: true, dayStatus: 'WORKING' });

    await as(developer).post('/api/attendance/punch-out').expect(200);
    await as(developer).post('/api/attendance/punch-out').expect(409);
    await as(developer).post('/api/attendance/punch-in').expect(409);
    expect(await db.select().from(attendance).where(eq(attendance.userId, developer.userId))).toHaveLength(1);
    expect((await db.select().from(attendanceChanges).where(eq(attendanceChanges.userId, developer.userId))).map((c) => c.action).sort()).toEqual(['PUNCH_IN', 'PUNCH_OUT']);
    expect(await notes(developer, 'attendance-punched-in')).toHaveLength(1);
    expect(await notes(developer, 'attendance-punched-out')).toHaveLength(1);
    // Employees can't change their own times
    await as(developer).put(`/api/attendance/${developer.userId}/${todayLocal()}`).send({ checkIn: '09:00', reason: 'x' }).expect(403);
  });

  it('works out late arrival, early departure, overtime, missing punches and overnight shifts from the settings', async () => {
    const policy = { ...(await attendancePolicy()), officeStart: '10:00', officeEnd: '19:00', lateGraceMinutes: 10, earlyGraceMinutes: 0, fullDayMinutes: 480, halfDayMinutes: 240 };
    const day = '2026-12-14';
    const ctx = { date: day, today: '2026-12-15', now: new Date('2026-12-15T12:00:00Z'), offDay: null };
    const at = (t: string, d = day) => zonedInstant(d, t);
    expect(zonedTime(at('10:15'))).toBe('10:15');
    const late = evaluateDay({ status: 'PRESENT', checkInAt: at('10:25'), checkOutAt: at('18:30'), breakMinutes: 30 }, ctx, policy);
    expect(late).toMatchObject({ lateMinutes: 25, earlyMinutes: 30, workedMinutes: 485, netMinutes: 455, overtimeMinutes: 0, dayStatus: 'PRESENT' });
    expect(late.flags).toEqual(expect.arrayContaining(['LATE', 'EARLY_DEPARTURE']));
    const graced = evaluateDay({ status: 'PRESENT', checkInAt: at('10:09'), checkOutAt: at('20:30'), breakMinutes: 0 }, ctx, policy);
    expect(graced).toMatchObject({ lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 141 });
    expect(evaluateDay({ status: 'PRESENT', checkInAt: at('10:00'), checkOutAt: null, breakMinutes: 0 }, ctx, policy).dayStatus).toBe('MISSING_PUNCH_OUT');
    expect(evaluateDay({ status: 'PRESENT', checkInAt: null, checkOutAt: at('19:00'), breakMinutes: 0 }, ctx, policy).dayStatus).toBe('MISSING_PUNCH_IN');
    // Not marked absent while today is still going; absent once it is over
    expect(evaluateDay(null, { ...ctx, date: '2026-12-15' }, policy).dayStatus).toBe('NOT_PUNCHED_IN');
    expect(evaluateDay(null, ctx, policy).dayStatus).toBe('ABSENT');
    expect(evaluateDay(null, { ...ctx, offDay: 'WEEKLY_OFF' }, policy).dayStatus).toBe('WEEKLY_OFF');
    // Night shift: 22:00 to 06:00 the next morning is 8 hours, never negative
    const night = evaluateDay({ status: 'PRESENT', checkInAt: at('22:00'), checkOutAt: at('06:00', '2026-12-15'), breakMinutes: 0 }, ctx, policy);
    expect(night.workedMinutes).toBe(480);
  });

  it('lets HR enter biometric times for many employees at once, and needs a reason to change a record', async () => {
    const day = pastWorkday(2);
    await as(developer).post('/api/attendance/entries').send({ entries: [{ userId: adsTeam.userId, date: day, checkIn: '10:00' }] }).expect(403);
    const { body } = await as(hr)
      .post('/api/attendance/entries')
      .send({
        entries: [
          { userId: developer.userId, date: day, checkIn: '10:00', checkOut: '19:00', breakMinutes: 30 },
          { userId: adsTeam.userId, date: day, checkIn: '09:55', checkOut: '18:30' },
          { userId: writer.userId, date: day, checkIn: '10:15', checkOut: '18:45' },
        ],
      })
      .expect(200);
    expect(body.saved).toBe(3);
    const dev = await record(developer, day);
    expect(dev).toMatchObject({ status: 'PRESENT', breakMinutes: 30, checkInSource: 'BIOMETRIC_HR', checkOutSource: 'BIOMETRIC_HR' });
    expect(zonedTime(dev.checkInAt!)).toBe('10:00');
    expect(await notes(developer, 'attendance-entered')).toHaveLength(1);

    // No duplicates: saving the same day again updates the one record, and only with a reason
    await as(hr).post('/api/attendance/entries').send({ entries: [{ userId: developer.userId, date: day, checkIn: '10:05' }] }).expect(400);
    await as(hr).post('/api/attendance/entries').send({ entries: [{ userId: developer.userId, date: day, checkIn: '10:05', reason: 'Machine log shows 10:05' }] }).expect(200);
    expect(await db.select().from(attendance).where(eq(attendance.userId, developer.userId))).toHaveLength(1);
    const fixed = await record(developer, day);
    expect(fixed.checkInSource).toBe('CORRECTION');
    expect(fixed.checkOutSource).toBe('BIOMETRIC_HR');
    const [popup] = await notes(developer, 'attendance-corrected');
    expect(popup.body).toContain('10:00');
    expect(popup.body).toContain('10:05');
    expect(popup.body).toContain('Machine log shows 10:05');
    const { body: changes } = await as(hr).get(`/api/attendance/${developer.userId}/${day}/changes`).expect(200);
    expect(changes[0]).toMatchObject({ action: 'HR_CORRECTION', reason: 'Machine log shows 10:05', changedByName: 'Harini HR' });
    expect(changes[0].before.checkInAt).toBe(dev.checkInAt!.toISOString());

    // One bad row stops the whole batch
    await as(hr)
      .post('/api/attendance/entries')
      .send({ entries: [{ userId: manager.userId, date: day, checkIn: '10:00' }, { userId: hr.userId, date: addDays(todayLocal(), 1), checkIn: '10:00' }] })
      .expect(400);
    expect(await record(manager, day)).toBeUndefined();

    // A screen that saw an older version is told someone else changed it
    await as(hr).post('/api/attendance/entries').send({ entries: [{ userId: developer.userId, date: day, checkOut: '19:10', reason: 'x', expectedUpdatedAt: dev.updatedAt.toISOString() }] }).expect(409);

    // Admin and Super Admin manage too
    await as(admin).put(`/api/attendance/${manager.userId}/${day}`).send({ checkIn: '10:00', checkOut: '19:00' }).expect(200);
    await as(superAdmin).put(`/api/attendance/${manager.userId}/${day}`).send({ status: 'HALF_DAY', reason: 'Left at lunch' }).expect(200);
  });

  it('lets HR correct a self punch after confirmation, overnight included, and filters the table', async () => {
    await as(developer).post('/api/attendance/punch-in').expect(201);
    const today = todayLocal();
    await as(hr).put(`/api/attendance/${developer.userId}/${today}`).send({ checkIn: '00:01' }).expect(400);
    await as(hr).put(`/api/attendance/${developer.userId}/${today}`).send({ checkIn: '00:01', reason: 'Biometric shows 00:01' }).expect(200);
    expect((await record(developer, today)).checkInSource).toBe('CORRECTION');

    const night = pastWorkday(3);
    await as(hr).put(`/api/attendance/${writer.userId}/${night}`).send({ checkIn: '22:00', checkOut: '06:00' }).expect(200);
    const row = await record(writer, night);
    expect(row.checkOutAt!.getTime() - row.checkInAt!.getTime()).toBe(8 * 3_600_000);

    const { body } = await as(hr).get(`/api/attendance?from=${night}&departmentId=${devDept}`).expect(200);
    expect(new Set(body.rows.map((r: { name: string }) => r.name))).toEqual(new Set(['Rahul Dev']));
    expect(body.rows[0]).toMatchObject({ department: 'Development', designation: 'Engineer' });
    const { body: writers } = await as(hr).get(`/api/attendance?from=${night}&userId=${writer.userId}`).expect(200);
    expect(writers.rows[0]).toMatchObject({ netMinutes: 480, checkInSource: 'BIOMETRIC_HR', dayStatus: 'PRESENT' });
  });

  it('shows employees only their own records; managers their team', async () => {
    await as(developer).get('/api/attendance').expect(403);
    await as(developer).get(`/api/attendance/${adsTeam.userId}/${todayLocal()}/changes`).expect(403);
    const { body: mine } = await as(developer).get(`/api/attendance/me?month=${todayLocal().slice(0, 7)}`).expect(200);
    expect(mine.days.length).toBeGreaterThan(0);
    expect(mine.summary).toHaveProperty('late');
    // A team lead (approves their team's leave, no company-wide view) sees their department; HR sees everyone
    await db.insert(roles).values({ slug: 'TEAM_LEAD', name: 'Team Lead', permissions: ['attendance.punch', 'leave.approve_team'] });
    invalidateRoleCache();
    const lead = await actingAsRole('TEAM_LEAD', { name: 'Lead' });
    await db.update(departments).set({ managerId: lead.userId }).where(eq(departments.id, devDept));
    const { body: team } = await as(lead).get('/api/attendance').expect(200);
    expect(new Set(team.rows.map((r: { name: string }) => r.name))).toEqual(new Set(['Rahul Dev', 'Lead']));
    // Project managers keep seeing everyone who keeps attendance; Super Admin and Admin don't punch, so aren't listed
    const everyone = ['Harini HR', 'Manish Manager', 'Rahul Dev', 'Ads Person', 'Sam Writer', 'Lead'];
    const names = (rows: Array<{ name: string }>) => new Set(rows.map((r) => r.name));
    expect(names((await as(manager).get('/api/attendance').expect(200)).body.rows)).toEqual(new Set(everyone));
    const { body: all } = await as(hr).get('/api/attendance').expect(200);
    expect(names(all.rows)).toEqual(new Set(everyone));
  });

  it('follows approved leave and flags a punch on a leave day for HR', async () => {
    const [casual] = await db.select().from(leaveTypes).where(eq(leaveTypes.code, 'CASUAL'));
    const today = todayLocal();
    // Approved leave today
    await db.insert(attendance).values({ userId: adsTeam.userId, date: today, status: 'LEAVE', note: `Paid leave · ${casual.name}` });
    const { body: before } = await as(hr).get(`/api/attendance?userId=${adsTeam.userId}`).expect(200);
    expect(before.rows[0].dayStatus).toBe('LEAVE');
    await as(adsTeam).post('/api/attendance/punch-in').expect(201);
    expect((await record(adsTeam, today)).status).toBe('LEAVE');
    const [flag] = await notes(hr, 'attendance-discrepancy');
    expect(flag.body).toContain('Ads Person');
    const { body: after } = await as(hr).get(`/api/attendance?userId=${adsTeam.userId}&issues=1`).expect(200);
    expect(after.rows[0].flags).toContain('PUNCH_ON_LEAVE');
  });

  it('reminds about a missing punch out and tells HR once a day', async () => {
    const day = addDays(todayLocal(), -1);
    const checkInAt = new Date(Date.now() - 30 * 3_600_000);
    await db.insert(attendance).values({ userId: writer.userId, date: day, status: 'PRESENT', checkInAt, checkInSource: 'SELF' });
    // Yesterday's forgotten punch-out doesn't block today's punch-in
    await as(writer).post('/api/attendance/punch-in').expect(201);
    await runAttendanceChecks();
    await runAttendanceChecks();
    expect(await notes(writer, 'attendance-missing-punch-out')).toHaveLength(1);
    const reviews = await notes(hr, 'attendance-review');
    expect(reviews).toHaveLength(1);
    expect(reviews[0].body).toContain('Sam Writer');
    // Pop-ups: shown until dismissed, then never again
    const { body: pops } = await as(writer).get('/api/attendance/popups').expect(200);
    expect(pops.map((p: { type: string }) => p.type)).toContain('attendance-missing-punch-out');
    await as(writer).post(`/api/attendance/popups/${pops[0].id}/dismiss`).expect(200);
    expect((await as(writer).get('/api/attendance/popups').expect(200)).body).toHaveLength(pops.length - 1);
  });

  it('counts every 3 late arrivals in a month as half a day, deducted from leave only when HR approves', async () => {
    await as(hr).put('/api/attendance/settings').send({ officeStart: '10:30', officeEnd: '19:00', lateGraceMinutes: 15, lateMarksPerHalfDay: 3 }).expect(200);
    const month = addDays(`${todayLocal().slice(0, 7)}-01`, -1).slice(0, 7);
    const days: string[] = [];
    for (let d = `${month}-01`; days.length < 7; d = addDays(d, 1)) if (new Date(`${d}T00:00:00Z`).getUTCDay() !== 0) days.push(d);
    // 10:45 is inside the grace period; 10:46 is late
    await as(hr)
      .post('/api/attendance/entries')
      .send({ entries: days.map((date, i) => ({ userId: developer.userId, date, checkIn: i === 6 ? '10:45' : '10:46', checkOut: '19:00' })) })
      .expect(200);

    // The employee sees nothing deducted until HR approves it
    const { body } = await as(developer).get(`/api/attendance/me?month=${month}`).expect(200);
    expect(body.summary).toMatchObject({ late: 6, lateInMonth: 6, lateDeductionDays: 0 });
    expect(body.days.some((d: { flags: string[] }) => d.flags.includes('LATE_DEDUCTION'))).toBe(false);

    // HR sees the 3rd and 6th late marked, and 1 day due
    const { body: team } = await as(hr).get(`/api/attendance?from=${month}-01&to=${days[6]}&userId=${developer.userId}`).expect(200);
    expect(team.summary).toMatchObject({ lateDeductionDays: 1, lateDeductionsPending: 1 });
    const marked = team.rows.filter((r: { flags: string[] }) => r.flags.includes('LATE_DEDUCTION')).map((r: { date: string }) => r.date).sort();
    expect(marked).toEqual([days[2], days[5]]);

    // HR corrects one late punch: 5 lates now come to half a day
    await as(hr).put(`/api/attendance/${developer.userId}/${days[0]}`).send({ checkIn: '10:30', reason: 'Biometric machine shows 10:30' }).expect(200);
    const { body: review } = await as(hr).get(`/api/attendance/late-deductions?month=${month}`).expect(200);
    const line = review.lines.find((l: { userId: string }) => l.userId === developer.userId);
    expect(line).toMatchObject({ lateCount: 5, dueDays: 0.5, pendingDays: 0.5, approvedDays: 0 });
    await as(developer).get(`/api/attendance/late-deductions?month=${month}`).expect(403);
    await as(developer).post('/api/attendance/late-deductions').send({ userId: developer.userId, month, action: 'WAIVE', remarks: 'x' }).expect(403);

    // Approving deducts the half day from the chosen leave and tells the employee
    const tracked = line.balances.find((b: { available: number | null }) => b.available !== null && b.available >= 0.5);
    const year = Number(month.slice(0, 4));
    const usedBefore = (await db.select().from(leaveBalances).where(and(eq(leaveBalances.userId, developer.userId), eq(leaveBalances.leaveTypeId, tracked.leaveTypeId), eq(leaveBalances.year, year))))[0]?.used ?? 0;
    await as(hr).post('/api/attendance/late-deductions').send({ userId: developer.userId, month, action: 'APPROVE' }).expect(400);
    await as(hr).post('/api/attendance/late-deductions').send({ userId: developer.userId, month, action: 'APPROVE', leaveTypeId: tracked.leaveTypeId }).expect(201);
    const usedAfter = (await db.select().from(leaveBalances).where(and(eq(leaveBalances.userId, developer.userId), eq(leaveBalances.leaveTypeId, tracked.leaveTypeId), eq(leaveBalances.year, year))))[0].used;
    expect(Number(usedAfter) - Number(usedBefore)).toBe(0.5);
    expect(await notes(developer, 'attendance-late-deduction')).toHaveLength(1);
    expect((await as(developer).get(`/api/attendance/me?month=${month}`).expect(200)).body.summary.lateDeductionDays).toBe(0.5);
    // Once decided it can't be deducted twice
    await as(hr).post('/api/attendance/late-deductions').send({ userId: developer.userId, month, action: 'APPROVE', leaveTypeId: tracked.leaveTypeId }).expect(409);

    // The 6th late again brings another half day; waiving it needs a reason and deducts nothing
    await as(hr).put(`/api/attendance/${developer.userId}/${days[0]}`).send({ checkIn: '11:00', reason: 'Machine re-checked' }).expect(200);
    await as(hr).post('/api/attendance/late-deductions').send({ userId: developer.userId, month, action: 'WAIVE' }).expect(400);
    await as(hr).post('/api/attendance/late-deductions').send({ userId: developer.userId, month, action: 'WAIVE', remarks: 'Traffic diversion that week' }).expect(201);
    const { body: done } = await as(hr).get(`/api/attendance/late-deductions?month=${month}`).expect(200);
    expect(done.lines.find((l: { userId: string }) => l.userId === developer.userId)).toMatchObject({ dueDays: 1, approvedDays: 0.5, waivedDays: 0.5, pendingDays: 0 });
    expect((await as(developer).get(`/api/attendance/me?month=${month}`).expect(200)).body.summary.lateDeductionDays).toBe(0.5);

    // Turned off
    await as(hr).put('/api/attendance/settings').send({ lateMarksPerHalfDay: 0 }).expect(200);
    expect((await as(hr).get(`/api/attendance?from=${month}-01&to=${days[6]}&userId=${developer.userId}`).expect(200)).body.summary.lateDeductionDays).toBe(0);
    await as(hr).put('/api/attendance/settings').send({ lateMarksPerHalfDay: 40 }).expect(400);
  });

  it('keeps settings configurable by HR only', async () => {
    await as(developer).put('/api/attendance/settings').send({ officeStart: '09:30' }).expect(403);
    await as(hr).put('/api/attendance/settings').send({ officeStart: '9:30' }).expect(400);
    const { body } = await as(hr).put('/api/attendance/settings').send({ officeStart: '09:30', lateGraceMinutes: 15, fullDayMinutes: 510 }).expect(200);
    expect(body).toMatchObject({ officeStart: '09:30', lateGraceMinutes: 15, fullDayMinutes: 510 });
    await as(hr).put('/api/attendance/settings').send({ halfDayMinutes: 600 }).expect(400);
  });
});
