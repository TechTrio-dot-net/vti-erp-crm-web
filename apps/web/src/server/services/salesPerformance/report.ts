/**
 * Business Reports — one row per BDM for a period: business closed, target, status and reason.
 *
 * Who is listed: every active Sales (BDM) account, plus anyone else who closed business or holds a target in the
 * period (an admin who closed a deal still shows), narrowed by the BDM / department filters.
 *
 * Targets: the period's own target (daily / weekly / monthly). The Overall report sums ONE basis (the monthly,
 * weekly or daily targets whose period overlaps the range), stated on the page.
 *
 * Leave: a BDM on approved full-day leave on the reported day has an effective daily target of ₹0 and shows
 * "Leave"; the assigned target is kept and shown as the original target. Business they closed that day still
 * counts. Pending, rejected, withdrawn and cancelled leave never count; half-day leave keeps the target; weekly and
 * monthly targets are never reduced for leave.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import type { TargetPeriod } from '../../db/schema';
import { companyTotals, serviceBreakdown, totalsByOwner, type PerformanceFilters } from './closings';
import type { ReportPeriod } from './periods';

export const TARGET_STATUSES = ['achieved', 'exceeded', 'not_achieved', 'in_progress', 'no_target', 'leave'] as const;
export type TargetStatus = (typeof TARGET_STATUSES)[number];
export const TARGET_STATUS_LABELS: Record<TargetStatus, string> = {
  achieved: 'Achieved',
  exceeded: 'Exceeded',
  not_achieved: 'Not Achieved',
  in_progress: 'In Progress',
  no_target: 'No Target Assigned',
  leave: 'Leave',
};

export const REASON_CODES = [
  'client_approval_pending',
  'payment_pending',
  'client_on_hold',
  'no_potential_leads',
  'follow_up_scheduled',
  'lead_quality_issue',
  'insufficient_leads',
  'client_rejected_proposal',
  'on_leave',
  'other',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];
export const REASON_LABELS: Record<ReasonCode, string> = {
  client_approval_pending: 'Client approval pending',
  payment_pending: 'Payment pending',
  client_on_hold: 'Client on hold',
  no_potential_leads: 'No potential leads',
  follow_up_scheduled: 'Follow-up scheduled',
  lead_quality_issue: 'Lead quality issue',
  insufficient_leads: 'Insufficient leads',
  client_rejected_proposal: 'Client rejected proposal',
  on_leave: 'On leave',
  other: 'Other',
};
export const REASON_NOT_SUBMITTED = 'Reason Not Submitted';

export interface ReportViewer {
  /** A BDM sees only themselves */
  ownUserId?: string;
}

export interface PerformanceRow {
  user_id: string;
  name: string;
  role: string;
  department: string | null;
  active: boolean;
  closing: number;
  /** The target the period is measured against (₹0 on approved full-day leave) */
  target: number;
  /** The target as assigned, before any leave adjustment; null when none was assigned */
  assigned_target: number | null;
  target_ids: string[];
  achievement_pct: number | null;
  remaining: number;
  clients: number;
  deals: number;
  quotation_deals: number;
  crm_deals: number;
  avg_deal_value: number | null;
  received: number;
  status: TargetStatus;
  status_label: string;
  /** What the Reason column shows */
  reason: string;
  reason_id: string | null;
  reason_code: ReasonCode | null;
  reason_details: string | null;
  reason_submitted_at: string | null;
  reason_reviewed: boolean;
  /** Approved leave in the period: full day on the reported day, or days of leave in a week / month */
  leave: { full_day: boolean; half_day: boolean; days: number };
  /** Whether a reason can / should be submitted for this row */
  reason_due: boolean;
}

export interface PerformanceReport {
  period: ReportPeriod;
  basis_label: string;
  rows: PerformanceRow[];
  totals: { closing: number; target: number; assigned_target: number };
  summary: {
    business: number;
    target: number;
    achievement_pct: number | null;
    remaining: number;
    clients: number;
    deals: number;
    achieved: number;
    below: number;
    on_leave: number;
    no_target: number;
    payment_received: number;
    outstanding_quotations: number;
    crm_unconfirmed: number;
    unattributed: number;
  };
  services: { service: string; amount: number; deals: number }[];
  generated_at: string;
}

const num = (v: unknown) => Number(v ?? 0) || 0;
const round2 = (v: number) => Math.round(v * 100) / 100;

export const BASIS_LABELS: Record<TargetPeriod, string> = { daily: 'Daily targets', weekly: 'Weekly targets', monthly: 'Monthly targets' };

/** Status of a row from its figures */
export function targetStatus(closing: number, target: number, onLeave: boolean, ended: boolean): TargetStatus {
  if (onLeave) return 'leave';
  if (target <= 0) return 'no_target';
  if (closing > target) return 'exceeded';
  if (closing >= target) return 'achieved';
  return ended ? 'not_achieved' : 'in_progress';
}

/** The people the report lists (see the file comment) */
async function people(period: ReportPeriod, f: PerformanceFilters, viewer: ReportViewer, ownerIds: string[]) {
  const ownerId = viewer.ownUserId ?? f.ownerId;
  const { rows } = await db.execute<{ id: string; name: string; role: string; active: boolean; department: string | null }>(sql`
    SELECT u.id, u.name, u.role, u.is_active AS active, dep.name AS department
    FROM users u
    LEFT JOIN employees e ON e.user_id = u.id
    LEFT JOIN departments dep ON dep.id = e.department_id
    WHERE u.role <> 'CLIENT'
      AND (
        (u.role = 'SALES' AND u.is_active)
        OR u.id = ANY(${`{${ownerIds.join(',')}}`}::uuid[])
        OR EXISTS (SELECT 1 FROM sales_targets t WHERE t.user_id = u.id AND t.period_type = ${period.basis}
             AND t.period_start <= ${period.to}::date AND t.period_end >= ${period.from}::date)
      )
      ${ownerId ? sql`AND u.id = ${ownerId}::uuid` : sql``}
      ${f.departmentId ? sql`AND e.department_id = ${f.departmentId}::uuid` : sql``}
    ORDER BY u.name`);
  return rows;
}

/** Targets per user: the period's own, or the sum of one basis over the Overall range */
async function targetsFor(period: ReportPeriod, userIds: string[]) {
  if (!userIds.length) return new Map<string, { amount: number; ids: string[] }>();
  const { rows } = await db.execute<{ user_id: string; amount: string; ids: string[] }>(sql`
    SELECT user_id, sum(amount) AS amount, array_agg(id) AS ids FROM sales_targets
    WHERE period_type = ${period.basis} AND user_id = ANY(${`{${userIds.join(',')}}`}::uuid[])
      AND ${period.periodStart ? sql`period_start = ${period.periodStart}::date` : sql`period_start <= ${period.to}::date AND period_end >= ${period.from}::date`}
    GROUP BY user_id`);
  return new Map(rows.map((r) => [r.user_id, { amount: num(r.amount), ids: r.ids }]));
}

/**
 * Approved leave per user in the period. For a single day: whether it is a full or half day of leave (the
 * application's counted days, which leave out weekly offs and holidays). For longer periods: the days of leave.
 */
export async function approvedLeave(from: string, to: string, userIds: string[]) {
  const out = new Map<string, { full_day: boolean; half_day: boolean; days: number }>();
  if (!userIds.length) return out;
  const { rows } = await db.execute<{ user_id: string; days: string; full_days: string; half_days: string }>(sql`
    SELECT la.user_id,
      coalesce(sum((d->>'weight')::numeric), 0) AS days,
      count(*) FILTER (WHERE (d->>'weight')::numeric >= 1) AS full_days,
      count(*) FILTER (WHERE (d->>'weight')::numeric < 1) AS half_days
    FROM leave_applications la
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_array_length(la.leave_days) > 0 THEN la.leave_days
        ELSE (SELECT jsonb_agg(jsonb_build_object('date', g::date::text, 'weight', CASE WHEN la.duration_type = 'HALF_DAY' THEN 0.5 ELSE 1 END))
              FROM generate_series(la.from_date, la.to_date, interval '1 day') g) END) AS d
    WHERE la.status = 'APPROVED' AND la.user_id = ANY(${`{${userIds.join(',')}}`}::uuid[])
      AND la.from_date <= ${to}::date AND la.to_date >= ${from}::date
      AND (d->>'date')::date BETWEEN ${from}::date AND ${to}::date
    GROUP BY la.user_id`);
  for (const r of rows) {
    const single = from === to;
    out.set(r.user_id, { full_day: single && num(r.full_days) > 0, half_day: single && num(r.full_days) === 0 && num(r.half_days) > 0, days: num(r.days) });
  }
  return out;
}

async function reasonsFor(period: ReportPeriod, userIds: string[]) {
  if (!period.periodStart || !userIds.length) return new Map<string, { id: string; code: ReasonCode; details: string | null; at: string; reviewed: boolean }>();
  const { rows } = await db.execute<{ id: string; user_id: string; reason_code: ReasonCode; details: string | null; updated_at: string; reviewed_at: string | null }>(sql`
    SELECT id, user_id, reason_code, details, updated_at, reviewed_at FROM sales_target_reasons
    WHERE period_type = ${period.basis} AND period_start = ${period.periodStart}::date AND user_id = ANY(${`{${userIds.join(',')}}`}::uuid[])`);
  return new Map(rows.map((r) => [r.user_id, { id: r.id, code: r.reason_code, details: r.details, at: new Date(r.updated_at).toISOString(), reviewed: !!r.reviewed_at }]));
}

export function reasonText(code: ReasonCode | null, details: string | null): string {
  if (!code) return '';
  const label = REASON_LABELS[code] ?? code;
  if (code === 'other') return details?.trim() || label;
  return details?.trim() ? `${label} — ${details.trim()}` : label;
}

export async function buildReport(period: ReportPeriod, f: PerformanceFilters, viewer: ReportViewer, statusFilter?: TargetStatus): Promise<PerformanceReport> {
  const filters: PerformanceFilters = { ...f, ownerId: viewer.ownUserId ?? f.ownerId };
  const [byOwner, company, services] = await Promise.all([
    totalsByOwner(period.from, period.to, filters),
    companyTotals(period.from, period.to, filters),
    serviceBreakdown(period.from, period.to, filters),
  ]);
  const list = await people(period, filters, viewer, [...byOwner.keys()]);
  const ids = list.map((p) => p.id);
  const [targets, leave, reasons] = await Promise.all([targetsFor(period, ids), approvedLeave(period.from, period.to, ids), reasonsFor(period, ids)]);

  let rows: PerformanceRow[] = list.map((p) => {
    const t = byOwner.get(p.id);
    const closing = round2(t?.closing ?? 0);
    const assigned = targets.get(p.id);
    const lv = leave.get(p.id) ?? { full_day: false, half_day: false, days: 0 };
    // Only a daily report zeroes the target for leave; weekly / monthly targets stay as assigned
    const onLeave = period.tab === 'daily' && lv.full_day;
    const target = onLeave ? 0 : round2(assigned?.amount ?? 0);
    const status = targetStatus(closing, target, onLeave, period.ended);
    const reason = reasons.get(p.id) ?? null;
    let shown: string;
    if (reason) shown = reasonText(reason.code, reason.details);
    else if (status === 'leave') shown = 'Leave';
    else if (status === 'achieved' || status === 'exceeded') shown = status === 'exceeded' ? 'Target exceeded' : 'Target achieved';
    else if (status === 'not_achieved' && period.tab !== 'overall') shown = REASON_NOT_SUBMITTED;
    else if (status === 'no_target') shown = closing > 0 ? 'No target assigned' : '';
    else shown = '';
    const deals = t?.deals ?? 0;
    return {
      user_id: p.id,
      name: p.name,
      role: p.role,
      department: p.department,
      active: p.active,
      closing,
      target,
      assigned_target: assigned ? round2(assigned.amount) : null,
      target_ids: assigned?.ids ?? [],
      achievement_pct: target > 0 ? round2((closing / target) * 100) : null,
      remaining: round2(Math.max(0, target - closing)),
      clients: t?.clients ?? 0,
      deals,
      quotation_deals: t?.quotation_deals ?? 0,
      crm_deals: t?.crm_deals ?? 0,
      avg_deal_value: deals > 0 ? round2(closing / deals) : null,
      received: round2(t?.received ?? 0),
      status,
      status_label: TARGET_STATUS_LABELS[status],
      reason: shown,
      reason_id: reason?.id ?? null,
      reason_code: reason?.code ?? null,
      reason_details: reason?.details ?? null,
      reason_submitted_at: reason?.at ?? null,
      reason_reviewed: reason?.reviewed ?? false,
      leave: lv,
      // A reason belongs to a daily / weekly / monthly period whose target was not (yet) met
      reason_due: period.tab !== 'overall' && (status === 'not_achieved' || status === 'in_progress'),
    };
  });
  if (statusFilter) rows = rows.filter((r) => r.status === statusFilter);

  const sum = (pick: (r: PerformanceRow) => number) => round2(rows.reduce((n, r) => n + pick(r), 0));
  const target = sum((r) => r.target);
  // The grand total is the rows shown. The business card is every deal of the period matching the filters, which also
  // counts a deal whose BDM account was since removed (shown as "unattributed")
  const listed = sum((r) => r.closing);
  const business = statusFilter ? listed : round2(company.closing);
  return {
    period,
    basis_label: BASIS_LABELS[period.basis],
    rows,
    totals: { closing: listed, target, assigned_target: sum((r) => r.assigned_target ?? 0) },
    summary: {
      business,
      target,
      achievement_pct: target > 0 ? round2((business / target) * 100) : null,
      remaining: round2(Math.max(0, target - business)),
      clients: statusFilter ? rows.reduce((n, r) => n + r.clients, 0) : company.clients,
      deals: statusFilter ? rows.reduce((n, r) => n + r.deals, 0) : company.deals,
      achieved: rows.filter((r) => r.status === 'achieved' || r.status === 'exceeded').length,
      below: rows.filter((r) => r.status === 'not_achieved' || r.status === 'in_progress').length,
      on_leave: period.tab === 'daily' ? rows.filter((r) => r.status === 'leave').length : rows.filter((r) => r.leave.days > 0).length,
      no_target: rows.filter((r) => r.status === 'no_target').length,
      payment_received: round2(company.received),
      outstanding_quotations: round2(company.outstanding_quotations),
      crm_unconfirmed: round2(company.crm_unconfirmed),
      unattributed: round2(Math.max(0, business - listed)),
    },
    services,
    generated_at: new Date().toISOString(),
  };
}
