/** Daily Business Report: response types and display helpers shared by the report page and lead screens */

export type LeadQuality = "hot" | "medium" | "cold";

export const QUALITY_META: Record<LeadQuality | "unclassified", { label: string; dot: string; text: string; chip: string; crmBadge: string }> = {
  hot: { label: "Hot", dot: "bg-red-500", text: "text-red-600", chip: "bg-red-50 text-red-700 ring-red-200", crmBadge: "badge-red" },
  medium: { label: "Medium", dot: "bg-amber-500", text: "text-amber-600", chip: "bg-amber-50 text-amber-700 ring-amber-200", crmBadge: "badge-amber" },
  cold: { label: "Cold", dot: "bg-sky-500", text: "text-sky-600", chip: "bg-sky-50 text-sky-700 ring-sky-200", crmBadge: "badge-blue" },
  unclassified: { label: "Unclassified", dot: "bg-neutral-300", text: "text-neutral-500", chip: "bg-neutral-100 text-neutral-600 ring-neutral-200", crmBadge: "badge-gray" },
};

export const qualityMeta = (q: string | null | undefined) => QUALITY_META[(q as LeadQuality) ?? "unclassified"] ?? QUALITY_META.unclassified;

export type Preset = "today" | "yesterday" | "this_week" | "last_week" | "this_month" | "last_month" | "custom";

export const PRESET_LABELS: Record<Preset, string> = {
  today: "Today",
  yesterday: "Yesterday",
  this_week: "This week",
  last_week: "Last week",
  this_month: "This month",
  last_month: "Last month",
  custom: "Custom range",
};

export interface ReportFilters {
  preset: Preset;
  from?: string;
  to?: string;
  employee?: string;
  bdm?: string;
  source?: string;
  quality?: string;
  stage?: string;
  quotation_status?: string;
  service?: string;
  client?: string;
  payment_status?: string;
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
  cohort_won: number;
  conversion_rate_cohort: number | null;
  conversion_rate_activity: number | null;
}

export interface Summary {
  generated_at: string;
  timezone: string;
  today: string;
  filters: { preset: Preset; from: string; to: string } & Record<string, string | undefined>;
  scope: "company" | "own";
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
    paid_not_accepted: number;
  };
  quotations: {
    created: { count: number; value: number };
    sent: { count: number; value: number };
    accepted: { count: number; value: number };
    rejected: { count: number; value: number };
    accepted_then_cancelled: number;
    created_by_status: { status: string; count: number; value: number }[];
    awaiting: { count: number; value: number };
  };
  leads: { new: number; contacted: number; converted: number; lost: number; cohort_won: number; conversion_rate_cohort: number | null };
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

export interface ReportOptions {
  scope: "company" | "own";
  today: string;
  employees: { id: string; name: string; role: string; active: boolean }[];
  services: { id: string; name: string }[];
  sources: string[];
  can_schedule: boolean;
  can_regenerate: boolean;
}

export interface SnapshotMeta {
  id: string;
  report_date: string;
  version: number;
  trigger: "scheduled" | "manual";
  generated_at: string;
}

export type ListKind = "deals" | "quotations" | "leads" | "followups" | "lost" | "hot_overdue" | "quality_changes" | "payments";

/** Whole rupees in the Indian grouping, e.g. ₹1,45,000 */
export function inr(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  return `₹${Math.round(Number.isFinite(n) ? n : 0).toLocaleString("en-IN")}`;
}

export function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : `${value}%`;
}

/** The query string of a filter set, without blanks */
export function filterQuery(f: ReportFilters): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(f)) if (value) out[key] = String(value);
  if (f.preset !== "custom") {
    delete out.from;
    delete out.to;
  }
  return out;
}
