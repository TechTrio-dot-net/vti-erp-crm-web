import { Router, type Response } from 'express';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { attendance, notifications } from '../db/schema';
import { authMiddleware, type AuthRequest } from '../lib/auth';
import { HttpError, isUuid, sendError } from '../lib/http';
import { addDays, isDateString, todayLocal } from '../lib/crm';
import { COORDINATOR_ROLES, PRODUCTION_ROLE_LABELS } from '../../lib/production';
import { unpaidLeave } from '../services/leave';
import {
  STATUSES,
  attendanceAccess,
  attendancePolicy,
  changesFor,
  evaluateDay,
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
function period(query: AuthRequest['query']): { from: string; to: string } {
  const today = todayLocal();
  if (typeof query.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(query.month)) {
    const from = `${query.month}-01`;
    const next = addDays(`${query.month}-28`, 4).slice(0, 7);
    return { from, to: addDays(`${next}-01`, -1) };
  }
  const from = isDateString(query.from) ? query.from : `${today.slice(0, 7)}-01`;
  const to = isDateString(query.to) ? query.to : isDateString(query.from) ? from : today;
  if (from > to) throw new HttpError(400, 'The start date is after the end date');
  if (addDays(from, MAX_RANGE_DAYS) < to) throw new HttpError(400, 'Choose at most two months');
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
    const now = new Date();
    const from = isDateString(req.query.from) ? req.query.from : today;
    const to = isDateString(req.query.to) ? req.query.to : from;
    if (from > to) throw new HttpError(400, 'The start date is after the end date');
    if (addDays(from, MAX_RANGE_DAYS) < to) throw new HttpError(400, 'Choose at most two months');
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    const role = str(req.query.role);
    const userId = isUuid(req.query.userId) ? req.query.userId : null;
    const departmentId = isUuid(req.query.departmentId) ? req.query.departmentId : null;
    const designationId = isUuid(req.query.designationId) ? req.query.designationId : null;
    const statusFilter = str(req.query.status);
    const issuesOnly = req.query.issues === '1';
    // Coordination without wider access sees production staff only (as before)
    const productionOnly = COORDINATOR_ROLES.includes(access.role) && !access.manage;
    const productionRoles = Object.keys(PRODUCTION_ROLE_LABELS);

    const { rows } = await db.execute<Record<string, unknown>>(sql`
      SELECT u.id AS "userId", u.name, u.username, u.role, d.day::date::text AS date,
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
        ${role ? sql`AND u.role = ${role}` : sql``}
        ${userId ? sql`AND u.id = ${userId}` : sql``}
        ${departmentId ? sql`AND e.department_id = ${departmentId}` : sql``}
        ${designationId ? sql`AND e.designation_id = ${designationId}` : sql``}
      ORDER BY d.day DESC, u.name
      LIMIT 5000`);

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
    if (statusFilter) out = out.filter((r) => r.dayStatus === statusFilter || r.flags.includes(statusFilter as never));
    if (issuesOnly) out = out.filter((r) => r.flags.some((f) => f === 'MISSING_PUNCH_IN' || f === 'MISSING_PUNCH_OUT' || f === 'PUNCH_ON_LEAVE'));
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
      lateDeductionDays: sumTallies(marks.tallies, [...new Set(out.map((r) => (r as Record<string, unknown>).userId as string))], from, to).deductionDays,
      // Days due for late arrivals that HR hasn't approved or waived yet
      lateDeductionsPending: (() => {
        const shown = new Set(out.map((r) => (r as Record<string, unknown>).userId as string));
        let n = 0;
        for (const [key, t] of marks.tallies) {
          if (!shown.has(key.slice(0, 36))) continue;
          const d = decided.get(key);
          n += Math.max(0, t.deductionDays - (d?.approved ?? 0) - (d?.waived ?? 0));
        }
        return n;
      })(),
    };
    res.json({ from, to, rows: out, summary, canManage: access.manage, statuses: STATUSES });
  })
);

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
