/** Business Reports (Today / This Week / Monthly / Overall): types shared by the screens, from /v1/sales-performance */

export type ReportTab = "daily" | "weekly" | "monthly" | "overall";
export type TargetPeriod = "daily" | "weekly" | "monthly";
export type TargetStatus = "achieved" | "exceeded" | "not_achieved" | "in_progress" | "no_target" | "leave";

export interface ReportPeriod {
  tab: ReportTab;
  from: string;
  to: string;
  basis: TargetPeriod;
  periodStart: string | null;
  ended: boolean;
  fileKey: string;
  label: string;
  today: string;
}

export interface PerformanceRow {
  user_id: string;
  name: string;
  role: string;
  department: string | null;
  active: boolean;
  closing: number;
  target: number;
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
  reason: string;
  reason_id: string | null;
  reason_code: string | null;
  reason_details: string | null;
  reason_submitted_at: string | null;
  reason_reviewed: boolean;
  leave: { full_day: boolean; half_day: boolean; days: number };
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

export interface ClosingRow {
  source: "quotation" | "crm" | "manual";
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
  total_incl_gst: number | null;
  received: number | null;
  payment_status: string;
  closed_at: string;
  remarks: string | null;
  /** Manual closings: where the deal was won */
  channel: ManualChannel | null;
  service_id: string | null;
}

export type ManualChannel = "whatsapp" | "meeting" | "other";
export const CHANNEL_LABELS: Record<ManualChannel, string> = { whatsapp: "WhatsApp", meeting: "Offline meeting", other: "Other" };

export interface PerformanceOptions {
  scope: "own" | "company";
  user_id: string;
  today: string;
  can_manage: boolean;
  employees: { id: string; name: string; role: string; active: boolean }[];
  assignable: { id: string; name: string; role: string }[];
  departments: { id: string; name: string }[];
  services: { id: string; name: string; category_id: string | null }[];
  categories: { id: string; name: string }[];
  sources: { value: string; label: string }[];
  statuses: { value: TargetStatus; label: string }[];
  reasons: { value: string; label: string }[];
}

export const TAB_LABELS: Record<ReportTab, string> = { daily: "Today", weekly: "This Week", monthly: "Monthly", overall: "Overall" };

/** Green achieved / exceeded, red not achieved, amber in progress, grey no target or leave */
export const STATUS_TONE: Record<TargetStatus, { text: string; bar: string; badge: string }> = {
  achieved: { text: "text-emerald-600 dark:text-emerald-400", bar: "bg-emerald-500", badge: "badge-green" },
  exceeded: { text: "text-emerald-600 dark:text-emerald-400", bar: "bg-emerald-500", badge: "badge-green" },
  not_achieved: { text: "text-red-600 dark:text-red-400", bar: "bg-red-500", badge: "badge-red" },
  in_progress: { text: "text-amber-600 dark:text-amber-400", bar: "bg-amber-500", badge: "badge-amber" },
  no_target: { text: "text-muted-foreground", bar: "bg-neutral-400", badge: "badge-gray" },
  leave: { text: "text-muted-foreground", bar: "bg-neutral-400", badge: "badge-gray" },
};

export function rupees(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
}

export const percent = (value: number | null | undefined) => (value === null || value === undefined ? "—" : `${value.toFixed(2)}%`);

/** Monday of the week containing `day` (YYYY-MM-DD) */
export function mondayOf(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export function shiftDay(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}
