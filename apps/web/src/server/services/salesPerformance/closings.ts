/**
 * Business closed — the one list every Business Report figure is summed from.
 *
 * Source A, quotations: status 'accepted' (the "Won" status), not deleted, counted on the day they were accepted
 * (accepted_at, never created_at), credited to quotations.deal_owner_id (fixed at acceptance). Amount: the
 * subtotal — the accepted value after any custom / discounted line prices, excluding GST. Draft, sent, rejected and
 * cancelled quotations never count.
 *
 * Source B, CRM closings (crm_closings): leads won on a call / WhatsApp / other conversation, one active row per
 * lead whatever number of call logs it has. Amount: the closing amount entered when it was won (or an authorized
 * correction). Credited to the BDM who owned the lead when it was won.
 *
 * Source C, manual closings (manual_closings): business won on WhatsApp, in an offline meeting or elsewhere, recorded
 * for a BDM by Super Admin, Admin or Coordination. Counted on the date given; a removed one (cancelled) never counts.
 *
 * Deduplication: a CRM closing linked to an accepted quotation (crm_closings.quotation_id, set by the database when
 * the same lead's quotation is accepted within 30 days of the win) is the same deal and is left out: the finalized
 * quotation amount counts. If that quotation was later cancelled, the deal was cancelled and neither counts. A
 * second order from the same client is a separate quotation or a separate won lead and counts on its own. Nothing is
 * ever matched by client name or phone number.
 */
import { and, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/index';
import { startOfDay, addDays } from '../../erp/time';

export const CLOSING_SOURCES = ['quotation', 'crm', 'manual'] as const;
export const CLOSING_SOURCE_LABELS: Record<ClosingSource, string> = { quotation: 'Quotation', crm: 'CRM Call Log', manual: 'Added manually' };
export type ClosingSource = (typeof CLOSING_SOURCES)[number];

export interface PerformanceFilters {
  /** One BDM (a BDM's own report always forces this to themselves) */
  ownerId?: string;
  departmentId?: string;
  serviceId?: string;
  /** services.category_id */
  serviceCategoryId?: string;
  source?: ClosingSource;
}

export interface ClosingRow {
  source: ClosingSource;
  /** quotations.id or crm_closings.id */
  id: string;
  quotation_id: string | null;
  quotation_number: string | null;
  lead_id: string | null;
  call_log_id: string | null;
  owner_id: string | null;
  owner_name: string | null;
  client_name: string | null;
  company_name: string | null;
  contact_number: string | null;
  services: string | null;
  amount: number;
  /** Quotation deals: the GST-inclusive total the payments are recorded against */
  total_incl_gst: number | null;
  /** Money received so far (quotation payments; a CRM deal only when marked paid / unpaid) */
  received: number | null;
  payment_status: string;
  closed_at: string;
  remarks: string | null;
  /** Manual closings: whatsapp, meeting or other */
  channel: string | null;
  service_id: string | null;
  /** A key per customer, so "clients closed" counts each customer once */
  client_key: string;
}

const range = (column: string, from: string, to: string) =>
  sql`(${sql.raw(column)} >= ${startOfDay(from).toISOString()}::timestamptz AND ${sql.raw(column)} < ${startOfDay(addDays(to, 1)).toISOString()}::timestamptz)`;

/** Every closing of the period (both sources, deduplicated) as a sub-select `d` with the columns of ClosingRow */
export function closingsQuery(from: string, to: string): SQL {
  return sql`
    SELECT 'quotation'::text AS source, q.id, q.id AS quotation_id, q.quotation_number, q.lead_id, NULL::uuid AS call_log_id,
      q.deal_owner_id AS owner_id,
      q.client_name, nullif(q.client_company, '') AS company_name, coalesce(nullif(q.client_phone, ''), l.phone) AS contact_number,
      (SELECT string_agg(DISTINCT s.name, ', ') FROM quotation_items qi JOIN services s ON s.id = qi.service_id WHERE qi.quotation_id = q.id) AS services,
      q.subtotal::numeric AS amount, q.grand_total::numeric AS total_incl_gst,
      least(q.amount_paid::numeric, q.grand_total::numeric) AS received,
      (CASE WHEN q.amount_paid::numeric <= 0 THEN 'unpaid' WHEN q.amount_paid::numeric >= q.grand_total::numeric THEN 'paid' ELSE 'partial' END) AS payment_status,
      q.accepted_at AS closed_at, NULL::text AS remarks, NULL::text AS channel, NULL::uuid AS service_id,
      coalesce('c:' || l.client_id::text, 'p:' || nullif(right(regexp_replace(coalesce(nullif(q.client_phone, ''), l.phone, ''), '\\D', '', 'g'), 10), ''), 'q:' || q.id::text) AS client_key
    FROM quotations q LEFT JOIN leads l ON l.id = q.lead_id
    WHERE q.status = 'accepted' AND q.deleted_at IS NULL AND q.accepted_at IS NOT NULL AND ${range('q.accepted_at', from, to)}
    UNION ALL
    SELECT 'crm'::text, c.id, NULL::uuid, NULL::text, c.lead_id, c.call_log_id,
      c.owner_id,
      coalesce(nullif(l.contact_name, ''), l.company_name), l.company_name, l.phone,
      coalesce(s.name, nullif(c.service_label, '')),
      c.amount::numeric, NULL::numeric,
      (CASE c.payment_status WHEN 'paid' THEN c.amount::numeric WHEN 'unpaid' THEN 0 ELSE NULL END),
      coalesce(c.payment_status, 'not recorded'),
      c.closed_at, c.remarks, NULL::text, c.service_id,
      coalesce('c:' || l.client_id::text, 'p:' || nullif(l.phone_normalized, ''), 'l:' || l.id::text)
    FROM crm_closings c
    JOIN leads l ON l.id = c.lead_id
    LEFT JOIN services s ON s.id = c.service_id
    LEFT JOIN quotations lq ON lq.id = c.quotation_id AND lq.deleted_at IS NULL
    WHERE c.status = 'active' AND ${range('c.closed_at', from, to)}
      AND NOT (lq.id IS NOT NULL AND lq.status IN ('accepted', 'cancelled'))
    UNION ALL
    SELECT 'manual'::text, m.id, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid,
      m.owner_id,
      m.client_name, nullif(m.company_name, ''), nullif(m.contact_number, ''),
      s.name,
      m.amount::numeric, NULL::numeric,
      (CASE m.payment_status WHEN 'paid' THEN m.amount::numeric WHEN 'unpaid' THEN 0 ELSE NULL END),
      coalesce(m.payment_status, 'not recorded'),
      m.closed_at, m.remarks, m.channel, m.service_id,
      coalesce('p:' || nullif(right(regexp_replace(coalesce(m.contact_number, ''), '\\D', '', 'g'), 10), ''), 'm:' || m.id::text)
    FROM manual_closings m
    LEFT JOIN services s ON s.id = m.service_id
    WHERE m.status = 'active' AND ${range('m.closed_at', from, to)}`;
}

/** Conditions on `d` (a closingsQuery row) */
export function closingConditions(f: PerformanceFilters): SQL {
  const parts: (SQL | undefined)[] = [
    f.ownerId ? sql`d.owner_id = ${f.ownerId}::uuid` : undefined,
    f.departmentId ? sql`d.owner_id IN (SELECT e.user_id FROM employees e WHERE e.department_id = ${f.departmentId}::uuid AND e.user_id IS NOT NULL)` : undefined,
    f.source ? sql`d.source = ${f.source}` : undefined,
    f.serviceId
      ? sql`(CASE WHEN d.source = 'quotation'
          THEN EXISTS (SELECT 1 FROM quotation_items fi WHERE fi.quotation_id = d.id AND fi.service_id = ${f.serviceId}::uuid)
          ELSE d.service_id = ${f.serviceId}::uuid END)`
      : undefined,
    f.serviceCategoryId
      ? sql`(CASE WHEN d.source = 'quotation'
          THEN EXISTS (SELECT 1 FROM quotation_items fi JOIN services fs ON fs.id = fi.service_id WHERE fi.quotation_id = d.id AND (fs.category_id = ${f.serviceCategoryId}::uuid OR fs.sub_category_id = ${f.serviceCategoryId}::uuid))
          ELSE EXISTS (SELECT 1 FROM services fs WHERE fs.id = d.service_id AND (fs.category_id = ${f.serviceCategoryId}::uuid OR fs.sub_category_id = ${f.serviceCategoryId}::uuid)) END)`
      : undefined,
  ];
  return and(...parts) ?? sql`TRUE`;
}

const num = (v: unknown) => Number(v ?? 0) || 0;

/** Every closing of the period matching the filters, newest first (no pagination: exports need all of them) */
export async function listClosings(from: string, to: string, f: PerformanceFilters, limit = 20_000): Promise<ClosingRow[]> {
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    SELECT d.*, u.name AS owner_name
    FROM (${closingsQuery(from, to)}) d
    LEFT JOIN users u ON u.id = d.owner_id
    WHERE ${closingConditions(f)}
    ORDER BY d.closed_at DESC, d.id
    LIMIT ${limit}`);
  return rows.map((r) => ({
    ...(r as unknown as ClosingRow),
    amount: num(r.amount),
    total_incl_gst: r.total_incl_gst === null ? null : num(r.total_incl_gst),
    received: r.received === null ? null : num(r.received),
    closed_at: new Date(r.closed_at as string).toISOString(),
  }));
}

export interface OwnerTotals {
  owner_id: string;
  closing: number;
  deals: number;
  quotation_deals: number;
  crm_deals: number;
  clients: number;
  received: number;
}

/** Totals per BDM for the period */
export async function totalsByOwner(from: string, to: string, f: PerformanceFilters): Promise<Map<string, OwnerTotals>> {
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    SELECT d.owner_id, sum(d.amount) AS closing, count(*) AS deals,
      count(*) FILTER (WHERE d.source = 'quotation') AS quotation_deals,
      count(*) FILTER (WHERE d.source <> 'quotation') AS crm_deals,
      count(DISTINCT d.client_key) AS clients,
      coalesce(sum(d.received), 0) AS received
    FROM (${closingsQuery(from, to)}) d
    WHERE d.owner_id IS NOT NULL AND ${closingConditions(f)}
    GROUP BY d.owner_id`);
  return new Map(
    rows.map((r) => [
      r.owner_id as string,
      {
        owner_id: r.owner_id as string,
        closing: num(r.closing),
        deals: num(r.deals),
        quotation_deals: num(r.quotation_deals),
        crm_deals: num(r.crm_deals),
        clients: num(r.clients),
        received: num(r.received),
      },
    ])
  );
}

/** Company totals for the period (unique clients across BDMs, payments, outstanding on quotation deals) */
export async function companyTotals(from: string, to: string, f: PerformanceFilters) {
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    SELECT coalesce(sum(d.amount), 0) AS closing, count(*) AS deals, count(DISTINCT d.client_key) AS clients,
      coalesce(sum(d.received), 0) AS received,
      coalesce(sum(d.total_incl_gst - coalesce(d.received, 0)) FILTER (WHERE d.source = 'quotation'), 0) AS outstanding_quotations,
      coalesce(sum(d.amount) FILTER (WHERE d.source <> 'quotation' AND d.payment_status IN ('unpaid', 'partial', 'not recorded')), 0) AS crm_unconfirmed
    FROM (${closingsQuery(from, to)}) d
    WHERE ${closingConditions(f)}`);
  const r = rows[0] ?? {};
  return {
    closing: num(r.closing),
    deals: num(r.deals),
    clients: num(r.clients),
    received: num(r.received),
    outstanding_quotations: num(r.outstanding_quotations),
    crm_unconfirmed: num(r.crm_unconfirmed),
  };
}

/**
 * Business per service: a quotation's lines by their service (line totals, excluding GST), a CRM closing by the
 * service it was won for. A quotation with several services is split across them.
 */
export async function serviceBreakdown(from: string, to: string, f: PerformanceFilters) {
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    WITH d AS (SELECT * FROM (${closingsQuery(from, to)}) d WHERE ${closingConditions(f)})
    SELECT service, sum(amount) AS amount, count(DISTINCT deal) AS deals FROM (
      SELECT coalesce(s.name, 'Other') AS service, qi.line_total::numeric AS amount, d.id AS deal
      FROM d JOIN quotation_items qi ON qi.quotation_id = d.id LEFT JOIN services s ON s.id = qi.service_id
      WHERE d.source = 'quotation'
      UNION ALL
      SELECT coalesce(d.services, 'Not specified'), d.amount, d.id FROM d WHERE d.source <> 'quotation'
    ) x
    GROUP BY service ORDER BY amount DESC`);
  return rows.map((r) => ({ service: r.service as string, amount: num(r.amount), deals: num(r.deals) }));
}
