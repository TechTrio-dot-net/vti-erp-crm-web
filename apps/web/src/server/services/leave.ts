import { and, asc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { NO_PERSONAL_LEAVE_ROLES } from '../../lib/leaveRoles';
import { alias, type PgColumn } from 'drizzle-orm/pg-core';
import { db } from '../db/index';
import {
  attendance,
  companySettings,
  departments,
  designations,
  employees,
  leaveApplications,
  leaveBalances,
  leaveEvents,
  leaveHolidays,
  leaveTypes,
  notifications,
  roles,
  users,
  type AttendanceStatus,
  type HalfDaySession,
  type LeaveDay,
  type LeaveDuration,
  type LeaveStatus,
} from '../db/schema';
import { HttpError } from '../lib/http';
import { addDays, isDateString, todayLocal } from '../lib/crm';
import { canManageTasks } from '../lib/menuAccess';
import { bumpSignal } from '../lib/realtime';
import { permissionsForRoles } from '../erp/context';
import { flushSettings, getNumber, getSetting } from '../erp/settings';
import { notifyUsers } from './activityService';

/**
 * Leave management: every staff account applies for leave; one authorized approver decides it.
 *
 *  - Who decides: roles holding leave.approve_all (HR, Admin; Super Admin and Management implicitly) decide for every
 *    department; roles holding leave.approve_team decide only for the employees who report to them
 *    (employees.reporting_manager_id) or work in a department they head (departments.manager_id). Nobody decides
 *    their own leave. Permissions come from Roles & Permissions, never from a list of role names here.
 *  - A decision, a withdrawal and a cancellation each run in one transaction that locks the application row first,
 *    so two approvers acting at once can't both decide it: the second gets a 409 naming who decided it.
 *  - Approving updates the leave balance and attendance in that same transaction; cancelling an approved leave puts
 *    both back. Notifications are sent after the commit, so a failed notification never undoes a decision.
 */

export const SUPER_ROLES = ['SUPER_ADMIN', 'MANAGEMENT'];

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// ─── Access ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface LeaveAccess {
  userId: string;
  role: string;
  /** Decides leave of every department */
  all: boolean;
  /** Decides leave of reporting employees and the department they head */
  team: boolean;
  /** Edits leave types, entitlements, holidays and weekly offs */
  settings: boolean;
  /** May see who is on approved leave (dates only) when assigning work */
  viewStaff: boolean;
}

export async function leaveAccess(user: { id: string; mainRole: string; roles: string[] }): Promise<LeaveAccess> {
  const { permissions, isSuperAdmin } = await permissionsForRoles(user.roles);
  const held = (slug: string) => isSuperAdmin || permissions.includes(slug);
  const all = held('leave.approve_all');
  const team = all || held('leave.approve_team');
  return { userId: user.id, role: user.mainRole, all, team, settings: held('leave.settings'), viewStaff: team || user.roles.some(canManageTasks) };
}

/** `userColumn IN (employees who report to the manager or work in a department they head)` */
export function managedBy(userColumn: SQL | PgColumn, managerId: string): SQL {
  return sql`${userColumn} IN (
    SELECT e.user_id FROM employees e LEFT JOIN departments d ON d.id = e.department_id
    WHERE e.user_id IS NOT NULL AND (e.reporting_manager_id = ${managerId} OR d.manager_id = ${managerId}))`;
}

/** Applications the user may see on the management screens (undefined: every one) */
export function scopeFilter(access: LeaveAccess): SQL | undefined {
  if (access.all) return undefined;
  if (access.team) return managedBy(leaveApplications.userId, access.userId);
  return sql`false`;
}

async function manages(managerId: string, employeeUserId: string): Promise<boolean> {
  const { rows } = await db.execute(sql`SELECT 1 FROM (SELECT ${employeeUserId}::uuid AS uid) x WHERE ${managedBy(sql`x.uid`, managerId)}`);
  return rows.length > 0;
}

/** Whether the user may approve, reject or cancel this employee's leave */
export async function canDecideFor(access: LeaveAccess, employeeUserId: string): Promise<boolean> {
  if (employeeUserId === access.userId) return false;
  if (access.all) return true;
  if (access.team) return manages(access.userId, employeeUserId);
  return false;
}

// ─── Policy: weekly offs, holidays and counted days ───────────────────────────────────────────────────────────────

export interface LeavePolicy {
  weeklyOffs: number[];
  maxBackdateDays: number;
  maxAdvanceDays: number;
  /** Absences without approved leave count as unpaid from this day (null: from each person's first attendance) */
  unpaidFrom: string | null;
}

export async function leavePolicy(): Promise<LeavePolicy> {
  const raw = await getSetting<unknown>('leave.weekly_offs', [0]);
  const weeklyOffs = (Array.isArray(raw) ? raw : [raw]).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  return {
    weeklyOffs: [...new Set(weeklyOffs)].sort(),
    maxBackdateDays: Math.max(0, await getNumber('leave.max_backdate_days', 30)),
    maxAdvanceDays: Math.max(1, await getNumber('leave.max_advance_days', 365)),
    unpaidFrom: await getSetting<unknown>('leave.unpaid_from', null).then((v) => (isDateString(v) ? v : null)),
  };
}

export async function updatePolicy(values: Partial<LeavePolicy>): Promise<void> {
  const writes: Array<[string, unknown]> = [];
  if (values.weeklyOffs) writes.push(['leave.weekly_offs', values.weeklyOffs]);
  if (values.maxBackdateDays !== undefined) writes.push(['leave.max_backdate_days', values.maxBackdateDays]);
  if (values.maxAdvanceDays !== undefined) writes.push(['leave.max_advance_days', values.maxAdvanceDays]);
  if (values.unpaidFrom !== undefined) writes.push(['leave.unpaid_from', values.unpaidFrom]);
  for (const [key, value] of writes) {
    await db.update(companySettings).set({ value: value as never, updatedAt: new Date() }).where(eq(companySettings.key, key));
  }
  flushSettings();
}

// ─── Unpaid leave ───────────────────────────────────────────────────────────────────────────────────────────────

export type UnpaidReason = 'PENDING' | 'REJECTED' | 'WITHDRAWN' | 'CANCELLED' | 'ABSENT' | 'HALF_DAY' | 'NO_CHECK_IN';

export interface UnpaidDay {
  userId: string;
  name: string;
  date: string;
  /** 1 for a whole day, 0.5 for half a day */
  days: number;
  reason: UnpaidReason;
  /** The application that wasn't approved for this day, if there was one */
  applicationId: string | null;
}

/**
 * Leave taken without approval, counted as unpaid. Worked out from attendance every time, never stored, so a late
 * approval (or a correction in attendance) changes it straight away.
 *
 * A past working day (not a weekly off or holiday, and not today, which isn't over) counts when the person was
 * absent — marked Absent, never checked in, or only a Half Day — and no approved leave covers it. Pending, rejected,
 * withdrawn and cancelled applications don't cover anything. Days HR marked as Leave by hand and the sales leave
 * register count as sanctioned. Counting starts at the latest of: the period start, leave.unpaid_from, the person's
 * first attendance record (nobody is charged for days before they used attendance) and their joining date.
 */
export async function unpaidLeave(opts: { from: string; to: string; userIds?: string[]; scope?: SQL }): Promise<UnpaidDay[]> {
  const policy = await leavePolicy();
  const yesterday = addDays(todayLocal(), -1);
  const to = opts.to < yesterday ? opts.to : yesterday;
  if (opts.from > to) return [];
  if (opts.userIds && opts.userIds.length === 0) return [];
  const offs = policy.weeklyOffs.length ? sql.join(policy.weeklyOffs.map((n) => sql`${n}`), sql`, `) : sql`-1`;
  const { rows } = await db.execute<{ userId: string; name: string; date: string; status: string | null; absent: string; covered: string; register: boolean; appStatus: string | null; applicationId: string | null }>(sql`
    WITH people AS (
      SELECT u.id AS user_id, u.name,
        GREATEST(${opts.from}::date, ${policy.unpaidFrom ?? opts.from}::date, f.first_day, e.joining_date) AS start_day
      FROM users u
      LEFT JOIN employees e ON e.user_id = u.id
      CROSS JOIN LATERAL (SELECT min(a.date) AS first_day FROM attendance a WHERE a.user_id = u.id) f
      WHERE u.is_active AND u.role <> 'CLIENT' AND f.first_day IS NOT NULL
        ${opts.userIds ? sql`AND u.id IN (${sql.join(opts.userIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``}
        ${opts.scope ? sql`AND ${opts.scope}` : sql``}
    ),
    days AS (
      SELECT p.user_id, p.name, g.day::date AS day
      FROM people p
      CROSS JOIN generate_series(p.start_day, ${to}::date, interval '1 day') AS g(day)
      WHERE extract(dow FROM g.day)::int NOT IN (${offs})
        AND NOT EXISTS (SELECT 1 FROM leave_holidays h WHERE h.date = g.day::date)
    )
    SELECT d.user_id AS "userId", d.name, d.day::text AS date, a.status,
      CASE WHEN a.status IN ('PRESENT', 'LEAVE', 'WEEKLY_OFF', 'HOLIDAY') THEN 0 WHEN a.status = 'HALF_DAY' THEN 0.5 ELSE 1 END AS absent,
      (SELECT coalesce(sum((x->>'weight')::numeric), 0) FROM leave_applications la, jsonb_array_elements(la.leave_days) x
        WHERE la.user_id = d.user_id AND la.status = 'APPROVED' AND x->>'date' = d.day::text) AS covered,
      EXISTS (SELECT 1 FROM bdm_leaves l WHERE l.user_id = d.user_id AND d.day BETWEEN l.from_date AND l.to_date) AS register,
      o.status AS "appStatus", o.id AS "applicationId"
    FROM days d
    LEFT JOIN attendance a ON a.user_id = d.user_id AND a.date = d.day
    LEFT JOIN LATERAL (
      SELECT la.id, la.status FROM leave_applications la
      WHERE la.user_id = d.user_id AND la.status <> 'APPROVED' AND d.day BETWEEN la.from_date AND la.to_date
      ORDER BY la.created_at DESC LIMIT 1
    ) o ON true
    ORDER BY d.day, d.name`);
  const out: UnpaidDay[] = [];
  for (const r of rows) {
    if (r.register) continue;
    const days = round1(Math.max(0, Number(r.absent) - Number(r.covered)));
    if (days <= 0) continue;
    const reason: UnpaidReason = (r.appStatus as UnpaidReason | null) ?? (r.status === 'ABSENT' ? 'ABSENT' : r.status === 'HALF_DAY' ? 'HALF_DAY' : 'NO_CHECK_IN');
    out.push({ userId: r.userId, name: r.name, date: r.date, days, reason, applicationId: r.applicationId });
  }
  return out;
}

/** Unpaid days added up per person */
export function unpaidTotals(days: UnpaidDay[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const d of days) totals.set(d.userId, round1((totals.get(d.userId) ?? 0) + d.days));
  return totals;
}

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface DayCount {
  days: LeaveDay[];
  totalDays: number;
  /** Dates in the range that were not counted, and why */
  skipped: Array<{ date: string; reason: string }>;
}

/** The days a leave counts: weekly offs and holidays inside the range are left out */
export async function countLeaveDays(from: string, to: string, duration: LeaveDuration, policy?: LeavePolicy): Promise<DayCount> {
  const { weeklyOffs } = policy ?? (await leavePolicy());
  const holidays = await db
    .select({ date: leaveHolidays.date, name: leaveHolidays.name })
    .from(leaveHolidays)
    .where(and(gte(leaveHolidays.date, from), lte(leaveHolidays.date, to)));
  const holidayName = new Map(holidays.map((h) => [h.date, h.name]));
  const weight = duration === 'HALF_DAY' ? 0.5 : 1;
  const days: LeaveDay[] = [];
  const skipped: DayCount['skipped'] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    if (holidayName.has(day)) skipped.push({ date: day, reason: `Holiday: ${holidayName.get(day)}` });
    else if (weeklyOffs.includes(weekday(day))) skipped.push({ date: day, reason: 'Weekly off' });
    else days.push({ date: day, weight });
  }
  return { days, totalDays: round1(days.reduce((sum, d) => sum + d.weight, 0)), skipped };
}

const byYear = (days: LeaveDay[]) => {
  const out = new Map<number, number>();
  for (const d of days) out.set(Number(d.date.slice(0, 4)), round1((out.get(Number(d.date.slice(0, 4))) ?? 0) + d.weight));
  return out;
};

// ─── Employee profile and balances ───────────────────────────────────────────────────────────────────────────────

export interface LeaveProfile {
  userId: string;
  name: string;
  employeeCode: string | null;
  departmentId: string | null;
  department: string | null;
  designation: string;
  reportingManager: string | null;
}

/** Name, department and designation from the employee record; without one the role stands in for the designation */
export async function leaveProfile(userId: string): Promise<LeaveProfile> {
  const manager = alias(users, 'manager');
  const [row] = await db
    .select({
      name: users.name,
      roleName: roles.name,
      role: users.role,
      employeeCode: employees.employeeCode,
      departmentId: employees.departmentId,
      department: departments.name,
      designation: designations.name,
      manager: manager.name,
    })
    .from(users)
    .leftJoin(roles, eq(roles.slug, users.role))
    .leftJoin(employees, eq(employees.userId, users.id))
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .leftJoin(designations, eq(designations.id, employees.designationId))
    .leftJoin(manager, eq(manager.id, employees.reportingManagerId))
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new HttpError(404, 'Employee not found');
  return {
    userId,
    name: row.name,
    employeeCode: row.employeeCode,
    departmentId: row.departmentId,
    department: row.department,
    designation: row.designation ?? row.roleName ?? row.role.replace(/_/g, ' '),
    reportingManager: row.manager,
  };
}

export interface BalanceRow {
  leaveTypeId: string;
  code: string;
  name: string;
  isPaid: boolean;
  tracked: boolean;
  allocated: number | null;
  used: number;
  pending: number;
  available: number | null;
}

/** Every active leave type with the employee's entitlement, approved and pending days and what is left, for a year */
export async function balancesFor(userId: string, year: number, executor: Pick<typeof db, 'select'> = db): Promise<BalanceRow[]> {
  const types = await executor.select().from(leaveTypes).where(eq(leaveTypes.active, true)).orderBy(asc(leaveTypes.sortOrder), asc(leaveTypes.name));
  const stored = await executor.select().from(leaveBalances).where(and(eq(leaveBalances.userId, userId), eq(leaveBalances.year, year)));
  const pendingApps = await executor
    .select({ leaveTypeId: leaveApplications.leaveTypeId, leaveDays: leaveApplications.leaveDays })
    .from(leaveApplications)
    .where(and(eq(leaveApplications.userId, userId), eq(leaveApplications.status, 'PENDING')));
  return types.map((t) => {
    const balance = stored.find((b) => b.leaveTypeId === t.id);
    const allocated = balance?.allocated ?? t.annualQuota ?? null;
    const used = balance?.used ?? 0;
    const pending = round1(
      pendingApps.filter((a) => a.leaveTypeId === t.id).reduce((sum, a) => sum + (byYear(a.leaveDays).get(year) ?? 0), 0)
    );
    const tracked = allocated !== null;
    return {
      leaveTypeId: t.id,
      code: t.code,
      name: t.name,
      isPaid: t.isPaid,
      tracked,
      allocated,
      used: round1(used),
      pending,
      available: tracked ? round1(allocated! - used - pending) : null,
    };
  });
}

/** Adds (or with a negative sign takes back) a leave's days to the employee's used balance, per calendar year */
async function adjustUsed(tx: Tx, userId: string, leaveTypeId: string, days: LeaveDay[], sign: 1 | -1) {
  for (const [year, count] of byYear(days)) {
    const delta = round1(sign * count);
    await tx
      .insert(leaveBalances)
      .values({ userId, leaveTypeId, year, used: Math.max(0, delta) })
      .onConflictDoUpdate({
        target: [leaveBalances.userId, leaveBalances.leaveTypeId, leaveBalances.year],
        set: { used: sql`GREATEST(0, ${leaveBalances.used} + ${delta})`, updatedAt: new Date() },
      });
  }
}

/**
 * Takes `days` off an employee's leave of one type for `year` (a late-arrival deduction HR approved): they count
 * as used, like an approved leave
 */
export async function deductLeaveDays(tx: Tx, userId: string, leaveTypeId: string, year: number, days: number) {
  const delta = round1(days);
  await tx
    .insert(leaveBalances)
    .values({ userId, leaveTypeId, year, used: Math.max(0, delta) })
    .onConflictDoUpdate({
      target: [leaveBalances.userId, leaveBalances.leaveTypeId, leaveBalances.year],
      set: { used: sql`GREATEST(0, ${leaveBalances.used} + ${delta})`, updatedAt: new Date() },
    });
}

// ─── Applying ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ApplyInput {
  leaveTypeId: string;
  durationType: LeaveDuration;
  halfDaySession?: HalfDaySession | null;
  fromDate: string;
  toDate?: string;
  reason: string;
}

const DURATIONS: LeaveDuration[] = ['FULL_DAY', 'HALF_DAY', 'MULTI_DAY'];
const SESSIONS: HalfDaySession[] = ['FIRST_HALF', 'SECOND_HALF'];

/** Checks the form and works out the counted days; throws a 400 with the first problem */
export async function validateApplication(input: Partial<ApplyInput>) {
  const durationType = input.durationType as LeaveDuration;
  if (!DURATIONS.includes(durationType)) throw new HttpError(400, 'Choose the duration: full day, half day or multiple days');
  if (!isDateString(input.fromDate)) throw new HttpError(400, 'Choose the date the leave starts');
  const fromDate = input.fromDate;
  const toDate = durationType === 'MULTI_DAY' ? input.toDate : fromDate;
  if (!isDateString(toDate)) throw new HttpError(400, 'Choose the date the leave ends');
  if (toDate < fromDate) throw new HttpError(400, 'The end date is before the start date');
  if (durationType === 'MULTI_DAY' && toDate === fromDate) throw new HttpError(400, 'For one day, choose Full Day or Half Day');
  const halfDaySession = durationType === 'HALF_DAY' ? (input.halfDaySession as HalfDaySession) : null;
  if (durationType === 'HALF_DAY' && !SESSIONS.includes(halfDaySession!)) throw new HttpError(400, 'Choose the first half or the second half');

  if (typeof input.leaveTypeId !== 'string') throw new HttpError(400, 'Choose the leave type');
  const [type] = await db.select().from(leaveTypes).where(eq(leaveTypes.id, input.leaveTypeId)).limit(1);
  if (!type || !type.active) throw new HttpError(400, 'Choose a valid leave type');
  if (durationType === 'HALF_DAY' && !type.allowHalfDay) throw new HttpError(400, `${type.name} can't be taken as a half day`);

  const policy = await leavePolicy();
  const today = todayLocal();
  if (fromDate < addDays(today, -policy.maxBackdateDays)) {
    throw new HttpError(400, `Leave can be applied at most ${policy.maxBackdateDays} days back. Ask HR to record older leave.`);
  }
  if (toDate > addDays(today, policy.maxAdvanceDays)) throw new HttpError(400, `Leave can be applied at most ${policy.maxAdvanceDays} days ahead`);
  if (Number(toDate.slice(0, 4)) - Number(fromDate.slice(0, 4)) > 1) throw new HttpError(400, 'Choose a shorter period');

  const count = await countLeaveDays(fromDate, toDate, durationType, policy);
  if (count.totalDays <= 0) {
    throw new HttpError(400, count.skipped.length === 1 ? `${count.skipped[0].reason} — no leave is needed that day` : 'Every day you chose is a weekly off or a holiday');
  }

  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 3) throw new HttpError(400, 'Write the reason for the leave');
  if (reason.length > 1000) throw new HttpError(400, 'Keep the reason under 1000 characters');

  return { type, durationType, halfDaySession, fromDate, toDate, reason, ...count };
}

/** An application of the employee's that is pending or approved and shares a day with these dates */
async function findOverlap(tx: Tx, userId: string, fromDate: string, toDate: string, durationType: LeaveDuration, session: HalfDaySession | null, exceptId?: string) {
  const rows = await tx
    .select({
      id: leaveApplications.id,
      number: leaveApplications.number,
      status: leaveApplications.status,
      fromDate: leaveApplications.fromDate,
      toDate: leaveApplications.toDate,
      durationType: leaveApplications.durationType,
      halfDaySession: leaveApplications.halfDaySession,
    })
    .from(leaveApplications)
    .where(
      and(
        eq(leaveApplications.userId, userId),
        inArray(leaveApplications.status, ['PENDING', 'APPROVED']),
        lte(leaveApplications.fromDate, toDate),
        gte(leaveApplications.toDate, fromDate),
        exceptId ? sql`${leaveApplications.id} <> ${exceptId}` : undefined
      )
    );
  // Two half days of the same date don't clash when one is the first half and the other the second
  return rows.find((r) => !(durationType === 'HALF_DAY' && r.durationType === 'HALF_DAY' && r.fromDate === fromDate && r.halfDaySession !== session));
}

export const applicationCode = (n: number) => `LV-${String(n).padStart(6, '0')}`;

export async function applyForLeave(
  user: { id: string; mainRole: string },
  input: Partial<ApplyInput>,
  document: { key: string; name: string; mime: string; size: number } | null
) {
  if (user.mainRole === 'CLIENT') throw new HttpError(403, 'Forbidden');
  // Super Admin and Admin don't take personal leave (lib/leave.ts)
  if (NO_PERSONAL_LEAVE_ROLES.includes(user.mainRole)) throw new HttpError(403, 'Super Admin and Admin accounts do not apply for personal leave');
  const v = await validateApplication(input);
  if (v.type.requiresDocument && !document) throw new HttpError(400, `${v.type.name} needs a supporting document`);
  const profile = await leaveProfile(user.id);

  const created = await db.transaction(async (tx) => {
    // One application at a time per employee: a double-click or two tabs can't create overlapping applications
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'leave:' + user.id}))`);
    const clash = await findOverlap(tx, user.id, v.fromDate, v.toDate, v.durationType, v.halfDaySession);
    if (clash) {
      throw new HttpError(
        409,
        `You already have a ${clash.status.toLowerCase()} application (${applicationCode(clash.number)}) for ${clash.fromDate === clash.toDate ? clash.fromDate : `${clash.fromDate} to ${clash.toDate}`}`
      );
    }
    // Balance: what is left after approved and pending leave of this type, for each year the leave falls in
    const balances = new Map<number, BalanceRow | undefined>();
    for (const year of byYear(v.days).keys()) balances.set(year, (await balancesFor(user.id, year, tx)).find((b) => b.leaveTypeId === v.type.id));
    for (const [year, needed] of byYear(v.days)) {
      const b = balances.get(year);
      if (b?.tracked && b.available! < needed) {
        throw new HttpError(
          400,
          `Not enough ${v.type.name} balance for ${year}: ${b.available} day${b.available === 1 ? '' : 's'} left, ${needed} requested. Choose another leave type or ask HR; days taken without approved leave count as unpaid.`
        );
      }
    }
    const [row] = await tx
      .insert(leaveApplications)
      .values({
        userId: user.id,
        departmentId: profile.departmentId,
        departmentName: profile.department,
        designationName: profile.designation,
        leaveTypeId: v.type.id,
        isPaid: v.type.isPaid,
        durationType: v.durationType,
        halfDaySession: v.halfDaySession,
        fromDate: v.fromDate,
        toDate: v.toDate,
        totalDays: v.totalDays,
        leaveDays: v.days,
        reason: v.reason,
        document,
      })
      .returning();
    await tx.insert(leaveEvents).values({ applicationId: row.id, action: 'APPLIED', toStatus: 'PENDING', actorId: user.id, metadata: { totalDays: v.totalDays } });
    return row;
  });

  await afterChange(async () => {
    const recipients = await approversFor(user.id);
    await notifyUsers(recipients, {
      title: 'New Leave Application',
      body: `${profile.name}${profile.department ? ` (${profile.department})` : ''} · ${v.type.name} · ${dayLabel(v.totalDays)} · ${dateRange(v.fromDate, v.toDate)}`,
      type: 'leave-applied',
      link: `/leave/manage?application=${created.id}`,
      dedupeKey: `leave-applied:${created.id}`,
      metadata: { applicationId: created.id, popup: true },
    });
  });
  return created;
}

// ─── Notifications ────────────────────────────────────────────────────────────────────────────────────────────────

/** Approvers of an employee's leave: every holder of leave.approve_all, and the employee's own managers who may decide */
export async function approversFor(employeeUserId: string): Promise<string[]> {
  const { rows } = await db.execute<{ id: string }>(sql`
    SELECT u.id FROM users u LEFT JOIN roles r ON r.slug = ANY(u.role || u.extra_roles)
    WHERE u.is_active AND u.role <> 'CLIENT' AND u.id <> ${employeeUserId}
      AND (u.role IN (${sql.join(SUPER_ROLES.map((r) => sql`${r}`), sql`, `)}) OR 'leave.approve_all' = ANY(r.permissions))
    UNION
    SELECT u.id FROM users u LEFT JOIN roles r ON r.slug = ANY(u.role || u.extra_roles)
    WHERE u.is_active AND u.id <> ${employeeUserId}
      AND (u.role IN (${sql.join(SUPER_ROLES.map((r) => sql`${r}`), sql`, `)}) OR 'leave.approve_team' = ANY(r.permissions) OR 'leave.approve_all' = ANY(r.permissions))
      AND u.id IN (
        SELECT e.reporting_manager_id FROM employees e WHERE e.user_id = ${employeeUserId} AND e.reporting_manager_id IS NOT NULL
        UNION
        SELECT d.manager_id FROM employees e JOIN departments d ON d.id = e.department_id WHERE e.user_id = ${employeeUserId} AND d.manager_id IS NOT NULL
      )`);
  return rows.map((r) => r.id);
}

/**
 * Runs after a committed change: tells open pages to refresh and sends notifications. A failure here is logged and
 * never reaches the caller, so the leave data it follows is never affected.
 */
async function afterChange(notify: () => Promise<void>) {
  try {
    await notify();
  } catch (err) {
    console.error('[Leave] Notification failed:', (err as Error)?.message ?? err);
  }
  try {
    await bumpSignal('leave');
  } catch (err) {
    console.error('[Leave] Live update failed:', (err as Error)?.message ?? err);
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const short = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
export const dateRange = (from: string, to: string) => (from === to ? short(from) : `${short(from)} – ${short(to)}`);
export const dayLabel = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

// ─── Decisions ────────────────────────────────────────────────────────────────────────────────────────────────────

type AppRow = typeof leaveApplications.$inferSelect;

async function lockApplication(tx: Tx, id: string): Promise<AppRow> {
  const [row] = await tx.select().from(leaveApplications).where(eq(leaveApplications.id, id)).for('update').limit(1);
  if (!row) throw new HttpError(404, 'Leave application not found');
  return row;
}

async function nameOf(userId: string | null): Promise<string> {
  if (!userId) return 'someone';
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
  return u?.name ?? 'someone';
}

/** 409 for an application someone else already handled, naming who and what */
async function alreadyHandled(app: AppRow): Promise<HttpError> {
  const label: Record<LeaveStatus, string> = { PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected', WITHDRAWN: 'withdrawn', CANCELLED: 'cancelled' };
  const by = app.status === 'WITHDRAWN' ? 'the employee' : await nameOf(app.status === 'CANCELLED' ? app.cancelledBy : app.decidedBy);
  return new HttpError(409, `This application was already ${label[app.status]} by ${by}`);
}

async function assertMayDecide(access: LeaveAccess, app: AppRow) {
  if (app.userId === access.userId) throw new HttpError(403, 'You cannot approve, reject or cancel your own leave');
  if (!(await canDecideFor(access, app.userId))) throw new HttpError(403, 'You are not authorized to decide this employee’s leave');
}

/** Marks the employee On Leave (full day) or Half Day for each counted day, never overwriting a day they worked */
async function markAttendance(tx: Tx, app: AppRow, typeName: string, actorId: string): Promise<string[]> {
  const skipped: string[] = [];
  const note = `${app.isPaid ? 'Paid' : 'Unpaid'} leave · ${typeName}${app.durationType === 'HALF_DAY' ? ` (${app.halfDaySession === 'FIRST_HALF' ? 'first' : 'second'} half)` : ''} · ${applicationCode(app.number)}`;
  for (const day of app.leaveDays) {
    const status: AttendanceStatus = day.weight < 1 ? 'HALF_DAY' : 'LEAVE';
    const [existing] = await tx.select().from(attendance).where(and(eq(attendance.userId, app.userId), eq(attendance.date, day.date))).for('update').limit(1);
    if (!existing) {
      await tx.insert(attendance).values({ userId: app.userId, date: day.date, status, note, markedBy: actorId, leaveApplicationId: app.id, preLeaveStatus: null });
      continue;
    }
    // A full day off on a day the employee checked in, or a day another leave already holds, stays as it is
    if (existing.leaveApplicationId || (status === 'LEAVE' && existing.checkInAt)) {
      skipped.push(day.date);
      continue;
    }
    await tx
      .update(attendance)
      .set({ status, note: existing.note ? `${existing.note} · ${note}` : note, markedBy: actorId, leaveApplicationId: app.id, preLeaveStatus: existing.status, updatedAt: new Date() })
      .where(eq(attendance.id, existing.id));
  }
  return skipped;
}

/** Puts back the attendance days an approved leave set: rows the leave created go, the rest get their old status */
async function restoreAttendance(tx: Tx, appId: string) {
  const rows = await tx.select().from(attendance).where(eq(attendance.leaveApplicationId, appId)).for('update');
  for (const row of rows) {
    if (row.preLeaveStatus === null && !row.checkInAt && !row.checkOutAt) {
      await tx.delete(attendance).where(eq(attendance.id, row.id));
    } else {
      await tx
        .update(attendance)
        .set({ status: row.preLeaveStatus ?? 'PRESENT', leaveApplicationId: null, preLeaveStatus: null, updatedAt: new Date() })
        .where(eq(attendance.id, row.id));
    }
  }
}

async function typeName(id: string): Promise<string> {
  const [t] = await db.select({ name: leaveTypes.name }).from(leaveTypes).where(eq(leaveTypes.id, id)).limit(1);
  return t?.name ?? 'Leave';
}

/** Closes the actor's own pop-ups about this application once they acted on it */
async function dismissPopupsFor(userId: string, applicationId: string) {
  await db
    .update(notifications)
    .set({ popupDismissedAt: new Date(), read: true, readAt: new Date() })
    .where(and(eq(notifications.userId, userId), sql`${notifications.metadata}->>'applicationId' = ${applicationId}`, sql`${notifications.popupDismissedAt} IS NULL`));
}

export async function decideLeave(access: LeaveAccess, id: string, decision: 'APPROVE' | 'REJECT', remarksInput: unknown) {
  const remarks = typeof remarksInput === 'string' ? remarksInput.trim().slice(0, 1000) : '';
  if (decision === 'REJECT' && remarks.length < 3) throw new HttpError(400, 'Write the reason for rejecting this leave');

  const leaveTypeName = await (async () => {
    const [app] = await db.select({ leaveTypeId: leaveApplications.leaveTypeId }).from(leaveApplications).where(eq(leaveApplications.id, id)).limit(1);
    if (!app) throw new HttpError(404, 'Leave application not found');
    return typeName(app.leaveTypeId);
  })();

  const result = await db.transaction(async (tx) => {
    const app = await lockApplication(tx, id);
    await assertMayDecide(access, app);
    if (app.status !== 'PENDING') throw await alreadyHandled(app);
    let skipped: string[] = [];
    if (decision === 'APPROVE') {
      // The balance may have changed since the employee applied (HR edited it, another leave was approved).
      // `pending` still counts this application, so a negative `available` means approving it would overdraw.
      for (const [year, needed] of byYear(app.leaveDays)) {
        const b = (await balancesFor(app.userId, year, tx)).find((x) => x.leaveTypeId === app.leaveTypeId);
        if (b?.tracked && b.available! < 0) {
          throw new HttpError(409, `Not enough ${b.name} balance for ${year}: ${round1(b.available! + needed)} left, ${needed} requested. Raise the entitlement in Leave Settings or reject.`);
        }
      }
      await adjustUsed(tx, app.userId, app.leaveTypeId, app.leaveDays, 1);
      skipped = await markAttendance(tx, app, leaveTypeName, access.userId);
    }
    const status: LeaveStatus = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const [updated] = await tx
      .update(leaveApplications)
      .set({ status, decidedBy: access.userId, decidedAt: new Date(), decisionRemarks: remarks || null, attendanceSkipped: skipped, updatedAt: new Date() })
      .where(and(eq(leaveApplications.id, id), eq(leaveApplications.status, 'PENDING')))
      .returning();
    if (!updated) throw await alreadyHandled(await lockApplication(tx, id));
    await tx.insert(leaveEvents).values({
      applicationId: id,
      action: status,
      fromStatus: 'PENDING',
      toStatus: status,
      actorId: access.userId,
      remarks: remarks || null,
      metadata: skipped.length ? { attendanceSkipped: skipped } : null,
    });
    return updated;
  });

  const deciderName = await nameOf(access.userId);
  await afterChange(async () => {
    await dismissPopupsFor(access.userId, id);
    const range = dateRange(result.fromDate, result.toDate);
    await notifyUsers([result.userId], {
      title: decision === 'APPROVE' ? 'Your Leave Has Been Approved' : 'Your Leave Has Been Rejected',
      body:
        decision === 'APPROVE'
          ? `Your ${leaveTypeName} application for ${range} has been approved by ${deciderName}.${remarks ? ` Remarks: ${remarks}` : ''}`
          : `Your ${leaveTypeName} application for ${range} has been rejected by ${deciderName}. Reason: ${remarks}`,
      type: decision === 'APPROVE' ? 'leave-approved' : 'leave-rejected',
      link: `/leave?application=${id}`,
      dedupeKey: `leave-decided:${id}`,
      metadata: { applicationId: id, popup: true },
    });
  });
  return result;
}

export async function withdrawLeave(userId: string, id: string) {
  const result = await db.transaction(async (tx) => {
    const app = await lockApplication(tx, id);
    if (app.userId !== userId) throw new HttpError(404, 'Leave application not found');
    if (app.status !== 'PENDING') {
      if (app.status === 'APPROVED') throw new HttpError(409, 'This leave is already approved. Request a cancellation instead.');
      throw await alreadyHandled(app);
    }
    const [updated] = await tx
      .update(leaveApplications)
      .set({ status: 'WITHDRAWN', withdrawnAt: new Date(), updatedAt: new Date() })
      .where(and(eq(leaveApplications.id, id), eq(leaveApplications.status, 'PENDING')))
      .returning();
    await tx.insert(leaveEvents).values({ applicationId: id, action: 'WITHDRAWN', fromStatus: 'PENDING', toStatus: 'WITHDRAWN', actorId: userId });
    return updated;
  });
  await afterChange(async () => {});
  return result;
}

/** The employee asks for an approved leave to be cancelled; an approver decides */
export async function requestCancellation(userId: string, id: string, reasonInput: unknown) {
  const reason = typeof reasonInput === 'string' ? reasonInput.trim().slice(0, 1000) : '';
  if (reason.length < 3) throw new HttpError(400, 'Write why the leave should be cancelled');
  const result = await db.transaction(async (tx) => {
    const app = await lockApplication(tx, id);
    if (app.userId !== userId) throw new HttpError(404, 'Leave application not found');
    if (app.status !== 'APPROVED') throw new HttpError(409, 'Only an approved leave can be cancelled');
    if (app.cancelRequestedAt) throw new HttpError(409, 'A cancellation request is already waiting for approval');
    const [updated] = await tx
      .update(leaveApplications)
      .set({ cancelRequestedAt: new Date(), cancelRequestReason: reason, updatedAt: new Date() })
      .where(eq(leaveApplications.id, id))
      .returning();
    await tx.insert(leaveEvents).values({ applicationId: id, action: 'CANCELLATION_REQUESTED', fromStatus: 'APPROVED', toStatus: 'APPROVED', actorId: userId, remarks: reason });
    return updated;
  });
  const profile = await leaveProfile(userId);
  const name = await typeName(result.leaveTypeId);
  await afterChange(async () => {
    await notifyUsers(await approversFor(userId), {
      title: 'Leave Cancellation Requested',
      body: `${profile.name} asks to cancel their approved ${name} for ${dateRange(result.fromDate, result.toDate)}. Reason: ${reason}`,
      type: 'leave-cancel-requested',
      link: `/leave/manage?application=${id}`,
      dedupeKey: `leave-cancel-requested:${id}:${result.cancelRequestedAt!.getTime()}`,
      metadata: { applicationId: id, popup: true },
    });
  });
  return result;
}

/** An approver cancels an approved leave (asked for or not): balance and attendance are put back */
export async function cancelLeave(access: LeaveAccess, id: string, reasonInput: unknown) {
  const reason = typeof reasonInput === 'string' ? reasonInput.trim().slice(0, 1000) : '';
  if (reason.length < 3) throw new HttpError(400, 'Write the reason for cancelling this leave');
  const result = await db.transaction(async (tx) => {
    const app = await lockApplication(tx, id);
    await assertMayDecide(access, app);
    if (app.status !== 'APPROVED') {
      if (app.status === 'PENDING') throw new HttpError(409, 'This application is still pending: approve or reject it');
      throw await alreadyHandled(app);
    }
    await adjustUsed(tx, app.userId, app.leaveTypeId, app.leaveDays, -1);
    await restoreAttendance(tx, id);
    const [updated] = await tx
      .update(leaveApplications)
      .set({ status: 'CANCELLED', cancelledBy: access.userId, cancelledAt: new Date(), cancelReason: reason, updatedAt: new Date() })
      .where(and(eq(leaveApplications.id, id), eq(leaveApplications.status, 'APPROVED')))
      .returning();
    await tx.insert(leaveEvents).values({ applicationId: id, action: 'CANCELLED', fromStatus: 'APPROVED', toStatus: 'CANCELLED', actorId: access.userId, remarks: reason });
    return updated;
  });
  const name = await typeName(result.leaveTypeId);
  const by = await nameOf(access.userId);
  await afterChange(async () => {
    await dismissPopupsFor(access.userId, id);
    await notifyUsers([result.userId], {
      title: 'Your Leave Has Been Cancelled',
      body: `Your approved ${name} for ${dateRange(result.fromDate, result.toDate)} has been cancelled by ${by}. Reason: ${reason}`,
      type: 'leave-cancelled',
      link: `/leave?application=${id}`,
      dedupeKey: `leave-cancelled:${id}`,
      metadata: { applicationId: id, popup: true },
    });
  });
  return result;
}

/** An approver turns down a cancellation request: the leave stays approved */
export async function keepLeave(access: LeaveAccess, id: string, remarksInput: unknown) {
  const remarks = typeof remarksInput === 'string' ? remarksInput.trim().slice(0, 1000) : '';
  if (remarks.length < 3) throw new HttpError(400, 'Write why the leave stays');
  const result = await db.transaction(async (tx) => {
    const app = await lockApplication(tx, id);
    await assertMayDecide(access, app);
    if (app.status !== 'APPROVED' || !app.cancelRequestedAt) throw new HttpError(409, 'There is no cancellation request to decide');
    const [updated] = await tx
      .update(leaveApplications)
      .set({ cancelRequestedAt: null, cancelRequestReason: null, updatedAt: new Date() })
      .where(eq(leaveApplications.id, id))
      .returning();
    await tx.insert(leaveEvents).values({ applicationId: id, action: 'CANCELLATION_DECLINED', fromStatus: 'APPROVED', toStatus: 'APPROVED', actorId: access.userId, remarks });
    return updated;
  });
  const name = await typeName(result.leaveTypeId);
  const by = await nameOf(access.userId);
  await afterChange(async () => {
    await dismissPopupsFor(access.userId, id);
    await notifyUsers([result.userId], {
      title: 'Leave Cancellation Declined',
      body: `Your ${name} for ${dateRange(result.fromDate, result.toDate)} stays approved (${by}). Remarks: ${remarks}`,
      type: 'leave-cancel-declined',
      link: `/leave?application=${id}`,
      metadata: { applicationId: id, popup: true },
    });
  });
  return result;
}

// ─── Assigned by an approver ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Leave an approver gives an employee without an application from them: recorded already approved, with the balance
 * and attendance updated as an approval does. Days next to each other (weekly offs and holidays don't break a run)
 * share one application; a half day is one application per date. The caller holds the employee's leave lock and has
 * left out days that can't take leave. Returns the new application ids.
 */
export async function recordAssignedLeave(
  tx: Tx,
  input: {
    actorId: string;
    userId: string;
    profile: LeaveProfile;
    type: typeof leaveTypes.$inferSelect;
    halfDaySession: HalfDaySession | null;
    /** Sorted working dates */
    dates: string[];
    offDates: Set<string>;
    reason: string;
    remarks: string;
  }
): Promise<string[]> {
  const half = !!input.halfDaySession;
  const weight = half ? 0.5 : 1;
  for (const [year, needed] of byYear(input.dates.map((date) => ({ date, weight })))) {
    const b = (await balancesFor(input.userId, year, tx)).find((x) => x.leaveTypeId === input.type.id);
    if (b?.tracked && b.available! < needed) {
      throw new HttpError(409, `Not enough ${input.type.name} balance for ${year}: ${b.available} day${b.available === 1 ? '' : 's'} left, ${needed} chosen. Choose another leave type.`);
    }
  }

  const runs: string[][] = [];
  for (const date of input.dates) {
    const run = runs[runs.length - 1];
    let next = run && addDays(run[run.length - 1], 1);
    while (next && next < date && input.offDates.has(next)) next = addDays(next, 1);
    if (!half && next === date) run.push(date);
    else runs.push([date]);
  }

  const ids: string[] = [];
  for (const run of runs) {
    const leaveDays = run.map((date) => ({ date, weight }));
    const now = new Date();
    const [app] = await tx
      .insert(leaveApplications)
      .values({
        userId: input.userId,
        departmentId: input.profile.departmentId,
        departmentName: input.profile.department,
        designationName: input.profile.designation,
        leaveTypeId: input.type.id,
        isPaid: input.type.isPaid,
        durationType: half ? 'HALF_DAY' : run.length > 1 ? 'MULTI_DAY' : 'FULL_DAY',
        halfDaySession: input.halfDaySession,
        fromDate: run[0],
        toDate: run[run.length - 1],
        totalDays: round1(run.length * weight),
        leaveDays,
        reason: input.reason,
        status: 'APPROVED',
        decidedBy: input.actorId,
        decidedAt: now,
        decisionRemarks: input.remarks,
      })
      .returning();
    await adjustUsed(tx, input.userId, input.type.id, leaveDays, 1);
    const skipped = await markAttendance(tx, app, input.type.name, input.actorId);
    if (skipped.length) await tx.update(leaveApplications).set({ attendanceSkipped: skipped }).where(eq(leaveApplications.id, app.id));
    await tx.insert(leaveEvents).values({ applicationId: app.id, action: 'APPROVED', toStatus: 'APPROVED', actorId: input.actorId, remarks: input.remarks, metadata: { assigned: true } });
    ids.push(app.id);
  }
  return ids;
}

// ─── Reading ──────────────────────────────────────────────────────────────────────────────────────────────────────

const decider = alias(users, 'decider');
const canceller = alias(users, 'canceller');
export const applicant = alias(users, 'applicant');

export const applicationColumns = {
  id: leaveApplications.id,
  number: leaveApplications.number,
  userId: leaveApplications.userId,
  employeeName: applicant.name,
  employeeRole: applicant.role,
  departmentId: leaveApplications.departmentId,
  departmentName: leaveApplications.departmentName,
  designationName: leaveApplications.designationName,
  leaveTypeId: leaveApplications.leaveTypeId,
  leaveTypeName: leaveTypes.name,
  leaveTypeCode: leaveTypes.code,
  isPaid: leaveApplications.isPaid,
  durationType: leaveApplications.durationType,
  halfDaySession: leaveApplications.halfDaySession,
  fromDate: leaveApplications.fromDate,
  toDate: leaveApplications.toDate,
  totalDays: leaveApplications.totalDays,
  reason: leaveApplications.reason,
  document: leaveApplications.document,
  status: leaveApplications.status,
  decidedById: leaveApplications.decidedBy,
  decidedByName: decider.name,
  decidedAt: leaveApplications.decidedAt,
  decisionRemarks: leaveApplications.decisionRemarks,
  cancelRequestedAt: leaveApplications.cancelRequestedAt,
  cancelRequestReason: leaveApplications.cancelRequestReason,
  cancelledByName: canceller.name,
  cancelledAt: leaveApplications.cancelledAt,
  cancelReason: leaveApplications.cancelReason,
  withdrawnAt: leaveApplications.withdrawnAt,
  attendanceSkipped: leaveApplications.attendanceSkipped,
  createdAt: leaveApplications.createdAt,
};

export function applicationQuery() {
  return db
    .select(applicationColumns)
    .from(leaveApplications)
    .innerJoin(applicant, eq(applicant.id, leaveApplications.userId))
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveApplications.leaveTypeId))
    .leftJoin(decider, eq(decider.id, leaveApplications.decidedBy))
    .leftJoin(canceller, eq(canceller.id, leaveApplications.cancelledBy));
}

export type ApplicationRow = Awaited<ReturnType<ReturnType<typeof applicationQuery>['execute']>>[number];

export interface ApplicationFilters {
  userId?: string;
  departmentId?: string;
  designation?: string;
  leaveTypeId?: string;
  status?: LeaveStatus;
  from?: string;
  to?: string;
  search?: string;
}

export function filterConditions(f: ApplicationFilters): SQL[] {
  const out: SQL[] = [];
  if (f.userId) out.push(eq(leaveApplications.userId, f.userId));
  if (f.departmentId) out.push(eq(leaveApplications.departmentId, f.departmentId));
  if (f.designation) out.push(eq(leaveApplications.designationName, f.designation));
  if (f.leaveTypeId) out.push(eq(leaveApplications.leaveTypeId, f.leaveTypeId));
  if (f.status) out.push(eq(leaveApplications.status, f.status));
  // Leave that touches the period
  if (f.from) out.push(gte(leaveApplications.toDate, f.from));
  if (f.to) out.push(lte(leaveApplications.fromDate, f.to));
  if (f.search) out.push(sql`(${applicant.name} ILIKE ${'%' + f.search + '%'} OR ${leaveApplications.reason} ILIKE ${'%' + f.search + '%'})`);
  return out;
}

/** An application as the API returns it, with what the viewer may do to it */
export function present(row: ApplicationRow, viewer: { userId: string; canDecide: boolean }) {
  const own = row.userId === viewer.userId;
  return {
    ...row,
    code: applicationCode(row.number),
    document: row.document ? { name: row.document.name, mime: row.document.mime, size: row.document.size } : null,
    actions: {
      approve: viewer.canDecide && !own && row.status === 'PENDING',
      reject: viewer.canDecide && !own && row.status === 'PENDING',
      cancel: viewer.canDecide && !own && row.status === 'APPROVED',
      keep: viewer.canDecide && !own && row.status === 'APPROVED' && !!row.cancelRequestedAt,
      withdraw: own && row.status === 'PENDING',
      requestCancel: own && row.status === 'APPROVED' && !row.cancelRequestedAt,
    },
  };
}

