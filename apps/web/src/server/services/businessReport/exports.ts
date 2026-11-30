/**
 * Daily Business Report exports: the same filtered, permission-scoped data as the page, as an XLSX
 * workbook (ten sheets) or one section as CSV.
 */
import { dealsList, followupsList, leadsList, lostList, paymentsList, quotationsList, qualityChangesList } from './lists';
import { computeSummary, type Summary } from './summary';
import type { ReportFilters, ReportScope } from './filters';
import type { Cell, Sheet } from './xlsx';

/** Rows per sheet; the Summary sheet says when a list was cut short */
const EXPORT_LIMIT = 5000;
const all = { page: 1, perPage: EXPORT_LIMIT };

export const CSV_SECTIONS = ['summary', 'employees', 'deals', 'quotations', 'sources', 'quality', 'followups', 'converted', 'lost', 'payments'] as const;
export type CsvSection = (typeof CSV_SECTIONS)[number];

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : '');
const n = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
const pct = (v: number | null) => (v === null ? 'n/a' : `${v}%`);

function summarySheet(s: Summary, cut: string[]): Cell[][] {
  const b = s.business;
  const f = s.filters;
  const rows: Cell[][] = [
    ['Daily Business Report', ''],
    ['Period', f.from === f.to ? f.from : `${f.from} to ${f.to}`],
    ['Scope', s.scope === 'own' ? 'Own figures only' : 'Company-wide'],
    ['Generated at', s.generated_at],
    ['Timezone', s.timezone],
    ['Filters', Object.entries(f).filter(([k, v]) => v && !['preset', 'from', 'to'].includes(k)).map(([k, v]) => `${k}=${v}`).join('; ') || 'None'],
    [],
    ['Metric', 'Value'],
    ['Business generated (excl. GST)', b.value_excl_gst],
    ['GST on business', b.gst],
    ['Business generated (incl. GST)', b.value_incl_gst],
    ['Deals closed', b.deals],
    ['Unique clients converted', b.unique_clients],
    ['Average deal value (excl. GST)', b.avg_deal_value_excl_gst],
    ['Received against these deals', b.received_on_deals],
    ['Outstanding on these deals (incl. GST)', b.outstanding_on_deals],
    ['Payments received in period (all quotations)', b.payments_received_in_period],
    ['Quotations created (count / value)', `${s.quotations.created.count} / ${s.quotations.created.value}`],
    ['Quotations sent', s.quotations.sent.count],
    ['Quotations accepted', s.quotations.accepted.count],
    ['Quotations rejected', s.quotations.rejected.count],
    ['Created quotations awaiting decision', s.quotations.awaiting.count],
    ['New leads', s.leads.new],
    ['Leads converted', s.leads.converted],
    ['Leads lost', s.leads.lost],
    ['Conversion rate (cohort: leads created in period now won)', pct(s.leads.conversion_rate_cohort)],
    ['Follow-ups completed', s.followups.completed],
    ['Follow-ups pending', s.followups.pending],
    ['Follow-ups overdue', s.followups.overdue],
    ['Hot / Medium / Cold open leads', s.quality.distribution.slice(0, 3).map((q) => q.open_leads).join(' / ')],
    ['Potential value lost (not deducted)', s.lost.potential_value_lost],
    [],
    ['Executive summary', s.executive_summary],
    [],
    ['Notes', 'Business = quotations accepted in the period and still accepted, credited to the deal owner fixed at acceptance. Money values are ₹; "excl. GST" is the quotation subtotal, "incl. GST" the grand total.'],
  ];
  if (b.paid_not_accepted) rows.push(['Data note', `${b.paid_not_accepted} quotation(s) have payments but are not marked accepted; they are not counted as business.`]);
  for (const sheet of cut) rows.push(['Truncated', `${sheet}: only the first ${EXPORT_LIMIT} rows are included.`]);
  return rows;
}

const employeeRows = (s: Summary): Cell[][] => [
  ['Employee', 'Role', 'Deals', 'Unique clients', 'Business excl. GST', 'GST', 'Business incl. GST', 'Received', 'Quotations created', 'Sent', 'Accepted', 'Rejected', 'Leads assigned', 'Follow-ups', 'Leads converted', 'Leads lost', 'Calls', 'Calls connected', 'Talk minutes', 'Discount', 'Meetings'],
  ...s.employees.map((e) => [e.name, e.role, e.deals, e.unique_clients, e.value_excl_gst, e.gst, e.value_incl_gst, e.received, e.quotations_created, e.quotations_sent, e.quotations_accepted, e.quotations_rejected, e.leads_assigned, e.followups, e.converted, e.lost, e.calls, e.calls_connected, e.talk_minutes, 'Not recorded', 'Not recorded']),
];

const sourceRows = (s: Summary): Cell[][] => [
  ['Source (acquisition)', 'New leads', 'Contacted', 'Follow-ups', 'Quotations', 'Converted', 'Lost', 'Pending', 'Deals', 'Business excl. GST', 'Avg deal value', 'Conversion % (cohort)', 'Conversion % (activity)'],
  ...s.sources.map((r) => [r.source, r.new_leads, r.contacted, r.followups, r.quotations, r.converted, r.lost, r.pending, r.deals, r.business_excl_gst, r.avg_deal_value, pct(r.conversion_rate_cohort), pct(r.conversion_rate_activity)]),
];

const qualityRows = (s: Summary, changes: Record<string, unknown>[]): Cell[][] => [
  ['Quality', 'Open leads', 'Follow-ups due', 'Overdue', 'Estimated pipeline value (not business)'],
  ...s.quality.distribution.map((q) => [q.quality, q.open_leads, q.followups_due, q.overdue, q.pipeline_value]),
  [],
  ['Changes in period', `Upgrades ${s.quality.upgrades} · Downgrades ${s.quality.downgrades} · Newly classified ${s.quality.newly_classified}`],
  ['Lead', 'From', 'To', 'Direction', 'Changed by', 'When', 'Remarks'],
  ...changes.map((c) => [c.company_name as string, (c.old_quality as string) ?? 'unclassified', (c.new_quality as string) ?? 'unclassified', c.direction as string, c.changed_by_name as string, iso(c.created_at), c.remarks as string]),
];

const dealRows = (deals: Record<string, unknown>[]): Cell[][] => [
  ['Quotation', 'Closed at', 'Owner', 'Company', 'Contact', 'Phone', 'Email', 'Services', 'Value excl. GST', 'Discount', 'GST', 'Total incl. GST', 'Received', 'Outstanding', 'Payment status', 'Lead source', 'Quality at close', 'Remarks'],
  ...deals.map((d) => [d.quotation_number as string, iso(d.closed_at), d.owner_name as string, d.company as string, d.contact_name as string, d.phone as string, d.email as string, d.services as string, n(d.value_excl_gst), 'Not recorded', n(d.gst), n(d.total), n(d.received), n(d.outstanding), d.payment_status as string, d.lead_source as string, (d.lead_quality_at_close as string) ?? 'unclassified', d.remarks as string]),
];

const quotationRows = (rows: Record<string, unknown>[]): Cell[][] => [
  ['Quotation', 'Status now', 'Created', 'Sent', 'Accepted', 'Rejected', 'Created by', 'Company', 'Contact', 'Services', 'Value excl. GST', 'GST', 'Total', 'Received', 'Lead source', 'Lead quality'],
  ...rows.map((q) => [q.quotation_number as string, q.status as string, iso(q.created_at), iso(q.sent_at), iso(q.accepted_at), iso(q.rejected_at), q.created_by_name as string, q.company as string, q.contact_name as string, q.services as string, n(q.value_excl_gst), n(q.gst), n(q.total), n(q.received), q.lead_source as string, (q.lead_quality as string) ?? 'unclassified']),
];

const followupRows = (rows: Record<string, unknown>[]): Cell[][] => [
  ['Lead', 'Contact', 'Phone', 'Source', 'Quality', 'Done at', 'Outcome', 'Next follow-up', 'By', 'Note'],
  ...rows.map((r) => [r.company_name as string, r.contact_name as string, r.phone as string, r.source as string, (r.lead_quality as string) ?? 'unclassified', iso(r.done_at), r.outcome as string, iso(r.due_at), r.user_name as string, r.note as string]),
];

const leadRows = (rows: Record<string, unknown>[]): Cell[][] => [
  ['Lead', 'Contact', 'Phone', 'Email', 'Source', 'Service', 'BDM', 'Created', 'Converted', 'Quality at conversion', 'Follow-ups', 'Quotations'],
  ...rows.map((r) => [r.company_name as string, r.contact_name as string, r.phone as string, r.email as string, r.source as string, r.service as string, r.bdm_name as string, iso(r.created_at), iso(r.closed_at), (r.lead_quality_at_conversion as string) ?? 'unclassified', n(r.followups), n(r.quotations)]),
];

const lostRows = (rows: Record<string, unknown>[]): Cell[][] => [
  ['Opportunity', 'Kind', 'Company', 'Contact', 'Phone', 'Source', 'Quality', 'Reason', 'Potential value (not deducted)', 'Rejected quotations', 'Owner', 'When'],
  ...rows.map((r) => [r.opportunity as string, r.kind as string, r.company_name as string, r.contact_name as string, r.phone as string, r.source as string, (r.lead_quality as string) ?? 'unclassified', r.reason as string, n(r.potential_value), r.quotation_numbers as string, r.owner_name as string, iso(r.at)]),
];

const paymentRows = (rows: Record<string, unknown>[]): Cell[][] => [
  ['Paid on', 'Quotation', 'Client', 'Amount', 'Method', 'Received by', 'Reference', 'Deal owner'],
  ...rows.map((r) => [r.paid_on as string, r.quotation_number as string, r.client as string, n(r.amount), r.method as string, r.received_by as string, r.reference as string, r.owner_name as string]),
];

/** Every sheet of the workbook, in order */
export async function exportSheets(f: ReportFilters, scope: ReportScope): Promise<Sheet[]> {
  const [summary, deals, quotations, followups, converted, lost, payments, changes] = await Promise.all([
    computeSummary(f, scope),
    dealsList(f, scope, all),
    quotationsList(f, scope, { ...all, view: 'created' }),
    followupsList(f, scope, { ...all, view: 'completed' }),
    leadsList(f, scope, { ...all, view: 'converted' }),
    lostList(f, scope, all),
    paymentsList(f, scope, all),
    qualityChangesList(f, scope, all),
  ]);
  const lists = { Deals: deals, Quotations: quotations, 'Follow-ups': followups, 'Converted Leads': converted, 'Lost & Rejected': lost, Payments: payments };
  const cut = Object.entries(lists).filter(([, p]) => p.total > p.data.length).map(([name]) => name);
  return [
    { name: 'Summary', rows: summarySheet(summary, cut) },
    { name: 'Employee Performance', rows: employeeRows(summary) },
    { name: 'Business Generated', rows: dealRows(deals.data) },
    { name: 'Quotations', rows: quotationRows(quotations.data) },
    { name: 'Lead Sources', rows: sourceRows(summary) },
    { name: 'Lead Quality', rows: qualityRows(summary, changes.data) },
    { name: 'Follow-ups', rows: followupRows(followups.data) },
    { name: 'Converted Leads', rows: leadRows(converted.data) },
    { name: 'Lost & Rejected', rows: lostRows(lost.data) },
    { name: 'Payments Received', rows: paymentRows(payments.data) },
  ];
}

/** One section as rows, for CSV */
export async function exportSection(section: CsvSection, f: ReportFilters, scope: ReportScope): Promise<Cell[][]> {
  const sheets = await exportSheets(f, scope);
  const index = CSV_SECTIONS.indexOf(section);
  return sheets[index].rows;
}
