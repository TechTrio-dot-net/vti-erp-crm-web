/**
 * Daily Business Report — the summary: every figure on the page, each from one aggregate query
 * (grouped where a section has rows), never one query per row.
 *
 * Business generated = quotations ACCEPTED in the period that are still accepted. Created, sent,
 * rejected and cancelled quotations never count; a client buying twice is two deals; the deal is credited
 * to quotations.deal_owner_id, fixed when it was accepted. Projects and invoices are never added on top,
 * so lead → client → accepted quotation → project is one deal.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/index';
import { dayIn } from '../../erp/time';
import {
  APP_TIMEZONE,
  bounds,
  clientKey,
  closedAt,
  effectiveEmployee,
  leadConditions,
  leadQuoteFilter,
  leadSourceLabel,
  quoteConditions,
  quoteSourceLabel,
  within,
  type ReportFilters,
  type ReportScope,
} from './filters';

async function rows<T>(query: SQL): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

const num = (value: unknown) => Number(value ?? 0) || 0;
const round2 = (value: number) => Math.round(value * 100) / 100;
const rate = (numerator: number, denominator: number) => (denominator > 0 ? round2((numerator / denominator) * 100) : null);

/** The accepted, still-accepted quotations of the period: the deals */
export function dealsBase(f: ReportFilters, scope: ReportScope): SQL {
  return sql`
    SELECT q.id, q.quotation_number, q.client_name, q.client_company, q.client_phone, q.client_email,
      q.subtotal::numeric AS sub, q.tax_amount::numeric AS tax, q.grand_total::numeric AS total, q.include_gst,
      least(q.amount_paid::numeric, q.grand_total::numeric) AS paid, q.accepted_at, q.deal_owner_id, q.lead_id,
      q.notes, q.lead_quality_at_close, q.created_by,
      l.lead_quality AS current_quality, l.client_id,
      ${quoteSourceLabel('l')} AS source_label,
      ${clientKey('q', 'l')} AS client_key
    FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
    WHERE q.status = 'accepted' AND ${within('q.accepted_at', f)}
      AND ${quoteConditions(f, scope, 'q', 'l', 'q.deal_owner_id', { bdmColumn: 'q.deal_owner_id', qualityColumn: 'coalesce(q.lead_quality_at_close, l.lead_quality)' })}`;
}

export interface Summary {
  generated_at: string;
  timezone: string;
  today: string;
  filters: ReportFilters;
  scope: 'company' | 'own';
  business: {
    deals: number;
    unique_clients: number;
    value_excl_gst: number;
    gst: number;
    value_incl_gst: number;
    received_on_deals: number;
    outstanding_on_deals: number;
    avg_deal_value_excl_gst: number | null;
    payments_received_in_period: number;
    payments_count_in_period: number;
    /** Quotations with money received that were never marked accepted: not counted, shown as a data note */
    paid_not_accepted: number;
  };
  quotations: {
    created: { count: number; value: number };
    sent: { count: number; value: number };
    accepted: { count: number; value: number };
    rejected: { count: number; value: number };
    accepted_then_cancelled: number;
    /** Current status of the quotations CREATED in the period */
    created_by_status: { status: string; count: number; value: number }[];
    awaiting: { count: number; value: number };
  };
  leads: {
    new: number;
    contacted: number;
    converted: number;
    lost: number;
    /** Cohort: leads created in the period that are won by now / leads created in the period */
    cohort_won: number;
    conversion_rate_cohort: number | null;
  };
  followups: {
    scheduled: number;
    completed: number;
    pending: number;
    overdue: number;
    overdue_backlog: number;
    rescheduled: number;
    responses: number;
    unanswered: number;
    led_to_conversion: number;
  };
  quality: {
    distribution: { quality: string; open_leads: number; followups_due: number; overdue: number; pipeline_value: number }[];
    upgrades: number;
    downgrades: number;
    newly_classified: number;
    hot_overdue: number;
  };
  employees: EmployeeRow[];
  sources: SourceRow[];
  lost: {
    leads_lost: number;
    rejected_quotations: number;
    rejected_value: number;
    opportunities: number;
    potential_value_lost: number;
    reasons: { reason: string; count: number; value: number }[];
  };
  executive_summary: string;
}

export interface EmployeeRow {
  id: string;
  name: string;
  role: string;
  active: boolean;
  deals: number;
  unique_clients: number;
  value_excl_gst: number;
  gst: number;
  value_incl_gst: number;
  received: number;
  quotations_created: number;
  quotations_sent: number;
  quotations_accepted: number;
  quotations_rejected: number;
  leads_assigned: number;
  followups: number;
  converted: number;
  lost: number;
  calls: number;
  calls_connected: number;
  talk_minutes: number;
  /** Metrics the ERP does not record, shown as "Not recorded" rather than guessed */
  not_recorded: string[];
}

export interface SourceRow {
  source: string;
  new_leads: number;
  contacted: number;
  followups: number;
  quotations: number;
  converted: number;
  lost: number;
  pending: number;
  deals: number;
  business_excl_gst: number;
  avg_deal_value: number | null;
  /** Cohort basis: leads created in the period now won / leads created in the period */
  cohort_won: number;
  conversion_rate_cohort: number | null;
  /** Activity basis: leads won in the period / leads contacted in the period */
  conversion_rate_activity: number | null;
}

const NOT_RECORDED = ['Discount', 'Meetings'];

export async function computeSummary(f: ReportFilters, scope: ReportScope): Promise<Summary> {
  const { start, end } = bounds(f);
  const s = sql`${start.toISOString()}::timestamptz`;
  const e = sql`${end.toISOString()}::timestamptz`;
  const employee = effectiveEmployee(f, scope);
  const leadsWhere = (owner: string | null) => sql`${leadConditions(f, scope, 'l', owner)} AND ${leadQuoteFilter(f, 'l')}`;
  const quoteWhere = (owner = 'q.created_by') => quoteConditions(f, scope, 'q', 'l', owner);

  const [
    [deal],
    [quote],
    createdByStatus,
    [lead],
    [contacted],
    [fu],
    [schedule],
    quality,
    [changes],
    [payments],
    [paidNotAccepted],
    dealsByOwner,
    quotesByOwner,
    leadsByOwner,
    followupsByOwner,
    callsByOwner,
    salesTeam,
    sourceLeads,
    sourceFollowups,
    sourceQuotes,
    sourceDeals,
    [lost],
    lostReasons,
  ] = await Promise.all([
    rows<Record<string, unknown>>(sql`
      SELECT count(*)::int AS deals, count(DISTINCT client_key)::int AS clients,
        coalesce(sum(sub), 0)::float8 AS excl, coalesce(sum(tax), 0)::float8 AS gst, coalesce(sum(total), 0)::float8 AS incl,
        coalesce(sum(paid), 0)::float8 AS received
      FROM (${dealsBase(f, scope)}) d`),

    // Activity in the period: each event counted on the day it happened, whatever the quotation's status now
    rows<Record<string, unknown>>(sql`
      SELECT
        count(*) FILTER (WHERE ${within('q.created_at', f)})::int AS created,
        coalesce(sum(q.grand_total::numeric) FILTER (WHERE ${within('q.created_at', f)}), 0)::float8 AS created_value,
        count(*) FILTER (WHERE ${within('q.sent_at', f)})::int AS sent,
        coalesce(sum(q.grand_total::numeric) FILTER (WHERE ${within('q.sent_at', f)}), 0)::float8 AS sent_value,
        count(*) FILTER (WHERE ${within('q.accepted_at', f)})::int AS accepted,
        coalesce(sum(q.grand_total::numeric) FILTER (WHERE ${within('q.accepted_at', f)}), 0)::float8 AS accepted_value,
        count(*) FILTER (WHERE ${within('q.rejected_at', f)})::int AS rejected,
        coalesce(sum(q.grand_total::numeric) FILTER (WHERE ${within('q.rejected_at', f)}), 0)::float8 AS rejected_value,
        count(*) FILTER (WHERE ${within('q.accepted_at', f)} AND q.status = 'cancelled')::int AS accepted_then_cancelled
      FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
      WHERE ${quoteWhere()} AND (${within('q.created_at', f)} OR ${within('q.sent_at', f)} OR ${within('q.accepted_at', f)} OR ${within('q.rejected_at', f)})`),

    rows<{ status: string; n: number; value: number }>(sql`
      SELECT q.status, count(*)::int AS n, coalesce(sum(q.grand_total::numeric), 0)::float8 AS value
      FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
      WHERE ${quoteWhere()} AND ${within('q.created_at', f)}
      GROUP BY q.status`),

    rows<Record<string, unknown>>(sql`
      SELECT
        count(*) FILTER (WHERE ${within('l.created_at', f)} AND l.duplicate_of_id IS NULL)::int AS new_leads,
        count(*) FILTER (WHERE ${within('l.created_at', f)} AND l.duplicate_of_id IS NULL AND l.stage = 'WON')::int AS cohort_won,
        count(*) FILTER (WHERE l.stage = 'WON' AND ${within(closedAt('l'), f)})::int AS converted,
        count(*) FILTER (WHERE l.stage = 'LOST' AND ${within(closedAt('l'), f)})::int AS lost
      FROM leads l
      WHERE ${leadsWhere('l.assigned_to')} AND (${within('l.created_at', f)} OR ${within(closedAt('l'), f)})`),

    rows<{ n: number }>(sql`
      SELECT count(DISTINCT fu.lead_id)::int AS n
      FROM lead_followups fu JOIN leads l ON l.id = fu.lead_id
      WHERE ${within('fu.created_at', f)} AND ${leadsWhere('fu.user_id')}`),

    rows<Record<string, unknown>>(sql`
      SELECT
        count(*) FILTER (WHERE ${within('fu.next_followup_at', f)})::int AS scheduled,
        count(*) FILTER (WHERE ${within('fu.created_at', f)})::int AS completed,
        count(*) FILTER (WHERE ${within('fu.created_at', f)} AND fu.next_followup_at IS NOT NULL)::int AS rescheduled,
        count(*) FILTER (WHERE ${within('fu.created_at', f)} AND ${RESPONDED})::int AS responses,
        count(*) FILTER (WHERE ${within('fu.created_at', f)} AND NOT ${RESPONDED})::int AS unanswered,
        count(*) FILTER (WHERE ${within('fu.created_at', f)} AND l.stage = 'WON' AND ${sql.raw(closedAt('l'))} >= fu.created_at)::int AS converted
      FROM lead_followups fu JOIN leads l ON l.id = fu.lead_id
      WHERE ${leadsWhere('fu.user_id')} AND (${within('fu.created_at', f)} OR ${within('fu.next_followup_at', f)})`),

    // The schedule as it stands now, from each open lead's next follow-up date
    rows<Record<string, unknown>>(sql`
      SELECT
        count(*) FILTER (WHERE l.next_followup_at >= greatest(now(), ${s}) AND l.next_followup_at < ${e})::int AS pending,
        count(*) FILTER (WHERE l.next_followup_at >= ${s} AND l.next_followup_at < least(now(), ${e}))::int AS overdue,
        count(*) FILTER (WHERE l.next_followup_at < now())::int AS backlog
      FROM leads l
      WHERE l.stage NOT IN ('WON', 'LOST') AND l.next_followup_at IS NOT NULL AND ${leadsWhere('l.assigned_to')}`),

    // Open leads by Hot/Medium/Cold as they stand now (pipeline value is never business)
    rows<{ quality: string; n: number; due: number; overdue: number; pipeline: number }>(sql`
      SELECT coalesce(l.lead_quality, 'unclassified') AS quality, count(*)::int AS n,
        count(*) FILTER (WHERE l.next_followup_at < ${e})::int AS due,
        count(*) FILTER (WHERE l.next_followup_at < now())::int AS overdue,
        coalesce(sum(l.estimated_value), 0)::float8 AS pipeline
      FROM leads l
      WHERE l.stage NOT IN ('WON', 'LOST') AND l.duplicate_of_id IS NULL AND ${leadsWhere('l.assigned_to')}
      GROUP BY 1`),

    rows<Record<string, unknown>>(sql`
      SELECT
        count(*) FILTER (WHERE h.old_quality IS NOT NULL AND ${RANK('h.new_quality')} > ${RANK('h.old_quality')})::int AS upgrades,
        count(*) FILTER (WHERE h.old_quality IS NOT NULL AND h.new_quality IS NOT NULL AND ${RANK('h.new_quality')} < ${RANK('h.old_quality')})::int AS downgrades,
        count(*) FILTER (WHERE h.old_quality IS NULL AND h.new_quality IS NOT NULL)::int AS newly_classified
      FROM lead_quality_history h JOIN leads l ON l.id = h.lead_id
      WHERE ${within('h.created_at', f)} AND ${leadsWhere('l.assigned_to')}`),

    // Money received in the period against any quotation, whenever it was accepted: kept apart from business
    rows<Record<string, unknown>>(sql`
      SELECT coalesce(sum(p.amount::numeric), 0)::float8 AS total, count(*)::int AS n
      FROM quotation_payments p JOIN quotations q ON q.id = p.quotation_id LEFT JOIN leads l ON l.id = q.lead_id
      WHERE p.paid_on BETWEEN ${f.from}::date AND ${f.to}::date AND ${quoteWhere('coalesce(q.deal_owner_id, q.created_by)')}`),

    rows<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
      WHERE q.status IN ('draft', 'sent') AND q.amount_paid::numeric > 0 AND ${quoteWhere()}`),

    // ── Per employee ──
    rows<Record<string, unknown>>(sql`
      SELECT deal_owner_id AS id, count(*)::int AS deals, count(DISTINCT client_key)::int AS clients,
        coalesce(sum(sub), 0)::float8 AS excl, coalesce(sum(tax), 0)::float8 AS gst, coalesce(sum(total), 0)::float8 AS incl,
        coalesce(sum(paid), 0)::float8 AS received
      FROM (${dealsBase(f, scope)}) d WHERE deal_owner_id IS NOT NULL GROUP BY 1`),
    rows<Record<string, unknown>>(sql`
      SELECT q.created_by AS id,
        count(*) FILTER (WHERE ${within('q.created_at', f)})::int AS created,
        count(*) FILTER (WHERE ${within('q.sent_at', f)})::int AS sent,
        count(*) FILTER (WHERE ${within('q.accepted_at', f)})::int AS accepted,
        count(*) FILTER (WHERE ${within('q.rejected_at', f)})::int AS rejected
      FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
      WHERE q.created_by IS NOT NULL AND ${quoteWhere()}
        AND (${within('q.created_at', f)} OR ${within('q.sent_at', f)} OR ${within('q.accepted_at', f)} OR ${within('q.rejected_at', f)})
      GROUP BY 1`),
    rows<Record<string, unknown>>(sql`
      SELECT l.assigned_to AS id,
        count(*) FILTER (WHERE ${within('l.assigned_at', f)})::int AS assigned,
        count(*) FILTER (WHERE l.stage = 'WON' AND ${within(closedAt('l'), f)})::int AS converted,
        count(*) FILTER (WHERE l.stage = 'LOST' AND ${within(closedAt('l'), f)})::int AS lost
      FROM leads l
      WHERE l.assigned_to IS NOT NULL AND ${leadsWhere('l.assigned_to')} AND (${within('l.assigned_at', f)} OR ${within(closedAt('l'), f)})
      GROUP BY 1`),
    rows<Record<string, unknown>>(sql`
      SELECT fu.user_id AS id, count(*)::int AS n
      FROM lead_followups fu JOIN leads l ON l.id = fu.lead_id
      WHERE fu.user_id IS NOT NULL AND ${within('fu.created_at', f)} AND ${leadsWhere('fu.user_id')}
      GROUP BY 1`),
    // Calls carry no lead-level fields worth filtering, so only the employee narrows them
    rows<Record<string, unknown>>(sql`
      SELECT c.user_id AS id, count(*)::int AS n, count(*) FILTER (WHERE c.duration_sec > 0)::int AS connected,
        coalesce(sum(c.duration_sec), 0)::int AS talk
      FROM call_logs c
      WHERE c.user_id IS NOT NULL AND ${within('c.started_at', f)} ${employee ? sql`AND c.user_id = ${employee}::uuid` : sql``}
      GROUP BY 1`),
    // Every sales employee is listed, even with nothing to show
    rows<{ id: string; name: string; role: string; active: boolean }>(sql`
      SELECT u.id, u.name, u.role, u.is_active AS active FROM users u
      WHERE ${employee ? sql`u.id = ${employee}::uuid` : sql`(u.role = 'SALES' AND u.is_active)`}`),

    // ── Per source ──
    rows<Record<string, unknown>>(sql`
      SELECT lower(${leadSourceLabel('l')}) AS k, min(${leadSourceLabel('l')}) AS label,
        count(*) FILTER (WHERE ${within('l.created_at', f)} AND l.duplicate_of_id IS NULL)::int AS new_leads,
        count(*) FILTER (WHERE ${within('l.created_at', f)} AND l.duplicate_of_id IS NULL AND l.stage = 'WON')::int AS cohort_won,
        count(*) FILTER (WHERE ${within('l.created_at', f)} AND l.duplicate_of_id IS NULL AND l.stage NOT IN ('WON', 'LOST'))::int AS pending,
        count(*) FILTER (WHERE l.stage = 'WON' AND ${within(closedAt('l'), f)})::int AS converted,
        count(*) FILTER (WHERE l.stage = 'LOST' AND ${within(closedAt('l'), f)})::int AS lost
      FROM leads l
      WHERE ${leadsWhere('l.assigned_to')} AND (${within('l.created_at', f)} OR ${within(closedAt('l'), f)})
      GROUP BY 1`),
    rows<Record<string, unknown>>(sql`
      SELECT lower(${leadSourceLabel('l')}) AS k, min(${leadSourceLabel('l')}) AS label,
        count(DISTINCT fu.lead_id)::int AS contacted, count(*)::int AS followups
      FROM lead_followups fu JOIN leads l ON l.id = fu.lead_id
      WHERE ${within('fu.created_at', f)} AND ${leadsWhere('fu.user_id')}
      GROUP BY 1`),
    rows<Record<string, unknown>>(sql`
      SELECT lower(${quoteSourceLabel('l')}) AS k, min(${quoteSourceLabel('l')}) AS label, count(*)::int AS n
      FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
      WHERE ${quoteWhere()} AND ${within('q.created_at', f)}
      GROUP BY 1`),
    rows<Record<string, unknown>>(sql`
      SELECT lower(source_label) AS k, min(source_label) AS label, count(*)::int AS deals, coalesce(sum(sub), 0)::float8 AS excl
      FROM (${dealsBase(f, scope)}) d GROUP BY 1`),

    // ── Lost leads & rejected quotations: one opportunity per lead (or per quotation without a lead) ──
    rows<Record<string, unknown>>(sql`
      WITH lost_leads AS (
        SELECT l.id::text AS k, coalesce(l.estimated_value, 0)::numeric AS v
        FROM leads l
        WHERE l.stage = 'LOST' AND ${within(closedAt('l'), f)} AND ${leadsWhere('l.assigned_to')}
      ),
      rejected AS (
        SELECT coalesce(q.lead_id::text, q.id::text) AS k, count(*)::int AS n, max(q.grand_total::numeric) AS v, sum(q.grand_total::numeric) AS total
        FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
        WHERE q.status = 'rejected' AND ${within('q.rejected_at', f)} AND ${quoteWhere()}
        GROUP BY 1
      )
      SELECT
        (SELECT count(*) FROM lost_leads)::int AS leads_lost,
        (SELECT coalesce(sum(n), 0) FROM rejected)::int AS rejected_quotations,
        (SELECT coalesce(sum(total), 0) FROM rejected)::float8 AS rejected_value,
        count(*)::int AS opportunities,
        coalesce(sum(greatest(coalesce(ll.v, 0), coalesce(r.v, 0))), 0)::float8 AS value
      FROM lost_leads ll FULL OUTER JOIN rejected r ON r.k = ll.k`),
    rows<{ reason: string; n: number; value: number }>(sql`
      SELECT coalesce(nullif(trim(l.lost_reason), ''), 'Not recorded') AS reason, count(*)::int AS n,
        coalesce(sum(l.estimated_value), 0)::float8 AS value
      FROM leads l
      WHERE l.stage = 'LOST' AND ${within(closedAt('l'), f)} AND ${leadsWhere('l.assigned_to')}
      GROUP BY 1 ORDER BY 2 DESC LIMIT 15`),
  ]);

  // ── Business ──
  const business = {
    deals: num(deal.deals),
    unique_clients: num(deal.clients),
    value_excl_gst: round2(num(deal.excl)),
    gst: round2(num(deal.gst)),
    value_incl_gst: round2(num(deal.incl)),
    received_on_deals: round2(num(deal.received)),
    outstanding_on_deals: round2(num(deal.incl) - num(deal.received)),
    avg_deal_value_excl_gst: num(deal.deals) ? round2(num(deal.excl) / num(deal.deals)) : null,
    payments_received_in_period: round2(num(payments.total)),
    payments_count_in_period: num(payments.n),
    paid_not_accepted: num(paidNotAccepted.n),
  };

  const statusRows = createdByStatus.map((r) => ({ status: r.status, count: num(r.n), value: round2(num(r.value)) }));
  const awaiting = statusRows.filter((r) => r.status === 'draft' || r.status === 'sent');
  const quotations = {
    created: { count: num(quote.created), value: round2(num(quote.created_value)) },
    sent: { count: num(quote.sent), value: round2(num(quote.sent_value)) },
    accepted: { count: num(quote.accepted), value: round2(num(quote.accepted_value)) },
    rejected: { count: num(quote.rejected), value: round2(num(quote.rejected_value)) },
    accepted_then_cancelled: num(quote.accepted_then_cancelled),
    created_by_status: ['draft', 'sent', 'accepted', 'rejected', 'cancelled'].map(
      (status) => statusRows.find((r) => r.status === status) ?? { status, count: 0, value: 0 }
    ),
    awaiting: { count: awaiting.reduce((a, r) => a + r.count, 0), value: round2(awaiting.reduce((a, r) => a + r.value, 0)) },
  };

  const leads = {
    new: num(lead.new_leads),
    contacted: num(contacted.n),
    converted: num(lead.converted),
    lost: num(lead.lost),
    cohort_won: num(lead.cohort_won),
    conversion_rate_cohort: rate(num(lead.cohort_won), num(lead.new_leads)),
  };

  const followups = {
    scheduled: num(fu.scheduled),
    completed: num(fu.completed),
    pending: num(schedule.pending),
    overdue: num(schedule.overdue),
    overdue_backlog: num(schedule.backlog),
    rescheduled: num(fu.rescheduled),
    responses: num(fu.responses),
    unanswered: num(fu.unanswered),
    led_to_conversion: num(fu.converted),
  };

  const qualityRows = ['hot', 'medium', 'cold', 'unclassified'].map((q) => {
    const row = quality.find((r) => r.quality === q);
    return { quality: q, open_leads: num(row?.n), followups_due: num(row?.due), overdue: num(row?.overdue), pipeline_value: round2(num(row?.pipeline)) };
  });

  // ── Employees: every sales employee plus anyone else who had activity ──
  const byId = <T extends Record<string, unknown>>(list: T[]) => new Map(list.map((r) => [String(r.id), r]));
  const maps = { deals: byId(dealsByOwner), quotes: byId(quotesByOwner), leads: byId(leadsByOwner), fus: byId(followupsByOwner), calls: byId(callsByOwner) };
  const ids = new Set<string>(salesTeam.map((u) => u.id));
  if (!employee) for (const m of Object.values(maps)) for (const id of m.keys()) ids.add(id);
  else ids.add(employee);
  const known = new Map(salesTeam.map((u) => [u.id, u]));
  const missing = [...ids].filter((id) => !known.has(id));
  if (missing.length) {
    const extra = await rows<{ id: string; name: string; role: string; active: boolean }>(
      sql`SELECT id, name, role, is_active AS active FROM users WHERE id IN (${sql.join(missing.map((id) => sql`${id}::uuid`), sql`, `)})`
    );
    for (const u of extra) known.set(u.id, u);
  }
  const employees: EmployeeRow[] = [...ids]
    .filter((id) => known.has(id))
    .map((id) => {
      const u = known.get(id)!;
      const d = maps.deals.get(id) ?? {};
      const q = maps.quotes.get(id) ?? {};
      const l = maps.leads.get(id) ?? {};
      const c = maps.calls.get(id) ?? {};
      return {
        id,
        name: u.name,
        role: u.role,
        active: u.active,
        deals: num(d.deals),
        unique_clients: num(d.clients),
        value_excl_gst: round2(num(d.excl)),
        gst: round2(num(d.gst)),
        value_incl_gst: round2(num(d.incl)),
        received: round2(num(d.received)),
        quotations_created: num(q.created),
        quotations_sent: num(q.sent),
        quotations_accepted: num(q.accepted),
        quotations_rejected: num(q.rejected),
        leads_assigned: num(l.assigned),
        followups: num(maps.fus.get(id)?.n),
        converted: num(l.converted),
        lost: num(l.lost),
        calls: num(c.n),
        calls_connected: num(c.connected),
        talk_minutes: Math.round(num(c.talk) / 60),
        not_recorded: NOT_RECORDED,
      };
    })
    .sort((a, b) => b.value_excl_gst - a.value_excl_gst || b.deals - a.deals || a.name.localeCompare(b.name));

  // ── Sources ──
  const sourceMap = new Map<string, SourceRow & { _contactedForRate: number }>();
  const sourceRow = (k: unknown, label: unknown) => {
    const key = String(k);
    if (!sourceMap.has(key)) {
      sourceMap.set(key, {
        source: String(label), new_leads: 0, contacted: 0, followups: 0, quotations: 0, converted: 0, lost: 0, pending: 0, deals: 0,
        business_excl_gst: 0, avg_deal_value: null, cohort_won: 0, conversion_rate_cohort: null, conversion_rate_activity: null, _contactedForRate: 0,
      });
    }
    return sourceMap.get(key)!;
  };
  for (const r of sourceLeads) Object.assign(sourceRow(r.k, r.label), { new_leads: num(r.new_leads), cohort_won: num(r.cohort_won), pending: num(r.pending), converted: num(r.converted), lost: num(r.lost) });
  for (const r of sourceFollowups) Object.assign(sourceRow(r.k, r.label), { contacted: num(r.contacted), followups: num(r.followups) });
  for (const r of sourceQuotes) sourceRow(r.k, r.label).quotations = num(r.n);
  for (const r of sourceDeals) Object.assign(sourceRow(r.k, r.label), { deals: num(r.deals), business_excl_gst: round2(num(r.excl)) });
  const sources: SourceRow[] = [...sourceMap.values()]
    .map(({ _contactedForRate: _unused, ...r }) => ({
      ...r,
      avg_deal_value: r.deals ? round2(r.business_excl_gst / r.deals) : null,
      conversion_rate_cohort: rate(r.cohort_won, r.new_leads),
      conversion_rate_activity: rate(r.converted, r.contacted),
    }))
    .sort((a, b) => b.business_excl_gst - a.business_excl_gst || b.new_leads - a.new_leads || a.source.localeCompare(b.source));

  const summary: Summary = {
    generated_at: new Date().toISOString(),
    timezone: APP_TIMEZONE,
    today: dayIn(new Date()),
    filters: f,
    scope: scope.ownUserId ? 'own' : 'company',
    business,
    quotations,
    leads,
    followups,
    quality: {
      distribution: qualityRows,
      upgrades: num(changes.upgrades),
      downgrades: num(changes.downgrades),
      newly_classified: num(changes.newly_classified),
      hot_overdue: qualityRows[0].overdue,
    },
    employees,
    sources,
    lost: {
      leads_lost: num(lost.leads_lost),
      rejected_quotations: num(lost.rejected_quotations),
      rejected_value: round2(num(lost.rejected_value)),
      opportunities: num(lost.opportunities),
      potential_value_lost: round2(num(lost.value)),
      reasons: lostReasons.map((r) => ({ reason: r.reason, count: num(r.n), value: round2(num(r.value)) })),
    },
    executive_summary: '',
  };
  summary.executive_summary = executiveSummary(summary);
  return summary;
}

/** A follow-up the customer answered: the after-call form's "connected" when given, else its outcome */
const RESPONDED = sql.raw(`(CASE WHEN fu.connected IS NOT NULL THEN fu.connected ELSE fu.outcome <> 'NOT_REACHABLE' END)`);
const RANK = (column: string) => sql.raw(`(CASE ${column} WHEN 'cold' THEN 1 WHEN 'medium' THEN 2 WHEN 'hot' THEN 3 END)`);

const inr = (value: number) => `₹${Math.round(value).toLocaleString('en-IN')}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

function periodLabel(f: ReportFilters): string {
  const fmt = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return f.from === f.to ? `on ${fmt(f.from)}` : `between ${fmt(f.from)} and ${fmt(f.to)}`;
}

/** A plain-language paragraph built only from the figures above */
export function executiveSummary(s: Summary): string {
  const b = s.business;
  const who = s.scope === 'own' ? 'You' : 'The team';
  const parts: string[] = [];
  parts.push(
    b.deals
      ? `${who} closed ${plural(b.deals, 'deal')} with ${plural(b.unique_clients, 'client')} ${periodLabel(s.filters)}, generating ${inr(b.value_excl_gst)} of business excluding GST (${inr(b.value_incl_gst)} including ${inr(b.gst)} GST).`
      : `No deals were closed ${periodLabel(s.filters)}.`
  );
  if (b.deals) parts.push(`${inr(b.received_on_deals)} has been received against these deals, leaving ${inr(b.outstanding_on_deals)} outstanding.`);
  if (b.payments_received_in_period) parts.push(`Payments received in the period across all quotations total ${inr(b.payments_received_in_period)}.`);
  const top = s.employees.find((e) => e.deals > 0);
  if (top && s.scope === 'company') parts.push(`${top.name} led with ${inr(top.value_excl_gst)} from ${plural(top.deals, 'deal')}.`);
  const q = s.quotations;
  parts.push(
    `${plural(q.created.count, 'quotation')} ${q.created.count === 1 ? 'was' : 'were'} created (${inr(q.created.value)}), ${q.accepted.count} accepted and ${q.rejected.count} rejected; ${q.awaiting.count} of the quotations created are still awaiting a decision.`
  );
  const topSource = s.sources.find((r) => r.business_excl_gst > 0);
  parts.push(
    `${plural(s.leads.new, 'new lead')} came in${s.leads.converted ? ` and ${plural(s.leads.converted, 'lead')} ${s.leads.converted === 1 ? 'was' : 'were'} converted` : ''}${topSource ? `; ${topSource.source} brought the most business (${inr(topSource.business_excl_gst)})` : ''}.`
  );
  const fu = s.followups;
  parts.push(`${plural(fu.completed, 'follow-up')} ${fu.completed === 1 ? 'was' : 'were'} completed, ${fu.pending} ${fu.pending === 1 ? 'is' : 'are'} pending and ${fu.overdue} overdue.`);
  if (s.quality.hot_overdue) parts.push(`${plural(s.quality.hot_overdue, 'Hot lead')} ${s.quality.hot_overdue === 1 ? 'has' : 'have'} an overdue follow-up.`);
  if (s.lost.opportunities) parts.push(`${plural(s.lost.opportunities, 'opportunity', 'opportunities')} worth ${inr(s.lost.potential_value_lost)} ${s.lost.opportunities === 1 ? 'was' : 'were'} lost (not deducted from business).`);
  if (b.paid_not_accepted) parts.push(`Note: ${plural(b.paid_not_accepted, 'quotation')} with money received ${b.paid_not_accepted === 1 ? 'is' : 'are'} not marked accepted and ${b.paid_not_accepted === 1 ? 'is' : 'are'} not counted as business.`);
  return parts.join(' ');
}
