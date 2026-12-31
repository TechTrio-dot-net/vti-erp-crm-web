import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';
import { attendance, departments, employees, leaveApplications, leaveBalances, leaveTypes } from '../src/server/db/schema';
import { addDays, todayLocal } from '../src/server/lib/crm';

const isSunday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;
/** The Monday at least `weeksBack` weeks ago: six working days, then a Sunday */
function pastMonday(weeksBack: number): string {
  let d = addDays(todayLocal(), -7 * weeksBack);
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 1) d = addDays(d, -1);
  return d;
}

describe('Attendance: assigning Present and leave to employees', () => {
  let superAdmin: Actor;
  let admin: Actor;
  let hr: Actor;
  let manager: Actor;
  let developer: Actor;
  let other: Actor;
  let casual: string;

  const rowsOf = (actor: Actor) => db.select().from(attendance).where(eq(attendance.userId, actor.userId)).orderBy(attendance.date);
  const appsOf = (actor: Actor) => db.select().from(leaveApplications).where(eq(leaveApplications.userId, actor.userId)).orderBy(leaveApplications.fromDate);
  const used = async (actor: Actor) =>
    (await db.select().from(leaveBalances).where(and(eq(leaveBalances.userId, actor.userId), eq(leaveBalances.leaveTypeId, casual)))).reduce((n, b) => n + b.used, 0);
  const assign = (by: Actor, to: Actor, body: Record<string, unknown>) => as(by).post('/api/attendance/assign').send({ userId: to.userId, ...body });

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    superAdmin = await actingAsRole('SUPER_ADMIN', { name: 'Super' });
    admin = await actingAsRole('ADMIN', { name: 'Admin' });
    hr = await actingAsRole('HR', { name: 'Harini HR' });
    manager = await actingAsRole('PROJECT_MANAGER', { name: 'Manish Manager' });
    developer = await actingAsRole('DEVELOPER', { name: 'Rahul Dev' });
    other = await actingAsRole('DEVELOPER', { name: 'Other Dev' });
    const [dept] = await db.insert(departments).values({ name: 'Development', managerId: manager.userId }).returning();
    await db.insert(employees).values({ name: 'Rahul Dev', userId: developer.userId, departmentId: dept.id });
    const [type] = await db.insert(leaveTypes).values({ code: 'CLT', name: 'Casual Test', annualQuota: 12, isPaid: true, allowHalfDay: true }).returning();
    casual = type.id;
  });

  it('lets Super Admin, Admin and HR assign anyone, a manager only their team, and nobody else', async () => {
    const day = pastMonday(2);
    for (const by of [superAdmin, admin, hr, manager]) await assign(by, developer, { dates: [day], mark: 'PRESENT', reason: 'Month end' }).expect(200);
    await assign(manager, other, { dates: [day], mark: 'PRESENT' }).expect(403);
    await assign(developer, other, { dates: [day], mark: 'PRESENT' }).expect(403);
    await assign(hr, hr, { dates: [day], mark: 'PRESENT' }).expect(403);
    const { body } = await as(manager).get(`/api/attendance?from=${day}&to=${day}`).expect(200);
    expect(body.assignable).toEqual([developer.userId]);
    await as(manager).get(`/api/attendance/assign?userId=${other.userId}`).expect(403);
  });

  it('marks a whole week Present, leaving approved leave alone', async () => {
    const monday = pastMonday(3);
    const dates = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
    await assign(hr, developer, { dates: [dates[2]], mark: 'LEAVE', leaveTypeId: casual, reason: 'Sick' }).expect(200);
    const { body } = await assign(hr, developer, { dates: dates.slice(0, 6), mark: 'PRESENT' }).expect(200);
    expect(body.saved).toBe(5);
    expect(body.skipped.map((s: { date: string }) => s.date)).toEqual([dates[2]]);
    expect((await rowsOf(developer)).map((r) => r.status)).toEqual(['PRESENT', 'PRESENT', 'LEAVE', 'PRESENT', 'PRESENT', 'PRESENT']);
    // Changing a recorded day needs a reason
    await assign(hr, developer, { dates: [dates[0]], mark: 'ABSENT' }).expect(400);
    await assign(hr, developer, { dates: [dates[0]], mark: 'ABSENT', reason: 'Wrong entry' }).expect(200);
  });

  it('records assigned leave as approved leave, taken off the balance and cancellable', async () => {
    const monday = pastMonday(3);
    // Friday, Saturday, (Sunday off), Monday are one leave; Wednesday is another
    const dates = [addDays(monday, 4), addDays(monday, 5), addDays(monday, 7), addDays(monday, 9)];
    expect(isSunday(addDays(monday, 6))).toBe(true);
    await assign(manager, developer, { dates, mark: 'LEAVE', leaveTypeId: casual, reason: 'Family function' }).expect(200);
    const apps = await appsOf(developer);
    expect(apps.map((a) => [a.status, a.totalDays, a.decidedBy])).toEqual([['APPROVED', 3, manager.userId], ['APPROVED', 1, manager.userId]]);
    expect(await used(developer)).toBe(4);
    await as(manager).post(`/api/leave/applications/${apps[1].id}/cancel`).send({ reason: 'Came in' }).expect(200);
    expect(await used(developer)).toBe(3);
    expect(await rowsOf(developer)).toHaveLength(3);
  });

  it('takes half days, future leave and balance limits into account', async () => {
    const day = pastMonday(2);
    await assign(hr, developer, { dates: [day], mark: 'HALF_DAY', leaveTypeId: casual, halfDaySession: 'FIRST_HALF', reason: 'Doctor' }).expect(200);
    expect(await used(developer)).toBe(0.5);
    let ahead = addDays(todayLocal(), 8);
    if (isSunday(ahead)) ahead = addDays(ahead, 1);
    await assign(hr, developer, { dates: [ahead], mark: 'PRESENT' }).expect(400);
    await assign(hr, developer, { dates: [ahead], mark: 'LEAVE', leaveTypeId: casual, reason: 'Planned' }).expect(200);
    const many = Array.from({ length: 30 }, (_, i) => addDays(pastMonday(12), i));
    await assign(hr, developer, { dates: many, mark: 'LEAVE', leaveTypeId: casual, reason: 'Too long' }).expect(409);
    expect(await used(developer)).toBe(1.5);
  });

  it('lists everyone but Super Admin and Admin, and records any attendance type on old dates', async () => {
    const client = await actingAsRole('CLIENT', { name: 'Dev Eng' });
    const { body } = await as(hr).get('/api/attendance/assign/people').expect(200);
    expect(body.map((p: { name: string }) => p.name)).toEqual(['Dev Eng', 'Harini HR', 'Manish Manager', 'Other Dev', 'Rahul Dev']);
    const old = addDays(pastMonday(80), 6); // a Sunday well over a year ago
    for (const mark of ['PRESENT', 'HALF_DAY', 'WEEKLY_OFF', 'HOLIDAY']) {
      await assign(hr, developer, { dates: [old], mark, reason: 'Back entry' }).expect(200);
      expect((await rowsOf(developer))[0].status).toBe(mark);
    }
    expect(await appsOf(developer)).toHaveLength(0);
    await assign(hr, client, { dates: [pastMonday(2)], mark: 'LEAVE', leaveTypeId: casual, reason: 'Away' }).expect(200);
  });

  it('lets HR and admins mark coming days absent, list them and remove them; managers cannot', async () => {
    const today = todayLocal();
    let ahead = addDays(today, 1);
    if (isSunday(ahead)) ahead = addDays(ahead, 1);
    await assign(manager, developer, { dates: [ahead], mark: 'ABSENT' }).expect(400);
    for (const by of [superAdmin, admin, hr]) await assign(by, developer, { dates: [ahead], mark: 'ABSENT' }).expect(200);

    const { body } = await as(hr).get(`/api/leave/absent?date=${ahead}`).expect(200);
    expect(body.rows.map((r: { name: string }) => r.name)).toEqual(['Rahul Dev']);
    expect(body.upcoming.map((r: { date: string }) => r.date)).toEqual([ahead]);
    await as(developer).get('/api/leave/absent').expect(403);

    await assign(manager, developer, { dates: [ahead], mark: 'CLEAR' }).expect(403);
    await assign(hr, developer, { dates: [today], mark: 'CLEAR' }).expect(400);
    const cleared = await assign(hr, developer, { dates: [ahead], mark: 'CLEAR' }).expect(200);
    expect(cleared.body.saved).toBe(1);
    expect(await rowsOf(developer)).toHaveLength(0);
  });

  it('counts those marked absent today on the dashboard', async () => {
    await assign(hr, developer, { dates: [todayLocal()], mark: 'ABSENT' }).expect(200);
    const { body } = await as(hr).get('/api/leave/overview').expect(200);
    expect(body.stats.absentToday).toBe(1);
  });
});
