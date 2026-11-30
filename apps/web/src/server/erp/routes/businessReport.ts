import { Router, type Request } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { isUuid } from '../../lib/http';
import { logActivity } from '../activity';
import { erpUser, type ErpUser } from '../context';
import { ValidationError, authorize, forbidden, notFound } from '../errors';
import { meta, pageQuery } from '../input';
import { dayIn } from '../time';
import { CSV_SECTIONS, exportSection, exportSheets, type CsvSection } from '../../services/businessReport/exports';
import { parseFilters, reportScope, type ReportScope } from '../../services/businessReport/filters';
import { LIST_KINDS, leadJourney, list, type ListKind } from '../../services/businessReport/lists';
import { findSnapshot, generateSnapshot, getSchedule, listRuns, listSnapshots, saveSchedule } from '../../services/businessReport/snapshots';
import { computeSummary } from '../../services/businessReport/summary';
import { csv, workbook } from '../../services/businessReport/xlsx';

/**
 * Daily Business Report, at /api/v1/business-report. Company-wide for business_report.view_all (and
 * Super Admin / Management), the user's own figures for business_report.view_own (BDMs); nothing for
 * anyone else. Snapshot scheduling is Super Admin only.
 */
const router = Router();

function scopeOf(req: Request): { user: ErpUser; scope: ReportScope } {
  const user = erpUser(req);
  const scope = reportScope(user);
  if (!scope) throw forbidden();
  return { user, scope };
}

/** Only a Super Admin configures when the day is finalized (Management holds every slug but not this) */
const isSuperAdmin = (user: ErpUser) => user.role.slug === 'SUPER_ADMIN';

/** Dropdown options for the filters, limited to what the viewer may see */
router.get('/options', async (req, res) => {
  const { user, scope } = scopeOf(req);
  const [employees, services, sources] = await Promise.all([
    db.execute<{ id: string; name: string; role: string; active: boolean }>(sql`
      SELECT id, name, role, is_active AS active FROM users
      WHERE ${scope.ownUserId ? sql`id = ${scope.ownUserId}::uuid` : sql`role = 'SALES' OR id IN (SELECT DISTINCT deal_owner_id FROM quotations WHERE deal_owner_id IS NOT NULL)`}
      ORDER BY is_active DESC, name`),
    db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM services WHERE active ORDER BY name`),
    db.execute<{ source: string }>(sql`
      SELECT min(coalesce(nullif(trim(source), ''), 'Unknown')) AS source FROM leads
      GROUP BY lower(coalesce(nullif(trim(source), ''), 'Unknown')) ORDER BY count(*) DESC LIMIT 50`),
  ]);
  res.json({
    data: {
      scope: scope.ownUserId ? 'own' : 'company',
      today: dayIn(new Date()),
      employees: employees.rows,
      services: services.rows,
      sources: [...sources.rows.map((r) => r.source), 'Direct quotation (no lead)'],
      can_schedule: isSuperAdmin(user),
      can_regenerate: !scope.ownUserId,
    },
  });
});

router.get('/', async (req, res) => {
  const { scope } = scopeOf(req);
  const filters = parseFilters(req.query as Record<string, unknown>);
  res.json({ data: await computeSummary(filters, scope) });
});

router.get('/lists/:kind', async (req, res) => {
  const { scope } = scopeOf(req);
  const kind = req.params.kind as ListKind;
  if (!LIST_KINDS.includes(kind)) throw notFound('List');
  const filters = parseFilters(req.query as Record<string, unknown>);
  const { page, perPage } = pageQuery(req.query as Record<string, unknown>, { perPage: 25, maxPerPage: 200 });
  const owner = typeof req.query.owner === 'string' && isUuid(req.query.owner) ? req.query.owner : undefined;
  const result = await list(kind, filters, scope, { page, perPage, view: typeof req.query.view === 'string' ? req.query.view : undefined }, owner);
  res.json({ data: result.data, meta: meta(page, perPage, result.total, result.data.length) });
});

router.get('/leads/:id/journey', async (req, res) => {
  const { scope } = scopeOf(req);
  if (!isUuid(req.params.id as string)) throw notFound('Lead');
  res.json({ data: await leadJourney(req.params.id as string, scope) });
});

router.get('/export', async (req, res) => {
  const { user, scope } = scopeOf(req);
  const filters = parseFilters(req.query as Record<string, unknown>);
  const format = req.query.format === 'csv' ? 'csv' : 'xlsx';
  const stamp = filters.from === filters.to ? filters.from : `${filters.from}_to_${filters.to}`;
  await logActivity(req, 'exported', `Daily Business Report exported (${format})`, null, { from: filters.from, to: filters.to, scope: scope.ownUserId ? 'own' : 'company' }, user.id);
  if (format === 'csv') {
    const section = (CSV_SECTIONS as readonly string[]).includes(String(req.query.section)) ? (req.query.section as CsvSection) : 'deals';
    const body = csv(await exportSection(section, filters, scope));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="business-report-${section}-${stamp}.csv"`);
    res.send(body);
    return;
  }
  const file = workbook(await exportSheets(filters, scope));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="business-report-${stamp}.xlsx"`);
  res.send(file);
});

// ─── Snapshots (company-wide only) ──────────────────────────────────────────

router.get('/snapshots', async (req, res) => {
  const { scope } = scopeOf(req);
  authorize(!scope.ownUserId);
  const day = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : undefined;
  res.json({ data: await listSnapshots(day) });
});

router.get('/snapshots/:id', async (req, res) => {
  const { scope } = scopeOf(req);
  authorize(!scope.ownUserId);
  const snapshot = isUuid(req.params.id as string) ? await findSnapshot(req.params.id as string) : null;
  if (!snapshot) throw notFound('Snapshot');
  res.json({ data: snapshot });
});

/** Regenerate a day: always a new version, never overwriting the earlier ones */
router.post('/snapshots', async (req, res) => {
  const { user, scope } = scopeOf(req);
  authorize(!scope.ownUserId);
  const day = typeof req.body?.date === 'string' ? req.body.date : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > dayIn(new Date())) throw ValidationError.of({ date: 'Choose a day that has started.' });
  const snapshot = await generateSnapshot(day, 'manual', user.id);
  await logActivity(req, 'generated', `Daily Business Report for ${day} finalized (version ${snapshot?.version})`, snapshot ? { id: snapshot.id, type: 'BusinessReportSnapshot' } : null);
  res.status(201).json({ data: snapshot });
});

router.get('/runs', async (req, res) => {
  const { scope } = scopeOf(req);
  authorize(!scope.ownUserId);
  res.json({ data: await listRuns() });
});

router.get('/schedule', async (req, res) => {
  const { scope } = scopeOf(req);
  authorize(!scope.ownUserId);
  res.json({ data: await getSchedule() });
});

router.put('/schedule', async (req, res) => {
  const user = erpUser(req);
  authorize(isSuperAdmin(user));
  const errors = await saveSchedule((req.body ?? {}) as Record<string, unknown>);
  if (errors) throw ValidationError.of(errors);
  await logActivity(req, 'updated', 'Daily Business Report schedule updated', null, req.body ?? {});
  res.json({ data: await getSchedule() });
});

export default router;
