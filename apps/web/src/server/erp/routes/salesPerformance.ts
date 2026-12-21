import { Router, type Request } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { isUuid } from '../../lib/http';
import { logActivity } from '../activity';
import { erpUser, type ErpUser } from '../context';
import { authorize, forbidden, ValidationError } from '../errors';
import { dayIn } from '../time';
import { reportScope } from '../../services/businessReport/filters';
import { csv, workbook, type Cell } from '../../services/businessReport/xlsx';
import { CLOSING_SOURCES, CLOSING_SOURCE_LABELS, listClosings, type ClosingSource, type PerformanceFilters } from '../../services/salesPerformance/closings';
import { resolvePeriod, type ReportPeriod } from '../../services/salesPerformance/periods';
import { REASON_CODES, REASON_LABELS, TARGET_STATUSES, TARGET_STATUS_LABELS, buildReport, type TargetStatus } from '../../services/salesPerformance/report';
import {
  addManualClosing,
  auditTrail,
  correctClosing,
  deleteTarget,
  editManualClosing,
  listTargets,
  parseReasonInput,
  parseTargetInput,
  reasonsInPeriod,
  removeManualClosing,
  reviewReason,
  saveReason,
  saveTargets,
} from '../../services/salesPerformance/targets';

/**
 * Business Reports (Today / This Week / Monthly / Overall), BDM targets, reasons and closing details, at
 * /api/v1/sales-performance.
 *
 *  - business_report.view_all (Super Admin, Admin, Coordination): the whole company.
 *  - business_report.view_own (BDMs): their own row, closings, targets and reasons only — whatever they ask for.
 *  - business_report.manage_targets (Super Admin, Admin, Coordination): assign / change targets, review reasons,
 *    correct closings, and add / edit / remove closings won outside calls (WhatsApp, offline meetings). Every change
 *    is audit-logged.
 */
const router = Router();

function access(req: Request) {
  const user = erpUser(req);
  const scope = reportScope(user);
  if (!scope) throw forbidden();
  return { user, ownUserId: scope.ownUserId, manage: canManage(user) };
}

const canManage = (user: ErpUser) => user.isSuperAdmin || user.can('business_report.manage_targets');

const uuid = (v: unknown) => (isUuid(v) ? v : undefined);

function filtersOf(query: Record<string, unknown>, ownUserId?: string): { filters: PerformanceFilters; status?: TargetStatus } {
  const source = (CLOSING_SOURCES as readonly string[]).includes(String(query.source)) ? (query.source as ClosingSource) : undefined;
  const status = (TARGET_STATUSES as readonly string[]).includes(String(query.status)) ? (query.status as TargetStatus) : undefined;
  return {
    filters: {
      ownerId: ownUserId ?? uuid(query.bdm),
      departmentId: ownUserId ? undefined : uuid(query.department),
      serviceId: uuid(query.service),
      serviceCategoryId: uuid(query.category),
      source,
    },
    status,
  };
}

router.get('/options', async (req, res) => {
  const { user, ownUserId, manage } = access(req);
  const [employees, departments, services, categories] = await Promise.all([
    db.execute<{ id: string; name: string; role: string; active: boolean }>(sql`
      SELECT u.id, u.name, u.role, u.is_active AS active FROM users u
      WHERE ${ownUserId ? sql`u.id = ${ownUserId}::uuid` : sql`u.role = 'SALES' OR EXISTS (SELECT 1 FROM sales_targets t WHERE t.user_id = u.id)`}
      ORDER BY u.is_active DESC, u.name`),
    ownUserId ? Promise.resolve({ rows: [] }) : db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM departments ORDER BY name`),
    db.execute<{ id: string; name: string; category_id: string | null }>(sql`SELECT id, name, category_id FROM services WHERE active ORDER BY name`),
    db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM categories WHERE active AND parent_id IS NULL ORDER BY name`),
  ]);
  // Who may be given a target: active BDMs only
  const assignable = manage
    ? (await db.execute<{ id: string; name: string; role: string }>(sql`
        SELECT id, name, role FROM users WHERE is_active AND role = 'SALES' ORDER BY name`)).rows
    : [];
  res.json({
    data: {
      scope: ownUserId ? 'own' : 'company',
      user_id: user.id,
      today: dayIn(new Date()),
      can_manage: manage,
      employees: employees.rows,
      assignable,
      departments: departments.rows,
      services: services.rows,
      categories: categories.rows,
      sources: CLOSING_SOURCES.map((value) => ({ value, label: CLOSING_SOURCE_LABELS[value] })),
      statuses: TARGET_STATUSES.map((s) => ({ value: s, label: TARGET_STATUS_LABELS[s] })),
      reasons: REASON_CODES.map((c) => ({ value: c, label: REASON_LABELS[c] })),
    },
  });
});

router.get('/', async (req, res) => {
  const { ownUserId } = access(req);
  const q = req.query as Record<string, unknown>;
  const period = resolvePeriod(q);
  const { filters, status } = filtersOf(q, ownUserId);
  res.json({ data: await buildReport(period, filters, { ownUserId }, status) });
});

/** Every deal behind a total (one BDM with ?bdm=, else all that match): the clickable Total Closing */
router.get('/closings', async (req, res) => {
  const { ownUserId } = access(req);
  const q = req.query as Record<string, unknown>;
  const period = resolvePeriod(q);
  const { filters } = filtersOf(q, ownUserId);
  res.json({ data: await listClosings(period.from, period.to, filters) });
});

router.patch('/closings/:id', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const result = await correctClosing(req.params.id as string, (req.body ?? {}) as Record<string, unknown>, user);
  await logActivity(req, 'updated', 'CRM closing corrected', { id: req.params.id as string, type: 'CrmClosing' }, { ...result, reason: req.body?.reason });
  res.json({ data: result });
});

/** A closing won on WhatsApp, in an offline meeting or elsewhere, for any BDM */
router.post('/manual-closings', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const result = await addManualClosing((req.body ?? {}) as Record<string, unknown>, user);
  await logActivity(req, 'created', 'Closing added manually', { id: result.id, type: 'ManualClosing' }, { owner_id: result.owner_id, amount: result.amount, closed_on: result.closed_on });
  res.status(201).json({ data: result });
});

router.patch('/manual-closings/:id', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const result = await editManualClosing(req.params.id as string, (req.body ?? {}) as Record<string, unknown>, user);
  await logActivity(req, 'updated', 'Manual closing changed', { id: result.id, type: 'ManualClosing' }, { amount: result.amount, reason: req.body?.reason });
  res.json({ data: result });
});

router.delete('/manual-closings/:id', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const reason = req.body?.reason ?? req.query.reason;
  await removeManualClosing(req.params.id as string, reason, user);
  await logActivity(req, 'deleted', 'Manual closing removed', { id: req.params.id as string, type: 'ManualClosing' }, { reason });
  res.status(204).end();
});

// ─── Targets ─────────────────────────────────────────────────────────────────────────────────────────────────────

router.get('/targets', async (req, res) => {
  const { ownUserId } = access(req);
  const q = req.query as Record<string, string>;
  res.json({ data: await listTargets({ userId: q.bdm, periodType: q.period_type, from: q.from, to: q.to, ownUserId }) });
});

/** Assign or change targets: one or many BDMs (bulk), one period (or a run of days for daily targets) */
router.post('/targets', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const input = parseTargetInput((req.body ?? {}) as Record<string, unknown>);
  const result = await saveTargets(input, user);
  await logActivity(req, 'updated', `Sales targets saved (${input.periodType})`, null, { ...result, users: input.userIds.length, amount: input.amount, date: input.date });
  res.status(201).json({ data: result });
});

router.delete('/targets/:id', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : typeof req.query.reason === 'string' ? req.query.reason.trim().slice(0, 1000) : null;
  await deleteTarget(req.params.id as string, reason || null, user);
  await logActivity(req, 'deleted', 'Sales target removed', { id: req.params.id as string, type: 'SalesTarget' }, { reason });
  res.status(204).end();
});

router.get('/audit', async (req, res) => {
  const { ownUserId, manage } = access(req);
  const q = req.query as Record<string, string>;
  res.json({ data: await auditTrail({ userId: q.bdm, entityId: q.entity_id, ownUserId: manage ? undefined : ownUserId ?? 'none' }) });
});

// ─── Reasons ─────────────────────────────────────────────────────────────────────────────────────────────────────

router.post('/reasons', async (req, res) => {
  const { user, ownUserId, manage } = access(req);
  const input = parseReasonInput((req.body ?? {}) as Record<string, unknown>, user.id);
  // A BDM gives their own reasons; management may record one for anyone (audit-logged as theirs)
  if (input.userId !== user.id) authorize(manage && !ownUserId);
  res.status(201).json({ data: await saveReason(input, user, input.userId !== user.id) });
});

router.post('/reasons/:id/review', async (req, res) => {
  const { user, manage } = access(req);
  authorize(manage);
  const note = typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim().slice(0, 1000) : null;
  await reviewReason(req.params.id as string, note, user);
  res.json({ data: { ok: true } });
});

/** The reasons in a period for one BDM: the week's / month's own and the daily remarks under it */
router.get('/reasons', async (req, res) => {
  const { user, ownUserId } = access(req);
  const q = req.query as Record<string, unknown>;
  const userId = ownUserId ?? uuid(q.bdm) ?? user.id;
  const period = resolvePeriod(q);
  res.json({ data: await reasonsInPeriod(userId, period.from, period.to) });
});

// ─── Exports ─────────────────────────────────────────────────────────────────────────────────────────────────────

const slug = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'employee';
const TAB_NAMES = { daily: 'daily', weekly: 'weekly', monthly: 'monthly', overall: 'overall' } as const;
const TAB_TITLES = { daily: "Today's Report", weekly: "This Week's Report", monthly: 'Monthly Report', overall: 'Overall Report' } as const;

/** business-report-daily-2026-12-16 · business-report-ankit-2026-12 · business-report-closings-monthly-2026-12 */
function fileName(period: ReportPeriod, kind: 'summary' | 'closings', person?: string | null): string {
  const key = period.tab === 'overall' && period.fileKey === 'overall' ? '' : `-${period.fileKey}`;
  if (person) return `business-report${kind === 'closings' ? '-closings' : ''}-${slug(person)}${key || '-overall'}`;
  return `business-report${kind === 'closings' ? '-closings' : ''}-${TAB_NAMES[period.tab]}${period.tab === 'overall' ? (key ? key : '') : key}`;
}

const fmtDate = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(iso)).replace(/\//g, '-');
const fmtDateTime = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)).replace(/\//g, '-').replace(',', '');

/**
 * CSV (UTF-8 with BOM, formula-safe, numbers as numbers) or Excel, of the period and filters on screen: the summary
 * table (Employee Name, Total Closing, Target, Reason + Grand Total) or every closing behind it.
 */
router.get('/export', async (req, res) => {
  const { user, ownUserId } = access(req);
  const q = req.query as Record<string, unknown>;
  const period = resolvePeriod(q);
  const { filters, status } = filtersOf(q, ownUserId);
  const format = q.format === 'xlsx' ? 'xlsx' : 'csv';
  const kind = q.kind === 'closings' ? 'closings' : 'summary';
  if (format === 'csv' && !['summary', 'closings'].includes(kind)) throw ValidationError.of({ kind: 'Choose what to export.' });

  const report = await buildReport(period, filters, { ownUserId }, status);
  // A file for one person carries their name (a BDM's own export always does)
  const person = filters.ownerId ? (report.rows.find((r) => r.user_id === filters.ownerId)?.name ?? null) : null;

  const summaryRows: Cell[][] = [
    ['Employee Name', 'Total Closing', 'Target', 'Reason'],
    ...report.rows.map((r): Cell[] => [r.name, r.closing, r.target, r.reason]),
    ['Grand Total', report.totals.closing, report.totals.target, ''],
  ];
  const closingHeader: Cell[] = ['BDM Name', 'Client Name', 'Company Name', 'Contact Number', 'Service', 'Closing Amount', 'Closing Date', 'Closing Source', 'Quotation ID', 'Lead ID', 'Payment Status'];
  const closingRows = async (): Promise<Cell[][]> => {
    const rows = await listClosings(period.from, period.to, filters);
    // Keep the export in step with a status filter: only the closings of the BDMs listed
    const listed = status ? new Set(report.rows.map((r) => r.user_id)) : null;
    return [
      closingHeader,
      ...rows
        .filter((r) => !listed || (r.owner_id && listed.has(r.owner_id)))
        .map((r): Cell[] => [
          r.owner_name ?? 'Unattributed',
          r.client_name,
          r.company_name,
          r.contact_number,
          r.services,
          r.amount,
          fmtDate(r.closed_at),
          CLOSING_SOURCE_LABELS[r.source],
          r.quotation_number,
          r.lead_id,
          r.payment_status,
        ]),
    ];
  };

  const name = fileName(period, kind, person);
  await logActivity(req, 'exported', `Business report exported (${period.tab}, ${kind}, ${format})`, null, { from: period.from, to: period.to, scope: ownUserId ? 'own' : 'company' }, user.id);

  if (format === 'csv') {
    const body = csv(kind === 'closings' ? await closingRows() : summaryRows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(body);
    return;
  }

  const header: Cell[][] = [
    ['Voice Tunes India — Business Report'],
    [TAB_TITLES[period.tab], period.label],
    ...(period.tab === 'overall' ? [['Target basis', report.basis_label] as Cell[]] : []),
    ['Generated', fmtDateTime(report.generated_at), 'Asia/Kolkata'],
    [],
  ];
  const s = report.summary;
  const file = workbook([
    { name: 'Summary', rows: [...header, ...summaryRows] },
    {
      name: 'Performance',
      rows: [
        ...header,
        ['Employee Name', 'Department', 'Total Closing', 'Target', 'Assigned Target', 'Achievement %', 'Remaining Target', 'Clients Closed', 'Quotation Closings', 'Non-quotation Closings', 'Average Deal Value', 'Status', 'Reason'],
        ...report.rows.map((r): Cell[] => [r.name, r.department, r.closing, r.target, r.assigned_target, r.achievement_pct, r.remaining, r.clients, r.quotation_deals, r.crm_deals, r.avg_deal_value, r.status_label, r.reason]),
        ['Grand Total', '', report.totals.closing, report.totals.target, report.totals.assigned_target],
        [],
        ['Total Business Generated', s.business],
        ['Total Assigned Target', s.target],
        ['Target Achievement %', s.achievement_pct],
        ['Remaining Target', s.remaining],
        ['Total Clients Closed', s.clients],
        ['Payment Received', s.payment_received],
        ['Outstanding (quotation deals, incl. GST)', s.outstanding_quotations],
      ],
    },
    { name: 'Closings', rows: await closingRows() },
    { name: 'Services', rows: [['Service', 'Business', 'Deals'], ...report.services.map((x): Cell[] => [x.service, x.amount, x.deals])] },
  ]);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(file);
});

export default router;
