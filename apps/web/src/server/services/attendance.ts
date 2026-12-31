import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../db/index';
import {
  attendance,
  attendanceChanges,
  attendanceLateDeductions,
  leaveHolidays,
  leaveTypes,
  roles,
  users,
  type AttendanceChangeAction,
  type AttendanceSnapshot,
  type AttendanceSource,
  type AttendanceStatus,
} from '../db/schema';
import { HttpError, isUuid } from '../lib/http';
import { APP_TIMEZONE, addDays, isDateString, todayLocal } from '../lib/crm';
import { getSetting, updateSettings } from '../erp/settings';
import { permissionsForRole, permissionsForRoles } from '../erp/context';
import { SUPER_ROLES, canPunch, isSuperRole } from '../lib/erpPermissions';
import { bumpSignal } from '../lib/realtime';
import { notifyUsers } from './activityService';
import { balancesFor, deductLeaveDays, leavePolicy, managedBy } from './leave';

/**
 * Attendance: employees punch in and out on their dashboard (server time, never their own clock); HR types in the
 * times from the office biometric machine and corrects records, always with a reason; every change is logged with
 * the times before and after (attendance_changes). Late arrival, early departure, missing punches, short days and
 * overtime are worked out from the times and the attendance settings, never stored, so a settings change applies
 * to every day straight away. One record per employee per day: the (user, date) unique index guarantees it.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const round1 = (n: number) => Math.round(n * 10) / 10;
type Row = typeof attendance.$inferSelect;

export const STATUSES: AttendanceStatus[] = ['PRESENT', 'ABSENT', 'HALF_DAY', 'LEAVE', 'WEEKLY_OFF', 'HOLIDAY'];
export const SOURCES: AttendanceSource[] = ['SELF', 'BIOMETRIC_HR', 'CORRECTION'];
/** A punch-in older than this without a punch-out is a missing punch-out, not a running (overnight) shift */
const OPEN_SESSION_HOURS = 20;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// ─── Access ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AttendanceAccess {
  userId: string;
  role: string;
  /** Punches in and out on their own dashboard */
  punch: boolean;
  /** Enters and corrects anyone's attendance and edits the attendance settings */
  manage: boolean;
  /** Sees every employee's attendance */
  viewAll: boolean;
  /** Sees the attendance of the employees who report to them or work in a department they head */
  viewTeam: boolean;
}

export async function attendanceAccess(user: { id: string; mainRole: string; roles: string[] }): Promise<AttendanceAccess> {
  const { role } = await permissionsForRole(user.mainRole);
  const { permissions, isSuperAdmin } = await permissionsForRoles(user.roles);
  const held = (slug: string) => isSuperAdmin || permissions.includes(slug);
  const manage = held('attendance.manage');
  const viewAll = manage || held('attendance.view_all');
  // A built-in employee role with no row in Roles & Permissions yet punches like every other employee
  const punch = canPunch(user.mainRole, permissions) || (!role && !isSuperRole(user.mainRole) && user.mainRole !== 'CLIENT');
  return { userId: user.id, role: user.mainRole, punch, manage, viewAll, viewTeam: viewAll || held('leave.approve_team') };
}

/** Holders of attendance.manage who get HR's attendance alerts (Super Admin and Management see the screens instead) */
async function attendanceManagers(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: users.id })
    .from(users)
    .innerJoin(roles, sql`${roles.slug} = ANY(${users.role} || ${users.extraRoles})`)
    .where(and(eq(users.isActive, true), sql`'attendance.manage' = ANY(${roles.permissions})`));
  return rows.map((r) => r.id).filter(Boolean);
}

// ─── Policy ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AttendancePolicy {
  officeStart: string;
  officeEnd: string;
  lateGraceMinutes: number;
  earlyGraceMinutes: number;
  fullDayMinutes: number;
  halfDayMinutes: number;
  defaultBreakMinutes: number;
  punchOutReminderMinutes: number;
  /** Every this many late arrivals in a month deduct half a day (3 → 3 lates = ½ day, 6 = 1 day); 0 turns it off */
  lateMarksPerHalfDay: number;
  timezone: string;
}

const KEYS: Record<Exclude<keyof AttendancePolicy, 'timezone'>, string> = {
  officeStart: 'attendance.office_start',
  officeEnd: 'attendance.office_end',
  lateGraceMinutes: 'attendance.late_grace_minutes',
  earlyGraceMinutes: 'attendance.early_grace_minutes',
  fullDayMinutes: 'attendance.full_day_minutes',
  halfDayMinutes: 'attendance.half_day_minutes',
  defaultBreakMinutes: 'attendance.default_break_minutes',
  punchOutReminderMinutes: 'attendance.punch_out_reminder_minutes',
  lateMarksPerHalfDay: 'attendance.late_marks_per_half_day',
};

const minutesSetting = async (key: string, fallback: number, max = 1440) => {
  const n = Number(await getSetting<unknown>(key, fallback));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, Math.round(n))) : fallback;
};
const timeSetting = async (key: string, fallback: string) => {
  const v = await getSetting<unknown>(key, fallback);
  return typeof v === 'string' && TIME_RE.test(v) ? v : fallback;
};

export async function attendancePolicy(): Promise<AttendancePolicy> {
  return {
    officeStart: await timeSetting(KEYS.officeStart, '10:30'),
    officeEnd: await timeSetting(KEYS.officeEnd, '19:00'),
    lateGraceMinutes: await minutesSetting(KEYS.lateGraceMinutes, 15),
    earlyGraceMinutes: await minutesSetting(KEYS.earlyGraceMinutes, 0),
    fullDayMinutes: await minutesSetting(KEYS.fullDayMinutes, 510),
    halfDayMinutes: await minutesSetting(KEYS.halfDayMinutes, 240),
    defaultBreakMinutes: await minutesSetting(KEYS.defaultBreakMinutes, 0),
    punchOutReminderMinutes: await minutesSetting(KEYS.punchOutReminderMinutes, 30),
    lateMarksPerHalfDay: await minutesSetting(KEYS.lateMarksPerHalfDay, 3, 31),
    timezone: APP_TIMEZONE,
  };
}

export async function updateAttendancePolicy(body: Record<string, unknown>): Promise<AttendancePolicy> {
  const values: Record<string, unknown> = {};
  for (const [field, key] of Object.entries(KEYS) as Array<[keyof typeof KEYS, string]>) {
    const v = body[field];
    if (v === undefined) continue;
    if (field === 'officeStart' || field === 'officeEnd') {
      if (typeof v !== 'string' || !TIME_RE.test(v)) throw new HttpError(400, 'Enter times as HH:MM (24-hour)');
      values[key] = v;
    } else {
      const n = Number(v);
      if (field === 'lateMarksPerHalfDay') {
        if (!Number.isInteger(n) || n < 0 || n > 31) throw new HttpError(400, 'Late arrivals per half-day deduction must be a whole number from 0 (off) to 31');
      } else if (!Number.isInteger(n) || n < 0 || n > 1440) throw new HttpError(400, 'Enter minutes as a whole number between 0 and 1440');
      values[key] = n;
    }
  }
  const next = { ...(await attendancePolicy()), ...Object.fromEntries(Object.entries(KEYS).filter(([, k]) => k in values).map(([f, k]) => [f, values[k]])) } as AttendancePolicy;
  if (next.halfDayMinutes > next.fullDayMinutes) throw new HttpError(400, 'The half-day minimum cannot be more than a full day');
  if (Object.keys(values).length) await updateSettings(values);
  return attendancePolicy();
}

// ─── Time in the company timezone ────────────────────────────────────────────────────────────────────────────────

function zoneOffsetMs(at: Date, zone = APP_TIMEZONE): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value])
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant of a wall-clock time (HH:MM) on a day, in the company timezone */
export function zonedInstant(day: string, time: string): Date {
  const [h, m] = time.split(':').map(Number);
  const guess = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), h, m);
  let at = new Date(guess - zoneOffsetMs(new Date(guess)));
  at = new Date(guess - zoneOffsetMs(at));
  return at;
}

/** HH:MM of an instant in the company timezone */
export function zonedTime(at: Date): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: APP_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

/** The company-timezone day of an instant */
export const zonedDay = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIMEZONE }).format(at);

const minutesBetween = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));
const clock = (minutes: number) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const timeOrDash = (iso: string | null) => (iso ? zonedTime(new Date(iso)) : '—');

// ─── Working out a day ───────────────────────────────────────────────────────────────────────────────────────────

export type AttendanceFlag = 'LATE' | 'LATE_DEDUCTION' | 'EARLY_DEPARTURE' | 'MISSING_PUNCH_IN' | 'MISSING_PUNCH_OUT' | 'SHORT_DAY' | 'OVERTIME' | 'PUNCH_ON_LEAVE';
export type DayStatus = AttendanceStatus | 'NOT_PUNCHED_IN' | 'WORKING' | 'MISSING_PUNCH_IN' | 'MISSING_PUNCH_OUT';

export interface DayFigures {
  /** What the day shows as: the recorded status, or what the punches say */
  dayStatus: DayStatus;
  flags: AttendanceFlag[];
  workedMinutes: number;
  breakMinutes: number;
  netMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  overtimeMinutes: number;
  /** A shift still running: the working-hours timer keeps going */
  open: boolean;
}

export interface DayContext {
  date: string;
  today: string;
  now: Date;
  /** Weekly off or holiday by the leave settings */
  offDay: 'WEEKLY_OFF' | 'HOLIDAY' | null;
  /** In the sales leave register (bdm_leaves) */
  onLeaveRegister?: boolean;
}

export function evaluateDay(
  row: Pick<Row, 'status' | 'checkInAt' | 'checkOutAt' | 'breakMinutes'> | null,
  ctx: DayContext,
  policy: AttendancePolicy
): DayFigures {
  const flags: AttendanceFlag[] = [];
  const checkIn = row?.checkInAt ?? null;
  const checkOut = row?.checkOutAt ?? null;
  const open = !!checkIn && !checkOut && ctx.now.getTime() - checkIn.getTime() < OPEN_SESSION_HOURS * 3_600_000;
  const workedMinutes = checkIn && checkOut ? minutesBetween(checkIn, checkOut) : checkIn && open ? minutesBetween(checkIn, ctx.now) : 0;
  const breakMinutes = Math.min(row?.breakMinutes ?? 0, workedMinutes);
  const netMinutes = Math.max(0, workedMinutes - breakMinutes);
  let lateMinutes = 0;
  let earlyMinutes = 0;
  let overtimeMinutes = 0;

  const working = row?.status !== 'LEAVE' && row?.status !== 'WEEKLY_OFF' && row?.status !== 'HOLIDAY' && !ctx.offDay;
  if (checkIn && working && row?.status !== 'HALF_DAY') {
    const start = zonedInstant(ctx.date, policy.officeStart);
    const late = minutesBetween(start, checkIn);
    if (late > policy.lateGraceMinutes) {
      lateMinutes = late;
      flags.push('LATE');
    }
  }
  if (checkIn && checkOut && working && row?.status !== 'HALF_DAY') {
    let end = zonedInstant(ctx.date, policy.officeEnd);
    // An office day that ends after midnight (overnight shift)
    if (policy.officeEnd <= policy.officeStart) end = zonedInstant(addDays(ctx.date, 1), policy.officeEnd);
    const early = minutesBetween(checkOut, end);
    if (early > policy.earlyGraceMinutes) {
      earlyMinutes = early;
      flags.push('EARLY_DEPARTURE');
    }
  }
  if (checkIn && checkOut && netMinutes > policy.fullDayMinutes) {
    overtimeMinutes = netMinutes - policy.fullDayMinutes;
    flags.push('OVERTIME');
  }
  if (checkIn && checkOut && working && row?.status !== 'HALF_DAY' && netMinutes < policy.halfDayMinutes) flags.push('SHORT_DAY');
  if (row?.status === 'LEAVE' && (checkIn || checkOut)) flags.push('PUNCH_ON_LEAVE');

  let dayStatus: DayStatus;
  if (checkOut && !checkIn) {
    dayStatus = 'MISSING_PUNCH_IN';
    flags.push('MISSING_PUNCH_IN');
  } else if (checkIn && !checkOut && !open) {
    dayStatus = 'MISSING_PUNCH_OUT';
    flags.push('MISSING_PUNCH_OUT');
  } else if (row?.status) {
    dayStatus = open && row.status === 'PRESENT' ? 'WORKING' : row.status;
  } else if (ctx.onLeaveRegister) {
    dayStatus = 'LEAVE';
  } else if (ctx.offDay) {
    dayStatus = ctx.offDay;
  } else if (ctx.date >= ctx.today) {
    // The working day isn't over: nobody is marked absent while it is still going
    dayStatus = 'NOT_PUNCHED_IN';
  } else {
    dayStatus = 'ABSENT';
  }
  return { dayStatus, flags, workedMinutes, breakMinutes, netMinutes, lateMinutes, earlyMinutes, overtimeMinutes, open };
}

/** Weekly offs and holidays between two days, by the leave settings */
// ─── Late-arrival deductions ─────────────────────────────────────────────────────────────────────────────────────

export interface LateTally {
  /** Late arrivals in the month up to the period's end */
  late: number;
  /** Days deducted for them: ½ for every lateMarksPerHalfDay lates */
  deductionDays: number;
}

/** Days deducted for `late` late arrivals in a month */
export const lateDeduction = (late: number, policy: AttendancePolicy) =>
  policy.lateMarksPerHalfDay > 0 ? Math.floor(late / policy.lateMarksPerHalfDay) * 0.5 : 0;

const monthKey = (userId: string, date: string) => `${userId}:${date.slice(0, 7)}`;

/**
 * Late arrivals counted per employee per calendar month, from the punches as they now stand (an HR correction
 * re-counts them): each month's tally up to `to`, and the days on which a deduction fell (the 3rd, 6th, … late).
 * Deductions are worked out, never stored, so they always match the punches.
 */
export async function lateTallies(userIds: string[], from: string, to: string, policy: AttendancePolicy) {
  const tallies = new Map<string, LateTally>();
  const deductionDays = new Set<string>();
  if (!userIds.length) return { tallies, deductionDays };
  const start = `${from.slice(0, 7)}-01`;
  const rows = await db
    .select({ userId: attendance.userId, date: attendance.date, status: attendance.status, checkInAt: attendance.checkInAt, checkOutAt: attendance.checkOutAt, breakMinutes: attendance.breakMinutes })
    .from(attendance)
    .where(and(inArray(attendance.userId, userIds), gte(attendance.date, start), lte(attendance.date, to), isNotNull(attendance.checkInAt)))
    .orderBy(attendance.date);
  const offs = await offDays(start, to);
  const today = todayLocal();
  const now = new Date();
  for (const row of rows) {
    if (!evaluateDay(row, { date: row.date, today, now, offDay: offs.get(row.date) ?? null }, policy).flags.includes('LATE')) continue;
    const key = monthKey(row.userId, row.date);
    const t = tallies.get(key) ?? { late: 0, deductionDays: 0 };
    t.late += 1;
    t.deductionDays = lateDeduction(t.late, policy);
    tallies.set(key, t);
    if (policy.lateMarksPerHalfDay > 0 && t.late % policy.lateMarksPerHalfDay === 0) deductionDays.add(`${row.userId}:${row.date}`);
  }
  return { tallies, deductionDays };
}

/** The months from..to touches, as YYYY-MM */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addDays(`${m}-28`, 4).slice(0, 7)) out.push(m);
  return out;
}

/** Total deducted days and lates for the given users over the months the period touches */
export function sumTallies(tallies: Map<string, LateTally>, userIds: string[], from: string, to: string) {
  let late = 0;
  let deductionDays = 0;
  for (const u of userIds) for (const m of monthsBetween(from, to)) {
    const t = tallies.get(`${u}:${m}`);
    if (t) { late += t.late; deductionDays += t.deductionDays; }
  }
  return { late, deductionDays };
}

/** Days HR has already decided (approved or waived) per employee per month */
export async function decidedDeductions(userIds: string[], months: string[]) {
  const out = new Map<string, { approved: number; waived: number }>();
  if (!userIds.length || !months.length) return out;
  const rows = await db
    .select({ userId: attendanceLateDeductions.userId, month: attendanceLateDeductions.month, status: attendanceLateDeductions.status, days: attendanceLateDeductions.days })
    .from(attendanceLateDeductions)
    .where(and(inArray(attendanceLateDeductions.userId, userIds), inArray(attendanceLateDeductions.month, months)));
  for (const r of rows) {
    const key = `${r.userId}:${r.month}`;
    const t = out.get(key) ?? { approved: 0, waived: 0 };
    if (r.status === 'APPROVED') t.approved += Number(r.days);
    else t.waived += Number(r.days);
    out.set(key, t);
  }
  return out;
}

/** After a late punch-in that brings a deduction (the 3rd, 6th, … late this month): HR is asked to review it */
async function noticeLateDeduction(userId: string, date: string, policy: AttendancePolicy) {
  if (policy.lateMarksPerHalfDay <= 0) return;
  const { tallies, deductionDays } = await lateTallies([userId], date, date, policy);
  if (!deductionDays.has(`${userId}:${date}`)) return;
  const t = tallies.get(monthKey(userId, date))!;
  const [person] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  const month = new Intl.DateTimeFormat('en-IN', { month: 'long', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));
  await notifyUsers(await attendanceManagers(), {
    title: `${person?.name ?? 'An employee'} was late ${t.late} times in ${month}`,
    body: `${t.deductionDays} day${t.deductionDays === 1 ? '' : 's'} of leave due for late arrivals. Approve or waive it in Attendance → Late Deductions.`,
    type: 'attendance-review',
    link: `/attendance?tab=late&month=${date.slice(0, 7)}`,
    dedupeKey: `attendance-late-deduction:${userId}:${date.slice(0, 7)}:${t.late}`,
  });
}

export interface LateDeductionLine {
  userId: string;
  name: string;
  department: string | null;
  designation: string | null;
  lateCount: number;
  dueDays: number;
  approvedDays: number;
  waivedDays: number;
  pendingDays: number;
  decisions: Array<{ id: string; status: 'APPROVED' | 'WAIVED'; days: number; lateCount: number; leaveType: string | null; remarks: string | null; decidedBy: string | null; createdAt: Date }>;
  balances: Array<{ leaveTypeId: string; name: string; isPaid: boolean; available: number | null }>;
}

const isMonth = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const monthEnd = (month: string) => addDays(`${addDays(`${month}-28`, 4).slice(0, 7)}-01`, -1);

/**
 * HR's review of a month's late-arrival deductions: every employee late at least once, what the punches add up
 * to, what HR already approved or waived, what is still due, and their leave balances to deduct from
 */
export async function lateDeductionReview(access: AttendanceAccess, monthInput: unknown): Promise<{ month: string; perHalfDay: number; lines: LateDeductionLine[] }> {
  if (!access.manage) throw new HttpError(403, 'Only HR, Admin and Super Admin review late deductions');
  const month = isMonth(monthInput) ? monthInput : todayLocal().slice(0, 7);
  const policy = await attendancePolicy();
  const to = monthEnd(month) < todayLocal() ? monthEnd(month) : todayLocal();
  const people = await db.execute<{ id: string; name: string; department: string | null; designation: string | null }>(sql`
    SELECT u.id, u.name, dep.name AS department, des.name AS designation
    FROM users u
    LEFT JOIN employees e ON e.user_id = u.id
    LEFT JOIN departments dep ON dep.id = e.department_id
    LEFT JOIN designations des ON des.id = e.designation_id
    WHERE u.is_active AND ${keepsAttendance}`);
  const ids = people.rows.map((p) => p.id);
  if (`${month}-01` > todayLocal()) return { month, perHalfDay: policy.lateMarksPerHalfDay, lines: [] };
  const { tallies } = await lateTallies(ids, `${month}-01`, to, policy);
  const decidedRows = ids.length
    ? await db
        .select({
          id: attendanceLateDeductions.id, userId: attendanceLateDeductions.userId, status: attendanceLateDeductions.status, days: attendanceLateDeductions.days,
          lateCount: attendanceLateDeductions.lateCount, remarks: attendanceLateDeductions.remarks, createdAt: attendanceLateDeductions.createdAt,
          leaveType: leaveTypes.name, decidedBy: users.name,
        })
        .from(attendanceLateDeductions)
        .leftJoin(leaveTypes, eq(leaveTypes.id, attendanceLateDeductions.leaveTypeId))
        .leftJoin(users, eq(users.id, attendanceLateDeductions.decidedBy))
        .where(eq(attendanceLateDeductions.month, month))
        .orderBy(desc(attendanceLateDeductions.createdAt))
    : [];
  const year = Number(month.slice(0, 4));
  const lines: LateDeductionLine[] = [];
  for (const p of people.rows) {
    const t = tallies.get(`${p.id}:${month}`);
    const decisions = decidedRows.filter((d) => d.userId === p.id).map(({ userId: _u, ...d }) => ({ ...d, days: Number(d.days) }));
    if (!t && !decisions.length) continue;
    const approvedDays = round1(decisions.filter((d) => d.status === 'APPROVED').reduce((n, d) => n + d.days, 0));
    const waivedDays = round1(decisions.filter((d) => d.status === 'WAIVED').reduce((n, d) => n + d.days, 0));
    const dueDays = t?.deductionDays ?? 0;
    const pendingDays = Math.max(0, round1(dueDays - approvedDays - waivedDays));
    const balances = pendingDays
      ? (await balancesFor(p.id, year)).map((b) => ({ leaveTypeId: b.leaveTypeId, name: b.name, isPaid: b.isPaid, available: b.available }))
      : [];
    lines.push({ userId: p.id, name: p.name, department: p.department, designation: p.designation, lateCount: t?.late ?? 0, dueDays, approvedDays, waivedDays, pendingDays, decisions, balances });
  }
  lines.sort((a, b) => b.pendingDays - a.pendingDays || a.name.localeCompare(b.name));
  return { month, perHalfDay: policy.lateMarksPerHalfDay, lines };
}

/**
 * HR approves a month's due late deduction (the days come off the chosen leave balance and the employee is told)
 * or waives it. Only what is still due can be decided, once.
 */
export async function decideLateDeduction(access: AttendanceAccess, body: Record<string, unknown>) {
  if (!access.manage) throw new HttpError(403, 'Only HR, Admin and Super Admin decide late deductions');
  const { userId, month, action } = body;
  if (!isUuid(userId)) throw new HttpError(400, 'Choose an employee');
  if (!isMonth(month)) throw new HttpError(400, 'Choose a month');
  if (action !== 'APPROVE' && action !== 'WAIVE') throw new HttpError(400, 'Approve or waive the deduction');
  const remarks = typeof body.remarks === 'string' && body.remarks.trim() ? body.remarks.trim().slice(0, 500) : null;
  if (action === 'WAIVE' && !remarks) throw new HttpError(400, 'Give a reason for waiving the deduction');
  const leaveTypeId = action === 'APPROVE' ? body.leaveTypeId : null;
  if (action === 'APPROVE' && !isUuid(leaveTypeId)) throw new HttpError(400, 'Choose the leave to deduct from');
  const policy = await attendancePolicy();
  const year = Number(month.slice(0, 4));

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`late-deduction:${userId}:${month}`}))`);
    const to = monthEnd(month) < todayLocal() ? monthEnd(month) : todayLocal();
    const { tallies } = await lateTallies([userId], `${month}-01`, to, policy);
    const t = tallies.get(`${userId}:${month}`);
    const decided = await tx
      .select({ days: attendanceLateDeductions.days })
      .from(attendanceLateDeductions)
      .where(and(eq(attendanceLateDeductions.userId, userId), eq(attendanceLateDeductions.month, month)));
    const pending = round1((t?.deductionDays ?? 0) - decided.reduce((n, d) => n + Number(d.days), 0));
    if (pending <= 0) throw new HttpError(409, 'Nothing is due for this month. The page has been refreshed.');
    let typeName: string | null = null;
    if (action === 'APPROVE') {
      const balance = (await balancesFor(userId, year, tx)).find((b) => b.leaveTypeId === leaveTypeId);
      if (!balance) throw new HttpError(400, 'Choose an active leave type');
      if (balance.available !== null && balance.available < pending) {
        throw new HttpError(409, `Only ${balance.available} day${balance.available === 1 ? '' : 's'} of ${balance.name} left. Choose another leave type.`);
      }
      typeName = balance.name;
      await deductLeaveDays(tx, userId, leaveTypeId as string, year, pending);
    }
    const [row] = await tx
      .insert(attendanceLateDeductions)
      .values({ userId, month, lateCount: t?.late ?? 0, days: pending, status: action === 'APPROVE' ? 'APPROVED' : 'WAIVED', leaveTypeId: (leaveTypeId as string | null) ?? null, remarks, decidedBy: access.userId })
      .returning();
    return { row, typeName, late: t?.late ?? 0 };
  });

  if (action === 'APPROVE') {
    const monthName = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`));
    const days = result.row.days === 0.5 ? 'Half a day' : `${result.row.days} days`;
    await notifyUsers([userId], {
      title: `${days} of ${result.typeName} deducted for late arrivals`,
      body: `You were late ${result.late} times in ${monthName}. Every ${policy.lateMarksPerHalfDay} late arrivals count as half a day of leave.${remarks ? ` HR: ${remarks}` : ''}`,
      type: 'attendance-late-deduction',
      link: `/attendance?tab=mine`,
      dedupeKey: `attendance-late-deducted:${result.row.id}`,
      metadata: { month, days: result.row.days, lateCount: result.late },
    });
  }
  bumpSignal('attendance');
  bumpSignal('leave');
  return result.row;
}

export async function offDays(from: string, to: string): Promise<Map<string, 'WEEKLY_OFF' | 'HOLIDAY'>> {
  const { weeklyOffs } = await leavePolicy();
  const holidays = await db.select({ date: leaveHolidays.date }).from(leaveHolidays).where(and(gte(leaveHolidays.date, from), lte(leaveHolidays.date, to)));
  const out = new Map<string, 'WEEKLY_OFF' | 'HOLIDAY'>();
  for (const h of holidays) out.set(h.date, 'HOLIDAY');
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (!out.has(d) && weeklyOffs.includes(new Date(`${d}T00:00:00Z`).getUTCDay())) out.set(d, 'WEEKLY_OFF');
  }
  return out;
}

// ─── Change log ──────────────────────────────────────────────────────────────────────────────────────────────────

export const snapshot = (row: Pick<Row, 'checkInAt' | 'checkOutAt' | 'breakMinutes' | 'status' | 'note'> | null): AttendanceSnapshot | null =>
  row
    ? { checkInAt: row.checkInAt?.toISOString() ?? null, checkOutAt: row.checkOutAt?.toISOString() ?? null, breakMinutes: row.breakMinutes, status: row.status, note: row.note }
    : null;

export async function logChange(
  tx: Tx,
  entry: { attendanceId: string | null; userId: string; date: string; changedBy: string; action: AttendanceChangeAction; source: AttendanceSource | null; reason: string | null; before: AttendanceSnapshot | null; after: AttendanceSnapshot | null }
) {
  await tx.insert(attendanceChanges).values(entry);
}

export async function changesFor(userId: string, date: string) {
  const changer = sql<string | null>`(SELECT name FROM users WHERE id = ${attendanceChanges.changedBy})`;
  return db
    .select({
      id: attendanceChanges.id,
      action: attendanceChanges.action,
      source: attendanceChanges.source,
      reason: attendanceChanges.reason,
      before: attendanceChanges.before,
      after: attendanceChanges.after,
      changedBy: attendanceChanges.changedBy,
      changedByName: changer,
      createdAt: attendanceChanges.createdAt,
    })
    .from(attendanceChanges)
    .where(and(eq(attendanceChanges.userId, userId), eq(attendanceChanges.date, date)))
    .orderBy(desc(attendanceChanges.createdAt));
}

// ─── The employee's own punches ──────────────────────────────────────────────────────────────────────────────────

function requirePunch(access: AttendanceAccess) {
  if (!access.punch) {
    throw new HttpError(403, isSuperRole(access.role) ? 'Super Admin and Management do not punch in or out' : 'Your role does not punch in and out');
  }
}

/** A punch-in still running: from today, or from yesterday for a shift that runs past midnight */
async function openSession(executor: Pick<typeof db, 'select'>, userId: string, now = new Date()): Promise<Row | null> {
  const [row] = await executor
    .select()
    .from(attendance)
    .where(
      and(
        eq(attendance.userId, userId),
        gte(attendance.date, addDays(todayLocal(), -1)),
        isNotNull(attendance.checkInAt),
        isNull(attendance.checkOutAt),
        sql`${attendance.checkInAt} > ${new Date(now.getTime() - OPEN_SESSION_HOURS * 3_600_000)}`
      )
    )
    .orderBy(desc(attendance.checkInAt))
    .limit(1);
  return row ?? null;
}

export async function punchIn(access: AttendanceAccess) {
  requirePunch(access);
  const today = todayLocal();
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    // Locks the user's row for the day (or the empty slot) so two clicks never make two punches
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${access.userId}`}))`);
    const running = await openSession(tx, access.userId, now);
    if (running) {
      throw new HttpError(409, running.date === today ? 'You are already punched in' : `You are still punched in since ${zonedTime(running.checkInAt!)} yesterday. Punch out first.`);
    }
    const [existing] = await tx.select().from(attendance).where(and(eq(attendance.userId, access.userId), eq(attendance.date, today))).limit(1);
    if (existing?.checkInAt) throw new HttpError(409, existing.checkOutAt ? 'You have already punched in and out today' : 'You are already punched in');
    const policy = await attendancePolicy();
    let row: Row;
    if (existing) {
      // Keeps a status set by an approved leave (Half Day, On Leave) or by HR; an empty working day becomes Present
      [row] = await tx
        .update(attendance)
        .set({
          checkInAt: now,
          checkInSource: 'SELF',
          status: existing.status === 'ABSENT' ? 'PRESENT' : existing.status,
          breakMinutes: existing.breakMinutes || policy.defaultBreakMinutes,
          updatedBy: access.userId,
          updatedAt: now,
        })
        .where(eq(attendance.id, existing.id))
        .returning();
    } else {
      [row] = await tx
        .insert(attendance)
        .values({ userId: access.userId, date: today, checkInAt: now, checkInSource: 'SELF', status: 'PRESENT', breakMinutes: policy.defaultBreakMinutes, updatedBy: access.userId })
        .returning();
    }
    await logChange(tx, { attendanceId: row.id, userId: access.userId, date: today, changedBy: access.userId, action: 'PUNCH_IN', source: 'SELF', reason: null, before: snapshot(existing ?? null), after: snapshot(row) });
    return { row, onLeave: existing?.status === 'LEAVE' };
  });
  const time = zonedTime(now);
  await noticeLateDeduction(access.userId, today, await attendancePolicy()).catch(() => {});
  await notifyUsers([access.userId], { title: `Punched in at ${time}`, body: `Your attendance for ${shortDay(today)} is recorded.`, type: 'attendance-punched-in', link: '/attendance', dedupeKey: `attendance-in:${today}` });
  if (result.onLeave) await flagLeaveDiscrepancy(access.userId, today, `punched in at ${time}`);
  await bumpSignal('attendance').catch(() => {});
  return result.row;
}

export async function punchOut(access: AttendanceAccess) {
  requirePunch(access);
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${access.userId}`}))`);
    const running = await openSession(tx, access.userId, now);
    if (!running) {
      const [done] = await tx.select({ id: attendance.id }).from(attendance).where(and(eq(attendance.userId, access.userId), eq(attendance.date, todayLocal()), isNotNull(attendance.checkOutAt))).limit(1);
      throw new HttpError(409, done ? 'You have already punched out today' : 'Punch in first');
    }
    const [row] = await tx
      .update(attendance)
      .set({ checkOutAt: now, checkOutSource: 'SELF', updatedBy: access.userId, updatedAt: now })
      .where(and(eq(attendance.id, running.id), isNull(attendance.checkOutAt)))
      .returning();
    if (!row) throw new HttpError(409, 'You have already punched out');
    await logChange(tx, { attendanceId: row.id, userId: access.userId, date: row.date, changedBy: access.userId, action: 'PUNCH_OUT', source: 'SELF', reason: null, before: snapshot(running), after: snapshot(row) });
    return row;
  });
  const policy = await attendancePolicy();
  const figures = evaluateDay(result, { date: result.date, today: todayLocal(), now, offDay: null }, policy);
  await notifyUsers([access.userId], {
    title: `Punched out at ${zonedTime(now)}`,
    body: `Worked ${clock(figures.netMinutes)}${figures.breakMinutes ? ` after a ${figures.breakMinutes}-minute break` : ''} on ${shortDay(result.date)}.`,
    type: 'attendance-punched-out',
    link: '/attendance',
    dedupeKey: `attendance-out:${result.date}`,
  });
  if (result.status === 'LEAVE') await flagLeaveDiscrepancy(access.userId, result.date, `punched out at ${zonedTime(now)}`);
  await bumpSignal('attendance').catch(() => {});
  return result;
}

/** A punch on a day of approved leave: HR reviews it */
async function flagLeaveDiscrepancy(userId: string, date: string, what: string) {
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
  await notifyUsers(await attendanceManagers(), {
    title: 'Attendance discrepancy',
    body: `${u?.name ?? 'An employee'} ${what} on ${shortDay(date)}, a day of approved leave. Please review.`,
    type: 'attendance-discrepancy',
    link: `/attendance?tab=manage&date=${date}&userId=${userId}`,
    dedupeKey: `attendance-leave-punch:${userId}:${date}`,
    metadata: { userId, date },
  });
}

/** Reminds an employee still punched in after the end of the day (once a day), when they open the app */
export async function remindPunchOut(userId: string, row: Row | null, policy: AttendancePolicy, now = new Date()) {
  if (!row?.checkInAt || row.checkOutAt) return;
  let end = zonedInstant(row.date, policy.officeEnd);
  if (policy.officeEnd <= policy.officeStart) end = zonedInstant(addDays(row.date, 1), policy.officeEnd);
  if (now.getTime() < end.getTime() + policy.punchOutReminderMinutes * 60_000) return;
  await notifyUsers([userId], {
    title: 'Don’t forget to punch out',
    body: `You punched in at ${zonedTime(row.checkInAt)} on ${shortDay(row.date)} and haven’t punched out yet.`,
    type: 'attendance-punch-out-reminder',
    link: '/attendance',
    dedupeKey: `attendance-punch-out-reminder:${row.date}`,
  });
}

// ─── HR entry and correction ─────────────────────────────────────────────────────────────────────────────────────

export interface EntryInput {
  userId?: unknown;
  date?: unknown;
  /** HH:MM in the company timezone; null or '' clears it; left out keeps it */
  checkIn?: unknown;
  checkOut?: unknown;
  breakMinutes?: unknown;
  status?: unknown;
  note?: unknown;
  reason?: unknown;
  /** Source of new times: the biometric machine (default) or a manual correction */
  source?: unknown;
  /** The record's updatedAt as the screen saw it: a record changed since is refused (409) */
  expectedUpdatedAt?: unknown;
}

const reasonText = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 500) : '');

function parseTime(v: unknown, field: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !TIME_RE.test(v)) throw new HttpError(400, `Enter the ${field} as HH:MM (24-hour)`);
  return v;
}

/**
 * Saves one or more days in a single transaction (all or nothing): new records, and corrections of existing ones.
 * Changing an existing record needs a reason. A punch-out earlier than the punch-in is the next morning
 * (overnight shift). Returns what changed per entry; the employee is told about every entry and correction.
 */
export async function saveEntries(access: AttendanceAccess, inputs: EntryInput[]) {
  if (!access.manage) throw new HttpError(403, 'Only HR, Admin and Super Admin enter attendance');
  if (!Array.isArray(inputs) || inputs.length === 0) throw new HttpError(400, 'Nothing to save');
  if (inputs.length > 300) throw new HttpError(400, 'Save at most 300 entries at a time');
  const today = todayLocal();
  const policy = await attendancePolicy();
  const now = new Date();
  const seen = new Set<string>();

  const parsed = inputs.map((input, i) => {
    const where = inputs.length > 1 ? ` (row ${i + 1})` : '';
    if (!isUuid(input.userId)) throw new HttpError(400, `Choose an employee${where}`);
    if (!isDateString(input.date)) throw new HttpError(400, `Choose a date${where}`);
    if (input.date > today) throw new HttpError(400, `Attendance can't be entered for a future date${where}`);
    const key = `${input.userId}:${input.date}`;
    if (seen.has(key)) throw new HttpError(400, `The same employee and date appear twice${where}`);
    seen.add(key);
    const status = input.status === undefined || input.status === null || input.status === '' ? undefined : (input.status as AttendanceStatus);
    if (status !== undefined && !STATUSES.includes(status)) throw new HttpError(400, `Choose a valid status${where}`);
    let breakMinutes: number | undefined;
    if (input.breakMinutes !== undefined && input.breakMinutes !== null && input.breakMinutes !== '') {
      breakMinutes = Number(input.breakMinutes);
      if (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes > 720) throw new HttpError(400, `Break must be 0–720 minutes${where}`);
    }
    const source = input.source === 'CORRECTION' ? 'CORRECTION' : 'BIOMETRIC_HR';
    return {
      userId: input.userId,
      date: input.date,
      checkIn: parseTime(input.checkIn, `punch-in time${where}`),
      checkOut: parseTime(input.checkOut, `punch-out time${where}`),
      breakMinutes,
      status,
      note: typeof input.note === 'string' ? input.note.trim().slice(0, 500) || null : undefined,
      reason: reasonText(input.reason),
      source: source as AttendanceSource,
      expectedUpdatedAt: typeof input.expectedUpdatedAt === 'string' ? input.expectedUpdatedAt : null,
      where,
    };
  });

  const known = await db.select({ id: users.id, name: users.name, role: users.role }).from(users).where(inArray(users.id, [...new Set(parsed.map((p) => p.userId))]));
  const names = new Map(known.map((u) => [u.id, u.name]));
  for (const p of parsed) {
    const u = known.find((k) => k.id === p.userId);
    if (!u || u.role === 'CLIENT') throw new HttpError(404, `Employee not found${p.where}`);
  }

  const results = await db.transaction(async (tx) => {
    const out: Array<{ userId: string; date: string; created: boolean; changed: boolean; before: AttendanceSnapshot | null; after: AttendanceSnapshot; reason: string | null; row: Row }> = [];
    for (const p of parsed) {
      const [existing] = await tx.select().from(attendance).where(and(eq(attendance.userId, p.userId), eq(attendance.date, p.date))).for('update').limit(1);
      if (existing && p.expectedUpdatedAt && new Date(p.expectedUpdatedAt).getTime() !== existing.updatedAt.getTime()) {
        throw new HttpError(409, `${names.get(p.userId)}'s attendance for ${shortDay(p.date)} was changed by someone else. The table has been refreshed${p.where}.`);
      }
      if (!existing && p.expectedUpdatedAt) {
        throw new HttpError(409, `${names.get(p.userId)}'s attendance for ${shortDay(p.date)} was removed. The table has been refreshed${p.where}.`);
      }
      const checkInAt = p.checkIn === undefined ? existing?.checkInAt ?? null : p.checkIn === null ? null : zonedInstant(p.date, p.checkIn);
      let checkOutAt = p.checkOut === undefined ? existing?.checkOutAt ?? null : p.checkOut === null ? null : zonedInstant(p.date, p.checkOut);
      // Punched out after midnight: an overnight shift, never negative hours
      if (checkInAt && checkOutAt && p.checkOut && checkOutAt <= checkInAt) checkOutAt = zonedInstant(addDays(p.date, 1), p.checkOut);
      if (checkInAt && checkOutAt && checkOutAt.getTime() - checkInAt.getTime() > 24 * 3_600_000) throw new HttpError(400, `A shift can't be longer than 24 hours${p.where}`);
      if ((checkInAt && checkInAt > now) || (checkOutAt && checkOutAt > now)) throw new HttpError(400, `${names.get(p.userId)}'s times for ${shortDay(p.date)} haven't happened yet${p.where}`);
      const status: AttendanceStatus = p.status ?? existing?.status ?? (checkInAt || checkOutAt ? 'PRESENT' : 'ABSENT');
      const breakMinutes = p.breakMinutes ?? existing?.breakMinutes ?? (checkInAt ? policy.defaultBreakMinutes : 0);
      const note = p.note === undefined ? existing?.note ?? null : p.note;
      const timeChanged = (a: Date | null | undefined, b: Date | null) => (a?.getTime() ?? null) !== (b?.getTime() ?? null);
      const inChanged = timeChanged(existing?.checkInAt, checkInAt);
      const outChanged = timeChanged(existing?.checkOutAt, checkOutAt);
      const changed = !existing || inChanged || outChanged || existing.breakMinutes !== breakMinutes || existing.status !== status || (existing.note ?? null) !== note;
      if (!changed) continue;
      if (existing && !p.reason) throw new HttpError(400, `Give a reason for changing ${names.get(p.userId)}'s attendance for ${shortDay(p.date)}${p.where}`);
      // A new time comes from the chosen source; replacing a recorded one is a correction
      const sourceFor = (had: Date | null | undefined, now: Date | null, prev: AttendanceSource | null | undefined) =>
        !now ? null : !timeChanged(had, now) ? prev ?? null : had ? 'CORRECTION' : p.source;
      const set = {
        checkInAt,
        checkOutAt,
        checkInSource: sourceFor(existing?.checkInAt, checkInAt, existing?.checkInSource) as AttendanceSource | null,
        checkOutSource: sourceFor(existing?.checkOutAt, checkOutAt, existing?.checkOutSource) as AttendanceSource | null,
        breakMinutes,
        status,
        note,
        markedBy: access.userId,
        updatedBy: access.userId,
        updatedAt: now,
        // HR set the status by hand: cancelling the leave later won't change the day back
        ...(existing && existing.status !== status && { leaveApplicationId: null, preLeaveStatus: null }),
      };
      const [row] = existing
        ? await tx.update(attendance).set(set).where(eq(attendance.id, existing.id)).returning()
        : await tx.insert(attendance).values({ userId: p.userId, date: p.date, ...set }).returning();
      const before = snapshot(existing ?? null);
      const after = snapshot(row)!;
      await logChange(tx, {
        attendanceId: row.id,
        userId: p.userId,
        date: p.date,
        changedBy: access.userId,
        action: existing ? 'HR_CORRECTION' : 'HR_ENTRY',
        source: (inChanged ? set.checkInSource : outChanged ? set.checkOutSource : null) ?? null,
        reason: p.reason || null,
        before,
        after,
      });
      out.push({ userId: p.userId, date: p.date, created: !existing, changed: true, before, after, reason: p.reason || null, row });
    }
    return out;
  });

  // The employee hears about every entry and correction; a correction pops up with before, after and the reason
  const [actor] = await db.select({ name: users.name }).from(users).where(eq(users.id, access.userId)).limit(1);
  for (const r of results) {
    if (r.userId === access.userId) continue;
    const times = (s: AttendanceSnapshot | null) => `${timeOrDash(s?.checkInAt ?? null)} – ${timeOrDash(s?.checkOutAt ?? null)}`;
    const corrected = !r.created && !!r.before;
    await notifyUsers([r.userId], {
      title: corrected ? `Your attendance for ${shortDay(r.date)} was corrected` : `Attendance for ${shortDay(r.date)} entered by HR`,
      body: corrected
        ? `${actor?.name ?? 'HR'} changed ${times(r.before)} (${r.before!.status ?? '—'}) to ${times(r.after)} (${r.after.status}). Reason: ${r.reason}`
        : `${actor?.name ?? 'HR'} entered ${times(r.after)} (${r.after.status}) from the attendance machine.`,
      type: corrected ? 'attendance-corrected' : 'attendance-entered',
      link: `/attendance?date=${r.date}`,
      dedupeKey: `attendance-change:${r.row.id}:${r.row.updatedAt.getTime()}`,
      metadata: { date: r.date, before: r.before, after: r.after, reason: r.reason, by: actor?.name ?? null },
    });
  }
  if (results.length) await bumpSignal('attendance').catch(() => {});
  return { saved: results.length, skipped: parsed.length - results.length, rows: results.map((r) => r.row) };
}

// ─── Daily checks for HR (background job) ────────────────────────────────────────────────────────────────────────

/**
 * Once a day, for yesterday: reminds each employee who never punched out, and gives HR one summary of the records
 * that need attention (missing punch in or out, punches on a day of approved leave). Each notice goes out once.
 */
export async function runAttendanceChecks(now = new Date()) {
  const day = addDays(todayLocal(), -1);
  const rows = await db
    .select({ id: attendance.id, userId: attendance.userId, name: users.name, status: attendance.status, checkInAt: attendance.checkInAt, checkOutAt: attendance.checkOutAt })
    .from(attendance)
    .innerJoin(users, eq(users.id, attendance.userId))
    .where(and(eq(attendance.date, day), eq(users.isActive, true)));
  const missingOut = rows.filter((r) => r.checkInAt && !r.checkOutAt && now.getTime() - r.checkInAt.getTime() >= OPEN_SESSION_HOURS * 3_600_000);
  const missingIn = rows.filter((r) => !r.checkInAt && r.checkOutAt);
  const onLeave = rows.filter((r) => r.status === 'LEAVE' && (r.checkInAt || r.checkOutAt));
  for (const r of missingOut) {
    await notifyUsers([r.userId], {
      title: `Missing punch out on ${shortDay(day)}`,
      body: `You punched in at ${zonedTime(r.checkInAt!)} but didn’t punch out. Ask HR to add your punch-out time.`,
      type: 'attendance-missing-punch-out',
      link: '/attendance',
      dedupeKey: `attendance-missing-out:${day}`,
    });
  }
  const issues = missingOut.length + missingIn.length + onLeave.length;
  if (issues) {
    const parts = [
      missingOut.length && `${missingOut.length} missing punch out`,
      missingIn.length && `${missingIn.length} missing punch in`,
      onLeave.length && `${onLeave.length} punched on approved leave`,
    ].filter(Boolean);
    const who = [...new Set([...missingOut, ...missingIn, ...onLeave].map((r) => r.name))];
    await notifyUsers(await attendanceManagers(), {
      title: `Attendance to review for ${shortDay(day)}`,
      body: `${parts.join(', ')}: ${who.slice(0, 6).join(', ')}${who.length > 6 ? ` and ${who.length - 6} more` : ''}.`,
      type: 'attendance-review',
      link: `/attendance?tab=manage&date=${day}&issues=1`,
      dedupeKey: `attendance-review:${day}`,
      metadata: { date: day },
    });
  }
  return { day, missingOut: missingOut.length, missingIn: missingIn.length, onLeave: onLeave.length };
}

// ─── Who the viewer may see ──────────────────────────────────────────────────────────────────────────────────────

/** Condition on users (u) for the employees whose attendance the viewer sees on the team screens */
/**
 * Users whose role keeps attendance (the same rule as attendanceAccess: never Super Admin, Management or clients;
 * a role with no Roles & Permissions row punches): the only people the attendance sheets list
 */
export const keepsAttendance = sql`(u.role NOT IN (${sql.join([...SUPER_ROLES, 'CLIENT'].map((r) => sql`${r}`), sql`, `)})
  AND (COALESCE((SELECT 'attendance.punch' = ANY(r.permissions) FROM roles r WHERE r.slug = u.role), true)
    OR EXISTS (SELECT 1 FROM roles r WHERE r.slug = ANY(u.extra_roles) AND 'attendance.punch' = ANY(r.permissions))))`;

export function visibleEmployees(access: AttendanceAccess, productionOnly: boolean, productionRoles: string[]) {
  if (access.viewAll) {
    return productionOnly ? sql`u.role IN (${sql.join(productionRoles.map((r) => sql`${r}`), sql`, `)})` : sql`true`;
  }
  if (access.viewTeam) return sql`(${managedBy(sql`u.id`, access.userId)} OR u.id = ${access.userId})`;
  return sql`u.id = ${access.userId}`;
}
