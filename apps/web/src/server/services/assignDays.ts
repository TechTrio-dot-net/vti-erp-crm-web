import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { attendance, leaveApplications, leaveTypes, users, type AttendanceStatus, type HalfDaySession } from '../db/schema';
import { HttpError, isUuid } from '../lib/http';
import { addDays, isDateString, todayLocal } from '../lib/crm';
import { NO_PERSONAL_LEAVE_ROLES } from '../../lib/leaveRoles';
import { bumpSignal } from '../lib/realtime';
import { notifyUsers } from './activityService';
import { logChange, offDays, snapshot } from './attendance';
import { balancesFor, leavePolicy, leaveProfile, managedBy, recordAssignedLeave, type LeaveAccess } from './leave';

/**
 * Assigning days to an employee from Leave Management (and the attendance screens): any attendance status or leave,
 * asked for or not, for past dates too. Every account in User Master is listed, clients too, except Super Admin and Admin. HR, Admin and Super Admin
 * (attendance.manage or leave.approve_all) assign for everyone; managers (leave.approve_team) for the employees who
 * report to them or work in a department they head. Nobody assigns their own. Leave assigned here is an approved
 * leave application like any other: it comes off the balance, shows in the employee's leave history and can be
 * cancelled in Leave Management. A half day can also be recorded without taking leave.
 *
 * HR, Admin and Super Admin also mark coming days Absent, and remove such a mark again (CLEAR). Someone marked
 * absent who punches in after all becomes Present.
 */

export type AssignMark = 'PRESENT' | 'ABSENT' | 'LEAVE' | 'HALF_DAY' | 'WEEKLY_OFF' | 'HOLIDAY' | 'CLEAR';
const MARKS: AssignMark[] = ['PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY', 'WEEKLY_OFF', 'HOLIDAY', 'CLEAR'];
const LABELS: Record<AssignMark, string> = { PRESENT: 'Present', ABSENT: 'Absent', LEAVE: 'On Leave', HALF_DAY: 'Half Day', WEEKLY_OFF: 'Weekly Off', HOLIDAY: 'Holiday', CLEAR: 'Not absent' };
const MAX_DATES = 62;
const EARLIEST = '2000-01-01';

export type Assigner = LeaveAccess & { manage: boolean };

/** HR, Admin and Super Admin: may mark days Absent before they come */
const marksAhead = (by: Assigner) => by.manage || by.all;

/** Condition on users (u) for the employees this user sees in the list: never Super Admin or Admin */
function listedCondition(by: Assigner) {
  const scope = by.manage || by.all ? sql`true` : by.team ? managedBy(sql`u.id`, by.userId) : sql`false`;
  return sql`u.is_active AND u.role NOT IN (${sql.join(NO_PERSONAL_LEAVE_ROLES.map((r) => sql`${r}`), sql`, `)}) AND ${scope}`;
}

/** …and those they may assign days to: everyone listed but themself */
const assignableCondition = (by: Assigner) => sql`${listedCondition(by)} AND u.id <> ${by.userId}`;

export async function assignableUserIds(by: Assigner): Promise<string[]> {
  if (!by.manage && !by.team) return [];
  const { rows } = await db.execute<{ id: string }>(sql`SELECT u.id FROM users u WHERE ${assignableCondition(by)}`);
  return rows.map((r) => r.id);
}

/** The employee list in Leave Management (their own line shows, but someone else assigns it) */
export async function assignablePeople(by: Assigner) {
  if (!by.manage && !by.team) throw new HttpError(403, 'Only HR, admins and managers assign leave');
  // A manager's own line is listed too, though they are not in their own team
  const { rows } = await db.execute<{ id: string; name: string; role: string; designation: string | null; department: string | null }>(sql`
    SELECT u.id, u.name, COALESCE(r.name, replace(u.role, '_', ' ')) AS role, des.name AS designation, dep.name AS department
    FROM users u
    LEFT JOIN roles r ON r.slug = u.role
    LEFT JOIN employees e ON e.user_id = u.id
    LEFT JOIN departments dep ON dep.id = e.department_id
    LEFT JOIN designations des ON des.id = e.designation_id
    WHERE (${listedCondition(by)}) OR (u.id = ${by.userId} AND u.role NOT IN (${sql.join(NO_PERSONAL_LEAVE_ROLES.map((r) => sql`${r}`), sql`, `)}))
    ORDER BY u.name`);
  return rows.map((r) => ({ ...r, self: r.id === by.userId }));
}

async function assignable(by: Assigner, userId: unknown) {
  if (!isUuid(userId)) throw new HttpError(400, 'Choose an employee');
  const { rows } = await db.execute<{ id: string; name: string; role: string }>(sql`SELECT u.id, u.name, u.role FROM users u WHERE u.id = ${userId} AND ${assignableCondition(by)}`);
  if (!rows.length) throw new HttpError(403, 'You can’t assign attendance or leave for this employee');
  return rows[0];
}

type Executor = Pick<typeof db, 'select'>;

/** The dates between two days that a pending or approved leave already counts */
async function leaveDates(executor: Executor, userId: string, from: string, to: string) {
  const rows = await executor
    .select({ status: leaveApplications.status, leaveDays: leaveApplications.leaveDays, type: leaveTypes.name })
    .from(leaveApplications)
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveApplications.leaveTypeId))
    .where(and(eq(leaveApplications.userId, userId), inArray(leaveApplications.status, ['PENDING', 'APPROVED']), lte(leaveApplications.fromDate, to), gte(leaveApplications.toDate, from)));
  const out = new Map<string, { status: string; type: string }>();
  for (const r of rows) for (const d of r.leaveDays) out.set(d.date, { status: r.status, type: r.type });
  return out;
}

/** Everything the calendar needs for one employee's month: each day as it stands, and the leave they have left */
export async function assignCalendar(by: Assigner, userId: unknown, monthInput: unknown) {
  const person = await assignable(by, userId);
  const today = todayLocal();
  const month = typeof monthInput === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(monthInput) ? monthInput : today.slice(0, 7);
  const from = `${month}-01`;
  const to = addDays(`${addDays(`${month}-28`, 4).slice(0, 7)}-01`, -1);
  const rows = await db.select().from(attendance).where(and(eq(attendance.userId, person.id), gte(attendance.date, from), lte(attendance.date, to)));
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const offs = await offDays(from, to);
  const leaves = await leaveDates(db, person.id, from, to);
  const days = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const row = byDate.get(date);
    const leave = leaves.get(date);
    days.push({
      date,
      off: offs.get(date) ?? null,
      status: row?.status ?? null,
      punched: !!(row?.checkInAt || row?.checkOutAt),
      leave: leave ?? null,
    });
  }
  const types = await db.select({ id: leaveTypes.id, allowHalfDay: leaveTypes.allowHalfDay }).from(leaveTypes);
  const balances = (await balancesFor(person.id, Number(month.slice(0, 4)))).map((b) => ({ ...b, allowHalfDay: !!types.find((t) => t.id === b.leaveTypeId)?.allowHalfDay }));
  return { userId: person.id, name: person.name, month, today, days, leaveTypes: balances, absentAhead: marksAhead(by) };
}

export interface AssignInput {
  userId?: unknown;
  dates?: unknown;
  mark?: unknown;
  leaveTypeId?: unknown;
  halfDaySession?: unknown;
  reason?: unknown;
}

/**
 * Saves the chosen days in one transaction (all or nothing). Days a leave already covers are left as they are and
 * reported back; so are weekly offs and holidays for leave, and punched days for a full-day leave or an absence.
 */
export async function assignDays(by: Assigner, input: AssignInput) {
  const person = await assignable(by, input.userId);
  const mark = input.mark as AssignMark;
  if (!MARKS.includes(mark)) throw new HttpError(400, 'Choose what to mark the days');
  if (!Array.isArray(input.dates) || !input.dates.length || !input.dates.every(isDateString)) throw new HttpError(400, 'Choose at least one date');
  const dates = [...new Set(input.dates as string[])].sort();
  if (dates.length > MAX_DATES) throw new HttpError(400, `Choose at most ${MAX_DATES} days at a time`);
  const from = dates[0];
  const to = dates[dates.length - 1];
  const today = todayLocal();
  // A half day is leave only when a leave type is chosen
  const isLeave = mark === 'LEAVE' || (mark === 'HALF_DAY' && !!input.leaveTypeId);
  if (from < EARLIEST) throw new HttpError(400, 'Choose a later date');
  if (mark === 'CLEAR') {
    if (!marksAhead(by)) throw new HttpError(403, 'Only HR and admins remove an advance absence');
    if (from <= today) throw new HttpError(400, 'Only an absence marked for a coming day can be removed');
  } else if (!isLeave && to > today && !(mark === 'ABSENT' && marksAhead(by))) {
    throw new HttpError(400, mark === 'ABSENT' ? 'Only HR and admins mark a coming day absent' : 'Only leave or an absence can be assigned for a future date');
  }
  if (to > today && to > addDays(today, (await leavePolicy()).maxAdvanceDays)) throw new HttpError(400, 'That is too far ahead');
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';

  let type: typeof leaveTypes.$inferSelect | undefined;
  let session: HalfDaySession | null = null;
  if (isLeave) {
    if (!isUuid(input.leaveTypeId)) throw new HttpError(400, 'Choose the leave type');
    [type] = await db.select().from(leaveTypes).where(eq(leaveTypes.id, input.leaveTypeId)).limit(1);
    if (!type?.active) throw new HttpError(400, 'Choose a valid leave type');
    if (mark === 'HALF_DAY') {
      if (!type.allowHalfDay) throw new HttpError(400, `${type.name} can't be taken as a half day`);
      if (input.halfDaySession !== 'FIRST_HALF' && input.halfDaySession !== 'SECOND_HALF') throw new HttpError(400, 'Choose the first half or the second half');
      session = input.halfDaySession;
    }
    if (reason.length < 3) throw new HttpError(400, 'Write the reason for the leave');
  }

  const offs = await offDays(from, to);
  const profile = await leaveProfile(person.id);
  const [actor] = await db.select({ name: users.name }).from(users).where(eq(users.id, by.userId)).limit(1);
  const actorName = actor?.name ?? 'HR';

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'leave:' + person.id}))`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${person.id}`}))`);
    const rows = await tx.select().from(attendance).where(and(eq(attendance.userId, person.id), inArray(attendance.date, dates))).for('update');
    const byDate = new Map(rows.map((r) => [r.date, r]));
    const leaves = await leaveDates(tx, person.id, from, to);

    const skipped: Array<{ date: string; reason: string }> = [];
    const chosen: string[] = [];
    for (const date of dates) {
      const row = byDate.get(date);
      const why = (isLeave || (mark === 'ABSENT' && date > today)) && offs.has(date) ? (offs.get(date) === 'HOLIDAY' ? 'Holiday' : 'Weekly off')
        : leaves.has(date) ? (leaves.get(date)!.status === 'PENDING' ? 'Leave waiting for a decision' : 'Already on approved leave')
        : (mark === 'LEAVE' || mark === 'ABSENT') && (row?.checkInAt || row?.checkOutAt) ? 'Punched in that day'
        : mark === 'CLEAR' && (row?.status !== 'ABSENT' || row.checkInAt || row.checkOutAt) ? 'Not marked absent'
        : null;
      if (why) skipped.push({ date, reason: why });
      else chosen.push(date);
    }
    if (!chosen.length) return { saved: 0, skipped, applicationIds: [] as string[] };

    if (type) {
      const applications = await recordAssignedLeave(tx, {
        actorId: by.userId,
        userId: person.id,
        profile,
        type,
        halfDaySession: session,
        dates: chosen,
        offDates: new Set(offs.keys()),
        reason,
        remarks: `Assigned by ${actorName}`,
      });
      return { saved: chosen.length, skipped, applicationIds: applications };
    }

    if (mark === 'CLEAR') {
      for (const date of chosen) {
        const existing = byDate.get(date)!;
        await tx.delete(attendance).where(eq(attendance.id, existing.id));
        await logChange(tx, { attendanceId: null, userId: person.id, date, changedBy: by.userId, action: 'HR_CORRECTION', source: null, reason: reason || 'Advance absence removed', before: snapshot(existing), after: null });
      }
      return { saved: chosen.length, skipped, applicationIds: [] as string[] };
    }

    const status = mark as AttendanceStatus;
    const changing = chosen.filter((d) => byDate.get(d)?.status !== status);
    if (!reason && changing.some((d) => byDate.has(d))) throw new HttpError(400, 'Give a reason: some of these days already have a record');
    const now = new Date();
    for (const date of changing) {
      const existing = byDate.get(date);
      const set = { status, markedBy: by.userId, updatedBy: by.userId, updatedAt: now };
      const [row] = existing
        ? await tx.update(attendance).set(set).where(eq(attendance.id, existing.id)).returning()
        : await tx.insert(attendance).values({ userId: person.id, date, ...set }).returning();
      await logChange(tx, {
        attendanceId: row.id,
        userId: person.id,
        date,
        changedBy: by.userId,
        action: existing ? 'HR_CORRECTION' : 'HR_ENTRY',
        source: null,
        reason: reason || null,
        before: snapshot(existing ?? null),
        after: snapshot(row),
      });
    }
    return { saved: changing.length, skipped, applicationIds: [] as string[] };
  });

  // A client account has no leave or attendance pages to be told about
  if (result.saved && person.role !== 'CLIENT') {
    const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const period = from === to ? short(from) : `${short(from)} – ${short(to)}`;
    const label = LABELS[mark];
    const days = `${result.saved} day${result.saved === 1 ? '' : 's'}`;
    await notifyUsers([person.id], {
      title: type ? `${type.name} assigned to you` : mark === 'CLEAR' ? 'Absence removed' : `Attendance marked ${label}`,
      body: `${actorName} marked ${days} (${period}) as ${label}${type ? ` · ${type.name}` : ''}.${reason ? ` Reason: ${reason}` : ''}`,
      type: type ? 'leave-approved' : 'attendance-entered',
      link: type ? `/leave?application=${result.applicationIds[0]}` : `/attendance?date=${from}`,
      metadata: type ? { applicationId: result.applicationIds[0], popup: true } : { date: from },
    }).catch((err) => console.error('[Attendance] Notification failed:', (err as Error)?.message ?? err));
    await bumpSignal('attendance').catch(() => {});
    if (type) await bumpSignal('leave').catch(() => {});
  }
  return { saved: result.saved, skipped: result.skipped, name: person.name };
}
