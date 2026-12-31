import { randomUUID } from 'crypto';
import { NO_PERSONAL_LEAVE_ROLES } from '../../lib/leaveRoles';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db/index';
import {
  LEAVE_STATUSES,
  departments,
  designations,
  employees,
  leaveApplications,
  leaveEvents,
  leaveHolidays,
  leaveBalances,
  leaveTypes,
  notifications,
  users,
  type LeaveDuration,
  type LeaveStatus,
} from '../db/schema';
import { authMiddleware, type AuthRequest } from '../lib/auth';
import { HttpError, isUuid, sendError, uuidParam } from '../lib/http';
import { addDays, isDateString, todayLocal } from '../lib/crm';
import { MAX_UPLOAD_BYTES, getObject, putObject } from '../lib/storage';
import { bumpSignal } from '../lib/realtime';
import { absentOn, markedAbsent, upcomingAbsences } from '../services/absence';
import { logActivity } from '../erp/activity';
import {
  applicant,
  applicationQuery,
  applyForLeave,
  balancesFor,
  canDecideFor,
  cancelLeave,
  countLeaveDays,
  decideLeave,
  filterConditions,
  keepLeave,
  leaveAccess,
  leavePolicy,
  leaveProfile,
  managedBy,
  present,
  requestCancellation,
  scopeFilter,
  unpaidLeave,
  unpaidTotals,
  updatePolicy,
  validateApplication,
  withdrawLeave,
  type ApplicationFilters,
  type LeaveAccess,
} from '../services/leave';

/**
 * Leave management API. Every staff account applies and sees only its own applications; approvers (Roles &
 * Permissions: leave.approve_all / leave.approve_team) see and decide the applications in their scope; HR
 * (leave.settings) configures types, entitlements, holidays and weekly offs. Every rule is checked here, whatever
 * the page shows.
 */
const router = Router();
router.use(authMiddleware);
router.param('id', uuidParam);
router.use((req: AuthRequest, res, next) => {
  if (req.user!.role === 'CLIENT') return res.status(403).json({ message: 'Forbidden' });
  next();
});

type Handler = (req: AuthRequest & { access: LeaveAccess }, res: Response) => Promise<unknown>;

function handle(fallback: string, fn: Handler) {
  return async (req: AuthRequest, res: Response) => {
    try {
      const access = await leaveAccess(req.user!);
      await fn(Object.assign(req, { access }), res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const requireApprover = (a: LeaveAccess) => {
  if (!a.team) throw new HttpError(403, 'Only HR, admins and managers can manage leave applications');
};
const requireSettings = (a: LeaveAccess) => {
  if (!a.settings) throw new HttpError(403, 'Only HR can change leave settings');
};

function readFilters(q: Request['query']): ApplicationFilters {
  const status = text(q.status)?.toUpperCase();
  const f: ApplicationFilters = {
    userId: isUuid(q.userId) ? q.userId : undefined,
    departmentId: isUuid(q.departmentId) ? q.departmentId : undefined,
    designation: text(q.designation),
    leaveTypeId: isUuid(q.leaveTypeId) ? q.leaveTypeId : undefined,
    status: LEAVE_STATUSES.includes(status as LeaveStatus) ? (status as LeaveStatus) : undefined,
    from: isDateString(q.from) ? q.from : undefined,
    to: isDateString(q.to) ? q.to : undefined,
    search: text(q.search)?.slice(0, 100),
  };
  if (f.from && f.to && f.from > f.to) throw new HttpError(400, 'The start date is after the end date');
  return f;
}

// ─── Supporting document ──────────────────────────────────────────────────────────────────────────────────────────

const DOCUMENT_TYPES: { mime: string; ext: string; matches: (b: Buffer) => boolean }[] = [
  { mime: 'application/pdf', ext: '.pdf', matches: (b) => b.toString('ascii', 0, 5) === '%PDF-' },
  { mime: 'image/jpeg', ext: '.jpg', matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', ext: '.png', matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', ext: '.webp', matches: (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
];
const MAX_DOCUMENT_BYTES = Math.min(MAX_UPLOAD_BYTES, 4 * 1024 * 1024);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } });

function uploadDocument(req: Request, res: Response, next: NextFunction) {
  upload.single('document')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'The document must be 4 MB or smaller' : 'Attach a single document' });
    }
    if (err) return next(err);
    next();
  });
}

async function saveDocument(file: Express.Multer.File | undefined) {
  if (!file) return null;
  const type = DOCUMENT_TYPES.find((t) => t.matches(file.buffer));
  if (!type) throw new HttpError(400, 'Attach a PDF, JPG, PNG or WebP file');
  const key = `leave/${randomUUID()}${type.ext}`;
  await putObject(key, file.buffer, type.mime);
  return { key, name: file.originalname.slice(0, 200) || `document${type.ext}`, mime: type.mime, size: file.size };
}

// ─── The employee's own leave ─────────────────────────────────────────────────────────────────────────────────────

/** Profile for the form, balances, counts for the dashboard cards, leave types, policy and upcoming holidays */
router.get(
  '/me',
  handle('Failed to load your leave', async (req, res) => {
    const today = todayLocal();
    const year = Number(text(req.query.year)) || Number(today.slice(0, 4));
    const [profile, balances, types, policy, holidays, counts] = await Promise.all([
      leaveProfile(req.user!.id),
      balancesFor(req.user!.id, year),
      db.select().from(leaveTypes).where(eq(leaveTypes.active, true)).orderBy(asc(leaveTypes.sortOrder)),
      leavePolicy(),
      db.select().from(leaveHolidays).where(and(gte(leaveHolidays.date, today), lte(leaveHolidays.date, addDays(today, 365)))).orderBy(asc(leaveHolidays.date)),
      // Approved / rejected / taken are for the year; pending and upcoming are whatever is still open, so a
      // January request made in December shows up straight away
      db.execute<Record<string, string | number>>(sql`
        SELECT
          count(*) FILTER (WHERE status = 'PENDING') AS pending,
          count(*) FILTER (WHERE status = 'APPROVED' AND extract(year FROM from_date) = ${year}) AS approved,
          count(*) FILTER (WHERE status = 'REJECTED' AND extract(year FROM from_date) = ${year}) AS rejected,
          count(*) FILTER (WHERE status = 'APPROVED' AND to_date >= ${today}) AS upcoming,
          coalesce(sum(total_days) FILTER (WHERE status = 'APPROVED' AND extract(year FROM from_date) = ${year}), 0) AS taken
        FROM leave_applications WHERE user_id = ${req.user!.id}`),
    ]);
    const c = counts.rows[0] ?? {};
    const tracked = balances.filter((b) => b.tracked);
    const unpaid = await unpaidLeave({ from: `${year}-01-01`, to: `${year}-12-31`, userIds: [req.user!.id] });
    res.json({
      year,
      profile,
      balances,
      types: types.map((t) => ({ id: t.id, code: t.code, name: t.name, isPaid: t.isPaid, allowHalfDay: t.allowHalfDay, requiresDocument: t.requiresDocument })),
      policy,
      holidays,
      stats: {
        total: tracked.reduce((s, b) => s + (b.allocated ?? 0), 0),
        available: Math.round(tracked.reduce((s, b) => s + (b.available ?? 0), 0) * 10) / 10,
        taken: Number(c.taken ?? 0),
        pending: Number(c.pending ?? 0),
        approved: Number(c.approved ?? 0),
        rejected: Number(c.rejected ?? 0),
        upcoming: Number(c.upcoming ?? 0),
        unpaid: unpaidTotals(unpaid).get(req.user!.id) ?? 0,
      },
      unpaid: unpaid.map(({ date, days, reason, applicationId }) => ({ date, days, reason, applicationId })),
      access: { approve: req.access.team, all: req.access.all, settings: req.access.settings },
    });
  })
);

router.get(
  '/my-applications',
  handle('Failed to load your applications', async (req, res) => {
    const rows = await applicationQuery()
      .where(eq(leaveApplications.userId, req.user!.id))
      .orderBy(desc(leaveApplications.createdAt))
      .limit(500);
    res.json(rows.map((r) => present(r, { userId: req.user!.id, canDecide: false })));
  })
);

/** Total days for the form, worked out the same way the application will be */
router.get(
  '/preview',
  handle('Could not work out the leave days', async (req, res) => {
    const durationType = text(req.query.durationType) as LeaveDuration;
    const from = text(req.query.fromDate);
    const to = durationType === 'MULTI_DAY' ? text(req.query.toDate) : from;
    if (!isDateString(from) || !isDateString(to) || to < from) return res.json({ totalDays: 0, days: [], skipped: [] });
    if (addDays(from, 400) < to) throw new HttpError(400, 'Choose a shorter period');
    res.json(await countLeaveDays(from, to, durationType === 'HALF_DAY' ? 'HALF_DAY' : durationType === 'MULTI_DAY' ? 'MULTI_DAY' : 'FULL_DAY'));
  })
);

router.post(
  '/applications',
  uploadDocument,
  handle('Failed to submit the leave application', async (req, res) => {
    // Super Admin and Admin don't apply for personal leave (refused before any upload is stored)
    if (NO_PERSONAL_LEAVE_ROLES.includes(req.user!.mainRole)) throw new HttpError(403, 'Super Admin and Admin accounts do not apply for personal leave');
    // Check the form before storing a file, so a rejected application leaves nothing behind
    await validateApplication(req.body ?? {});
    const document = await saveDocument((req as Request).file);
    const row = await applyForLeave(req.user!, req.body ?? {}, document);
    await logActivity(req, 'leave.applied', `Applied for leave ${row.fromDate} to ${row.toDate}`, { id: row.id, type: 'leave_application' }, { totalDays: row.totalDays }).catch(() => {});
    const [full] = await applicationQuery().where(eq(leaveApplications.id, row.id));
    res.status(201).json(present(full, { userId: req.user!.id, canDecide: false }));
  })
);

/** One application: its owner, or an approver whose scope covers the employee */
async function viewable(req: AuthRequest & { access: LeaveAccess }) {
  const [row] = await applicationQuery().where(eq(leaveApplications.id, req.params.id as string));
  if (!row) throw new HttpError(404, 'Leave application not found');
  const own = row.userId === req.user!.id;
  const canDecide = await canDecideFor(req.access, row.userId);
  // Managers outside the employee's reporting line get the same answer as a missing application
  if (!own && !canDecide && !req.access.all) throw new HttpError(404, 'Leave application not found');
  return { row, canDecide };
}

router.get(
  '/applications/:id',
  handle('Failed to load the leave application', async (req, res) => {
    const { row, canDecide } = await viewable(req);
    const events = await db
      .select({ id: leaveEvents.id, action: leaveEvents.action, fromStatus: leaveEvents.fromStatus, toStatus: leaveEvents.toStatus, remarks: leaveEvents.remarks, createdAt: leaveEvents.createdAt, actorName: users.name })
      .from(leaveEvents)
      .leftJoin(users, eq(users.id, leaveEvents.actorId))
      .where(eq(leaveEvents.applicationId, row.id))
      .orderBy(asc(leaveEvents.createdAt));
    const balance = row.userId !== req.user!.id && canDecide
      ? (await balancesFor(row.userId, Number(row.fromDate.slice(0, 4)))).find((b) => b.leaveTypeId === row.leaveTypeId) ?? null
      : null;
    res.json({ ...present(row, { userId: req.user!.id, canDecide }), events, balance });
  })
);

router.get('/applications/:id/document', async (req: AuthRequest, res) => {
  try {
    const access = await leaveAccess(req.user!);
    const { row } = await viewable(Object.assign(req, { access }));
    const [app] = await db.select({ document: leaveApplications.document }).from(leaveApplications).where(eq(leaveApplications.id, row.id));
    if (!app?.document) throw new HttpError(404, 'No document attached');
    const stored = await getObject(app.document.key);
    if (!stored) throw new HttpError(404, 'Document not found');
    res.set({
      'Content-Type': app.document.mime,
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `inline; filename="${app.document.name.replace(/[^\w.\- ]+/g, '_')}"`,
    });
    stored.stream.pipe(res);
  } catch (err) {
    sendError(res, err, 'Failed to load the document');
  }
});

router.post(
  '/applications/:id/withdraw',
  handle('Failed to withdraw the application', async (req, res) => {
    const row = await withdrawLeave(req.user!.id, req.params.id as string);
    await logActivity(req, 'leave.withdrawn', 'Withdrew a leave application', { id: row.id, type: 'leave_application' }).catch(() => {});
    res.json({ ok: true, status: row.status });
  })
);

router.post(
  '/applications/:id/request-cancel',
  handle('Failed to request the cancellation', async (req, res) => {
    const row = await requestCancellation(req.user!.id, req.params.id as string, req.body?.reason);
    await logActivity(req, 'leave.cancel_requested', 'Asked to cancel an approved leave', { id: row.id, type: 'leave_application' }).catch(() => {});
    res.json({ ok: true });
  })
);

// ─── Approvers ────────────────────────────────────────────────────────────────────────────────────────────────────

const decisionRoute = (
  action: 'approve' | 'reject' | 'cancel' | 'keep',
  run: (a: LeaveAccess, id: string, body: Record<string, unknown>) => Promise<{ id: string; status: string }>
) =>
  handle(`Failed to ${action} the leave`, async (req, res) => {
    requireApprover(req.access);
    const row = await run(req.access, req.params.id as string, req.body ?? {});
    const done = { approve: 'approved', reject: 'rejected', cancel: 'cancelled', keep: 'kept (cancellation declined)' }[action];
    await logActivity(req, `leave.${action}`, `Leave application ${done}`, { id: row.id, type: 'leave_application' }).catch(() => {});
    res.json({ ok: true, status: row.status });
  });

router.post('/applications/:id/approve', decisionRoute('approve', (a, id, b) => decideLeave(a, id, 'APPROVE', b.remarks)));
router.post('/applications/:id/reject', decisionRoute('reject', (a, id, b) => decideLeave(a, id, 'REJECT', b.reason ?? b.remarks)));
router.post('/applications/:id/cancel', decisionRoute('cancel', (a, id, b) => cancelLeave(a, id, b.reason)));
router.post('/applications/:id/keep', decisionRoute('keep', (a, id, b) => keepLeave(a, id, b.remarks)));

/** Applications in the approver's scope, pending first */
router.get(
  '/applications',
  handle('Failed to load leave applications', async (req, res) => {
    requireApprover(req.access);
    const scope = scopeFilter(req.access);
    const rows = await applicationQuery()
      .where(and(scope, ...filterConditions(readFilters(req.query))))
      .orderBy(sql`(${leaveApplications.status} = 'PENDING' OR ${leaveApplications.cancelRequestedAt} IS NOT NULL) DESC`, desc(leaveApplications.createdAt))
      .limit(1000);
    const decidable = new Map<string, boolean>();
    for (const r of rows) if (!decidable.has(r.userId)) decidable.set(r.userId, await canDecideFor(req.access, r.userId));
    res.json(rows.map((r) => present(r, { userId: req.user!.id, canDecide: decidable.get(r.userId)! })));
  })
);

/** The Leave Management dashboard: counts, who is off today, upcoming leave, departments and the month's calendar */
router.get(
  '/overview',
  handle('Failed to load the leave dashboard', async (req, res) => {
    requireApprover(req.access);
    const today = todayLocal();
    const filters = readFilters(req.query);
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.query.month)) ? String(req.query.month) : today.slice(0, 7);
    const monthStart = `${month}-01`;
    const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const scope = scopeFilter(req.access);
    const base = filterConditions({ ...filters, status: undefined });
    const statusIs = (s: LeaveStatus) => eq(leaveApplications.status, s);

    const [counts, onLeaveToday, upcoming, departmentsSummary, calendar, unpaid, absent] = await Promise.all([
      db
        .select({ status: leaveApplications.status, n: sql<number>`count(*)::int`, days: sql<number>`coalesce(sum(${leaveApplications.totalDays}), 0)::float` })
        .from(leaveApplications)
        .innerJoin(applicant, eq(applicant.id, leaveApplications.userId))
        .where(and(scope, ...base))
        .groupBy(leaveApplications.status),
      applicationQuery().where(and(scope, ...filterConditions({ ...filters, status: undefined, from: undefined, to: undefined }), statusIs('APPROVED'), lte(leaveApplications.fromDate, today), gte(leaveApplications.toDate, today), sql`${leaveApplications.leaveDays} @> ${JSON.stringify([{ date: today }])}::jsonb`)).orderBy(asc(leaveApplications.departmentName)),
      applicationQuery().where(and(scope, ...filterConditions({ ...filters, status: undefined, from: undefined, to: undefined }), statusIs('APPROVED'), sql`${leaveApplications.fromDate} > ${today}`, lte(leaveApplications.fromDate, addDays(today, 30)))).orderBy(asc(leaveApplications.fromDate)).limit(100),
      db
        .select({
          department: sql<string>`coalesce(${leaveApplications.departmentName}, 'No department')`,
          pending: sql<number>`count(*) FILTER (WHERE ${leaveApplications.status} = 'PENDING')::int`,
          approved: sql<number>`count(*) FILTER (WHERE ${leaveApplications.status} = 'APPROVED')::int`,
          rejected: sql<number>`count(*) FILTER (WHERE ${leaveApplications.status} = 'REJECTED')::int`,
          approvedDays: sql<number>`coalesce(sum(${leaveApplications.totalDays}) FILTER (WHERE ${leaveApplications.status} = 'APPROVED'), 0)::float`,
          onLeaveToday: sql<number>`count(DISTINCT ${leaveApplications.userId}) FILTER (WHERE ${leaveApplications.status} = 'APPROVED' AND ${leaveApplications.leaveDays} @> ${JSON.stringify([{ date: today }])}::jsonb)::int`,
        })
        .from(leaveApplications)
        .innerJoin(applicant, eq(applicant.id, leaveApplications.userId))
        .where(and(scope, ...base))
        .groupBy(sql`1`)
        .orderBy(sql`1`),
      applicationQuery()
        .where(and(scope, ...filterConditions({ ...filters, from: undefined, to: undefined, status: undefined }), inArray(leaveApplications.status, ['PENDING', 'APPROVED']), lte(leaveApplications.fromDate, monthEnd), gte(leaveApplications.toDate, monthStart)))
        .orderBy(asc(leaveApplications.fromDate))
        .limit(1000),
      unpaidLeave({ from: monthStart, to: monthEnd, ...unpaidScope(req.access, filters) }),
      markedAbsent(today, today, unpaidScope(req.access, filters)),
    ]);
    const count = (s: LeaveStatus) => counts.find((c) => c.status === s)?.n ?? 0;
    const strip = (r: (typeof calendar)[number]) => present(r, { userId: req.user!.id, canDecide: false });
    res.json({
      today,
      month,
      monthStart,
      monthEnd,
      stats: {
        pending: count('PENDING'),
        approved: count('APPROVED'),
        rejected: count('REJECTED'),
        withdrawn: count('WITHDRAWN'),
        cancelled: count('CANCELLED'),
        onLeaveToday: new Set(onLeaveToday.map((r) => r.userId)).size,
        absentToday: absent.length,
        upcoming: upcoming.length,
        unpaidDays: Math.round(unpaid.reduce((n, d) => n + d.days, 0) * 10) / 10,
        unpaidPeople: new Set(unpaid.map((d) => d.userId)).size,
      },
      onLeaveToday: onLeaveToday.map(strip),
      upcoming: upcoming.map(strip),
      departments: departmentsSummary,
      calendar: calendar.map(strip),
    });
  })
);

/** Who is absent on a day (today unless asked), and the absences marked ahead */
router.get(
  '/absent',
  handle('Failed to load the absences', async (req, res) => {
    requireApprover(req.access);
    const today = todayLocal();
    const date = isDateString(req.query.date) ? req.query.date : today;
    const who = unpaidScope(req.access, readFilters(req.query));
    const [rows, upcoming] = await Promise.all([absentOn(date, who), upcomingAbsences(who)]);
    res.json({ today, date, rows, upcoming });
  })
);

/** Who the unpaid-leave and absence figures cover: the approver's scope, narrowed by the employee and department filters */
function unpaidScope(access: LeaveAccess, filters: ApplicationFilters) {
  const parts = [
    access.all ? undefined : access.team ? managedBy(sql`u.id`, access.userId) : sql`false`,
    filters.departmentId ? sql`u.id IN (SELECT user_id FROM employees WHERE department_id = ${filters.departmentId} AND user_id IS NOT NULL)` : undefined,
    filters.designation ? sql`u.id IN (SELECT e.user_id FROM employees e JOIN designations d ON d.id = e.designation_id WHERE d.name = ${filters.designation} AND e.user_id IS NOT NULL)` : undefined,
  ].filter((p): p is NonNullable<typeof p> => !!p);
  return {
    ...(filters.userId && { userIds: [filters.userId] }),
    ...(parts.length && { scope: sql.join(parts, sql` AND `) }),
  };
}

/**
 * Unpaid leave: working days people were away without approved leave (pending, rejected, withdrawn or no
 * application at all), for payroll. Defaults to this month up to yesterday.
 */
router.get(
  '/unpaid',
  handle('Failed to load unpaid leave', async (req, res) => {
    requireApprover(req.access);
    const today = todayLocal();
    const filters = readFilters(req.query);
    const from = filters.from ?? `${today.slice(0, 7)}-01`;
    const to = filters.to ?? today;
    if (from > to) throw new HttpError(400, 'The start date is after the end date');
    if (new Date(to).getTime() - new Date(from).getTime() > 400 * 86_400_000) throw new HttpError(400, 'Choose at most a year');
    const days = await unpaidLeave({ from, to, ...unpaidScope(req.access, filters) });
    const profiles = days.length
      ? await db
          .select({ userId: employees.userId, department: departments.name, designation: designations.name })
          .from(employees)
          .leftJoin(departments, eq(departments.id, employees.departmentId))
          .leftJoin(designations, eq(designations.id, employees.designationId))
          .where(inArray(employees.userId, [...new Set(days.map((d) => d.userId))]))
      : [];
    const people = new Map<string, { userId: string; name: string; department: string | null; designation: string | null; days: number; items: Array<Omit<(typeof days)[number], 'userId' | 'name'>> }>();
    for (const d of days) {
      const p = profiles.find((x) => x.userId === d.userId);
      const person = people.get(d.userId) ?? { userId: d.userId, name: d.name, department: p?.department ?? null, designation: p?.designation ?? null, days: 0, items: [] };
      person.days = Math.round((person.days + d.days) * 10) / 10;
      person.items.push({ date: d.date, days: d.days, reason: d.reason, applicationId: d.applicationId });
      people.set(d.userId, person);
    }
    res.set('Cache-Control', 'no-store');
    res.json({ from, to: to < today ? to : addDays(today, -1), people: [...people.values()].sort((a, b) => b.days - a.days || a.name.localeCompare(b.name)) });
  })
);

/** Choices for the filters: departments, designations, leave types and the employees in scope */
router.get(
  '/filter-options',
  handle('Failed to load the filters', async (req, res) => {
    requireApprover(req.access);
    const [deps, desigs, appDesigs, types, people] = await Promise.all([
      db.select({ id: departments.id, name: departments.name }).from(departments).orderBy(asc(departments.name)),
      db.select({ name: designations.name }).from(designations).orderBy(asc(designations.name)),
      db.selectDistinct({ name: leaveApplications.designationName }).from(leaveApplications),
      db.select({ id: leaveTypes.id, name: leaveTypes.name, active: leaveTypes.active }).from(leaveTypes).orderBy(asc(leaveTypes.sortOrder)),
      db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(and(eq(users.isActive, true), sql`${users.role} <> 'CLIENT'`, req.access.all ? undefined : managedBy(users.id, req.user!.id)))
        .orderBy(asc(users.name)),
    ]);
    const designationNames = [...new Set([...desigs.map((d) => d.name), ...appDesigs.map((d) => d.name).filter((n): n is string => !!n)])].sort();
    res.json({ departments: deps, designations: designationNames, types, employees: people });
  })
);

// ─── Pop-ups ──────────────────────────────────────────────────────────────────────────────────────────────────────

const POPUP_TYPES = ['leave-applied', 'leave-cancel-requested', 'leave-approved', 'leave-rejected', 'leave-cancelled', 'leave-cancel-declined'];
/** The status each outcome pop-up announces */
const OUTCOME_STATUS: Record<string, string> = { 'leave-approved': 'APPROVED', 'leave-rejected': 'REJECTED', 'leave-cancelled': 'CANCELLED', 'leave-cancel-declined': 'APPROVED' };

/**
 * Leave pop-ups the user has not closed: new applications still waiting for a decision (for approvers) and
 * decisions on their own leave. Kept until dismissed, so someone who was offline sees them at their next sign-in;
 * once dismissed they never show again, but the notification stays in the notification centre.
 */
router.get(
  '/popups',
  handle('Failed to load leave pop-ups', async (req, res) => {
    const rows = await db
      .select({ notificationId: notifications.id, type: notifications.type, title: notifications.title, body: notifications.body, createdAt: notifications.createdAt, applicationId: sql<string>`${notifications.metadata}->>'applicationId'` })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, req.user!.id),
          inArray(notifications.type, POPUP_TYPES),
          sql`${notifications.popupDismissedAt} IS NULL`,
          sql`${notifications.createdAt} > now() - interval '30 days'`
        )
      )
      .orderBy(asc(notifications.createdAt))
      .limit(20);
    const ids = [...new Set(rows.map((r) => r.applicationId).filter(isUuid))];
    const apps = ids.length ? await applicationQuery().where(inArray(leaveApplications.id, ids)) : [];
    const out = [];
    for (const n of rows) {
      const app = apps.find((a) => a.id === n.applicationId);
      if (!app) continue;
      // An application someone already decided (or the employee withdrew) is no longer news for other approvers
      if (n.type === 'leave-applied' && app.status !== 'PENDING') continue;
      if (n.type === 'leave-cancel-requested' && (app.status !== 'APPROVED' || !app.cancelRequestedAt)) continue;
      // A decision that a later one replaced (approved, then cancelled) — only the latest outcome pops up
      if (n.type && OUTCOME_STATUS[n.type] && OUTCOME_STATUS[n.type] !== app.status) continue;
      const canDecide = n.type === 'leave-applied' || n.type === 'leave-cancel-requested' ? await canDecideFor(req.access, app.userId) : false;
      if ((n.type === 'leave-applied' || n.type === 'leave-cancel-requested') && !canDecide) continue;
      out.push({ ...n, application: present(app, { userId: req.user!.id, canDecide }) });
    }
    res.set('Cache-Control', 'no-store');
    res.json(out);
  })
);

router.post(
  '/popups/:id/dismiss',
  handle('Failed to dismiss the pop-up', async (req, res) => {
    const updated = await db
      .update(notifications)
      .set({ popupDismissedAt: new Date() })
      .where(and(eq(notifications.id, req.params.id as string), eq(notifications.userId, req.user!.id)))
      .returning({ id: notifications.id });
    if (!updated.length) throw new HttpError(404, 'Notification not found');
    res.json({ ok: true });
  })
);

// ─── Task assignment: who is on approved leave ────────────────────────────────────────────────────────────────────

/**
 * Approved leave between two dates (default: today and the next 60 days), for whoever assigns work. Dates and the
 * kind of day only: the leave type and reason stay private to the employee and approvers.
 */
router.get(
  '/staff',
  handle('Failed to load staff leave', async (req, res) => {
    if (!req.access.viewStaff) throw new HttpError(403, 'Forbidden');
    const today = todayLocal();
    const from = isDateString(req.query.from) ? req.query.from : today;
    const to = isDateString(req.query.to) ? req.query.to : addDays(from, 60);
    if (to < from || addDays(from, 400) < to) throw new HttpError(400, 'Choose a valid period');
    const rows = await db
      .select({
        userId: leaveApplications.userId,
        name: users.name,
        fromDate: leaveApplications.fromDate,
        toDate: leaveApplications.toDate,
        durationType: leaveApplications.durationType,
        halfDaySession: leaveApplications.halfDaySession,
        totalDays: leaveApplications.totalDays,
        leaveDays: leaveApplications.leaveDays,
      })
      .from(leaveApplications)
      .innerJoin(users, eq(users.id, leaveApplications.userId))
      .where(and(eq(leaveApplications.status, 'APPROVED'), lte(leaveApplications.fromDate, to), gte(leaveApplications.toDate, from)))
      .orderBy(asc(leaveApplications.fromDate));
    res.set('Cache-Control', 'no-store');
    res.json({ today, from, to, leaves: rows.map((r) => ({ ...r, leaveDays: r.leaveDays.map((d) => d.date), onLeaveToday: r.leaveDays.some((d) => d.date === today) })) });
  })
);

// ─── HR settings ──────────────────────────────────────────────────────────────────────────────────────────────────

router.get(
  '/settings',
  handle('Failed to load leave settings', async (req, res) => {
    requireSettings(req.access);
    const year = Number(text(req.query.year)) || Number(todayLocal().slice(0, 4));
    const [types, holidays, policy] = await Promise.all([
      db.select().from(leaveTypes).orderBy(asc(leaveTypes.sortOrder), asc(leaveTypes.name)),
      db.select().from(leaveHolidays).where(and(gte(leaveHolidays.date, `${year}-01-01`), lte(leaveHolidays.date, `${year}-12-31`))).orderBy(asc(leaveHolidays.date)),
      leavePolicy(),
    ]);
    res.json({ year, types, holidays, policy });
  })
);

const settingsChanged = async (req: AuthRequest, description: string, properties: Record<string, unknown> = {}) => {
  await logActivity(req, 'leave.settings', description, null, properties).catch(() => {});
  await bumpSignal('leave').catch(() => {});
};

router.put(
  '/settings/policy',
  handle('Failed to save the leave policy', async (req, res) => {
    requireSettings(req.access);
    const b = req.body ?? {};
    const weeklyOffs = Array.isArray(b.weeklyOffs) ? [...new Set<number>(b.weeklyOffs.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n <= 6) : undefined;
    if (weeklyOffs && weeklyOffs.length > 6) throw new HttpError(400, 'Leave at least one working day in the week');
    const int = (v: unknown, min: number, max: number, field: string) => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${field} must be a whole number from ${min} to ${max}`);
      return n;
    };
    await updatePolicy({
      weeklyOffs: weeklyOffs as number[] | undefined,
      maxBackdateDays: int(b.maxBackdateDays, 0, 365, 'Days back'),
      maxAdvanceDays: int(b.maxAdvanceDays, 1, 730, 'Days ahead'),
      unpaidFrom: unpaidFrom(b.unpaidFrom),
    });
    await settingsChanged(req, 'Leave policy updated', { weeklyOffs, maxBackdateDays: b.maxBackdateDays, maxAdvanceDays: b.maxAdvanceDays, unpaidFrom: b.unpaidFrom });
    res.json(await leavePolicy());
  })
);

/** The date unpaid counting starts: undefined leaves it unchanged, '' or null counts from first attendance */
function unpaidFrom(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!isDateString(v)) throw new HttpError(400, 'The unpaid-leave start date is not a valid date');
  if (v > todayLocal()) throw new HttpError(400, 'The unpaid-leave start date cannot be in the future');
  return v;
}

function readType(b: Record<string, unknown>, creating: boolean) {
  const name = text(b.name);
  if (creating && !name) throw new HttpError(400, 'Give the leave type a name');
  let annualQuota: number | null | undefined;
  if (b.annualQuota === null || b.annualQuota === '') annualQuota = null;
  else if (b.annualQuota !== undefined) {
    const n = Number(b.annualQuota);
    if (!Number.isFinite(n) || n < 0 || n > 365 || Math.round(n * 2) !== n * 2) throw new HttpError(400, 'The yearly entitlement must be 0–365 days, in half days');
    annualQuota = n;
  }
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
  return {
    ...(name !== undefined && { name: name.slice(0, 60) }),
    ...(annualQuota !== undefined && { annualQuota }),
    ...(bool(b.isPaid) !== undefined && { isPaid: b.isPaid as boolean }),
    ...(bool(b.allowHalfDay) !== undefined && { allowHalfDay: b.allowHalfDay as boolean }),
    ...(bool(b.requiresDocument) !== undefined && { requiresDocument: b.requiresDocument as boolean }),
    ...(bool(b.active) !== undefined && { active: b.active as boolean }),
    ...(b.sortOrder !== undefined && Number.isInteger(Number(b.sortOrder)) && { sortOrder: Number(b.sortOrder) }),
  };
}

router.post(
  '/types',
  handle('Failed to add the leave type', async (req, res) => {
    requireSettings(req.access);
    const values = readType(req.body ?? {}, true);
    const code = (values.name ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'TYPE';
    const [row] = await db
      .insert(leaveTypes)
      .values({ isPaid: true, ...values, name: values.name!, code: `${code}_${randomUUID().slice(0, 4).toUpperCase()}` })
      .returning();
    await settingsChanged(req, `Leave type added: ${row.name}`);
    res.status(201).json(row);
  })
);

router.put(
  '/types/:id',
  handle('Failed to save the leave type', async (req, res) => {
    requireSettings(req.access);
    const values = readType(req.body ?? {}, false);
    const [row] = await db.update(leaveTypes).set({ ...values, updatedAt: new Date() }).where(eq(leaveTypes.id, req.params.id as string)).returning();
    if (!row) throw new HttpError(404, 'Leave type not found');
    await settingsChanged(req, `Leave type updated: ${row.name}`, values);
    res.json(row);
  })
);

router.post(
  '/holidays',
  handle('Failed to add the holiday', async (req, res) => {
    requireSettings(req.access);
    const date = req.body?.date;
    const name = text(req.body?.name);
    if (!isDateString(date)) throw new HttpError(400, 'Choose the holiday date');
    if (!name) throw new HttpError(400, 'Name the holiday');
    const [row] = await db.insert(leaveHolidays).values({ date, name: name.slice(0, 80), createdBy: req.user!.id }).onConflictDoNothing().returning();
    if (!row) throw new HttpError(409, 'There is already a holiday on that date');
    await settingsChanged(req, `Holiday added: ${name} (${date})`);
    res.status(201).json(row);
  })
);

router.delete(
  '/holidays/:id',
  handle('Failed to remove the holiday', async (req, res) => {
    requireSettings(req.access);
    const [row] = await db.delete(leaveHolidays).where(eq(leaveHolidays.id, req.params.id as string)).returning();
    if (!row) throw new HttpError(404, 'Holiday not found');
    await settingsChanged(req, `Holiday removed: ${row.name} (${row.date})`);
    res.json({ ok: true });
  })
);

/** Staff for the entitlement editor, with their department */
router.get(
  '/employees',
  handle('Failed to load employees', async (req, res) => {
    requireSettings(req.access);
    const rows = await db
      .select({ id: users.id, name: users.name, role: users.role, department: departments.name })
      .from(users)
      .leftJoin(employees, eq(employees.userId, users.id))
      .leftJoin(departments, eq(departments.id, employees.departmentId))
      .where(and(eq(users.isActive, true), sql`${users.role} <> 'CLIENT'`))
      .orderBy(asc(users.name));
    res.json(rows);
  })
);

router.get(
  '/balances',
  handle('Failed to load leave balances', async (req, res) => {
    const userId = isUuid(req.query.userId) ? req.query.userId : null;
    if (!userId) throw new HttpError(400, 'Choose an employee');
    if (!req.access.settings && !(await canDecideFor(req.access, userId))) throw new HttpError(403, 'Forbidden');
    const year = Number(text(req.query.year)) || Number(todayLocal().slice(0, 4));
    res.json({ userId, year, balances: await balancesFor(userId, year) });
  })
);

/** HR sets one employee's entitlement of a type for a year; null goes back to the type's yearly entitlement */
router.put(
  '/balances',
  handle('Failed to save the entitlement', async (req, res) => {
    requireSettings(req.access);
    const { userId, leaveTypeId } = req.body ?? {};
    const year = Number(req.body?.year);
    if (!isUuid(userId) || !isUuid(leaveTypeId) || !Number.isInteger(year) || year < 2000 || year > 2100) throw new HttpError(400, 'Choose the employee, leave type and year');
    let allocated: number | null = null;
    if (req.body?.allocated !== null && req.body?.allocated !== '' && req.body?.allocated !== undefined) {
      allocated = Number(req.body.allocated);
      if (!Number.isFinite(allocated) || allocated < 0 || allocated > 365 || Math.round(allocated * 2) !== allocated * 2) throw new HttpError(400, 'The entitlement must be 0–365 days, in half days');
    }
    await db
      .insert(leaveBalances)
      .values({ userId, leaveTypeId, year, allocated, updatedBy: req.user!.id })
      .onConflictDoUpdate({ target: [leaveBalances.userId, leaveBalances.leaveTypeId, leaveBalances.year], set: { allocated, updatedBy: req.user!.id, updatedAt: new Date() } });
    await settingsChanged(req, 'Leave entitlement changed', { userId, leaveTypeId, year, allocated });
    res.json({ userId, year, balances: await balancesFor(userId, year) });
  })
);

export default router;
