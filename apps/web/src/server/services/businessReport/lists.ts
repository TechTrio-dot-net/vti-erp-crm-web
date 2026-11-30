/**
 * Daily Business Report — the detail lists behind each figure, paginated, each one query for the page
 * plus one for the total (services, owners and projects come in through joins, never per row).
 */
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/index';
import { notFound } from '../../erp/errors';
import {
  bounds,
  closedAt,
  leadConditions,
  leadQuoteFilter,
  leadSourceLabel,
  paymentStatusExpr,
  quoteConditions,
  quoteSourceLabel,
  within,
  type ReportFilters,
  type ReportScope,
} from './filters';
import { dealsBase } from './summary';

const PG_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/;

/** Timestamps as ISO strings, whichever form the driver hands them over in */
function isoValues<T>(row: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) row[key] = value.toISOString();
    else if (typeof value === 'string' && PG_TIMESTAMP.test(value)) {
      const text = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
      row[key] = new Date(text).toISOString();
    }
  }
  return row as T;
}

async function rows<T>(query: SQL): Promise<T[]> {
  return ((await db.execute(query)).rows as Record<string, unknown>[]).map((row) => isoValues<T>(row));
}

export const LIST_KINDS = ['deals', 'quotations', 'leads', 'followups', 'lost', 'hot_overdue', 'quality_changes', 'payments'] as const;
export type ListKind = (typeof LIST_KINDS)[number];

export const QUOTATION_EVENTS = ['created', 'sent', 'accepted', 'rejected', 'awaiting'] as const;
export const LEAD_EVENTS = ['new', 'converted', 'lost', 'contacted'] as const;
export const FOLLOWUP_STATES = ['completed', 'scheduled', 'pending', 'overdue', 'rescheduled', 'responses', 'unanswered', 'converted'] as const;

export interface ListOptions {
  page: number;
  perPage: number;
  /** quotations: created/sent/…; leads: new/converted/…; followups: completed/pending/… */
  view?: string;
}

export interface Page<T> {
  data: T[];
  total: number;
}

async function paged<T>(base: SQL, order: SQL, opts: ListOptions): Promise<Page<T>> {
  const [data, [{ total }]] = await Promise.all([
    rows<T>(sql`SELECT * FROM (${base}) x ORDER BY ${order} LIMIT ${opts.perPage} OFFSET ${(opts.page - 1) * opts.perPage}`),
    rows<{ total: number }>(sql`SELECT count(*)::int AS total FROM (${base}) x`),
  ]);
  return { data, total: Number(total) };
}

const SERVICES = (q: string) =>
  sql.raw(`(SELECT string_agg(DISTINCT s.name, ', ') FROM quotation_items qi JOIN services s ON s.id = qi.service_id WHERE qi.quotation_id = ${q}.id)`);

/** Deals: everything about each accepted quotation counted as business */
export function dealsList(f: ReportFilters, scope: ReportScope, opts: ListOptions, employeeId?: string) {
  const base = sql`
    SELECT d.id AS quotation_id, d.quotation_number, d.client_name AS contact_name, d.client_company AS company,
      d.client_phone AS phone, d.client_email AS email, ${SERVICES('d')} AS services,
      d.sub::float8 AS value_excl_gst, d.tax::float8 AS gst, d.total::float8 AS total, d.include_gst,
      d.paid::float8 AS received, (d.total - d.paid)::float8 AS outstanding,
      (CASE WHEN d.paid <= 0 THEN 'unpaid' WHEN d.paid >= d.total THEN 'paid' ELSE 'partial' END) AS payment_status,
      d.source_label AS lead_source, d.lead_quality_at_close, d.current_quality, d.lead_id, d.client_id,
      (SELECT p.id FROM projects p WHERE d.client_id IS NOT NULL AND p.client_id = d.client_id
        ORDER BY abs(extract(epoch FROM p.created_at - d.accepted_at)) LIMIT 1) AS project_id,
      d.accepted_at AS closed_at, d.notes AS remarks, d.deal_owner_id AS owner_id, u.name AS owner_name
    FROM (${dealsBase(f, scope)}) d LEFT JOIN users u ON u.id = d.deal_owner_id
    ${employeeId ? sql`WHERE d.deal_owner_id = ${employeeId}::uuid` : sql``}`;
  return paged<Record<string, unknown>>(base, sql`closed_at DESC, quotation_id`, opts);
}

/** Quotations by activity in the period; "awaiting" = created in the period and still draft or sent */
export function quotationsList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const view = (QUOTATION_EVENTS as readonly string[]).includes(opts.view ?? '') ? opts.view! : 'created';
  const event: Record<string, SQL> = {
    created: within('q.created_at', f),
    sent: within('q.sent_at', f),
    accepted: within('q.accepted_at', f),
    rejected: within('q.rejected_at', f),
    awaiting: sql`${within('q.created_at', f)} AND q.status IN ('draft', 'sent')`,
  };
  const base = sql`
    SELECT q.id AS quotation_id, q.quotation_number, q.status, q.client_name AS contact_name, q.client_company AS company,
      q.client_phone AS phone, ${SERVICES('q')} AS services,
      q.subtotal::float8 AS value_excl_gst, q.tax_amount::float8 AS gst, q.grand_total::float8 AS total,
      q.amount_paid::float8 AS received, ${paymentStatusExpr('q')} AS payment_status,
      q.created_at, q.sent_at, q.accepted_at, q.rejected_at, q.cancelled_at,
      ${quoteSourceLabel('l')} AS lead_source, l.lead_quality, q.lead_id, u.name AS created_by_name
    FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id LEFT JOIN users u ON u.id = q.created_by
    WHERE ${quoteConditions(f, scope, 'q', 'l', 'q.created_by')} AND ${event[view]}`;
  const order: Record<string, string> = { created: 'created_at', sent: 'sent_at', accepted: 'accepted_at', rejected: 'rejected_at', awaiting: 'created_at' };
  return paged<Record<string, unknown>>(base, sql.raw(`${order[view]} DESC, quotation_id`), opts);
}

/** Leads: new in the period, converted, lost, or contacted */
export function leadsList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const view = (LEAD_EVENTS as readonly string[]).includes(opts.view ?? '') ? opts.view! : 'new';
  const owner = view === 'contacted' ? null : 'l.assigned_to';
  const event: Record<string, SQL> = {
    new: sql`${within('l.created_at', f)} AND l.duplicate_of_id IS NULL`,
    converted: sql`l.stage = 'WON' AND ${within(closedAt('l'), f)}`,
    lost: sql`l.stage = 'LOST' AND ${within(closedAt('l'), f)}`,
    contacted: sql`EXISTS (SELECT 1 FROM lead_followups cf WHERE cf.lead_id = l.id AND ${within('cf.created_at', f)}
      ${scope.ownUserId || f.employeeId ? sql`AND cf.user_id = ${(scope.ownUserId ?? f.employeeId)!}::uuid` : sql``})`,
  };
  const base = sql`
    SELECT l.id AS lead_id, l.company_name, l.contact_name, l.phone, l.email, ${leadSourceLabel('l')} AS source,
      l.stage, l.lead_quality, l.lead_quality_at_conversion, l.estimated_value::float8 AS estimated_value,
      l.created_at, ${sql.raw(closedAt('l'))} AS closed_at, l.lost_reason, l.next_followup_at, u.name AS bdm_name,
      coalesce(s.name, l.service) AS service,
      (SELECT count(*)::int FROM lead_followups c WHERE c.lead_id = l.id) AS followups,
      (SELECT count(*)::int FROM quotations c WHERE c.lead_id = l.id AND c.deleted_at IS NULL) AS quotations
    FROM leads l LEFT JOIN users u ON u.id = l.assigned_to LEFT JOIN services s ON s.id = l.service_id
    WHERE ${leadConditions(f, scope, 'l', owner)} AND ${leadQuoteFilter(f, 'l')} AND ${event[view]}`;
  return paged<Record<string, unknown>>(base, sql.raw(view === 'new' || view === 'contacted' ? 'created_at DESC, lead_id' : 'closed_at DESC, lead_id'), opts);
}

/** Follow-ups: logged in the period, or (pending/overdue) open leads by their current next date */
export function followupsList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const view = (FOLLOWUP_STATES as readonly string[]).includes(opts.view ?? '') ? opts.view! : 'completed';
  if (view === 'pending' || view === 'overdue') {
    const { start, end } = bounds(f);
    const s0 = sql`${start.toISOString()}::timestamptz`;
    const e0 = sql`${end.toISOString()}::timestamptz`;
    const range =
      view === 'pending'
        ? sql`l.next_followup_at >= greatest(now(), ${s0}) AND l.next_followup_at < ${e0}`
        : sql`l.next_followup_at >= ${s0} AND l.next_followup_at < least(now(), ${e0})`;
    const base = sql`
      SELECT l.id AS lead_id, NULL::uuid AS followup_id, l.company_name, l.contact_name, l.phone, l.stage, l.lead_quality,
        ${leadSourceLabel('l')} AS source, l.next_followup_at AS due_at, NULL::timestamptz AS done_at, NULL AS outcome, NULL AS note,
        u.name AS user_name, (l.next_followup_at < now()) AS is_overdue
      FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
      WHERE l.stage NOT IN ('WON', 'LOST') AND ${leadConditions(f, scope, 'l', 'l.assigned_to')} AND ${leadQuoteFilter(f, 'l')} AND ${range}`;
    return paged<Record<string, unknown>>(base, sql`due_at ASC, lead_id`, opts);
  }
  const responded = sql.raw(`(CASE WHEN fu.connected IS NOT NULL THEN fu.connected ELSE fu.outcome <> 'NOT_REACHABLE' END)`);
  const cond: Record<string, SQL> = {
    completed: within('fu.created_at', f),
    scheduled: within('fu.next_followup_at', f),
    rescheduled: sql`${within('fu.created_at', f)} AND fu.next_followup_at IS NOT NULL`,
    responses: sql`${within('fu.created_at', f)} AND ${responded}`,
    unanswered: sql`${within('fu.created_at', f)} AND NOT ${responded}`,
    converted: sql`${within('fu.created_at', f)} AND l.stage = 'WON' AND ${sql.raw(closedAt('l'))} >= fu.created_at`,
  };
  const base = sql`
    SELECT l.id AS lead_id, fu.id AS followup_id, l.company_name, l.contact_name, l.phone, l.stage, l.lead_quality,
      ${leadSourceLabel('l')} AS source, fu.next_followup_at AS due_at, fu.created_at AS done_at, fu.outcome,
      coalesce(fu.note, fu.call_activity) AS note, fu.status_label, fu.connected, u.name AS user_name, false AS is_overdue
    FROM lead_followups fu JOIN leads l ON l.id = fu.lead_id LEFT JOIN users u ON u.id = fu.user_id
    WHERE ${leadConditions(f, scope, 'l', 'fu.user_id')} AND ${leadQuoteFilter(f, 'l')} AND ${cond[view]}`;
  return paged<Record<string, unknown>>(base, sql.raw(view === 'scheduled' ? 'due_at ASC, followup_id' : 'done_at DESC, followup_id'), opts);
}

/** Lost leads and rejected quotations of the period, one row per opportunity */
export function lostList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const base = sql`
    WITH lost_leads AS (
      SELECT l.id::text AS k, l.id AS lead_id, l.company_name, l.contact_name, l.phone, ${leadSourceLabel('l')} AS source,
        l.lead_quality, coalesce(nullif(trim(l.lost_reason), ''), 'Not recorded') AS reason,
        coalesce(l.estimated_value, 0)::numeric AS v, ${sql.raw(closedAt('l'))} AS at, u.name AS owner_name
      FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
      WHERE l.stage = 'LOST' AND ${within(closedAt('l'), f)} AND ${leadConditions(f, scope, 'l', 'l.assigned_to')} AND ${leadQuoteFilter(f, 'l')}
    ),
    rejected AS (
      SELECT coalesce(q.lead_id::text, q.id::text) AS k, max(q.lead_id::text)::uuid AS lead_id,
        max(coalesce(nullif(q.client_company, ''), q.client_name)) AS company_name, max(q.client_name) AS contact_name,
        max(q.client_phone) AS phone, max(${quoteSourceLabel('l')}) AS source, max(l.lead_quality) AS lead_quality,
        max(q.grand_total::numeric) AS v, max(q.rejected_at) AS at, string_agg(q.quotation_number, ', ') AS quotation_numbers,
        (array_agg(q.id ORDER BY q.grand_total::numeric DESC))[1] AS quotation_id, max(u.name) AS owner_name
      FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id LEFT JOIN users u ON u.id = q.created_by
      WHERE q.status = 'rejected' AND ${within('q.rejected_at', f)} AND ${quoteConditions(f, scope, 'q', 'l', 'q.created_by')}
      GROUP BY 1
    )
    SELECT coalesce(ll.k, r.k) AS opportunity, coalesce(ll.lead_id, r.lead_id) AS lead_id,
      coalesce(ll.company_name, r.company_name) AS company_name, coalesce(ll.contact_name, r.contact_name) AS contact_name,
      coalesce(ll.phone, r.phone) AS phone, coalesce(ll.source, r.source) AS source, coalesce(ll.lead_quality, r.lead_quality) AS lead_quality,
      (CASE WHEN ll.k IS NOT NULL AND r.k IS NOT NULL THEN 'Lead lost · quotation rejected' WHEN ll.k IS NOT NULL THEN 'Lead lost' ELSE 'Quotation rejected' END) AS kind,
      coalesce(ll.reason, 'Not recorded') AS reason, greatest(coalesce(ll.v, 0), coalesce(r.v, 0))::float8 AS potential_value,
      r.quotation_numbers, r.quotation_id, greatest(ll.at, r.at) AS at, coalesce(ll.owner_name, r.owner_name) AS owner_name
    FROM lost_leads ll FULL OUTER JOIN rejected r ON r.k = ll.k`;
  return paged<Record<string, unknown>>(base, sql`at DESC, opportunity`, opts);
}

/** Open Hot leads whose follow-up date has passed */
export function hotOverdueList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const base = sql`
    SELECT l.id AS lead_id, l.company_name, l.contact_name, l.phone, ${leadSourceLabel('l')} AS source, l.stage,
      l.next_followup_at AS due_at, l.estimated_value::float8 AS estimated_value, u.name AS bdm_name
    FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
    WHERE l.stage NOT IN ('WON', 'LOST') AND l.lead_quality = 'hot' AND l.next_followup_at < now()
      AND ${leadConditions(f, scope, 'l', 'l.assigned_to')} AND ${leadQuoteFilter(f, 'l')}`;
  return paged<Record<string, unknown>>(base, sql`due_at ASC, lead_id`, opts);
}

/** Hot/Medium/Cold changes made in the period */
export function qualityChangesList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const base = sql`
    SELECT h.id, h.lead_id, l.company_name, h.old_quality, h.new_quality, h.remarks, h.created_at, u.name AS changed_by_name,
      (CASE WHEN h.old_quality IS NULL THEN 'classified'
            WHEN h.new_quality IS NULL THEN 'cleared'
            WHEN (CASE h.new_quality WHEN 'cold' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END) > (CASE h.old_quality WHEN 'cold' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END) THEN 'upgrade'
            ELSE 'downgrade' END) AS direction
    FROM lead_quality_history h JOIN leads l ON l.id = h.lead_id LEFT JOIN users u ON u.id = h.changed_by
    WHERE ${within('h.created_at', f)} AND ${leadConditions(f, scope, 'l', 'l.assigned_to')} AND ${leadQuoteFilter(f, 'l')}`;
  return paged<Record<string, unknown>>(base, sql`created_at DESC, id`, opts);
}

/** Payments received in the period (against any quotation) */
export function paymentsList(f: ReportFilters, scope: ReportScope, opts: ListOptions) {
  const base = sql`
    SELECT p.id, p.quotation_id, q.quotation_number, coalesce(nullif(q.client_company, ''), q.client_name) AS client,
      p.amount::float8 AS amount, p.method, p.received_by, p.paid_on::text AS paid_on, p.reference, u.name AS owner_name
    FROM quotation_payments p JOIN quotations q ON q.id = p.quotation_id LEFT JOIN leads l ON l.id = q.lead_id
      LEFT JOIN users u ON u.id = coalesce(q.deal_owner_id, q.created_by)
    WHERE p.paid_on BETWEEN ${f.from}::date AND ${f.to}::date AND ${quoteConditions(f, scope, 'q', 'l', 'coalesce(q.deal_owner_id, q.created_by)')}`;
  return paged<Record<string, unknown>>(base, sql`paid_on DESC, id`, opts);
}

export function list(kind: ListKind, f: ReportFilters, scope: ReportScope, opts: ListOptions, employeeId?: string) {
  switch (kind) {
    case 'deals':
      return dealsList(f, scope, opts, employeeId);
    case 'quotations':
      return quotationsList(f, scope, opts);
    case 'leads':
      return leadsList(f, scope, opts);
    case 'followups':
      return followupsList(f, scope, opts);
    case 'lost':
      return lostList(f, scope, opts);
    case 'hot_overdue':
      return hotOverdueList(f, scope, opts);
    case 'quality_changes':
      return qualityChangesList(f, scope, opts);
    case 'payments':
      return paymentsList(f, scope, opts);
  }
}

// ─── Lead journey ─────────────────────────────────────────────────────────────

/**
 * One lead's full record and timeline — enquiry, assignments, calls, follow-ups, quality changes,
 * quotations, payments — and a structured summary built only from what was recorded.
 */
export async function leadJourney(leadId: string, scope: ReportScope) {
  const [lead] = await rows<Record<string, unknown>>(sql`
    SELECT l.id, l.company_name, l.contact_name, l.phone, l.email, l.city, ${leadSourceLabel('l')} AS source, l.campaign,
      l.stage, l.status_label, l.lead_quality, l.lead_quality_at_conversion, l.estimated_value::float8 AS estimated_value,
      l.created_at, l.first_contact_at, l.closed_at, l.lost_reason, l.next_followup_at, l.assigned_to, u.name AS bdm_name,
      coalesce(s.name, l.service) AS service, l.client_id
    FROM leads l LEFT JOIN users u ON u.id = l.assigned_to LEFT JOIN services s ON s.id = l.service_id
    WHERE l.id = ${leadId}::uuid`);
  if (!lead) throw notFound('Lead');

  const [followups, calls, quotations, quality, assignments, payments] = await Promise.all([
    rows<Record<string, unknown>>(sql`
      SELECT fu.id, fu.created_at AS at, fu.outcome, fu.note, fu.call_activity, fu.status_label, fu.next_followup_at,
        fu.connected, fu.interested, fu.sample_shared, fu.reason, fu.source, u.name AS user_name
      FROM lead_followups fu LEFT JOIN users u ON u.id = fu.user_id WHERE fu.lead_id = ${leadId}::uuid ORDER BY fu.created_at`),
    rows<Record<string, unknown>>(sql`
      SELECT c.id, c.started_at AS at, c.direction, c.duration_sec, c.status, u.name AS user_name
      FROM call_logs c LEFT JOIN users u ON u.id = c.user_id WHERE c.lead_id = ${leadId}::uuid ORDER BY c.started_at`),
    rows<Record<string, unknown>>(sql`
      SELECT q.id, q.quotation_number, q.status, q.grand_total::float8 AS total, q.subtotal::float8 AS value_excl_gst,
        q.amount_paid::float8 AS paid, q.created_at, q.sent_at, q.accepted_at, q.rejected_at, q.cancelled_at,
        q.deal_owner_id, q.created_by, ${SERVICES('q')} AS services
      FROM quotations q WHERE q.lead_id = ${leadId}::uuid AND q.deleted_at IS NULL ORDER BY q.created_at`),
    rows<Record<string, unknown>>(sql`
      SELECT h.id, h.created_at AS at, h.old_quality, h.new_quality, h.remarks, u.name AS user_name
      FROM lead_quality_history h LEFT JOIN users u ON u.id = h.changed_by WHERE h.lead_id = ${leadId}::uuid ORDER BY h.created_at`),
    rows<Record<string, unknown>>(sql`
      SELECT a.id, a.created_at AS at, a.reason, fu.name AS from_name, tu.name AS to_name
      FROM lead_assignments a LEFT JOIN users fu ON fu.id = a.from_user_id LEFT JOIN users tu ON tu.id = a.to_user_id
      WHERE a.lead_id = ${leadId}::uuid ORDER BY a.created_at`),
    rows<Record<string, unknown>>(sql`
      SELECT p.id, p.paid_on::text AS paid_on, p.amount::float8 AS amount, p.method, q.quotation_number
      FROM quotation_payments p JOIN quotations q ON q.id = p.quotation_id
      WHERE q.lead_id = ${leadId}::uuid AND q.deleted_at IS NULL ORDER BY p.paid_on`),
  ]);

  // A BDM may open only their own leads or leads behind a deal credited to them
  if (scope.ownUserId) {
    const own =
      lead.assigned_to === scope.ownUserId ||
      quotations.some((q) => q.deal_owner_id === scope.ownUserId || q.created_by === scope.ownUserId);
    if (!own) throw notFound('Lead');
  }

  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? new Date(String(v)).toISOString() : null);
  type Event = { at: string; kind: string; title: string; detail?: string | null; by?: string | null };
  const timeline: Event[] = [
    { at: iso(lead.created_at)!, kind: 'enquiry', title: `Enquiry received from ${lead.source}`, detail: [lead.campaign, lead.service].filter(Boolean).join(' · ') || null },
    ...assignments.map((a) => ({ at: iso(a.at)!, kind: 'assignment', title: `Assigned to ${a.to_name ?? 'nobody'}`, detail: a.from_name ? `from ${a.from_name} (${a.reason})` : String(a.reason), by: null })),
    ...calls.map((c) => ({ at: iso(c.at)!, kind: 'call', title: `${String(c.direction)} call${Number(c.duration_sec) > 0 ? ` · ${Number(c.duration_sec) < 60 ? `${c.duration_sec} sec` : `${Math.round(Number(c.duration_sec) / 60)} min`}` : ' · not connected'}`, by: (c.user_name as string) ?? null })),
    ...followups.map((fu) => ({
      at: iso(fu.at)!,
      kind: 'followup',
      title: `Follow-up: ${String(fu.outcome).replace(/_/g, ' ').toLowerCase()}${fu.status_label ? ` (${fu.status_label})` : ''}`,
      detail: [fu.note, fu.reason, fu.next_followup_at ? `next: ${iso(fu.next_followup_at)}` : null].filter(Boolean).join(' · ') || null,
      by: (fu.user_name as string) ?? null,
    })),
    ...quality.map((h) => ({ at: iso(h.at)!, kind: 'quality', title: `Quality ${h.old_quality ?? 'unclassified'} → ${h.new_quality ?? 'unclassified'}`, detail: (h.remarks as string) ?? null, by: (h.user_name as string) ?? null })),
    ...quotations.flatMap((q) => {
      const out: Event[] = [{ at: iso(q.created_at)!, kind: 'quotation', title: `Quotation ${q.quotation_number} created`, detail: `₹${Math.round(Number(q.total)).toLocaleString('en-IN')} · ${q.services ?? ''}` }];
      if (q.sent_at) out.push({ at: iso(q.sent_at)!, kind: 'quotation', title: `Quotation ${q.quotation_number} sent` });
      if (q.accepted_at) out.push({ at: iso(q.accepted_at)!, kind: 'deal', title: `Quotation ${q.quotation_number} accepted` });
      if (q.rejected_at) out.push({ at: iso(q.rejected_at)!, kind: 'quotation', title: `Quotation ${q.quotation_number} rejected` });
      if (q.cancelled_at) out.push({ at: iso(q.cancelled_at)!, kind: 'quotation', title: `Quotation ${q.quotation_number} cancelled` });
      return out;
    }),
    ...payments.map((p) => ({ at: new Date(`${p.paid_on}T00:00:00Z`).toISOString(), kind: 'payment', title: `Payment ₹${Math.round(Number(p.amount)).toLocaleString('en-IN')} received`, detail: `${p.quotation_number} · ${p.method}` })),
  ];
  if (lead.closed_at) timeline.push({ at: iso(lead.closed_at)!, kind: lead.stage === 'WON' ? 'deal' : 'lost', title: lead.stage === 'WON' ? 'Lead converted' : `Lead closed as ${String(lead.stage).toLowerCase()}`, detail: (lead.lost_reason as string) ?? null });
  timeline.sort((a, b) => a.at.localeCompare(b.at));

  const created = Date.parse(iso(lead.created_at)!);
  const accepted = quotations.find((q) => q.accepted_at);
  const daysTo = (v: unknown) => (v ? Math.max(0, Math.round((Date.parse(iso(v)!) - created) / 86_400_000)) : null);
  const connectedCalls = calls.filter((c) => Number(c.duration_sec) > 0);
  const summary = {
    source: lead.source,
    days_to_first_contact: daysTo(lead.first_contact_at ?? followups[0]?.at ?? calls[0]?.at),
    days_to_conversion: daysTo(accepted?.accepted_at ?? (lead.stage === 'WON' ? lead.closed_at : null)),
    calls: calls.length,
    calls_connected: connectedCalls.length,
    talk_minutes: Math.round(connectedCalls.reduce((a, c) => a + Number(c.duration_sec), 0) / 60),
    followups: followups.length,
    sample_shared: followups.some((fu) => fu.sample_shared === true),
    quotations: quotations.length,
    accepted_quotations: quotations.filter((q) => q.status === 'accepted').length,
    business_excl_gst: quotations.filter((q) => q.status === 'accepted').reduce((a, q) => a + Number(q.value_excl_gst), 0),
    received: payments.reduce((a, p) => a + Number(p.amount), 0),
    quality_now: lead.lead_quality ?? null,
    quality_at_conversion: lead.lead_quality_at_conversion ?? null,
    owners: [...new Set(assignments.map((a) => a.to_name).filter(Boolean))],
  };
  const text = [
    `Came in from ${summary.source} on ${iso(lead.created_at)!.slice(0, 10)}.`,
    summary.days_to_first_contact !== null ? `First contact after ${summary.days_to_first_contact} day(s).` : 'No contact recorded.',
    `${summary.calls} call(s) (${summary.calls_connected} connected, ${summary.talk_minutes} min) and ${summary.followups} follow-up(s) recorded.`,
    summary.sample_shared ? 'A sample was shared.' : null,
    summary.quotations ? `${summary.quotations} quotation(s), ${summary.accepted_quotations} accepted.` : 'No quotation recorded.',
    summary.days_to_conversion !== null ? `Converted after ${summary.days_to_conversion} day(s).` : null,
    summary.received ? `₹${Math.round(summary.received).toLocaleString('en-IN')} received so far.` : null,
  ]
    .filter(Boolean)
    .join(' ');

  const { assigned_to: _assigned, ...record } = lead;
  return { lead: record, summary: { ...summary, text }, timeline, quotations, followups, calls, quality_history: quality, payments };
}
