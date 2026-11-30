/**
 * Daily Business Report: the period, the filters and the SQL fragments every section shares, so each
 * section narrows its rows in exactly the same way.
 *
 * Days are business-timezone calendar days (APP_TIMEZONE, Asia/Kolkata). A period [from, to] covers
 * startOfDay(from) up to (not including) startOfDay(to + 1).
 */
import { and, sql, type SQL } from 'drizzle-orm';
import { LEAD_QUALITIES, QUOTATION_STATUSES, type LeadQuality, type QuotationStatus } from '../../db/schema';
import { isUuid } from '../../lib/http';
import { ValidationError } from '../../erp/errors';
import { APP_TIMEZONE, addDays, dayIn, startOfDay } from '../../erp/time';
import type { ErpUser } from '../../erp/context';

export const PRESETS = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'custom'] as const;
export type Preset = (typeof PRESETS)[number];
export const PAYMENT_STATUSES = ['paid', 'partial', 'unpaid'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const LEAD_STAGES = ['AWARENESS', 'CONTACTED', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST'] as const;
/** The longest period one report may cover */
export const MAX_DAYS = 366;

export interface ReportFilters {
  preset: Preset;
  from: string;
  to: string;
  /** Who did the work: the deal's owner, the quotation's creator, the lead's BDM, the follow-up's author */
  employeeId?: string;
  /** Whose account it is: the deal's owner, the lead's BDM (the quotation's creator when it has no lead) */
  bdmId?: string;
  /** Lead source label, compared case-insensitively ("Unknown" = blank, "Direct quotation" = no lead) */
  source?: string;
  quality?: LeadQuality | 'unclassified';
  stage?: string;
  quotationStatus?: QuotationStatus;
  serviceId?: string;
  client?: string;
  paymentStatus?: PaymentStatus;
}

/** Who may see what: company-wide, or only the signed-in user's own work */
export interface ReportScope {
  ownUserId?: string;
}

export const UNKNOWN_SOURCE = 'Unknown';
export const DIRECT_SOURCE = 'Direct quotation (no lead)';

/** The viewer's scope, or null when they may not see the report at all */
export function reportScope(user: ErpUser): ReportScope | null {
  if (user.can('business_report.view_all')) return {};
  if (user.can('business_report.view_own')) return { ownUserId: user.id };
  return null;
}

/** Monday of the week containing `day` */
function monday(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

/** [from, to] of a preset, relative to `today` (a business-timezone YYYY-MM-DD) */
export function presetRange(preset: Exclude<Preset, 'custom'>, today: string): { from: string; to: string } {
  switch (preset) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const day = addDays(today, -1);
      return { from: day, to: day };
    }
    case 'this_week':
      return { from: monday(today), to: today };
    case 'last_week': {
      const start = addDays(monday(today), -7);
      return { from: start, to: addDays(start, 6) };
    }
    case 'this_month':
      return { from: `${today.slice(0, 7)}-01`, to: today };
    case 'last_month': {
      const firstOfThis = `${today.slice(0, 7)}-01`;
      const lastOfPrev = addDays(firstOfThis, -1);
      return { from: `${lastOfPrev.slice(0, 7)}-01`, to: lastOfPrev };
    }
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (value: string) => DATE_RE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** Filters from a query string; defaults to today in the business timezone */
export function parseFilters(query: Record<string, unknown>, today = dayIn(new Date())): ReportFilters {
  const errors: Record<string, string> = {};
  const presetValue = str(query.preset) ?? (str(query.from) || str(query.to) ? 'custom' : 'today');
  const preset = (PRESETS as readonly string[]).includes(presetValue) ? (presetValue as Preset) : undefined;
  if (!preset) errors.preset = 'Choose a valid period.';

  let from = today;
  let to = today;
  if (preset === 'custom') {
    const f = str(query.from);
    const t = str(query.to);
    if (!f || !validDate(f)) errors.from = 'Enter a valid start date.';
    if (!t || !validDate(t)) errors.to = 'Enter a valid end date.';
    if (f && t && validDate(f) && validDate(t)) {
      from = f;
      to = t;
      if (from > to) errors.to = 'The end date must be on or after the start date.';
      else if (Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1 > MAX_DAYS) errors.to = `A report may cover at most ${MAX_DAYS} days.`;
    }
  } else if (preset) {
    ({ from, to } = presetRange(preset, today));
  }

  const id = (field: string, label: string) => {
    const value = str(query[field]);
    if (value && !isUuid(value)) errors[field] = `Choose a valid ${label}.`;
    return value && isUuid(value) ? value : undefined;
  };
  const oneOf = <T extends string>(field: string, allowed: readonly T[], label: string): T | undefined => {
    const value = str(query[field]);
    if (value && !allowed.includes(value as T)) errors[field] = `Choose a valid ${label}.`;
    return value && allowed.includes(value as T) ? (value as T) : undefined;
  };

  const filters: ReportFilters = {
    preset: preset ?? 'today',
    from,
    to,
    employeeId: id('employee', 'employee'),
    bdmId: id('bdm', 'BDM'),
    source: str(query.source)?.slice(0, 100),
    quality: oneOf('quality', [...LEAD_QUALITIES, 'unclassified'] as const, 'lead quality'),
    stage: oneOf('stage', LEAD_STAGES, 'lead status'),
    quotationStatus: oneOf('quotation_status', QUOTATION_STATUSES, 'quotation status'),
    serviceId: id('service', 'service'),
    client: str(query.client)?.slice(0, 100),
    paymentStatus: oneOf('payment_status', PAYMENT_STATUSES, 'payment status'),
  };
  if (Object.keys(errors).length) throw ValidationError.of(errors);
  return filters;
}

/** The query-string form of the filters (exports and snapshot links reproduce the same view) */
export function filtersToQuery(f: ReportFilters): Record<string, string> {
  const out: Record<string, string> = { preset: f.preset };
  if (f.preset === 'custom') Object.assign(out, { from: f.from, to: f.to });
  const pairs: [string, string | undefined][] = [
    ['employee', f.employeeId], ['bdm', f.bdmId], ['source', f.source], ['quality', f.quality], ['stage', f.stage],
    ['quotation_status', f.quotationStatus], ['service', f.serviceId], ['client', f.client], ['payment_status', f.paymentStatus],
  ];
  for (const [key, value] of pairs) if (value) out[key] = value;
  return out;
}

export function hasNarrowingFilters(f: ReportFilters): boolean {
  return !!(f.employeeId || f.bdmId || f.source || f.quality || f.stage || f.quotationStatus || f.serviceId || f.client || f.paymentStatus);
}

// ─── SQL fragments ────────────────────────────────────────────────────────────

/** The period as two timestamptz bounds */
export function bounds(f: Pick<ReportFilters, 'from' | 'to'>): { start: Date; end: Date } {
  return { start: startOfDay(f.from), end: startOfDay(addDays(f.to, 1)) };
}

/** `column` falls inside the period: start <= column < end */
export function within(column: string, f: Pick<ReportFilters, 'from' | 'to'>): SQL {
  const { start, end } = bounds(f);
  return sql`(${sql.raw(column)} >= ${start.toISOString()}::timestamptz AND ${sql.raw(column)} < ${end.toISOString()}::timestamptz)`;
}

/** A lead's acquisition source label: what it arrived with, blank = Unknown */
export const leadSourceLabel = (l: string) => sql.raw(`coalesce(nullif(trim(${l}.source), ''), '${UNKNOWN_SOURCE}')`);
/** A quotation's source label: its lead's source, or "Direct quotation" when it has no lead */
export const quoteSourceLabel = (l: string) =>
  sql.raw(`(CASE WHEN ${l}.id IS NULL THEN '${DIRECT_SOURCE}' ELSE coalesce(nullif(trim(${l}.source), ''), '${UNKNOWN_SOURCE}') END)`);

/** When a lead was closed (won or lost); older rows that never recorded closed_at fall back to updated_at */
export const closedAt = (l: string) => `coalesce(${l}.closed_at, ${l}.updated_at)`;

/**
 * The customer a deal belongs to, so "unique clients" counts each once: the CRM client the lead was
 * converted to, else the last 10 digits of the phone, else the company / client name.
 */
export const clientKey = (q: string, l: string) =>
  sql.raw(`coalesce(
    'c:' || ${l}.client_id::text,
    'p:' || nullif(right(regexp_replace(coalesce(nullif(${q}.client_phone, ''), ${l}.phone, ''), '\\D', '', 'g'), 10), ''),
    'n:' || lower(trim(coalesce(nullif(${q}.client_company, ''), ${q}.client_name))))`);

/** paid / partial / unpaid of a quotation */
export const paymentStatusExpr = (q: string) =>
  sql.raw(`(CASE WHEN ${q}.amount_paid::numeric <= 0 THEN 'unpaid' WHEN ${q}.amount_paid::numeric >= ${q}.grand_total::numeric THEN 'paid' ELSE 'partial' END)`);

const like = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** The effective employee: a BDM always sees only themselves, whatever they ask for */
export function effectiveEmployee(f: ReportFilters, scope: ReportScope): string | undefined {
  return scope.ownUserId ?? f.employeeId;
}

/**
 * Conditions on a lead row `l` (source, quality, stage, service, client and the BDM). `owner` is the
 * column the employee filter applies to in this section.
 */
export function leadConditions(f: ReportFilters, scope: ReportScope, l: string, owner: string | null, opts: { sourceLabel?: SQL } = {}): SQL {
  const employee = effectiveEmployee(f, scope);
  const label = opts.sourceLabel ?? leadSourceLabel(l);
  const parts: (SQL | undefined)[] = [
    employee && owner ? sql`${sql.raw(owner)} = ${employee}::uuid` : undefined,
    f.bdmId ? sql`${sql.raw(`${l}.assigned_to`)} = ${f.bdmId}::uuid` : undefined,
    f.source ? sql`lower(${label}) = lower(${f.source})` : undefined,
    f.quality === 'unclassified'
      ? sql.raw(`${l}.lead_quality IS NULL`)
      : f.quality
        ? sql`${sql.raw(`${l}.lead_quality`)} = ${f.quality}`
        : undefined,
    f.stage ? sql`${sql.raw(`${l}.stage`)} = ${f.stage}` : undefined,
    f.serviceId ? sql`${sql.raw(`${l}.service_id`)} = ${f.serviceId}::uuid` : undefined,
    f.client
      ? sql`(${sql.raw(`${l}.company_name`)} ILIKE ${like(f.client)} OR ${sql.raw(`${l}.contact_name`)} ILIKE ${like(f.client)} OR ${sql.raw(`${l}.phone`)} ILIKE ${like(f.client)} OR ${sql.raw(`${l}.email`)} ILIKE ${like(f.client)})`
      : undefined,
  ];
  // A lead-level filter never matches a section that has no lead-level meaning for quotation status / payment
  return and(...parts) ?? sql`TRUE`;
}

/**
 * Conditions on a quotation `q` left-joined to its lead `l`. Lead filters (source, quality, stage, BDM)
 * match through the lead; a quotation without a lead has source "Direct quotation" and no quality or
 * stage, so those filters exclude it. `owner` is the column the employee filter applies to;
 * `bdmColumn` the column the BDM filter applies to; `qualityColumn` overrides the quality compared.
 */
export function quoteConditions(
  f: ReportFilters,
  scope: ReportScope,
  q: string,
  l: string,
  owner: string,
  opts: { bdmColumn?: string; qualityColumn?: string; ignoreStatus?: boolean } = {}
): SQL {
  const employee = effectiveEmployee(f, scope);
  const bdmColumn = opts.bdmColumn ?? `coalesce(${l}.assigned_to, ${q}.created_by)`;
  const qualityColumn = opts.qualityColumn ?? `${l}.lead_quality`;
  const parts: (SQL | undefined)[] = [
    sql.raw(`${q}.deleted_at IS NULL`),
    employee ? sql`${sql.raw(owner)} = ${employee}::uuid` : undefined,
    f.bdmId ? sql`${sql.raw(bdmColumn)} = ${f.bdmId}::uuid` : undefined,
    f.source ? sql`lower(${quoteSourceLabel(l)}) = lower(${f.source})` : undefined,
    f.quality === 'unclassified'
      ? sql.raw(`(${l}.id IS NOT NULL AND ${qualityColumn} IS NULL)`)
      : f.quality
        ? sql`${sql.raw(qualityColumn)} = ${f.quality}`
        : undefined,
    f.stage ? sql`${sql.raw(`${l}.stage`)} = ${f.stage}` : undefined,
    f.quotationStatus && !opts.ignoreStatus ? sql`${sql.raw(`${q}.status`)} = ${f.quotationStatus}` : undefined,
    f.serviceId
      ? sql`EXISTS (SELECT 1 FROM quotation_items fqi WHERE fqi.quotation_id = ${sql.raw(`${q}.id`)} AND fqi.service_id = ${f.serviceId}::uuid)`
      : undefined,
    f.client
      ? sql`(${sql.raw(`${q}.client_name`)} ILIKE ${like(f.client)} OR ${sql.raw(`${q}.client_company`)} ILIKE ${like(f.client)} OR ${sql.raw(`${q}.client_phone`)} ILIKE ${like(f.client)} OR ${sql.raw(`${q}.client_email`)} ILIKE ${like(f.client)})`
      : undefined,
    f.paymentStatus ? sql`${paymentStatusExpr(q)} = ${f.paymentStatus}` : undefined,
  ];
  return and(...parts) ?? sql`TRUE`;
}

/**
 * Lead-only sections (leads, follow-ups, quality) have no quotation status or payment: when one of those
 * filters is set, they are narrowed to leads that have a matching quotation.
 */
export function leadQuoteFilter(f: ReportFilters, l: string): SQL {
  if (!f.quotationStatus && !f.paymentStatus) return sql`TRUE`;
  const parts = [
    f.quotationStatus ? sql`lq.status = ${f.quotationStatus}` : undefined,
    f.paymentStatus ? sql`${paymentStatusExpr('lq')} = ${f.paymentStatus}` : undefined,
  ];
  return sql`EXISTS (SELECT 1 FROM quotations lq WHERE lq.lead_id = ${sql.raw(`${l}.id`)} AND lq.deleted_at IS NULL AND ${and(...parts)})`;
}

export { APP_TIMEZONE };
