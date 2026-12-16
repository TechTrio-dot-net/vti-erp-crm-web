"use client";

import { useMemo, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { apiDownload } from "@/lib/api";
import { withQuery } from "@/lib/erp/api";
import { useApi } from "@/lib/erp/use-api";
import { formatDateTime, humanize } from "@/lib/erp/format";
import {
  PRESET_LABELS,
  QUALITY_META,
  filterQuery,
  inr,
  pct,
  qualityMeta,
  type Preset,
  type ReportFilters,
  type ReportOptions,
  type Summary,
} from "@/lib/erp/businessReport";
import { BrandLogo } from "@/components/BrandLogo";
import { Alert, Card, CardHeader } from "@/components/erp/ui/Card";
import { Button } from "@/components/erp/ui/Button";
import { Icon, type IconName } from "@/components/erp/ui/Icon";
import { useToast } from "@/components/erp/ui/Toast";
import { DetailList, DetailModal, LeadJourneyModal, RowsTable, type DetailRequest } from "./DetailModal";
import { ScheduleModal, SnapshotBar } from "./SnapshotControls";

const FILTER_KEYS = ["preset", "from", "to", "employee", "bdm", "source", "quality", "stage", "quotation_status", "service", "client", "payment_status"] as const;

function readFilters(params: URLSearchParams | null): ReportFilters {
  const f: ReportFilters = { preset: "today" };
  for (const key of FILTER_KEYS) {
    const value = params?.get(key);
    if (value) (f as unknown as Record<string, string>)[key] = value;
  }
  if (!(f.preset in PRESET_LABELS)) f.preset = "today";
  return f;
}

const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

interface SnapshotPayload {
  id: string;
  version: number;
  trigger: string;
  generated_at?: string;
  generatedAt?: string;
  data: { summary: Summary; deals: Record<string, unknown>[]; deals_total: number };
}

export function BusinessReport() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const [filters, setFiltersState] = useState<ReportFilters>(() => readFilters(params));
  const [draft, setDraft] = useState<ReportFilters>(filters);
  const [moreFilters, setMoreFilters] = useState(false);
  const [detail, setDetail] = useState<DetailRequest | null>(null);
  const [journeyLead, setJourneyLead] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [snapshotId, setSnapshotId] = useState<string | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);

  const setFilters = (next: ReportFilters) => {
    setFiltersState(next);
    setDraft(next);
    setSnapshotId(null);
    // Inside Business Reports this is the Analytics tab: keep it selected
    const tab = params?.get("tab");
    router.replace(withQuery(pathname ?? "/business-report", { ...(tab ? { tab } : {}), ...filterQuery(next) }), { scroll: false });
  };

  const options = useApi<{ data: ReportOptions }>("/business-report/options").data?.data;
  const query = filterQuery(filters);
  const live = useApi<{ data: Summary }>(withQuery("/business-report", query));
  const snapshot = useApi<{ data: SnapshotPayload }>(snapshotId ? `/business-report/snapshots/${snapshotId}` : null).data?.data;
  const viewingSnapshot = !!snapshotId && !!snapshot;
  const s = viewingSnapshot ? snapshot.data.summary : live.data?.data;
  const period = s?.filters;
  const singleDay = period && period.from === period.to;
  const company = options?.scope === "company";
  const narrowed = FILTER_KEYS.some((k) => !["preset", "from", "to"].includes(k) && (filters as unknown as Record<string, string | undefined>)[k]);

  const open = (req: DetailRequest) => setDetail(req);
  const salesCount = s ? s.employees.filter((e) => e.deals > 0).length : 0;

  async function download(format: "xlsx" | "csv", section?: string) {
    setExporting(section ?? format);
    try {
      await apiDownload(withQuery("/v1/business-report/export", { ...query, format, section }), `business-report.${format}`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setExporting(null);
    }
  }

  function printPdf() {
    const title = document.title;
    document.title = `Daily Business Report ${period ? (period.from === period.to ? period.from : `${period.from} to ${period.to}`) : ""}`;
    const restore = () => {
      document.title = title;
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    window.print();
  }

  return (
    <div className="business-report mx-auto max-w-7xl print:max-w-none print:px-[12mm] print:py-[10mm]">
      {/* Printed header with the company branding */}
      <div className="mb-4 hidden items-center justify-between border-b border-neutral-300 pb-3 print:flex">
        <BrandLogo width={150} />
        <div className="text-right text-xs text-neutral-600">
          <p className="text-base font-semibold text-ink">Daily Business Report</p>
          {period && <p>{singleDay ? dayLabel(period.from) : `${dayLabel(period.from)} – ${dayLabel(period.to)}`}</p>}
          <p>{viewingSnapshot ? `Finalized snapshot v${snapshot.version}` : `Live report · ${s ? formatDateTime(s.generated_at) : ""}`}</p>
        </div>
      </div>

      {/* Header */}
      <div className="no-print mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-ink">Daily Business Report</h1>
            {viewingSnapshot ? (
              <span className="rounded-md bg-ink px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-paper">Finalized v{snapshot.version}</span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-emerald-700 ring-1 ring-inset ring-emerald-200">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                Live
              </span>
            )}
            {options?.scope === "own" && <span className="rounded-md bg-brand/25 px-2 py-0.5 text-[11px] font-semibold text-ink">Your figures only</span>}
          </div>
          <p className="mt-1 text-sm text-neutral-500">
            {period ? (singleDay ? dayLabel(period.from) : `${dayLabel(period.from)} – ${dayLabel(period.to)}`) : "…"} · {s?.timezone ?? "Asia/Kolkata"}
            {viewingSnapshot && (snapshot.generated_at || snapshot.generatedAt) && <> · frozen {formatDateTime(String(snapshot.generated_at ?? snapshot.generatedAt))}</>}
            {!viewingSnapshot && s && <> · as of {formatDateTime(s.generated_at)}</>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ExportMenu busy={exporting} onXlsx={() => download("xlsx")} onCsv={(section) => download("csv", section)} onPdf={printPdf} disabled={viewingSnapshot} />
          {company && (
            <Button variant="secondary" size="sm" onClick={() => setScheduleOpen(true)}>
              <Icon name="clock" className="h-3.5 w-3.5" />
              Snapshot schedule
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => live.reload()} title="Refresh the live figures">
            Refresh
          </Button>
        </div>
      </div>

      {/* Filters */}
      <Card className="no-print mb-5 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap overflow-hidden rounded-md ring-1 ring-neutral-300">
            {(Object.keys(PRESET_LABELS) as Preset[]).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => (p === "custom" ? setDraft({ ...draft, preset: "custom", from: draft.from ?? s?.filters.from, to: draft.to ?? s?.filters.to }) : setFilters({ ...filters, preset: p }))}
                className={`border-r border-neutral-200 px-3 py-1.5 text-xs font-medium last:border-r-0 ${(draft.preset === p) ? "bg-ink text-paper" : "bg-paper text-neutral-700 hover:bg-neutral-50"}`}
              >
                {PRESET_LABELS[p]}
              </button>
            ))}
          </div>
          {draft.preset === "custom" && (
            <div className="flex items-center gap-2 text-xs">
              <input type="date" value={draft.from ?? ""} max={options?.today} onChange={(e) => setDraft({ ...draft, from: e.target.value })} className="rounded-md border border-neutral-300 px-2 py-1" aria-label="From" />
              <span>to</span>
              <input type="date" value={draft.to ?? ""} max={options?.today} onChange={(e) => setDraft({ ...draft, to: e.target.value })} className="rounded-md border border-neutral-300 px-2 py-1" aria-label="To" />
              <Button size="sm" onClick={() => setFilters(draft)} disabled={!draft.from || !draft.to}>
                Apply
              </Button>
            </div>
          )}
          <button type="button" className="ml-auto text-xs font-medium text-neutral-600 hover:text-ink" onClick={() => setMoreFilters((v) => !v)}>
            {moreFilters ? "Hide filters" : "More filters"}
            {narrowed && <span className="ml-1 rounded bg-brand px-1 text-[10px] text-ink">on</span>}
          </button>
        </div>
        {moreFilters && (
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {company && (
              <>
                <FilterSelect label="Employee" value={draft.employee} onChange={(v) => setDraft({ ...draft, employee: v })} options={(options?.employees ?? []).map((e) => [e.id, `${e.name}${e.active ? "" : " (inactive)"}`])} />
                <FilterSelect label="BDM (account)" value={draft.bdm} onChange={(v) => setDraft({ ...draft, bdm: v })} options={(options?.employees ?? []).filter((e) => e.role === "SALES").map((e) => [e.id, e.name])} />
              </>
            )}
            <FilterSelect label="Lead source" value={draft.source} onChange={(v) => setDraft({ ...draft, source: v })} options={(options?.sources ?? []).map((x) => [x, x])} />
            <FilterSelect label="Lead quality" value={draft.quality} onChange={(v) => setDraft({ ...draft, quality: v })} options={Object.entries(QUALITY_META).map(([k, m]) => [k, m.label])} />
            <FilterSelect label="Lead status" value={draft.stage} onChange={(v) => setDraft({ ...draft, stage: v })} options={["AWARENESS", "CONTACTED", "PROPOSAL", "NEGOTIATION", "WON", "LOST"].map((x) => [x, humanize(x.toLowerCase())])} />
            <FilterSelect label="Quotation status" value={draft.quotation_status} onChange={(v) => setDraft({ ...draft, quotation_status: v })} options={["draft", "sent", "accepted", "rejected", "cancelled"].map((x) => [x, humanize(x)])} />
            <FilterSelect label="Service" value={draft.service} onChange={(v) => setDraft({ ...draft, service: v })} options={(options?.services ?? []).map((x) => [x.id, x.name])} />
            <FilterSelect label="Payment status" value={draft.payment_status} onChange={(v) => setDraft({ ...draft, payment_status: v })} options={[["paid", "Paid"], ["partial", "Partly paid"], ["unpaid", "Unpaid"]]} />
            <label className="text-xs text-neutral-600">
              Client
              <input value={draft.client ?? ""} onChange={(e) => setDraft({ ...draft, client: e.target.value })} placeholder="Name, company or phone" className="mt-1 w-full rounded-md border border-neutral-300 px-2 py-1.5 text-sm" />
            </label>
            <div className="flex items-end gap-2">
              <Button size="sm" onClick={() => setFilters(draft)}>
                Apply filters
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setFilters({ preset: filters.preset, from: filters.from, to: filters.to })}>
                Clear
              </Button>
            </div>
          </div>
        )}
        {company && singleDay && period && (
          <div className="mt-3 border-t border-neutral-100 pt-3">
            <SnapshotBar day={period.from} today={options?.today ?? period.from} selected={snapshotId} onSelect={setSnapshotId} canRegenerate={!!options?.can_regenerate} />
            {viewingSnapshot && <p className="mt-1 text-xs text-neutral-500">A finalized snapshot is company-wide and unfiltered; switch to Live to filter or export.</p>}
          </div>
        )}
      </Card>

      {live.error && !viewingSnapshot && (
        <div className="mb-4">
          <Alert>{live.error.message}</Alert>
        </div>
      )}

      {!s ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl bg-neutral-100" />
          ))}
        </div>
      ) : (
        <div className={`space-y-5 transition-opacity ${live.loading && !viewingSnapshot ? "opacity-60" : ""}`}>
          {/* Hero */}
          <div className="grid gap-4 lg:grid-cols-3">
            <button
              type="button"
              onClick={() => open({ kind: "deals", title: "Business generated", description: "Quotations accepted in the period and still accepted" })}
              className="group rounded-xl border border-neutral-200 bg-ink p-5 text-left text-paper shadow-sm transition hover:-translate-y-0.5 lg:col-span-2 print:border-neutral-400 print:bg-paper print:text-ink print:shadow-none"
            >
              <div className="flex items-start justify-between">
                <p className="text-sm text-neutral-300">Total business generated {singleDay && period?.from === s.today ? "today" : "in this period"}</p>
                <Icon name="chevronRight" className="h-4 w-4 text-neutral-500 group-hover:text-brand" />
              </div>
              <p className="mt-2 text-4xl font-semibold tracking-tight text-brand print:text-ink">{inr(s.business.value_excl_gst)}</p>
              <p className="mt-0.5 text-xs uppercase tracking-wide text-neutral-400">Excluding GST</p>
              <p className="mt-3 text-sm text-neutral-200 print:text-neutral-700">
                {s.business.deals} successful deal{s.business.deals === 1 ? "" : "s"} · {s.business.unique_clients} unique client{s.business.unique_clients === 1 ? "" : "s"} · {salesCount} sales employee{salesCount === 1 ? "" : "s"}
              </p>
              <div className="mt-4 grid grid-cols-2 gap-3 border-t border-white/10 pt-3 text-xs sm:grid-cols-4">
                <HeroStat label="GST" value={inr(s.business.gst)} />
                <HeroStat label="Incl. GST" value={inr(s.business.value_incl_gst)} />
                <HeroStat label="Received on these deals" value={inr(s.business.received_on_deals)} />
                <HeroStat label="Outstanding (incl. GST)" value={inr(s.business.outstanding_on_deals)} />
              </div>
            </button>
            <div className="grid gap-4">
              <Tile
                icon="rupee"
                label="Payments received"
                value={inr(s.business.payments_received_in_period)}
                hint={`${s.business.payments_count_in_period} payment(s) in the period, any quotation · not business`}
                onClick={() => open({ kind: "payments", title: "Payments received", description: "Money received in the period against any quotation — kept separate from business generated" })}
              />
              <Tile
                icon="trendingUp"
                label="Conversion rate"
                value={pct(s.leads.conversion_rate_cohort)}
                hint={`Cohort: ${s.leads.cohort_won} of ${s.leads.new} leads created in the period are won`}
                onClick={() => open({ kind: "leads", view: "new", title: "Leads created in the period", description: "The cohort the conversion rate is measured on" })}
              />
            </div>
          </div>

          {s.business.paid_not_accepted > 0 && (
            <Alert tone="warning">
              {s.business.paid_not_accepted} quotation(s) have money received but are not marked accepted, so they are not counted as business. Mark them accepted to count them.
            </Alert>
          )}

          {/* Summary tiles */}
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Tile small label="Deals closed" value={s.business.deals} onClick={() => open({ kind: "deals", title: "Deals closed" })} />
            <Tile small label="Unique clients" value={s.business.unique_clients} hint="Counted once each" onClick={() => open({ kind: "deals", title: "Deals closed", description: "Unique clients are counted once even with several deals" })} />
            <Tile small label="Quotations" value={s.quotations.created.count} hint={inr(s.quotations.created.value)} onClick={() => open({ kind: "quotations", view: "created", title: "Quotations created" })} />
            <Tile small label="Accepted" tone="green" value={s.quotations.accepted.count} hint={inr(s.quotations.accepted.value)} onClick={() => open({ kind: "quotations", view: "accepted", title: "Quotations accepted in the period" })} />
            <Tile small label="Rejected" tone="red" value={s.quotations.rejected.count} hint={inr(s.quotations.rejected.value)} onClick={() => open({ kind: "quotations", view: "rejected", title: "Quotations rejected in the period" })} />
            <Tile small label="Awaiting" tone="amber" value={s.quotations.awaiting.count} hint={inr(s.quotations.awaiting.value)} onClick={() => open({ kind: "quotations", view: "awaiting", title: "Created in the period, still awaiting a decision" })} />
            <Tile small label="New leads" value={s.leads.new} onClick={() => open({ kind: "leads", view: "new", title: "New leads" })} />
            <Tile small label="Leads converted" tone="green" value={s.leads.converted} onClick={() => open({ kind: "leads", view: "converted", title: "Leads converted" })} />
            <Tile small label="Follow-ups done" tone="green" value={s.followups.completed} onClick={() => open({ kind: "followups", view: "completed", title: "Follow-ups completed" })} />
            <Tile small label="Pending" value={s.followups.pending} onClick={() => open({ kind: "followups", view: "pending", title: "Follow-ups pending" })} />
            <Tile small label="Overdue" tone="red" value={s.followups.overdue} hint={`${s.followups.overdue_backlog} overdue in total`} onClick={() => open({ kind: "followups", view: "overdue", title: "Follow-ups overdue", description: "Due in the period and not done yet" })} />
            <Tile small label="Lost opportunities" tone="red" value={s.lost.opportunities} hint={inr(s.lost.potential_value_lost)} onClick={() => open({ kind: "lost", title: "Lost leads & rejected quotations" })} />
          </div>

          {/* Executive summary */}
          <Card className="p-5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">Executive summary</p>
            <p className="mt-1.5 text-sm leading-relaxed text-ink">{s.executive_summary}</p>
          </Card>

          <div className="grid gap-5 lg:grid-cols-2">
            {/* Employee-wise business */}
            <Card className="lg:col-span-2">
              <CardHeader title="Employee-wise business" description="Credited to the employee who closed each deal; every sales employee is listed. Click a row for their deals." />
              <EmployeeSection summary={s} expanded={expanded} onToggle={(id) => setExpanded((cur) => (cur === id ? null : id))} filters={filters} snapshot={viewingSnapshot ? snapshot.data : null} onOpenLead={setJourneyLead} />
            </Card>

            {/* Quotation performance */}
            <Card>
              <CardHeader title="Quotation performance" description="Bar: current status of the quotations created in the period" />
              <QuotationSection summary={s} open={open} />
            </Card>

            {/* Lead quality */}
            <Card>
              <CardHeader title="Active lead quality" description="Open leads as they stand now · pipeline value is an estimate, never business" />
              <QualitySection summary={s} open={open} />
            </Card>

            {/* Lead sources */}
            <Card className="lg:col-span-2">
              <CardHeader
                title="Lead source performance"
                description="By original acquisition source. Cohort % = leads created in the period now won ÷ leads created. Activity % = leads won in the period ÷ leads contacted in the period."
              />
              <SourceSection summary={s} open={open} />
            </Card>

            {/* Follow-ups */}
            <Card>
              <CardHeader title="Daily follow-ups" />
              <FollowupSection summary={s} open={open} />
            </Card>

            {/* Lost */}
            <Card>
              <CardHeader title="Lost leads & rejected quotations" description="One opportunity per lead; potential value is never deducted from business" />
              <LostSection summary={s} open={open} />
            </Card>
          </div>

          <p className="text-xs text-neutral-500">
            Business generated counts quotations accepted in the period that are still accepted (created, sent, rejected or cancelled quotations never count), credited to the deal owner fixed at
            acceptance. Values excl. GST are quotation subtotals; incl. GST are grand totals. Discounts and meetings are not recorded by the ERP.
          </p>
        </div>
      )}

      <DetailModal request={detail} filters={filters} onClose={() => setDetail(null)} onOpenLead={(id) => setJourneyLead(id)} />
      <LeadJourneyModal leadId={journeyLead} onClose={() => setJourneyLead(null)} />
      <ScheduleModal open={scheduleOpen} onClose={() => setScheduleOpen(false)} canEdit={!!options?.can_schedule} />
    </div>
  );
}

// ─── Pieces ─────────────────────────────────────────────────────────────────

function HeroStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-neutral-400">{label}</p>
      <p className="mt-0.5 font-semibold text-paper print:text-ink">{value}</p>
    </div>
  );
}

const TONES = { default: "text-ink", green: "text-emerald-600", red: "text-red-600", amber: "text-amber-600" } as const;

function Tile({ label, value, hint, onClick, icon, tone = "default", small }: { label: string; value: ReactNode; hint?: string; onClick?: () => void; icon?: IconName; tone?: keyof typeof TONES; small?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group rounded-xl border border-neutral-200 bg-paper p-4 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-brand hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
    >
      <div className="flex items-center justify-between">
        <span className="text-xs text-neutral-500">{label}</span>
        {icon ? <Icon name={icon} className="h-4 w-4 text-neutral-400" /> : <Icon name="chevronRight" className="h-3.5 w-3.5 text-neutral-300 group-hover:text-ink" />}
      </div>
      <p className={`mt-1 font-semibold tracking-tight ${small ? "text-xl" : "text-2xl"} ${TONES[tone]}`}>{value}</p>
      {hint && <p className="mt-0.5 truncate text-[11px] text-neutral-400" title={hint}>{hint}</p>}
    </button>
  );
}

function FilterSelect({ label, value, onChange, options }: { label: string; value?: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <label className="text-xs text-neutral-600">
      {label}
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} className="mt-1 w-full rounded-md border border-neutral-300 bg-paper px-2 py-1.5 text-sm text-ink">
        <option value="">All</option>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

function ExportMenu({ busy, onXlsx, onCsv, onPdf, disabled }: { busy: string | null; onXlsx: () => void; onCsv: (section: string) => void; onPdf: () => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const sections: [string, string][] = [
    ["summary", "Summary"], ["employees", "Employee performance"], ["deals", "Business generated"], ["quotations", "Quotations"], ["sources", "Lead sources"],
    ["quality", "Lead quality"], ["followups", "Follow-ups"], ["converted", "Converted leads"], ["lost", "Lost & rejected"], ["payments", "Payments received"],
  ];
  return (
    <div className="relative">
      <Button variant="secondary" size="sm" onClick={() => setOpen((v) => !v)} loading={!!busy}>
        <Icon name="download" className="h-3.5 w-3.5" />
        Export
      </Button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 w-60 rounded-lg border border-neutral-200 bg-paper p-1 text-sm shadow-lg" onMouseLeave={() => setOpen(false)}>
          <MenuItem disabled={disabled} onClick={() => { setOpen(false); onXlsx(); }}>Excel workbook (10 sheets)</MenuItem>
          <MenuItem onClick={() => { setOpen(false); onPdf(); }}>PDF (print / save as PDF)</MenuItem>
          <p className="px-3 pb-1 pt-2 text-[11px] uppercase tracking-wide text-neutral-400">CSV</p>
          {sections.map(([key, label]) => (
            <MenuItem key={key} disabled={disabled} onClick={() => { setOpen(false); onCsv(key); }}>
              {label}
            </MenuItem>
          ))}
        </div>
      )}
    </div>
  );
}

const MenuItem = ({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) => (
  <button type="button" disabled={disabled} onClick={onClick} className="block w-full rounded px-3 py-1.5 text-left hover:bg-neutral-100 disabled:opacity-50" title={disabled ? "Switch to the live report to export" : undefined}>
    {children}
  </button>
);

function EmployeeSection({
  summary: s,
  expanded,
  onToggle,
  filters,
  snapshot,
  onOpenLead,
}: {
  summary: Summary;
  expanded: string | null;
  onToggle: (id: string) => void;
  filters: ReportFilters;
  snapshot: { deals: Record<string, unknown>[] } | null;
  onOpenLead: (id: string) => void;
}) {
  const max = Math.max(1, ...s.employees.map((e) => e.value_excl_gst));
  if (!s.employees.length) return <p className="px-5 py-8 text-center text-sm text-neutral-500">No sales employees found.</p>;
  return (
    <ul className="divide-y divide-neutral-100">
      {s.employees.map((e) => (
        <li key={e.id}>
          <button type="button" onClick={() => onToggle(e.id)} className="w-full px-5 py-3 text-left hover:bg-neutral-50" aria-expanded={expanded === e.id}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span>
                <span className="font-semibold text-ink">{e.name}</span>
                <span className="ml-2 text-xs text-neutral-500">
                  {e.unique_clients} client{e.unique_clients === 1 ? "" : "s"} · {e.deals} deal{e.deals === 1 ? "" : "s"}
                  {!e.active && " · inactive"}
                </span>
              </span>
              <span className="font-semibold text-ink">{inr(e.value_excl_gst)}</span>
            </div>
            <div className="mt-1.5 h-2 rounded-full bg-neutral-100">
              <div className="h-2 rounded-full bg-emerald-500" style={{ width: `${(e.value_excl_gst / max) * 100}%`, minWidth: e.value_excl_gst ? 6 : 0 }} />
            </div>
          </button>
          {expanded === e.id && (
            <div className="space-y-3 bg-neutral-50/60 px-5 pb-4">
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4 lg:grid-cols-8">
                {[
                  ["Incl. GST", inr(e.value_incl_gst)],
                  ["Received", inr(e.received)],
                  ["Quotations created", e.quotations_created],
                  ["Sent / accepted / rejected", `${e.quotations_sent} / ${e.quotations_accepted} / ${e.quotations_rejected}`],
                  ["Leads assigned", e.leads_assigned],
                  ["Follow-ups", e.followups],
                  ["Converted / lost", `${e.converted} / ${e.lost}`],
                  ["Calls (connected)", `${e.calls} (${e.calls_connected}) · ${e.talk_minutes} min`],
                  ...e.not_recorded.map((m) => [m, "Not recorded"] as [string, string]),
                ].map(([k, v]) => (
                  <div key={String(k)} className="rounded-md bg-paper px-2 py-1.5 ring-1 ring-neutral-200">
                    <p className="text-neutral-500">{k}</p>
                    <p className={`font-medium ${v === "Not recorded" ? "text-neutral-400" : "text-ink"}`}>{v}</p>
                  </div>
                ))}
              </div>
              {snapshot ? (
                <RowsTable kind="deals" rows={snapshot.deals.filter((d) => d.owner_id === e.id)} onOpenLead={onOpenLead} />
              ) : (
                <DetailList request={{ kind: "deals", title: "", owner: e.id }} filters={filters} onOpenLead={onOpenLead} perPage={10} />
              )}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function QuotationSection({ summary: s, open }: { summary: Summary; open: (r: DetailRequest) => void }) {
  const by = Object.fromEntries(s.quotations.created_by_status.map((r) => [r.status, r]));
  const segments = [
    { key: "accepted", label: "Accepted", count: by.accepted?.count ?? 0, value: by.accepted?.value ?? 0, cls: "bg-emerald-500", view: "accepted" },
    { key: "rejected", label: "Rejected", count: by.rejected?.count ?? 0, value: by.rejected?.value ?? 0, cls: "bg-red-500", view: "rejected" },
    { key: "awaiting", label: "Awaiting", count: s.quotations.awaiting.count, value: s.quotations.awaiting.value, cls: "bg-amber-400", view: "awaiting" },
    { key: "cancelled", label: "Cancelled", count: by.cancelled?.count ?? 0, value: by.cancelled?.value ?? 0, cls: "bg-neutral-300", view: "created" },
  ];
  const total = segments.reduce((a, x) => a + x.count, 0);
  return (
    <div className="space-y-4 p-5">
      {total ? (
        <div className="flex h-3 gap-0.5 overflow-hidden rounded-full">
          {segments.filter((x) => x.count).map((x) => (
            <div key={x.key} className={x.cls} style={{ width: `${(x.count / total) * 100}%` }} title={`${x.label}: ${x.count} · ${inr(x.value)}`} />
          ))}
        </div>
      ) : (
        <div className="h-3 rounded-full bg-neutral-100" />
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-neutral-600">
        {segments.map((x) => (
          <span key={x.key} className="flex items-center gap-1.5">
            <span className={`h-2 w-2 rounded-full ${x.cls}`} />
            {x.label} {x.count} · {inr(x.value)}
          </span>
        ))}
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-neutral-500">
            <th className="py-1 font-medium">Activity in the period</th>
            <th className="py-1 text-right font-medium">Count</th>
            <th className="py-1 text-right font-medium">Value</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100">
          {(["created", "sent", "accepted", "rejected"] as const).map((k) => (
            <tr key={k} className="cursor-pointer hover:bg-neutral-50" onClick={() => open({ kind: "quotations", view: k, title: `Quotations ${k} in the period` })}>
              <td className="py-1.5">{humanize(k)}</td>
              <td className="py-1.5 text-right font-medium">{s.quotations[k].count}</td>
              <td className="py-1.5 text-right">{inr(s.quotations[k].value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-neutral-500">
        Each event counts on the day it happened: a quotation created yesterday and accepted today is in today&apos;s acceptances, not today&apos;s creations. Edits never create a new quotation.
        {s.quotations.accepted_then_cancelled > 0 && ` ${s.quotations.accepted_then_cancelled} accepted in the period were cancelled later and are not business.`}
      </p>
    </div>
  );
}

function QualitySection({ summary: s, open }: { summary: Summary; open: (r: DetailRequest) => void }) {
  const icons: Record<string, string> = { hot: "🔥", medium: "🌡️", cold: "❄️", unclassified: "•" };
  return (
    <div className="space-y-4 p-5">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {s.quality.distribution.map((q) => {
          const m = qualityMeta(q.quality === "unclassified" ? null : q.quality);
          return (
            <button
              key={q.quality}
              type="button"
              onClick={() => open({ kind: "leads", view: "new", title: `${m.label} leads created in the period`, extra: { quality: q.quality } })}
              className="rounded-lg border border-neutral-200 p-3 text-left hover:border-brand"
            >
              <p className={`text-xs font-medium ${m.text}`}>
                <span aria-hidden>{icons[q.quality]}</span> {m.label}
              </p>
              <p className="mt-1 text-xl font-semibold text-ink">{q.open_leads.toLocaleString("en-IN")}</p>
              <p className="text-[11px] text-neutral-500">{q.followups_due} follow-ups due</p>
              <p className="text-[11px] text-neutral-400">Pipeline {inr(q.pipeline_value)}</p>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-600">
        <button type="button" className="hover:underline" onClick={() => open({ kind: "quality_changes", title: "Quality changes in the period" })}>
          ▲ {s.quality.upgrades} upgraded · ▼ {s.quality.downgrades} downgraded · {s.quality.newly_classified} newly classified
        </button>
      </div>
      {s.quality.hot_overdue > 0 ? (
        <button type="button" onClick={() => open({ kind: "hot_overdue", title: "Hot leads with an overdue follow-up" })} className="w-full rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-left text-sm text-red-700 hover:bg-red-100">
          <strong>{s.quality.hot_overdue}</strong> Hot lead{s.quality.hot_overdue === 1 ? " has" : "s have"} an overdue follow-up — view
        </button>
      ) : (
        <p className="text-xs text-neutral-500">No Hot lead has an overdue follow-up.</p>
      )}
      {s.quality.distribution[3]?.open_leads > 0 && (
        <p className="text-xs text-neutral-500">Leads are never classified automatically: set Hot / Medium / Cold from the lead.</p>
      )}
    </div>
  );
}

function SourceSection({ summary: s, open }: { summary: Summary; open: (r: DetailRequest) => void }) {
  const rows = useMemo(() => s.sources, [s.sources]);
  if (!rows.length) return <p className="px-5 py-8 text-center text-sm text-neutral-500">No lead or deal activity in this period.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="border-b border-neutral-200 text-left text-xs text-neutral-500">
            {["Source", "New", "Contacted", "Follow-ups", "Quotations", "Converted", "Lost", "Pending", "Deals", "Business", "Avg deal", "Cohort %", "Activity %"].map((h, i) => (
              <th key={h} className={`whitespace-nowrap px-3 py-2 font-medium ${i ? "text-right" : ""}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100">
          {rows.map((r) => (
            <tr key={r.source} className="hover:bg-neutral-50">
              <td className="px-3 py-2 font-medium text-ink">{r.source}</td>
              <Num value={r.new_leads} onClick={() => open({ kind: "leads", view: "new", title: `New leads · ${r.source}`, extra: { source: r.source } })} />
              <Num value={r.contacted} onClick={() => open({ kind: "leads", view: "contacted", title: `Contacted · ${r.source}`, extra: { source: r.source } })} />
              <Num value={r.followups} onClick={() => open({ kind: "followups", view: "completed", title: `Follow-ups · ${r.source}`, extra: { source: r.source } })} />
              <Num value={r.quotations} onClick={() => open({ kind: "quotations", view: "created", title: `Quotations · ${r.source}`, extra: { source: r.source } })} />
              <Num value={r.converted} onClick={() => open({ kind: "leads", view: "converted", title: `Converted · ${r.source}`, extra: { source: r.source } })} />
              <Num value={r.lost} onClick={() => open({ kind: "leads", view: "lost", title: `Lost · ${r.source}`, extra: { source: r.source } })} />
              <Num value={r.pending} />
              <Num value={r.deals} onClick={() => open({ kind: "deals", title: `Deals · ${r.source}`, extra: { source: r.source } })} />
              <td className="whitespace-nowrap px-3 py-2 text-right font-medium">{inr(r.business_excl_gst)}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right">{r.avg_deal_value === null ? "—" : inr(r.avg_deal_value)}</td>
              <td className="px-3 py-2 text-right">{pct(r.conversion_rate_cohort)}</td>
              <td className="px-3 py-2 text-right">{pct(r.conversion_rate_activity)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const Num = ({ value, onClick }: { value: number; onClick?: () => void }) => (
  <td className="px-3 py-2 text-right">
    {onClick && value ? (
      <button type="button" onClick={onClick} className="underline decoration-neutral-300 underline-offset-2 hover:decoration-ink">
        {value.toLocaleString("en-IN")}
      </button>
    ) : (
      value.toLocaleString("en-IN")
    )}
  </td>
);

function FollowupSection({ summary: s, open }: { summary: Summary; open: (r: DetailRequest) => void }) {
  const f = s.followups;
  const big: [string, number, string, string][] = [
    ["Completed", f.completed, "completed", "text-emerald-600"],
    ["Pending", f.pending, "pending", "text-ink"],
    ["Overdue", f.overdue, "overdue", "text-red-600"],
  ];
  const small: [string, number, string][] = [
    ["Scheduled for the period", f.scheduled, "scheduled"],
    ["Rescheduled", f.rescheduled, "rescheduled"],
    ["Customer responded", f.responses, "responses"],
    ["Unanswered", f.unanswered, "unanswered"],
    ["Led to conversion", f.led_to_conversion, "converted"],
  ];
  return (
    <div className="space-y-4 p-5">
      <div className="grid grid-cols-3 gap-3">
        {big.map(([label, value, view, cls]) => (
          <button key={view} type="button" onClick={() => open({ kind: "followups", view, title: `Follow-ups: ${label.toLowerCase()}` })} className="text-left">
            <p className="text-xs text-neutral-500">{label}</p>
            <p className={`text-2xl font-semibold ${cls}`}>{value.toLocaleString("en-IN")}</p>
          </button>
        ))}
      </div>
      <ul className="divide-y divide-neutral-100 text-sm">
        {small.map(([label, value, view]) => (
          <li key={view}>
            <button type="button" onClick={() => open({ kind: "followups", view, title: `Follow-ups: ${label.toLowerCase()}` })} className="flex w-full justify-between py-1.5 hover:bg-neutral-50">
              <span className="text-neutral-600">{label}</span>
              <span className="font-medium">{value.toLocaleString("en-IN")}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="text-xs text-neutral-500">Pending and overdue come from each open lead&apos;s next follow-up date as it stands now; {f.overdue_backlog} follow-ups are overdue in total.</p>
    </div>
  );
}

function LostSection({ summary: s, open }: { summary: Summary; open: (r: DetailRequest) => void }) {
  const l = s.lost;
  return (
    <div className="space-y-4 p-5">
      <button type="button" onClick={() => open({ kind: "lost", title: "Lost leads & rejected quotations" })} className="grid w-full grid-cols-3 gap-3 text-left">
        <div>
          <p className="text-xs text-neutral-500">Leads lost</p>
          <p className="text-2xl font-semibold text-red-600">{l.leads_lost}</p>
        </div>
        <div>
          <p className="text-xs text-neutral-500">Quotations rejected</p>
          <p className="text-2xl font-semibold text-red-600">{l.rejected_quotations}</p>
        </div>
        <div>
          <p className="text-xs text-neutral-500">Potential value lost</p>
          <p className="text-2xl font-semibold text-ink">{inr(l.potential_value_lost)}</p>
          <p className="text-[11px] text-neutral-400">{l.opportunities} opportunities</p>
        </div>
      </button>
      {l.reasons.length > 0 && (
        <ul className="space-y-1.5 text-sm">
          {l.reasons.slice(0, 6).map((r) => {
            const max = Math.max(1, ...l.reasons.map((x) => x.count));
            return (
              <li key={r.reason}>
                <div className="flex justify-between text-xs">
                  <span className="text-neutral-700">{r.reason}</span>
                  <span className="font-medium">{r.count}</span>
                </div>
                <div className="mt-0.5 h-1.5 rounded-full bg-neutral-100">
                  <div className="h-1.5 rounded-full bg-red-400" style={{ width: `${(r.count / max) * 100}%` }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-neutral-500">Rejected quotations carry no reason in the ERP (shown as “Not recorded”).</p>
    </div>
  );
}
