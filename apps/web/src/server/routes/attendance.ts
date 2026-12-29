import { Router, type Response } from 'express';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { attendance, notifications } from '../db/schema';
import { authMiddleware, type AuthRequest } from '../lib/auth';
import { HttpError, isUuid, sendError } from '../lib/http';
import { addDays, isDateString, todayLocal } from '../lib/crm';
import { COORDINATOR_ROLES, PRODUCTION_ROLE_LABELS } from '../../lib/production';
import { leaveAccess, unpaidLeave } from '../services/leave';
import { assignCalendar, assignDays, assignablePeople, assignableUserIds, type Assigner } from '../services/assignDays';
import { csv } from '../services/businessReport/xlsx';
import { logActivity } from '../erp/activity';
import {
  STATUSES,
  attendanceAccess,
  attendancePolicy,
  changesFor,
  evaluateDay,
  zonedTime,
  offDays,
  punchIn,
  punchOut,
  remindPunchOut,
  saveEntries,
  updateAttendancePolicy,
  visibleEmployees,
  keepsAttendance,
  lateTallies,
  sumTallies,
  monthsBetween,
  decidedDeductions,
  lateDeductionReview,
  decideLateDeduction,
  type AttendanceAccess,
  type EntryInput,
} from '../services/attendance';

/**
 * Attendance (services/attendance.ts). Employees punch in and out for themselves (attendance.punch; never Super Admin
 * or Management); HR, Admin and Super Admin enter biometric-machine times and correct records (attendance.manage);
 * attendance.view_all sees everyone; managers see their team. Kept apart from task time tracking: starting a task
 * never marks anyone present. Approved leave marks its days On Leave or Half Day (services/leave.ts).
 */
const router = Router();
router.use(authMiddleware);

type Req = AuthRequest & { access: AttendanceAccess };

function handle(fallback: string, fn: (req: Req, res: Response) => Promise<unknown>) {
  return async (req: AuthRequest, res: Response) => {
    try {
      await fn(req as Req, res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };
}

router.use(async (req: AuthRequest, res, next) => {
  if (req.user!.role === 'CLIENT') return res.status(403).json({ message: 'Forbidden' });
  try {
    (req as Req).access = await attendanceAccess(req.user!);
    next();
  } catch (err) {
    sendError(res, err, 'Failed to load attendance');
  }
});

const MAX_RANGE_DAYS = 62;
const POPUP_TYPES = ['attendance-corrected', 'attendance-entered', 'attendance-punch-out-reminder', 'attendance-missing-punch-out', 'attendance-discrepancy', 'attendance-review', 'attendance-late-deduction'];

/** ?month=YYYY-MM or ?from=&to= (default: this month so far) */
function period(query: AuthRequest['query'], maxDays = MAX_RANGE_DAYS): { from: string; to: string } {
  const today = todayLocal();
  if (typeof query.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(query.month)) {
    const from = `${query.month}-01`;
    const next = addDays(`${query.month}-28`, 4).slice(0, 7);
    return { from, to: addDays(`${next}-01`, -1) };
  }
  const from = isDateString(query.from) ? query.from : `${today.slice(0, 7)}-01`;
  const to = isDateString(query.to) ? query.to : isDateString(query.from) ? from : today;
  if (from > to) throw new HttpError(400, 'The start date is after the end date');
  if (addDays(from, maxDays) < to) throw new HttpError(400, maxDays === MAX_RANGE_DAYS ? 'Choose at most two months' : 'Choose a shorter period');
  return { from, to };
}

type Row = typeof attendance.$inferSelect;
const present = (row: Row | null) =>
  row && {
    id: row.id,
    date: row.date,
    status: row.status,
    checkInAt: row.checkInAt,
    checkOutAt: row.checkOutAt,
    checkInSource: row.checkInSource,
    checkOutSource: row.checkOutSource,
    breakMinutes: row.breakMinutes,
    note: row.note,
    updatedAt: row.updatedAt,
  };

// ─── The employee's own attendance ───────────────────────────────────────────────────────────────────────────────

/**
 * The dashboard card and My Attendance: the running or latest shift, the period's days (every day, worked or not)
 * and their totals. Opening it after the end of the day reminds a still-punched-in employee to punch out.
 */
router.get(
  '/me',
  handle('Failed to load your attendance', async (req, res) => {
    const today = todayLocal();
    const now = new Date();
    const { from, to } = period(req.query);
    const policy = await attendancePolicy();
    const rows = await db
      .select()
      .from(attendance)
      .where(and(eq(attendance.userId, req.user!.id), gte(attendance.date, from < addDays(today, -1) ? from : addDays(today, -1)), lte(attendance.date, to > today ? to : today)))
      .orderBy(desc(attendance.date));
    const byDate = new Map(rows.map((r) => [r.date, r]));
    const offs = await offDays(from, to);
    const last = to < today ? to : today;
    const days: Array<Record<string, unknown> & ReturnType<typeof evaluateDay> & { date: string; status: string | null }> = [];
    for (let d = last; d >= from; d = addDays(d, -1)) {
      const row = byDate.get(d) ?? null;
      const figures = evaluateDay(row, { date: d, today, now, offDay: offs.get(d) ?? null }, policy);
      days.push({ ...(present(row) ?? { status: null, checkInAt: null, checkOutAt: null }), ...figures, date: d, breakMinutes: row?.breakMinutes ?? 0 });
    }
    // The current shift: one still running (also from last night) or else today's
    const todayRow = byDate.get(today) ?? null;
    const yesterday = byDate.get(addDays(today, -1)) ?? null;
    const yesterdayFigures = yesterday && evaluateDay(yesterday, { date: yesterday.date, today, now, offDay: null }, policy);
    const current = yesterdayFigures?.open && !todayRow?.checkInAt ? yesterday : todayRow;
    const currentOff = (await offDays(today, today)).get(today) ?? null;
    const currentFigures = evaluateDay(current, { date: current?.date ?? today, today, now, offDay: current?.date === today || !current ? currentOff : null }, policy);
    if (req.access.punch) await remindPunchOut(req.user!.id, current, policy, now).catch(() => {});

    // Late arrivals count per calendar month; a deduction shows only once HR has approved it
    const marks = await lateTallies([req.user!.id], from, last, policy);
    const lateTotals = sumTallies(marks.tallies, [req.user!.id], from, last);
    const decided = await decidedDeductions([req.user!.id], monthsBetween(from, last));
    const approvedDays = [...decided.values()].reduce((n, d) => n + d.approved, 0);
    const count = (pred: (d: (typeof days)[number]) => boolean) => days.filter(pred).length;
    res.set('Cache-Control', 'no-store');
    res.json({
      canPunch: req.access.punch,
      canManage: req.access.manage,
      canViewTeam: req.access.viewTeam,
      serverNow: now.toISOString(),
      policy: { officeStart: policy.officeStart, officeEnd: policy.officeEnd, timezone: policy.timezone },
      current: current ? { ...present(current), ...currentFigures } : { date: today, status: null, ...currentFigures },
      from,
      to,
      days,
      summary: {
        present: count((d) => d.status === 'PRESENT' || d.dayStatus === 'WORKING' || d.dayStatus === 'MISSING_PUNCH_OUT' || d.dayStatus === 'MISSING_PUNCH_IN'),
        absent: count((d) => d.dayStatus === 'ABSENT'),
        halfDays: count((d) => d.dayStatus === 'HALF_DAY'),
        leave: count((d) => d.dayStatus === 'LEAVE'),
        late: count((d) => d.flags.includes('LATE')),
        earlyDepartures: count((d) => d.flags.includes('EARLY_DEPARTURE')),
        missingPunches: count((d) => d.flags.includes('MISSING_PUNCH_IN') || d.flags.includes('MISSING_PUNCH_OUT')),
        workedMinutes: days.reduce((n, d) => n + d.netMinutes, 0),
        overtimeMinutes: days.reduce((n, d) => n + d.overtimeMinutes, 0),
        // Late arrivals in the months this period touches (the rule counts per calendar month) and what they cost
        lateInMonth: lateTotals.late,
        lateDeductionDays: approvedDays,
      },
      lateRule: { perHalfDay: policy.lateMarksPerHalfDay },
    });
  })
);

router.post('/punch-in', handle('Failed to punch in', async (req, res) => res.status(201).json(present(await punchIn(req.access)))));
router.post('/punch-out', handle('Failed to punch out', async (req, res) => res.json(present(await punchOut(req.access)))));
// Older screens and app builds
router.post('/check-in', handle('Failed to punch in', async (req, res) => res.status(201).json(present(await punchIn(req.access)))));
router.post('/check-out', handle('Failed to punch out', async (req, res) => res.json(present(await punchOut(req.access)))));

// ─── Pop-ups ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Attendance notices that pop up once: corrections and entries by HR, reminders, and HR's review notices */
router.get(
  '/popups',
  handle('Failed to load attendance pop-ups', async (req, res) => {
    const rows = await db
      .select({ id: notifications.id, type: notifications.type, title: notifications.title, body: notifications.body, link: notifications.link, metadata: notifications.metadata, createdAt: notifications.createdAt })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, req.user!.id),
          inArray(notifications.type, POPUP_TYPES),
          sql`${notifications.popupDismissedAt} IS NULL`,
          sql`${notifications.createdAt} > now() - interval '7 days'`
        )
      )
      .orderBy(asc(notifications.createdAt))
      .limit(10);
    res.set('Cache-Control', 'no-store');
    res.json(rows);
  })
);

router.post(
  '/popups/:id/dismiss',
  handle('Failed to dismiss the pop-up', async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Notification not found');
    const updated = await db
      .update(notifications)
      .set({ popupDismissedAt: new Date(), read: true })
      .where(and(eq(notifications.id, req.params.id as string), eq(notifications.userId, req.user!.id), inArray(notifications.type, POPUP_TYPES)))
      .returning({ id: notifications.id });
    if (!updated.length) throw new HttpError(404, 'Notification not found');
    res.json({ ok: true });
  })
);

// ─── Settings ────────────────────────────────────────────────────────────────────────────────────────────────────

router.get('/settings', handle('Failed to load attendance settings', async (_req, res) => res.json(await attendancePolicy())));

router.put(
  '/settings',
  handle('Failed to save attendance settings', async (req, res) => {
    if (!req.access.manage) throw new HttpError(403, 'Only HR, Admin and Super Admin change attendance settings');
    res.json(await updateAttendancePolicy(req.body ?? {}));
  })
);

// ─── Everyone's attendance ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Attendance of the employees the viewer may see for a date range (default today), one row per employee per day,
 * with department, designation, punches and where they came from, break, hours, status and flags.
 * Filters: departmentId, designationId, role, userId, status, issues=1 (only rows that need attention).
 */
router.get(
  '/',
  handle('Failed to load attendance', async (req, res) => {
    const access = req.access;
    if (!access.viewTeam) throw new HttpError(403, 'You can see only your own attendance');
    const today = todayLocal();
    const from = isDateString(req.query.from) ? req.query.from : today;
    const to = isDateString(req.query.to) ? req.query.to : from;
    if (from > to) throw new HttpError(400, 'The start date is after the end date');
    if (addDays(from, MAX_RANGE_DAYS) < to) throw new HttpError(400, 'Choose at most two months');
    const { out, marks, decided } = await teamDays(access, { ...teamFilters(req.query), from, to }, { limit: 5000 });
    const summary = {
      present: out.filter((r) => r.dayStatus === 'PRESENT' || r.dayStatus === 'WORKING' || r.dayStatus === 'HALF_DAY' || r.dayStatus === 'MISSING_PUNCH_OUT' || r.dayStatus === 'MISSING_PUNCH_IN').length,
      absent: out.filter((r) => r.dayStatus === 'ABSENT').length,
      leave: out.filter((r) => r.dayStatus === 'LEAVE').length,
      notCheckedIn: out.filter((r) => r.dayStatus === 'NOT_PUNCHED_IN').length,
      late: out.filter((r) => r.flags.includes('LATE')).length,
      missingPunches: out.filter((r) => r.flags.includes('MISSING_PUNCH_IN') || r.flags.includes('MISSING_PUNCH_OUT')).length,
      discrepancies: out.filter((r) => r.flags.includes('PUNCH_ON_LEAVE')).length,
      unpaidDays: Math.round(out.reduce((n, r) => n + r.unpaidDays, 0) * 10) / 10,
      // Days deducted for late arrivals, per the employees shown, over the months the period touches
      lateDeductionDays: sumTallies(marks.tallies, [...new Set(out.map((r) => r.userId))], from, to).deductionDays,
      // Days due for late arrivals that HR hasn't approved or waived yet
      lateDeductionsPending: (() => {
        const shown = new Set(out.map((r) => r.userId));
        let n = 0;
        for (const [key, t] of marks.tallies) {
          if (!shown.has(key.slice(0, 36))) continue;
          const d = decided.get(key);
          n += Math.max(0, t.deductionDays - (d?.approved ?? 0) - (d?.waived ?? 0));
        }
        return n;
      })(),
    };
    // Whose name opens the assignment calendar
    const assignable = await assignableUserIds(await assigner(req));
    res.json({ from, to, rows: out, summary, canManage: access.manage, assignable, statuses: STATUSES });
  })
);

type TeamFilters = { from: string; to: string; role: string | null; userId: string | null; departmentId: string | null; designationId: string | null; status: string | null; issues: boolean };

function teamFilters(query: AuthRequest['query']): Omit<TeamFilters, 'from' | 'to'> {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    role: str(query.role),
    userId: isUuid(query.userId) ? query.userId : null,
    departmentId: isUuid(query.departmentId) ? query.departmentId : null,
    designationId: isUuid(query.designationId) ? query.designationId : null,
    status: str(query.status),
    issues: query.issues === '1',
  };
}

/**
 * Every visible employee's days in a period, worked out like the screens show them: punches and where they came
 * from, break, hours, status and flags, leave, late arrivals. With fromJoining (the exports) an employee's days start
 * on their joining date, so the days before they joined never count as absent.
 */
async function teamDays(access: AttendanceAccess, f: TeamFilters, opts: { limit: number; fromJoining?: boolean }) {
  const today = todayLocal();
  const now = new Date();
  const { from, to } = f;
  // Coordination without wider access sees production staff only (as before)
  const productionOnly = COORDINATOR_ROLES.includes(access.role) && !access.manage;
  const productionRoles = Object.keys(PRODUCTION_ROLE_LABELS);

  const { rows } = await db.execute<Record<string, unknown>>(sql`
    SELECT u.id AS "userId", u.name, u.username, u.role, d.day::date::text AS date,
      e.employee_code AS "employeeCode",
      dep.id AS "departmentId", dep.name AS department, des.id AS "designationId", des.name AS designation,
      a.id AS "attendanceId", a.status, a.check_in_at AS "checkInAt", a.check_out_at AS "checkOutAt",
      a.check_in_source AS "checkInSource", a.check_out_source AS "checkOutSource", a.break_minutes AS "breakMinutes",
      a.note, a.updated_at AS "updatedAt", ub.name AS "updatedByName",
      lt.name AS "leaveType", la.is_paid AS "leavePaid", la.half_day_session AS "halfDaySession",
      EXISTS (SELECT 1 FROM bdm_leaves l WHERE l.user_id = u.id AND d.day BETWEEN l.from_date AND l.to_date) AS "onLeaveRegister",
      EXISTS (SELECT 1 FROM attendance_changes c WHERE c.attendance_id = a.id AND c.action = 'HR_CORRECTION') AS corrected
    FROM users u
    CROSS JOIN generate_series(${from}::date, ${to}::date, interval '1 day') AS d(day)
    LEFT JOIN employees e ON e.user_id = u.id
    LEFT JOIN departments dep ON dep.id = e.department_id
    LEFT JOIN designations des ON des.id = e.designation_id
    LEFT JOIN attendance a ON a.user_id = u.id AND a.date = d.day::date
    LEFT JOIN users ub ON ub.id = a.updated_by
    LEFT JOIN leave_applications la ON la.id = a.leave_application_id
    LEFT JOIN leave_types lt ON lt.id = la.leave_type_id
    WHERE u.is_active AND u.role <> 'CLIENT'
      AND ${visibleEmployees(access, productionOnly, productionRoles)}
      AND ${keepsAttendance}
      ${f.role ? sql`AND u.role = ${f.role}` : sql``}
      ${f.userId ? sql`AND u.id = ${f.userId}` : sql``}
      ${f.departmentId ? sql`AND e.department_id = ${f.departmentId}` : sql``}
      ${f.designationId ? sql`AND e.designation_id = ${f.designationId}` : sql``}
      ${opts.fromJoining ? sql`AND (a.id IS NOT NULL OR d.day::date >= COALESCE(e.joining_date, u.created_at::date))` : sql``}
    ORDER BY d.day DESC, u.name
    LIMIT ${opts.limit}`);

  const offs = await offDays(from, to);
  const unpaid = new Map(
    (await unpaidLeave({ from, to, userIds: [...new Set(rows.map((r) => r.userId as string))] })).map((d) => [`${d.userId}:${d.date}`, d])
  );
  const policy = await attendancePolicy();
  const date = (v: unknown) => (v ? new Date(v as string) : null);
  const userIds = [...new Set(rows.map((r) => r.userId as string))];
  const marks = await lateTallies(userIds, from, to < today ? to : today, policy);
  const decided = await decidedDeductions(userIds, monthsBetween(from, to));
  let out = rows.map((r) => {
    const row = r.attendanceId
      ? { status: r.status as Row['status'], checkInAt: date(r.checkInAt), checkOutAt: date(r.checkOutAt), breakMinutes: Number(r.breakMinutes ?? 0) }
      : null;
    const figures = evaluateDay(row, { date: r.date as string, today, now, offDay: offs.get(r.date as string) ?? null, onLeaveRegister: !!r.onLeaveRegister }, policy);
    const key = `${r.userId as string}:${r.date as string}`;
    if (marks.deductionDays.has(key)) figures.flags.push('LATE_DEDUCTION');
    const tally = marks.tallies.get(`${r.userId as string}:${(r.date as string).slice(0, 7)}`);
    return {
      ...r,
      userId: r.userId as string,
      date: r.date as string,
      roleLabel: PRODUCTION_ROLE_LABELS[r.role as string] ?? (r.role as string).replace(/_/g, ' '),
      // Kept for older screens: the day as it shows
      status: figures.dayStatus === 'NOT_PUNCHED_IN' ? 'NOT_CHECKED_IN' : figures.dayStatus,
      recordedStatus: (r.status as string | null) ?? null,
      ...figures,
      // The break as recorded (figures.breakMinutes is what was taken off the hours)
      breakMinutes: Number(r.breakMinutes ?? 0),
      workingMinutes: figures.netMinutes,
      unpaidDays: unpaid.get(key)?.days ?? 0,
      unpaidReason: unpaid.get(key)?.reason ?? null,
      // This employee's late arrivals and deducted days in this row's month so far
      lateInMonth: tally?.late ?? 0,
      lateDeductionDays: tally?.deductionDays ?? 0,
      // Still waiting for HR to approve or waive
      lateDeductionPending: Math.max(0, (tally?.deductionDays ?? 0) - (decided.get(`${r.userId as string}:${(r.date as string).slice(0, 7)}`)?.approved ?? 0) - (decided.get(`${r.userId as string}:${(r.date as string).slice(0, 7)}`)?.waived ?? 0)),
    };
  });
  if (f.status) out = out.filter((r) => r.dayStatus === f.status || r.flags.includes(f.status as never));
  if (f.issues) out = out.filter((r) => r.flags.some((fl) => fl === 'MISSING_PUNCH_IN' || fl === 'MISSING_PUNCH_OUT' || fl === 'PUNCH_ON_LEAVE'));
  return { out: out as Array<(typeof out)[number] & Record<string, unknown>>, marks, decided, truncated: rows.length >= opts.limit };
}

/** Departments, designations and the employees the viewer may see, for the filters and the entry form */
router.get(
  '/filter-options',
  handle('Failed to load the filters', async (req, res) => {
    if (!req.access.viewTeam) throw new HttpError(403, 'Forbidden');
    const productionOnly = COORDINATOR_ROLES.includes(req.access.role) && !req.access.manage;
    const [deps, desigs, people] = await Promise.all([
      db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM departments ORDER BY name`),
      db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM designations WHERE active ORDER BY name`),
      db.execute<{ id: string; name: string; role: string }>(sql`
        SELECT u.id, u.name, u.role FROM users u
        WHERE u.is_active AND ${keepsAttendance} AND ${visibleEmployees(req.access, productionOnly, Object.keys(PRODUCTION_ROLE_LABELS))}
        ORDER BY u.name`),
    ]);
    res.json({ departments: deps.rows, designations: desigs.rows, employees: people.rows });
  })
);

// ─── CSV downloads ───────────────────────────────────────────────────────────────────────────────────────────────

const STATUS_TEXT: Record<string, string> = {
  PRESENT: 'Present', WORKING: 'Working', ABSENT: 'Absent', HALF_DAY: 'Half Day', LEAVE: 'Leave', WEEKLY_OFF: 'Weekly Off', HOLIDAY: 'Holiday',
  NOT_PUNCHED_IN: 'Not Punched In', MISSING_PUNCH_IN: 'Missing Punch In', MISSING_PUNCH_OUT: 'Missing Punch Out',
};
const SOURCE_TEXT: Record<string, string> = { SELF: 'Self punch', BIOMETRIC_HR: 'Biometric (HR)', CORRECTION: 'HR correction' };
const ACTION_TEXT: Record<string, string> = { PUNCH_IN: 'Punch in', PUNCH_OUT: 'Punch out', HR_ENTRY: 'HR entry', HR_CORRECTION: 'HR correction' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MAX_EXPORT_ROWS = 250_000;
const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;
const time = (v: unknown) => (v ? zonedTime(new Date(v as string)) : '');
const fileSlug = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'employee';
const PRESENT_STATUSES = ['PRESENT', 'WORKING', 'MISSING_PUNCH_IN', 'MISSING_PUNCH_OUT'];

/**
 * Attendance as CSV (UTF-8 with BOM, office time): ?kind=detailed (one line per employee per date), summary (one line
 * per employee) or punches (every punch, entry and correction). Period: ?month=YYYY-MM, ?from=&to=, or ?overall=1
 * (from the first record). Filters as the team screen. Everyone may download their own; managers their team; HR,
 * Admin and Super Admin everyone. Future days are left out, and weekly offs and holidays never count as absent.
 */
router.get(
  '/export',
  handle('Failed to prepare the attendance download', async (req, res) => {
    const access = req.access;
    const q = req.query;
    const kind = q.kind === 'summary' || q.kind === 'punches' ? q.kind : 'detailed';
    const filters = teamFilters(q);
    // Without team access the only attendance anyone downloads is their own
    if (!access.viewTeam) {
      if (filters.userId && filters.userId !== access.userId) throw new HttpError(403, 'You can download only your own attendance');
      filters.userId = access.userId;
      filters.departmentId = filters.designationId = filters.role = null;
    } else if (filters.userId && filters.userId !== access.userId && !access.viewAll) {
      const { rows } = await db.execute(sql`SELECT 1 FROM users u WHERE u.id = ${filters.userId} AND ${visibleEmployees(access, false, [])}`);
      if (!rows.length) throw new HttpError(403, 'This employee is not in your team');
    }

    const today = todayLocal();
    const overall = q.overall === '1' || q.overall === 'true';
    let from: string;
    let to: string;
    let key: string;
    if (overall) {
      const { rows } = await db.execute<{ first: string | null }>(sql`
        SELECT LEAST(
          (SELECT min(a.date)::text FROM attendance a ${filters.userId ? sql`WHERE a.user_id = ${filters.userId}` : sql``}),
          (SELECT min(e.joining_date)::text FROM employees e ${filters.userId ? sql`WHERE e.user_id = ${filters.userId}` : sql``})) AS first`);
      from = rows[0]?.first ?? `${today.slice(0, 7)}-01`;
      to = today;
      key = 'overall';
    } else {
      ({ from, to } = period(q.month ? q : { ...q, from: q.from ?? `${today.slice(0, 7)}-01`, to: q.to ?? today }, 3660));
      key = typeof q.month === 'string' && /^\d{4}-\d{2}$/.test(q.month) ? q.month : from === to ? from : `${from}-to-${to}`;
    }
    if (from > today) throw new HttpError(400, 'There is no attendance in the future yet');
    if (to > today) to = today;

    let person: string | null = null;
    if (filters.userId) {
      const { rows } = await db.execute<{ name: string }>(sql`SELECT name FROM users WHERE id = ${filters.userId}`);
      person = rows[0]?.name ?? null;
    }
    const subject = person ? fileSlug(person) : kind === 'summary' ? 'summary' : kind === 'punches' ? 'punch-log' : 'overall';
    const prefix = person && kind !== 'detailed' ? `${kind === 'summary' ? 'summary' : 'punch-log'}-` : '';
    const filename = subject === key ? `attendance-${key}.csv` : `attendance-${prefix}${subject}-${key}.csv`;

    let body: string;
    let count = 0;
    if (kind === 'punches') {
      const productionOnly = COORDINATOR_ROLES.includes(access.role) && !access.manage;
      const { rows } = await db.execute<Record<string, unknown>>(sql`
        SELECT u.name, e.employee_code AS code, dep.name AS department, c.date::text AS date, c.action, c.source, c.before, c.after, c.reason,
          cb.name AS "changedBy", c.created_at AS at
        FROM attendance_changes c
        JOIN users u ON u.id = c.user_id
        LEFT JOIN employees e ON e.user_id = u.id
        LEFT JOIN departments dep ON dep.id = e.department_id
        LEFT JOIN users cb ON cb.id = c.changed_by
        WHERE c.date BETWEEN ${from}::date AND ${to}::date
          AND ${visibleEmployees(access, productionOnly, Object.keys(PRODUCTION_ROLE_LABELS))}
          ${filters.userId ? sql`AND u.id = ${filters.userId}` : sql``}
          ${filters.departmentId ? sql`AND e.department_id = ${filters.departmentId}` : sql``}
          ${filters.designationId ? sql`AND e.designation_id = ${filters.designationId}` : sql``}
        ORDER BY c.date DESC, u.name, c.created_at
        LIMIT ${MAX_EXPORT_ROWS}`);
      const snap = (v: unknown, field: 'checkInAt' | 'checkOutAt') => time((v as Record<string, unknown> | null)?.[field]);
      body = csv([
        ['Employee ID', 'Employee Name', 'Department', 'Date', 'Action', 'Source', 'Punch In Before', 'Punch Out Before', 'Punch In After', 'Punch Out After', 'Status After', 'Changed By', 'Reason', 'Recorded At'],
        ...rows.map((r) => [
          r.code as string | null, r.name as string, r.department as string | null, r.date as string, ACTION_TEXT[r.action as string] ?? (r.action as string),
          SOURCE_TEXT[r.source as string] ?? (r.source as string | null), snap(r.before, 'checkInAt'), snap(r.before, 'checkOutAt'),
          snap(r.after, 'checkInAt'), snap(r.after, 'checkOutAt'), STATUS_TEXT[(r.after as Record<string, string> | null)?.status ?? ''] ?? '',
          r.changedBy as string | null, r.reason as string | null,
          new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'short' }).format(new Date(r.at as string)),
        ]),
      ]);
      count = rows.length;
    } else {
      const { out, truncated } = await teamDays(access, { ...filters, from, to }, { limit: MAX_EXPORT_ROWS, fromJoining: true });
      if (truncated) throw new HttpError(400, 'That is too much attendance for one file: choose a shorter period or a department');
      if (kind === 'detailed') {
        const sorted = [...out].sort((a, b) => (a.name as string).localeCompare(b.name as string) || a.date.localeCompare(b.date));
        body = csv([
          ['Employee ID', 'Employee Name', 'Department', 'Designation / Role', 'Date', 'Day', 'Punch In', 'Punch Out', 'Total Working Hours', 'Break (min)',
            'Late Arrival (min)', 'Early Departure (min)', 'Overtime (hours)', 'Status', 'Leave Type', 'Attendance Source', 'HR Remarks'],
          ...sorted.map((r) => {
            const sources = [...new Set([r.checkInSource, r.checkOutSource].filter(Boolean) as string[])].map((x) => SOURCE_TEXT[x] ?? x).join(' / ');
            return [
              r.employeeCode as string | null, r.name as string, r.department as string | null, (r.designation as string | null) ?? r.roleLabel,
              r.date, WEEKDAYS[new Date(`${r.date}T00:00:00Z`).getUTCDay()], time(r.checkInAt), time(r.checkOutAt),
              r.checkInAt ? hours(r.netMinutes) : 0, r.breakMinutes, r.lateMinutes, r.earlyMinutes, hours(r.overtimeMinutes),
              STATUS_TEXT[r.dayStatus] ?? r.dayStatus, (r.leaveType as string | null) ?? (r.dayStatus === 'LEAVE' ? 'Leave' : ''), sources, (r.note as string | null) ?? '',
            ];
          }),
        ]);
        count = sorted.length;
      } else {
        type Totals = { name: string; department: string | null; working: number; present: number; absent: number; leave: number; half: number; late: number; minutes: number; overtime: number };
        const by = new Map<string, Totals>();
        for (const r of out) {
          const t = by.get(r.userId) ?? { name: r.name as string, department: (r.department as string | null) ?? null, working: 0, present: 0, absent: 0, leave: 0, half: 0, late: 0, minutes: 0, overtime: 0 };
          // A working day: not a weekly off or holiday, and over (today counts once punched in)
          const off = r.dayStatus === 'WEEKLY_OFF' || r.dayStatus === 'HOLIDAY' || r.dayStatus === 'NOT_PUNCHED_IN';
          if (!off) t.working += 1;
          if (PRESENT_STATUSES.includes(r.dayStatus)) t.present += 1;
          if (r.dayStatus === 'ABSENT') t.absent += 1;
          if (r.dayStatus === 'LEAVE') t.leave += 1;
          if (r.dayStatus === 'HALF_DAY') t.half += 1;
          if (r.flags.includes('LATE')) t.late += 1;
          t.minutes += r.netMinutes;
          t.overtime += r.overtimeMinutes;
          by.set(r.userId, t);
        }
        const list = [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
        body = csv([
          ['Employee Name', 'Department', 'Total Working Days', 'Present', 'Absent', 'Leave', 'Half Days', 'Late Arrivals', 'Total Working Hours', 'Total Overtime (hours)', 'Attendance %'],
          ...list.map((t) => [
            t.name, t.department, t.working, t.present, t.absent, t.leave, t.half, t.late, hours(t.minutes), hours(t.overtime),
            // Present days and half of each half day, over the working days (blank when there were none)
            t.working ? Math.round(((t.present + t.half * 0.5) / t.working) * 10000) / 100 : null,
          ]),
        ]);
        count = list.length;
      }
    }
    await logActivity(req, 'exported', `Attendance ${kind} CSV downloaded (${from} to ${to})`, null, { kind, from, to, userId: filters.userId, rows: count });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(body);
  })
);

// ─── Assigning days (services/assignDays.ts) ─────────────────────────────────────────────────────────────────────

const assigner = async (req: Req): Promise<Assigner> => ({ ...(await leaveAccess(req.user!)), manage: req.access.manage });

/** Everyone the viewer assigns days to, for Leave Management */
router.get('/assign/people', handle('Failed to load the employees', async (req, res) => res.json(await assignablePeople(await assigner(req)))));

/** One employee's month for the calendar (?userId=&month=YYYY-MM), with their leave balances */
router.get('/assign', handle('Failed to load the calendar', async (req, res) => res.json(await assignCalendar(await assigner(req), req.query.userId, req.query.month))));

/** Marks the chosen days: { userId, dates, mark: PRESENT | ABSENT | HALF_DAY | LEAVE | WEEKLY_OFF | HOLIDAY, leaveTypeId?, halfDaySession?, reason? } */
router.post(
  '/assign',
  handle('Failed to assign the days', async (req, res) => {
    const out = await assignDays(await assigner(req), req.body ?? {});
    if (out.saved) await logActivity(req, 'updated', `Assigned ${out.saved} day(s) as ${req.body.mark} to ${out.name}`, null, { userId: req.body.userId, mark: req.body.mark, dates: req.body.dates });
    res.json(out);
  })
);

/** HR's review of a month's late-arrival deductions (?month=YYYY-MM) */
router.get('/late-deductions', handle('Failed to load late deductions', async (req, res) => res.json(await lateDeductionReview(req.access, req.query.month))));

/** HR approves (deducting leave) or waives what is due: { userId, month, action: APPROVE | WAIVE, leaveTypeId, remarks } */
router.post('/late-deductions', handle('Failed to save the late deduction', async (req, res) => res.status(201).json(await decideLateDeduction(req.access, req.body ?? {}))));

/** HR enters or corrects many employees' days at once (all or nothing) */
router.post(
  '/entries',
  handle('Failed to save attendance', async (req, res) => {
    const entries = (req.body?.entries ?? null) as EntryInput[] | null;
    res.json(await saveEntries(req.access, entries ?? []));
  })
);

/** One day of one employee (also the older Mark screen): times as HH:MM, status, break, note and the reason */
router.put(
  '/:userId/:date',
  handle('Failed to update attendance', async (req, res) => {
    const userId = req.params.userId as string;
    const date = req.params.date as string;
    if (!isUuid(userId) || !isDateString(date)) throw new HttpError(404, 'Not found');
    res.json(await saveEntries(req.access, [{ ...(req.body ?? {}), userId, date }]));
  })
);

/** Who changed a day and how: punches, entries and corrections with the times before and after and the reason */
router.get(
  '/:userId/:date/changes',
  handle('Failed to load the change history', async (req, res) => {
    const userId = req.params.userId as string;
    const date = req.params.date as string;
    if (!isUuid(userId) || !isDateString(date)) throw new HttpError(404, 'Not found');
    if (userId !== req.user!.id && !req.access.viewTeam) throw new HttpError(403, 'Forbidden');
    if (userId !== req.user!.id && !req.access.viewAll) {
      const { rows } = await db.execute(sql`SELECT 1 FROM users u WHERE u.id = ${userId} AND ${visibleEmployees(req.access, false, [])}`);
      if (!rows.length) throw new HttpError(403, 'Forbidden');
    }
    res.json(await changesFor(userId, date));
  })
);

export default router;
