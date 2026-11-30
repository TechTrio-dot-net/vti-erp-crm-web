"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useApi } from "@/lib/erp/use-api";
import { withQuery } from "@/lib/erp/api";
import { formatDateTime, humanize } from "@/lib/erp/format";
import { filterQuery, inr, qualityMeta, type ListKind, type ReportFilters } from "@/lib/erp/businessReport";
import { Modal } from "@/components/erp/ui/Modal";
import { Button } from "@/components/erp/ui/Button";
import { Alert } from "@/components/erp/ui/Card";
import { Spinner } from "@/components/erp/ui/Spinner";

type Row = Record<string, unknown>;
interface Paginated {
  data: Row[];
  meta: { current_page: number; last_page: number; total: number; from: number | null; to: number | null };
}

export interface DetailRequest {
  kind: ListKind;
  view?: string;
  title: string;
  description?: string;
  /** Deals of one employee */
  owner?: string;
  /** Extra filters layered on the page's (e.g. one source) */
  extra?: Partial<ReportFilters>;
}

const s = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));
const dt = (v: unknown) => (v ? formatDateTime(String(v)) : "—");

export function QualityChip({ value }: { value: unknown }) {
  const m = qualityMeta(value as string | null);
  return (
    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${m.chip}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${m.dot}`} />
      {m.label}
    </span>
  );
}

const PAYMENT_TONE: Record<string, string> = {
  paid: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  partial: "bg-amber-50 text-amber-700 ring-amber-200",
  unpaid: "bg-neutral-100 text-neutral-600 ring-neutral-200",
};
export function PaymentChip({ value }: { value: unknown }) {
  const v = String(value ?? "unpaid");
  return <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${PAYMENT_TONE[v] ?? PAYMENT_TONE.unpaid}`}>{humanize(v)}</span>;
}

const QuoteLink = ({ id, number }: { id: unknown; number: unknown }) =>
  id ? (
    <Link href={`/quotations/${id}`} className="font-medium text-ink underline decoration-brand decoration-2 underline-offset-2" target="_blank" title="Open the quotation (preview and PDF)">
      {s(number)}
    </Link>
  ) : (
    <span>—</span>
  );

interface Col {
  label: string;
  render: (r: Row, open: (leadId: string) => void) => ReactNode;
  align?: "right";
}

const leadCell = (r: Row, open: (id: string) => void, name = r.company_name) =>
  r.lead_id ? (
    <button type="button" className="text-left font-medium text-ink hover:underline" onClick={() => open(String(r.lead_id))} title="Open the lead's timeline">
      {s(name)}
    </button>
  ) : (
    <span className="font-medium">{s(name)}</span>
  );

/** The columns of each list */
export function columnsFor(kind: ListKind, view?: string): Col[] {
  switch (kind) {
    case "deals":
      return [
        { label: "Quotation", render: (r) => <QuoteLink id={r.quotation_id} number={r.quotation_number} /> },
        { label: "Client", render: (r, o) => (
          <div>
            {leadCell(r, o, r.company || r.contact_name)}
            <p className="text-xs text-neutral-500">{[r.company ? r.contact_name : null, r.phone, r.email].filter(Boolean).join(" · ") || "—"}</p>
          </div>
        ) },
        { label: "Services", render: (r) => <span className="text-xs">{s(r.services)}</span> },
        { label: "Value excl. GST", align: "right", render: (r) => inr(r.value_excl_gst as number) },
        { label: "Discount", align: "right", render: () => <span className="text-xs text-neutral-400">Not recorded</span> },
        { label: "GST", align: "right", render: (r) => inr(r.gst as number) },
        { label: "Total", align: "right", render: (r) => <span className="font-medium">{inr(r.total as number)}</span> },
        { label: "Received", align: "right", render: (r) => inr(r.received as number) },
        { label: "Outstanding", align: "right", render: (r) => inr(r.outstanding as number) },
        { label: "Payment", render: (r) => <PaymentChip value={r.payment_status} /> },
        { label: "Source", render: (r) => <span className="text-xs">{s(r.lead_source)}</span> },
        { label: "Quality at close", render: (r) => <QualityChip value={r.lead_quality_at_close} /> },
        { label: "Owner", render: (r) => s(r.owner_name) },
        { label: "Closed", render: (r) => <span className="whitespace-nowrap text-xs">{dt(r.closed_at)}</span> },
        { label: "Project", render: (r) => (r.project_id ? <Link className="text-xs underline" href={`/projects/${r.project_id}`} target="_blank">Open</Link> : <span className="text-xs text-neutral-400">—</span>) },
        { label: "Remarks", render: (r) => <span className="line-clamp-2 max-w-48 text-xs text-neutral-600">{s(r.remarks)}</span> },
      ];
    case "quotations":
      return [
        { label: "Quotation", render: (r) => <QuoteLink id={r.quotation_id} number={r.quotation_number} /> },
        { label: "Status now", render: (r) => <span className="text-xs font-medium">{humanize(String(r.status))}</span> },
        { label: "Client", render: (r, o) => leadCell(r, o, r.company || r.contact_name) },
        { label: "Services", render: (r) => <span className="text-xs">{s(r.services)}</span> },
        { label: "Total", align: "right", render: (r) => inr(r.total as number) },
        { label: "Received", align: "right", render: (r) => inr(r.received as number) },
        { label: view === "accepted" ? "Accepted" : view === "rejected" ? "Rejected" : view === "sent" ? "Sent" : "Created", render: (r) => <span className="whitespace-nowrap text-xs">{dt(r[view === "accepted" ? "accepted_at" : view === "rejected" ? "rejected_at" : view === "sent" ? "sent_at" : "created_at"])}</span> },
        { label: "Source", render: (r) => <span className="text-xs">{s(r.lead_source)}</span> },
        { label: "Quality", render: (r) => <QualityChip value={r.lead_quality} /> },
        { label: "By", render: (r) => s(r.created_by_name) },
      ];
    case "leads":
      return [
        { label: "Lead", render: (r, o) => (
          <div>
            {leadCell(r, o)}
            <p className="text-xs text-neutral-500">{[r.contact_name !== r.company_name ? r.contact_name : null, r.phone, r.email].filter(Boolean).join(" · ") || "—"}</p>
          </div>
        ) },
        { label: "Source", render: (r) => <span className="text-xs">{s(r.source)}</span> },
        { label: "Service", render: (r) => <span className="text-xs">{s(r.service)}</span> },
        { label: "Stage", render: (r) => <span className="text-xs">{humanize(String(r.stage).toLowerCase())}</span> },
        { label: view === "converted" ? "Quality at conversion" : "Quality", render: (r) => <QualityChip value={view === "converted" ? r.lead_quality_at_conversion : r.lead_quality} /> },
        { label: "BDM", render: (r) => s(r.bdm_name) },
        { label: "Follow-ups", align: "right", render: (r) => s(r.followups) },
        { label: "Quotations", align: "right", render: (r) => s(r.quotations) },
        { label: view === "converted" || view === "lost" ? "Closed" : "Received", render: (r) => <span className="whitespace-nowrap text-xs">{dt(view === "converted" || view === "lost" ? r.closed_at : r.created_at)}</span> },
        ...(view === "lost" ? [{ label: "Reason", render: (r: Row) => <span className="text-xs">{s(r.lost_reason)}</span> }] : []),
      ];
    case "followups":
      return [
        { label: "Lead", render: (r, o) => leadCell(r, o) },
        { label: "Phone", render: (r) => <span className="text-xs">{s(r.phone)}</span> },
        { label: "Quality", render: (r) => <QualityChip value={r.lead_quality} /> },
        { label: "Source", render: (r) => <span className="text-xs">{s(r.source)}</span> },
        { label: view === "pending" || view === "overdue" ? "Due" : "Done", render: (r) => <span className={`whitespace-nowrap text-xs ${r.is_overdue ? "font-semibold text-red-600" : ""}`}>{dt(view === "pending" || view === "overdue" || view === "scheduled" ? r.due_at : r.done_at)}</span> },
        ...(view === "pending" || view === "overdue" ? [] : [
          { label: "Outcome", render: (r: Row) => <span className="text-xs">{r.outcome ? humanize(String(r.outcome).toLowerCase()) : "—"}</span> },
          { label: "Next", render: (r: Row) => <span className="whitespace-nowrap text-xs">{dt(r.due_at)}</span> },
          { label: "Note", render: (r: Row) => <span className="line-clamp-2 max-w-56 text-xs text-neutral-600">{s(r.note)}</span> },
        ]),
        { label: view === "pending" || view === "overdue" ? "BDM" : "By", render: (r) => s(r.user_name) },
      ];
    case "lost":
      return [
        { label: "Opportunity", render: (r, o) => leadCell(r, o) },
        { label: "Kind", render: (r) => <span className="text-xs">{s(r.kind)}</span> },
        { label: "Reason", render: (r) => <span className="text-xs">{s(r.reason)}</span> },
        { label: "Potential value", align: "right", render: (r) => inr(r.potential_value as number) },
        { label: "Quotation", render: (r) => <QuoteLink id={r.quotation_id} number={r.quotation_numbers} /> },
        { label: "Source", render: (r) => <span className="text-xs">{s(r.source)}</span> },
        { label: "Quality", render: (r) => <QualityChip value={r.lead_quality} /> },
        { label: "Owner", render: (r) => s(r.owner_name) },
        { label: "When", render: (r) => <span className="whitespace-nowrap text-xs">{dt(r.at)}</span> },
      ];
    case "hot_overdue":
      return [
        { label: "Lead", render: (r, o) => leadCell(r, o) },
        { label: "Phone", render: (r) => <span className="text-xs">{s(r.phone)}</span> },
        { label: "Follow-up was due", render: (r) => <span className="whitespace-nowrap text-xs font-semibold text-red-600">{dt(r.due_at)}</span> },
        { label: "Est. value", align: "right", render: (r) => inr(r.estimated_value as number) },
        { label: "Source", render: (r) => <span className="text-xs">{s(r.source)}</span> },
        { label: "BDM", render: (r) => s(r.bdm_name) },
      ];
    case "quality_changes":
      return [
        { label: "Lead", render: (r, o) => leadCell(r, o) },
        { label: "Change", render: (r) => (
          <span className="flex items-center gap-1">
            <QualityChip value={r.old_quality} />→<QualityChip value={r.new_quality} />
          </span>
        ) },
        { label: "Direction", render: (r) => <span className="text-xs">{humanize(String(r.direction))}</span> },
        { label: "By", render: (r) => s(r.changed_by_name) },
        { label: "When", render: (r) => <span className="whitespace-nowrap text-xs">{dt(r.created_at)}</span> },
        { label: "Remarks", render: (r) => <span className="text-xs text-neutral-600">{s(r.remarks)}</span> },
      ];
    case "payments":
      return [
        { label: "Paid on", render: (r) => <span className="text-xs">{s(r.paid_on)}</span> },
        { label: "Quotation", render: (r) => <QuoteLink id={r.quotation_id} number={r.quotation_number} /> },
        { label: "Client", render: (r) => s(r.client) },
        { label: "Amount", align: "right", render: (r) => <span className="font-medium">{inr(r.amount as number)}</span> },
        { label: "Method", render: (r) => <span className="text-xs">{humanize(String(r.method ?? ""))}</span> },
        { label: "Deal owner", render: (r) => s(r.owner_name) },
      ];
  }
}

export function RowsTable({ kind, view, rows, onOpenLead, maxHeight }: { kind: ListKind; view?: string; rows: Row[]; onOpenLead: (id: string) => void; maxHeight?: string }) {
  const cols = columnsFor(kind, view);
  if (!rows.length) return <p className="py-8 text-center text-sm text-neutral-500">Nothing recorded for this period.</p>;
  return (
    // Scrolls inside its own box so the dialog's title, close button and pagination stay in view
    <div className="overflow-auto rounded-lg border border-neutral-200" style={{ maxHeight }}>
      <table className="min-w-full text-sm">
        <thead className="sticky top-0 z-10 bg-paper">
          <tr className="text-left text-xs text-neutral-500">
            {cols.map((c) => (
              <th key={c.label} className={`whitespace-nowrap border-b border-neutral-200 bg-paper px-3 py-2 font-medium ${c.align === "right" ? "text-right" : ""}`}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-neutral-100">
          {rows.map((r, i) => (
            <tr key={String(r.quotation_id ?? r.followup_id ?? r.id ?? r.opportunity ?? r.lead_id ?? i) + i} className="align-top hover:bg-neutral-50">
              {cols.map((c) => (
                <td key={c.label} className={`px-3 py-2 ${c.align === "right" ? "whitespace-nowrap text-right" : ""}`}>
                  {c.render(r, onOpenLead)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A paginated list behind one figure, fetched with the page's filters */
export function DetailList({ request, filters, onOpenLead, perPage = 25, maxHeight }: { request: DetailRequest; filters: ReportFilters; onOpenLead: (id: string) => void; perPage?: number; maxHeight?: string }) {
  const [page, setPage] = useState(1);
  const path = withQuery(`/business-report/lists/${request.kind}`, {
    ...filterQuery({ ...filters, ...request.extra }),
    view: request.view,
    owner: request.owner,
    page,
    per_page: perPage,
  });
  const { data, error, loading } = useApi<Paginated>(path);
  return (
    <div>
      {error && <Alert>{error.message}</Alert>}
      {!data && loading ? (
        <div className="flex justify-center py-10">
          <Spinner label="Loading…" />
        </div>
      ) : (
        data && <RowsTable kind={request.kind} view={request.view} rows={data.data} onOpenLead={onOpenLead} maxHeight={maxHeight} />
      )}
      {data && data.meta.last_page > 1 && (
        <div className="mt-3 flex items-center justify-between text-xs text-neutral-500">
          <span>
            {data.meta.from}–{data.meta.to} of {data.meta.total.toLocaleString("en-IN")}
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            <Button size="sm" variant="secondary" disabled={page >= data.meta.last_page || loading} onClick={() => setPage((p) => p + 1)}>
              Next
            </Button>
          </div>
        </div>
      )}
      {data && data.meta.last_page <= 1 && data.meta.total > 0 && <p className="mt-2 text-xs text-neutral-500">{data.meta.total.toLocaleString("en-IN")} row(s)</p>}
    </div>
  );
}

export function DetailModal({ request, filters, onClose, onOpenLead }: { request: DetailRequest | null; filters: ReportFilters; onClose: () => void; onOpenLead: (id: string) => void }) {
  return (
    <Modal open={!!request} onClose={onClose} title={request?.title ?? ""} description={request?.description} size="xl">
      {request && <DetailList key={JSON.stringify(request)} request={request} filters={filters} onOpenLead={onOpenLead} maxHeight="60vh" />}
    </Modal>
  );
}

// ─── Lead journey ───────────────────────────────────────────────────────────

interface Journey {
  lead: Row;
  summary: Record<string, unknown> & { text: string };
  timeline: { at: string; kind: string; title: string; detail?: string | null; by?: string | null }[];
}

const KIND_DOT: Record<string, string> = {
  enquiry: "bg-neutral-400",
  assignment: "bg-neutral-300",
  call: "bg-sky-500",
  followup: "bg-brand",
  quality: "bg-violet-500",
  quotation: "bg-neutral-700",
  deal: "bg-emerald-500",
  payment: "bg-emerald-700",
  lost: "bg-red-500",
};

export function LeadJourneyModal({ leadId, onClose }: { leadId: string | null; onClose: () => void }) {
  const { data, error } = useApi<{ data: Journey }>(leadId ? `/business-report/leads/${leadId}/journey` : null);
  const j = data?.data;
  const lead = j?.lead;
  return (
    <Modal open={!!leadId} onClose={onClose} title={lead ? String(lead.company_name) : "Lead"} description="Full record and timeline, from recorded data only" size="xl">
      {error && <Alert>{error.message}</Alert>}
      {!j && !error && (
        <div className="flex justify-center py-10">
          <Spinner label="Loading…" />
        </div>
      )}
      {j && lead && (
        <div className="space-y-5">
          <div className="grid gap-2 text-sm sm:grid-cols-3">
            {[
              ["Contact", lead.contact_name],
              ["Phone", lead.phone],
              ["Email", lead.email],
              ["Source (acquisition)", lead.source],
              ["Service", lead.service],
              ["BDM now", lead.bdm_name],
              ["Stage", humanize(String(lead.stage).toLowerCase())],
              ["Quality now", qualityMeta(lead.lead_quality as string).label],
              ["Quality at conversion", qualityMeta(lead.lead_quality_at_conversion as string).label],
            ].map(([k, v]) => (
              <div key={String(k)} className="rounded-lg bg-neutral-50 px-3 py-2">
                <p className="text-[11px] uppercase tracking-wide text-neutral-500">{String(k)}</p>
                <p className="truncate font-medium text-ink">{s(v)}</p>
              </div>
            ))}
          </div>
          <div className="rounded-lg border border-brand bg-brand/10 px-4 py-3 text-sm">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-600">Journey summary</p>
            <p className="mt-1 text-ink">{j.summary.text}</p>
            <p className="mt-1 text-xs text-neutral-500">
              {s(j.summary.calls)} calls · {s(j.summary.followups)} follow-ups · {s(j.summary.quotations)} quotations · business {inr(j.summary.business_excl_gst as number)} excl. GST · received {inr(j.summary.received as number)}
            </p>
          </div>
          <ol className="relative space-y-3 border-l border-neutral-200 pl-5">
            {j.timeline.map((e, i) => (
              <li key={i} className="relative">
                <span className={`absolute -left-[25px] top-1.5 h-2.5 w-2.5 rounded-full ring-2 ring-paper ${KIND_DOT[e.kind] ?? "bg-neutral-400"}`} />
                <p className="text-sm text-ink">
                  {e.title}
                  {e.by && <span className="text-neutral-500"> · {e.by}</span>}
                </p>
                {e.detail && <p className="text-xs text-neutral-600">{e.detail}</p>}
                <p className="text-[11px] text-neutral-400">{formatDateTime(e.at)}</p>
              </li>
            ))}
          </ol>
        </div>
      )}
    </Modal>
  );
}
