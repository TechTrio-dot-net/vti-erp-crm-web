import { Router, type Response } from 'express';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { attendance, users, type AttendanceStatus } from '../db/schema';
import { authMiddleware, type AuthRequest } from '../lib/auth';
import { HttpError, isUuid, sendError } from '../lib/http';
import { addDays, isDateString, todayLocal } from '../lib/crm';
import { COORDINATOR_ROLES, PRODUCTION_ROLE_LABELS } from '../../lib/production';
import { unpaidLeave } from '../services/leave';

/**
 * Daily attendance: employees check in and out themselves; admins and HR see everyone and mark leave or absence.
 * Attendance is kept apart from task time tracking: starting a task never marks anyone present, and checking out
 * never stops a task. Sales staff on leave in the BDM leave register (bdm_leaves) show as on leave, and an approved
 * leave application (routes/leave.ts) marks its days On Leave or Half Day with the leave type, paid or unpaid.
 */
const router = Router();
router.use(authMiddleware);

const MANAGE_ROLES = ['SUPER_ADMIN', 'MANAGEMENT', 'VTI_ADMIN', 'ADMIN', 'HR', 'VTI_HR'];
const VIEW_ROLES = [...MANAGE_ROLES, 'PROJECT_MANAGER', ...COORDINATOR_ROLES];
const STATUSES: AttendanceStatus[] = ['PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY'];

function handle(fallback: string, fn: (req: AuthRequest, res: Response) => Promise<unknown>) {
  return async (req: AuthRequest, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };
}

router.use((req: AuthRequest, res, next) => {
  if (req.user!.role === 'CLIENT') return res.status(403).json({ message: 'Forbidden' });
  next();
});

const minutesBetween = (a: Date | null, b: Date | null) => (a ? Math.max(0, Math.round(((b ?? new Date()).getTime() - a.getTime()) / 60000)) : 0);

router.get(
  '/me',
  handle('Failed to load your attendance', async (req, res) => {
    const today = todayLocal();
    const rows = await db
      .select()
      .from(attendance)
      .where(and(eq(attendance.userId, req.user!.id), gte(attendance.date, addDays(today, -30))))
      .orderBy(desc(attendance.date));
    res.json({
      today: rows.find((r) => r.date === today) ?? null,
      history: rows.map((r) => ({ ...r, workingMinutes: minutesBetween(r.checkInAt, r.checkOutAt ?? (r.date === today ? null : r.checkInAt)) })),
    });
  })
);

router.post(
  '/check-in',
  handle('Failed to check in', async (req, res) => {
    const today = todayLocal();
    const [existing] = await db.select().from(attendance).where(and(eq(attendance.userId, req.user!.id), eq(attendance.date, today))).limit(1);
    if (existing?.checkInAt && !existing.checkOutAt) throw new HttpError(409, 'You are already checked in');
    if (existing?.checkOutAt) throw new HttpError(409, 'You have already checked out today');
    if (existing?.status === 'LEAVE') throw new HttpError(409, 'You are marked on leave today. Ask HR to change it.');
    const [row] = await db
      .insert(attendance)
      .values({ userId: req.user!.id, date: today, checkInAt: new Date(), status: 'PRESENT' })
      // A half-day leave keeps the day as Half Day when the employee checks in for the other half
      .onConflictDoUpdate({
        target: [attendance.userId, attendance.date],
        set: { checkInAt: new Date(), status: sql`CASE WHEN ${attendance.leaveApplicationId} IS NOT NULL THEN ${attendance.status} ELSE 'PRESENT' END`, updatedAt: new Date() },
      })
      .returning();
    res.status(201).json(row);
  })
);

router.post(
  '/check-out',
  handle('Failed to check out', async (req, res) => {
    const today = todayLocal();
    const [row] = await db
      .update(attendance)
      .set({ checkOutAt: new Date(), updatedAt: new Date() })
      .where(and(eq(attendance.userId, req.user!.id), eq(attendance.date, today), sql`${attendance.checkInAt} IS NOT NULL`, sql`${attendance.checkOutAt} IS NULL`))
      .returning();
    if (!row) throw new HttpError(409, 'Check in first');
    res.json(row);
  })
);

/**
 * Attendance of every employee for a date range (default today), one row per employee per day. A past day with no
 * record is Absent; a day in the BDM leave register is Leave.
 */
router.get(
  '/',
  handle('Failed to load attendance', async (req, res) => {
    if (!VIEW_ROLES.includes(req.user!.role)) throw new HttpError(403, 'Forbidden');
    const today = todayLocal();
    const from = isDateString(req.query.from) ? req.query.from : today;
    const to = isDateString(req.query.to) ? req.query.to : from;
    if (from > to) throw new HttpError(400, 'The start date is after the end date');
    if (new Date(to).getTime() - new Date(from).getTime() > 62 * 86_400_000) throw new HttpError(400, 'Choose at most two months');
    const role = typeof req.query.role === 'string' && req.query.role ? req.query.role : null;
    const userId = typeof req.query.userId === 'string' && isUuid(req.query.userId) ? req.query.userId : null;
    // Coordination sees production staff only
    const productionOnly = COORDINATOR_ROLES.includes(req.user!.role);
    const productionRoles = Object.keys(PRODUCTION_ROLE_LABELS);

    const { rows } = await db.execute<Record<string, unknown>>(sql`
      SELECT u.id AS "userId", u.name, u.username, u.role, d.day::date::text AS date,
        a.id AS "attendanceId", a.status, a.check_in_at AS "checkInAt", a.check_out_at AS "checkOutAt", a.note,
        lt.name AS "leaveType", la.is_paid AS "leavePaid", la.half_day_session AS "halfDaySession",
        EXISTS (SELECT 1 FROM bdm_leaves l WHERE l.user_id = u.id AND d.day BETWEEN l.from_date AND l.to_date) AS "onLeaveRegister"
      FROM users u
      CROSS JOIN generate_series(${from}::date, ${to}::date, interval '1 day') AS d(day)
      LEFT JOIN attendance a ON a.user_id = u.id AND a.date = d.day::date
      LEFT JOIN leave_applications la ON la.id = a.leave_application_id
      LEFT JOIN leave_types lt ON lt.id = la.leave_type_id
      WHERE u.is_active AND u.role <> 'CLIENT'
        ${role ? sql`AND u.role = ${role}` : sql``}
        ${userId ? sql`AND u.id = ${userId}` : sql``}
        ${productionOnly ? sql`AND u.role IN (${sql.join(productionRoles.map((r) => sql`${r}`), sql`, `)})` : sql``}
      ORDER BY d.day DESC, u.name
      LIMIT 5000`);

    // Days away without approved leave are unpaid (services/leave.ts unpaidLeave)
    const unpaid = new Map(
      (await unpaidLeave({ from, to, userIds: [...new Set(rows.map((r) => r.userId as string))] })).map((d) => [`${d.userId}:${d.date}`, d])
    );
    const out = rows.map((r) => {
      const checkInAt = r.checkInAt ? new Date(r.checkInAt as string) : null;
      const checkOutAt = r.checkOutAt ? new Date(r.checkOutAt as string) : null;
      let status = (r.status as string | null) ?? null;
      if (!status) status = r.onLeaveRegister ? 'LEAVE' : (r.date as string) < today ? 'ABSENT' : 'NOT_CHECKED_IN';
      return {
        ...r,
        roleLabel: PRODUCTION_ROLE_LABELS[r.role as string] ?? (r.role as string).replace(/_/g, ' '),
        status,
        unpaidDays: unpaid.get(`${r.userId as string}:${r.date as string}`)?.days ?? 0,
        unpaidReason: unpaid.get(`${r.userId as string}:${r.date as string}`)?.reason ?? null,
        workingMinutes: checkInAt ? minutesBetween(checkInAt, checkOutAt ?? ((r.date as string) === today ? null : checkInAt)) : 0,
      };
    });
    const summary = {
      present: out.filter((r) => r.status === 'PRESENT' || r.status === 'HALF_DAY').length,
      absent: out.filter((r) => r.status === 'ABSENT').length,
      leave: out.filter((r) => r.status === 'LEAVE').length,
      notCheckedIn: out.filter((r) => r.status === 'NOT_CHECKED_IN').length,
      unpaidDays: Math.round(out.reduce((n, r) => n + r.unpaidDays, 0) * 10) / 10,
    };
    res.json({ from, to, rows: out, summary, canManage: MANAGE_ROLES.includes(req.user!.role) });
  })
);

/** Admins / HR set a day's status (leave, absent, half day) and may correct the times */
router.put(
  '/:userId/:date',
  handle('Failed to update attendance', async (req, res) => {
    if (!MANAGE_ROLES.includes(req.user!.role)) throw new HttpError(403, 'Forbidden');
    const userId = req.params.userId as string;
    const date = req.params.date as string;
    if (!isUuid(userId) || !isDateString(date)) throw new HttpError(404, 'Not found');
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new HttpError(404, 'Employee not found');
    const status = req.body?.status as AttendanceStatus;
    if (!STATUSES.includes(status)) throw new HttpError(400, 'Status must be PRESENT, ABSENT, LEAVE or HALF_DAY');
    const time = (v: unknown, field: string) => {
      if (v === undefined) return undefined;
      if (v === null || v === '') return null;
      const d = new Date(v as string);
      if (Number.isNaN(d.getTime())) throw new HttpError(400, `Invalid ${field}`);
      return d;
    };
    const checkInAt = time(req.body?.checkInAt, 'check-in time');
    const checkOutAt = time(req.body?.checkOutAt, 'check-out time');
    if (checkInAt && checkOutAt && checkOutAt < checkInAt) throw new HttpError(400, 'Check-out is before check-in');
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) || null : undefined;
    const set = {
      status,
      markedBy: req.user!.id,
      // Marked by hand: HR owns the day now, so cancelling the leave later won't change it back
      leaveApplicationId: null,
      preLeaveStatus: null,
      updatedAt: new Date(),
      ...(checkInAt !== undefined && { checkInAt }),
      ...(checkOutAt !== undefined && { checkOutAt }),
      ...(note !== undefined && { note }),
    };
    const [row] = await db
      .insert(attendance)
      .values({ userId, date, ...set })
      .onConflictDoUpdate({ target: [attendance.userId, attendance.date], set })
      .returning();
    res.json(row);
  })
);

export default router;
