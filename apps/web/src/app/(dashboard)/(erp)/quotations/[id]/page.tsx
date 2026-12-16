"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { Quotation, QuotationLookups, QuotationStatus } from "@/lib/erp/types";
import { ApiError, api, quotationsListUrl } from "@/lib/erp/api";
import { useApi } from "@/lib/erp/use-api";
import { useAuth } from "@/lib/erp/auth-context";
import { PaymentsPanel } from "@/components/erp/payments/PaymentsPanel";
import { QuotationDocument } from "@/components/erp/quotation/QuotationDocument";
import { StatusBadge } from "@/components/erp/quotation/StatusBadge";
import { Alert } from "@/components/erp/ui/Card";
import { Button, buttonClass } from "@/components/erp/ui/Button";
import { ConfirmDialog } from "@/components/erp/ui/ConfirmDialog";
import { Icon } from "@/components/erp/ui/Icon";
import { Spinner } from "@/components/erp/ui/Spinner";
import { useToast } from "@/components/erp/ui/Toast";
import { CRM_ROLES } from "@/lib/crm";
import { useAuthStore } from "@/store/auth";
import { useCrmUi } from "@/store/crm";
import { LeadQualityControl } from "@/components/crm/LeadQualityControl";
import { qualityMeta } from "@/lib/erp/businessReport";

const STATUS_ACTIONS: Record<QuotationStatus, { label: string; variant: "primary" | "secondary" | "danger" }> = {
  sent: { label: "Mark as sent", variant: "primary" },
  accepted: { label: "Mark accepted", variant: "primary" },
  rejected: { label: "Mark rejected", variant: "secondary" },
  draft: { label: "Revert to draft", variant: "secondary" },
  cancelled: { label: "Cancel quotation", variant: "danger" },
};

/**
 * Open the browser print dialog. "plain" leaves the letterhead artwork off (for pre-printed
 * letterhead paper); "letterhead" prints it on every page, for "Save as PDF". The page title
 * becomes the default PDF file name while the dialog is open.
 */
async function printQuotation(mode: "plain" | "letterhead", number: string) {
  if (mode === "letterhead") {
    // Make sure the letterhead is downloaded and decoded before the dialog snapshots the page.
    const img = document.querySelector<HTMLImageElement>("img.print-letterhead");
    if (img) {
      img.loading = "eager";
      await img.decode().catch(() => undefined);
    }
  }
  const root = document.documentElement;
  const title = document.title;
  root.dataset.printMode = mode;
  document.title = mode === "letterhead" ? `Quotation ${number}` : number;
  const restore = () => {
    delete root.dataset.printMode;
    document.title = title;
    window.removeEventListener("afterprint", restore);
  };
  window.addEventListener("afterprint", restore);
  window.print();
}

export default function QuotationPage() {
  const { id } = useParams<{ id: string }>()!;
  const router = useRouter();
  const toast = useToast();
  const { can } = useAuth();
  const role = useAuthStore((s) => s.user?.role);
  const openLead = useCrmUi((s) => s.openLead);
  const { data, error, reload } = useApi<{ data: Quotation }>(`/quotations/${id}`);
  const lookups = useApi<{ data: QuotationLookups }>("/lookups/quotation-form").data?.data;
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmUnaccept, setConfirmUnaccept] = useState(false);

  const q = data?.data;

  if (error && !q) return <Alert>{error.message}</Alert>;
  if (!q) {
    return (
      <div className="flex justify-center py-20">
        <Spinner label="Loading quotation…" />
      </div>
    );
  }

  async function changeStatus(status: QuotationStatus) {
    setBusy(status);
    try {
      const unaccepting = q!.status === "accepted" && status === "sent";
      await api.patch(`/quotations/${q!.id}/status`, { status });
      toast.success(unaccepting ? "Quotation marked as not accepted; it is back to sent." : `Quotation marked ${status}.`);
      setConfirmUnaccept(false);
      reload();
    } catch (e) {
      toast.error((e as ApiError).field("status") ?? (e as ApiError).message);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    try {
      await api.delete(`/quotations/${q!.id}`);
      toast.success(`Quotation ${q!.quotation_number} deleted.`);
      router.push(quotationsListUrl());
    } catch (e) {
      toast.error((e as ApiError).message);
      setBusy(null);
      setConfirmDelete(false);
    }
  }

  const editable = q.can.update && !["accepted", "cancelled"].includes(q.status);

  return (
    <>
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link
            href="/quotations"
            onClick={(e) => {
              // Back to the page and filters the list was left on
              e.preventDefault();
              router.push(quotationsListUrl());
            }}
            className="rounded-md p-1.5 text-neutral-500 hover:bg-neutral-100"
            aria-label="Back to quotations"
          >
            <Icon name="chevronLeft" />
          </Link>
          <h1 className="text-xl font-semibold text-ink">{q.quotation_number}</h1>
          <StatusBadge status={q.status} />
          {q.lead_id && CRM_ROLES.includes(role ?? "") && (
            <button type="button" onClick={() => openLead(q.lead_id!)} className={buttonClass("ghost", "sm")}>
              <Icon name="users" className="h-3.5 w-3.5" />
              CRM lead
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {q.next_statuses.map((status) =>
            q.status === "accepted" && status === "sent" ? (
              // Undoes an acceptance made by mistake; confirmed first
              <Button key={status} variant="secondary" size="sm" disabled={busy !== null} onClick={() => setConfirmUnaccept(true)}>
                <Icon name="x" className="h-3.5 w-3.5" />
                Mark as not accepted
              </Button>
            ) : (
              <Button key={status} variant={STATUS_ACTIONS[status].variant} size="sm" loading={busy === status} disabled={busy !== null} onClick={() => changeStatus(status)}>
                {STATUS_ACTIONS[status].label}
              </Button>
            ),
          )}
          {editable && (
            <Link href={`/quotations/${q.id}/edit`} className={buttonClass("secondary", "sm")}>
              <Icon name="pencil" className="h-3.5 w-3.5" />
              Edit
            </Link>
          )}
          <Button variant="secondary" size="sm" onClick={() => printQuotation("plain", q.quotation_number)} title="Print on letterhead paper (artwork not printed)">
            <Icon name="printer" className="h-3.5 w-3.5" />
            Print
          </Button>
          <Button variant="secondary" size="sm" onClick={() => printQuotation("letterhead", q.quotation_number)} title="Save as PDF with the letterhead">
            <Icon name="download" className="h-3.5 w-3.5" />
            Save PDF
          </Button>
          {q.can.delete && (
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(true)} className="text-ink hover:bg-ink hover:text-paper">
              <Icon name="trash" className="h-3.5 w-3.5" />
              Delete
            </Button>
          )}
        </div>
      </div>

      {q.notes && (
        <div className="no-print mx-auto mb-4 max-w-[210mm]">
          <Alert tone="info">
            <span className="font-medium">Internal notes:</span> <span className="whitespace-pre-line">{q.notes}</span>
          </Alert>
        </div>
      )}

      {q.lead && (
        <div className="no-print mx-auto mb-4 flex max-w-[210mm] flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-neutral-200 bg-paper px-4 py-2">
          <span className="text-sm text-neutral-600">
            Lead: <span className="font-medium text-ink">{q.lead.company_name}</span>
            {q.lead.source && <span className="text-neutral-500"> · {q.lead.source}</span>}
          </span>
          <div className="min-w-0 flex-1">
            <LeadQualityControl leadId={q.lead.id} compact />
          </div>
          {q.status === "accepted" && (
            <span className="text-xs text-neutral-500">
              At acceptance: <span className={qualityMeta(q.lead_quality_at_close).text}>{qualityMeta(q.lead_quality_at_close).label}</span>
            </span>
          )}
        </div>
      )}

      <QuotationDocument quotation={q} company={lookups?.company} />

      {/* Not printed: payments are internal. Shown while payable, or once anything has been received. */}
      {can("payments.record") && (!["rejected", "cancelled"].includes(q.status) || Number(q.payment.paid) > 0) && (
        <div id="payments" className="no-print mx-auto mt-6 max-w-[210mm] scroll-mt-20">
          <PaymentsPanel quotationId={q.id} currency={q.currency} onChange={reload} />
        </div>
      )}

      <ConfirmDialog
        open={confirmUnaccept}
        title="Mark as not accepted?"
        message={`${q.quotation_number} goes back to Sent. It stops counting as a closing in Business Reports until it is accepted again. This is recorded in the activity log.`}
        confirmLabel="Mark as not accepted"
        loading={busy === "sent"}
        onConfirm={() => changeStatus("sent")}
        onClose={() => setConfirmUnaccept(false)}
      />
      <ConfirmDialog
        open={confirmDelete}
        title="Delete quotation?"
        message={`${q.quotation_number} for ${q.client_name} will be removed from all lists. This is recorded in the activity log.`}
        confirmLabel="Delete"
        loading={busy === "delete"}
        onConfirm={remove}
        onClose={() => setConfirmDelete(false)}
      />
    </>
  );
}
