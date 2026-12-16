import { Router, type NextFunction, type Request, type Response } from 'express';
import { like, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index';
import { clients, leads } from '../db/schema';
import { authMiddleware, type AuthRequest } from '../lib/auth';
import { firstFree, likePrefix } from '../lib/batch';
import { APP_TIMEZONE, addDays, formatPhone, isCoordination, todayLocal } from '../lib/crm';
import { isUuid, sendError } from '../lib/http';
import { syncWonLeadClients } from './clients';

const router = Router();

/** Coordination, and the admins and project managers who oversee it */
function requireCoordinationView(req: Request, res: Response, next: NextFunction): void {
  const role = (req as AuthRequest).user?.role;
  if (isCoordination(role) || ['SUPER_ADMIN', 'MANAGEMENT', 'PROJECT_MANAGER'].includes(role ?? '')) return next();
  res.status(403).json({ message: 'Forbidden' });
}

router.use(authMiddleware, requireCoordinationView);

const day = (column: string) => sql.raw(`(${column} AT TIME ZONE '${APP_TIMEZONE.replace(/'/g, '')}')::date`);

async function rows<T>(query: SQL): Promise<T[]> {
  return (await db.execute<T & Record<string, unknown>>(query)).rows as T[];
}

/**
 * The client a quotation's customer is (or would be): the client of its CRM lead, else one with the
 * same email, the same last 10 phone digits or the same company / client name.
 */
const quotationClientMatch = (q: string, c: string) => sql.raw(`(
  (${q}_lead.client_id = ${c}.id)
  OR (nullif(trim(${q}.client_email), '') IS NOT NULL AND lower(${c}.contact_email) = lower(trim(${q}.client_email)))
  OR (length(regexp_replace(coalesce(${q}.client_phone, ''), '[^0-9]', '', 'g')) >= 10
      AND right(regexp_replace(coalesce(${c}.phone, ''), '[^0-9]', '', 'g'), 10) = right(regexp_replace(${q}.client_phone, '[^0-9]', '', 'g'), 10))
  OR lower(trim(${c}.company_name)) = lower(trim(coalesce(nullif(trim(${q}.client_company), ''), ${q}.client_name)))
)`);

type AwaitingRow = {
  id: string;
  /** crm: a client with a won lead; quotation: an accepted quotation whose client has no project yet */
  source: 'crm' | 'quotation';
  quotationId: string | null;
  quotationNumber: string | null;
  companyName: string;
  phone: string | null;
  dealValue: number;
  wonAt: string | null;
  bdmName: string | null;
};

/** Won clients waiting for a project, production follow-ups, closed/lost leads and BDM hours */
router.get('/dashboard', async (_req, res) => {
  try {
    await syncWonLeadClients();
    const today = todayLocal();
    const monthStart = `${today.slice(0, 8)}01`;
    const weekFrom = addDays(today, -6);

    const [totals, steps, awaiting, production, recentWon, bdmHours] = await Promise.all([
      rows<Record<string, number>>(sql`
        SELECT
          (SELECT count(*)::int FROM clients) AS clients,
          (SELECT count(DISTINCT client_id)::int FROM leads WHERE stage = 'WON' AND client_id IS NOT NULL) AS "crmClients",
          (SELECT count(*)::int FROM leads l WHERE l.stage = 'WON' AND ${day('l.closed_at')} >= ${monthStart}) AS "wonThisMonth",
          (SELECT coalesce(sum(l.estimated_value), 0)::float8 FROM leads l WHERE l.stage = 'WON' AND ${day('l.closed_at')} >= ${monthStart}) AS "wonValueThisMonth",
          (SELECT count(*)::int FROM leads l WHERE l.stage = 'LOST' AND ${day('l.closed_at')} >= ${monthStart}) AS "lostThisMonth",
          (SELECT count(*)::int FROM projects WHERE project_status = 'ACTIVE') AS "activeProjects",
          (SELECT count(*)::int FROM projects WHERE project_status = 'ON_HOLD') AS "onHoldProjects",
          (SELECT count(*)::int FROM projects WHERE project_status = 'COMPLETED') AS "completedProjects",
          (SELECT count(*)::int FROM projects WHERE project_status <> 'COMPLETED' AND end_date < now()) AS "overdueProjects"`),
      rows<{ key: string; label: string; pending: number; inProgress: number; done: number }>(sql`
        SELECT w->>'key' AS key, min(w->>'label') AS label,
          count(*) FILTER (WHERE w->>'status' = 'PENDING')::int AS pending,
          count(*) FILTER (WHERE w->>'status' = 'IN_PROGRESS')::int AS "inProgress",
          count(*) FILTER (WHERE w->>'status' = 'DONE')::int AS done
        FROM projects p, jsonb_array_elements(p.workflow) w
        WHERE p.project_status <> 'COMPLETED'
        GROUP BY 1`),
      // Every won client with no project, plus accepted quotations whose client has none (written
      // without a CRM lead, or for a lead that wasn't marked won). Newest first; the page searches them.
      rows<AwaitingRow>(sql`
        SELECT * FROM (
          SELECT c.id::text AS id, 'crm' AS source, NULL::text AS "quotationId", NULL::text AS "quotationNumber",
            c.company_name AS "companyName", c.phone,
            coalesce(sum(l.estimated_value), 0)::float8 AS "dealValue", max(l.closed_at) AS "wonAt",
            (array_agg(u.name ORDER BY l.closed_at DESC NULLS LAST))[1] AS "bdmName"
          FROM clients c
          JOIN leads l ON l.client_id = c.id AND l.stage = 'WON'
          LEFT JOIN users u ON u.id = l.assigned_to
          WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.client_id = c.id)
          GROUP BY c.id
          UNION ALL
          SELECT 'quotation:' || q.id AS id, 'quotation' AS source, q.id::text, q.quotation_number,
            coalesce(nullif(trim(q.client_company), ''), q.client_name), q.client_phone,
            q.subtotal::float8, coalesce(q.accepted_at, q.updated_at), coalesce(lu.name, cu.name)
          FROM quotations q
          LEFT JOIN leads q_lead ON q_lead.id = q.lead_id
          LEFT JOIN users lu ON lu.id = q_lead.assigned_to
          LEFT JOIN users cu ON cu.id = q.created_by
          WHERE q.status = 'accepted' AND q.deleted_at IS NULL
            AND NOT (q_lead.stage = 'WON' AND q_lead.client_id IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM projects p JOIN clients c ON c.id = p.client_id WHERE ${quotationClientMatch('q', 'c')})
        ) awaiting
        ORDER BY "wonAt" DESC NULLS LAST
        LIMIT 500`),
      rows<{ id: string; projectName: string; clientName: string; projectStatus: string; endDate: string | null; workflow: Array<{ key: string; label: string; status: string }> }>(sql`
        SELECT p.id, p.project_name AS "projectName", c.company_name AS "clientName", p.project_status AS "projectStatus",
          p.end_date AS "endDate", p.workflow
        FROM projects p JOIN clients c ON c.id = p.client_id
        WHERE p.project_status <> 'COMPLETED'
        ORDER BY p.end_date ASC NULLS LAST, p.updated_at DESC
        LIMIT 25`),
      rows<{ id: string; name: string; service: string | null; value: number | null; closedAt: string; bdmName: string | null }>(sql`
        SELECT l.id, l.company_name AS name, coalesce(s.name, l.service) AS service, l.estimated_value AS value,
          l.closed_at AS "closedAt", u.name AS "bdmName"
        FROM leads l LEFT JOIN users u ON u.id = l.assigned_to LEFT JOIN services s ON s.id = l.service_id
        WHERE l.stage = 'WON'
        ORDER BY l.closed_at DESC NULLS LAST
        LIMIT 8`),
      rows<{ userId: string; name: string; minutes: number }>(sql`
        SELECT s.user_id AS "userId", u.name,
          round(sum(extract(epoch FROM (coalesce(s.ended_at, now()) - s.started_at)) / 60))::int AS minutes
        FROM bdm_sessions s JOIN users u ON u.id = s.user_id
        WHERE ${day('s.started_at')} BETWEEN ${weekFrom} AND ${today}
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 10`),
    ]);

    res.json({ totals: totals[0], steps, awaitingProject: awaiting, production, recentWon, bdmHours, range: { weekFrom, today, monthStart } });
  } catch (err) {
    sendError(res, err, 'Failed to load the coordination dashboard');
  }
});

/**
 * The client to create a project for, from an accepted quotation: its lead's client, an existing client
 * with the same email / phone / name, or a new client from the quotation's details.
 */
router.post('/quotations/:id/client', async (req, res) => {
  try {
    const id = String(req.params.id);
    if (!isUuid(id)) return res.status(404).json({ message: 'Quotation not found' });
    const [q] = await rows<{ id: string; leadId: string | null; clientName: string; clientCompany: string | null; clientEmail: string | null; clientPhone: string | null; clientAddress: string | null }>(sql`
      SELECT q.id, q.lead_id AS "leadId", q.client_name AS "clientName", q.client_company AS "clientCompany",
        q.client_email AS "clientEmail", q.client_phone AS "clientPhone", q.client_address AS "clientAddress"
      FROM quotations q WHERE q.id = ${id} AND q.status = 'accepted' AND q.deleted_at IS NULL`);
    if (!q) return res.status(404).json({ message: 'Only an accepted quotation can become a project' });

    const [match] = await rows<{ id: string; companyName: string }>(sql`
      SELECT c.id, c.company_name AS "companyName"
      FROM quotations q LEFT JOIN leads q_lead ON q_lead.id = q.lead_id, clients c
      WHERE q.id = ${id} AND ${quotationClientMatch('q', 'c')}
      ORDER BY (c.id = q_lead.client_id) DESC NULLS LAST, c.created_at
      LIMIT 1`);
    let client = match ?? null;
    if (!client) {
      const name = q.clientCompany?.trim() || q.clientName.trim() || 'Client';
      const email = q.clientEmail?.trim().toLowerCase() || null;
      const digits = q.clientPhone?.replace(/\D/g, '').slice(-10) || null;
      const base = (email?.split('@')[0] || digits || name).toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'client';
      const taken = await db.select({ login: clients.portalLogin }).from(clients).where(like(clients.portalLogin, `${likePrefix(base)}%`));
      const [created] = await db
        .insert(clients)
        .values({
          companyName: name,
          contactName: q.clientName.trim() || name,
          contactEmail: email,
          phone: q.clientPhone ? formatPhone(q.clientPhone) : null,
          address: q.clientAddress?.trim() || null,
          portalLogin: firstFree(base, '-', taken.map((t) => t.login)),
        })
        .returning({ id: clients.id, companyName: clients.companyName });
      client = created;
    }
    // A lead with no client yet is linked, so the client's page and project suggestions find the quotation
    if (q.leadId) await db.update(leads).set({ clientId: client.id }).where(sql`${leads.id} = ${q.leadId} AND ${leads.clientId} IS NULL`);
    res.json({ id: client.id, companyName: client.companyName });
  } catch (err) {
    sendError(res, err, 'Could not prepare the client for this quotation');
  }
});

export default router;
