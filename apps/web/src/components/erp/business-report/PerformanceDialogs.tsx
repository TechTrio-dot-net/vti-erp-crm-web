"use client";

import { useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Download, ExternalLink, Pencil, Plus, Trash2 } from "lucide-react";
import { api, apiDownload } from "@/lib/api";
import { useCrmUi } from "@/store/crm";
import { CHANNEL_LABELS, rupees, type ClosingRow, type ManualChannel, type PerformanceOptions, type PerformanceRow, type ReportPeriod } from "@/lib/erp/salesPerformance";
import { LoadingBlock, selectCls, textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const withBdm = (query: string, id: string | null) => {
  const q = new URLSearchParams(query);
  if (id) q.set("bdm", id);
  return q.toString();
};

/** Every deal behind a BDM's Total Closing (or the grand total), with a link to the quotation or the CRM lead */
export function ClosingsDialog({ target, query, canManage, options, period, onClose }: {
  target: { id: string | null; name: string; edit?: boolean } | null;
  query: string;
  canManage: boolean;
  options: PerformanceOptions;
  period: ReportPeriod;
  onClose: () => void;
}) {
  const openLead = useCrmUi((s) => s.openLead);
  const [editing, setEditing] = useState<ClosingRow | null>(null);
  // A closing won outside calls and quotations: "new" to add one, or the row being changed / removed
  const [manual, setManual] = useState<ClosingRow | "new" | null>(null);
  const [removing, setRemoving] = useState<ClosingRow | null>(null);
  const [busy, setBusy] = useState(false);
  const qs = target ? withBdm(query, target.id) : "";
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["sales-performance", "closings", qs],
    queryFn: () => api<{ data: ClosingRow[] }>(`/v1/sales-performance/closings?${qs}`).then((r) => r.data),
    enabled: !!target,
  });
  const total = (data ?? []).reduce((n, r) => n + r.amount, 0);

  async function exportCsv() {
    if (busy) return;
    setBusy(true);
    try {
      await apiDownload(`/v1/sales-performance/export?${qs}&kind=closings&format=csv`, "business-report-closings.csv");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Closings · {target?.name}</DialogTitle>
          <DialogDescription>{data ? `${data.length} deal${data.length === 1 ? "" : "s"} · ${rupees(total)} (excl. GST)` : "Every deal counted in this total"}</DialogDescription>
        </DialogHeader>
        {canManage && target?.edit && (
          <p className="text-xs text-muted-foreground">
            Closings won on WhatsApp, in an offline meeting or elsewhere can be added here. Quotation deals change on the quotation; call-log deals with Correct.
          </p>
        )}
        <div className="flex justify-end gap-2">
          {canManage && <Button size="sm" onClick={() => setManual("new")}><Plus />Add closing</Button>}
          <Button size="sm" variant="outline" onClick={exportCsv} disabled={busy || !data?.length}><Download />{busy ? "Preparing…" : "Download CSV"}</Button>
        </div>
        {isError ? <p className="text-sm text-destructive">{(error as Error).message}</p> : isLoading || !data ? <LoadingBlock rows={4} /> : data.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">No closings in this period</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-xs text-muted-foreground text-left">
                  <th className="py-2 pr-3">Client</th>
                  <th className="py-2 pr-3">Contact</th>
                  <th className="py-2 pr-3">Service</th>
                  <th className="py-2 pr-3 text-right">Amount</th>
                  <th className="py-2 pr-3">Closed</th>
                  <th className="py-2 pr-3">Source</th>
                  <th className="py-2 pr-3">Payment</th>
                  {!target?.id && <th className="py-2 pr-3">BDM</th>}
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {data.map((r) => (
                  <tr key={`${r.source}-${r.id}`} className="border-b border-border/50 align-top">
                    <td className="py-2 pr-3">
                      <p className="font-semibold">{r.client_name ?? "—"}</p>
                      {r.company_name && r.company_name !== r.client_name && <p className="text-xs text-muted-foreground">{r.company_name}</p>}
                      {r.remarks && <p className="text-xs text-muted-foreground line-clamp-2" title={r.remarks}>{r.remarks}</p>}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">{r.contact_number ?? "—"}</td>
                    <td className="py-2 pr-3">{r.services ?? "—"}</td>
                    <td className="py-2 pr-3 text-right tabular-nums font-semibold">{rupees(r.amount)}</td>
                    <td className="py-2 pr-3 whitespace-nowrap text-xs">{fmt(r.closed_at)}</td>
                    <td className="py-2 pr-3 text-xs">
                      {r.source === "quotation" ? <span className="badge badge-blue">Quotation</span> : r.source === "manual" ? <span className="badge badge-purple">{CHANNEL_LABELS[r.channel ?? "other"]}</span> : <span className="badge badge-yellow">CRM Call Log</span>}
                      {r.source === "manual" && <p className="mt-1 text-muted-foreground">Added manually</p>}
                      {r.quotation_number && <p className="mt-1 text-muted-foreground">{r.quotation_number}</p>}
                    </td>
                    <td className="py-2 pr-3 text-xs capitalize">{r.payment_status}</td>
                    {!target?.id && <td className="py-2 pr-3 text-xs">{r.owner_name ?? "—"}</td>}
                    <td className="py-2 whitespace-nowrap">
                      {r.quotation_id ? (
                        <Link href={`/quotations/${r.quotation_id}`} className="inline-flex items-center gap-1 text-xs font-medium hover:underline"><ExternalLink className="size-3.5" />Quotation</Link>
                      ) : r.lead_id ? (
                        <button type="button" className="inline-flex items-center gap-1 text-xs font-medium hover:underline" onClick={() => openLead(r.lead_id!)}><ExternalLink className="size-3.5" />Lead</button>
                      ) : null}
                      {canManage && r.source === "crm" && (
                        <button type="button" className="ml-2 inline-flex items-center gap-1 text-xs font-medium hover:underline" onClick={() => setEditing(r)}><Pencil className="size-3.5" />Correct</button>
                      )}
                      {canManage && r.source === "manual" && (
                        <>
                          <button type="button" className="inline-flex items-center gap-1 text-xs font-medium hover:underline" onClick={() => setManual(r)}><Pencil className="size-3.5" />Edit</button>
                          <button type="button" className="ml-2 inline-flex items-center gap-1 text-xs font-medium text-destructive hover:underline" onClick={() => setRemoving(r)}><Trash2 className="size-3.5" />Remove</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <CorrectClosingDialog closing={editing} onClose={() => setEditing(null)} />
        <ManualClosingDialog
          closing={manual}
          ownerId={target?.id ?? null}
          day={period.to < options.today ? period.to : options.today}
          options={options}
          onClose={() => setManual(null)}
        />
        <RemoveClosingDialog closing={removing} onClose={() => setRemoving(null)} />
      </DialogContent>
    </Dialog>
  );
}

const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(iso));

/** Add or change a closing won on WhatsApp, in an offline meeting or elsewhere */
function ManualClosingDialog({ closing, ownerId, day, options, onClose }: { closing: ClosingRow | "new" | null; ownerId: string | null; day: string; options: PerformanceOptions; onClose: () => void }) {
  const row = closing && closing !== "new" ? closing : null;
  return (
    <Dialog open={!!closing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{row ? "Edit closing" : "Add closing"}</DialogTitle>
          <DialogDescription>For business won on WhatsApp, in an offline meeting or elsewhere. It counts in the Business Report and every change is audit-logged.</DialogDescription>
        </DialogHeader>
        {closing && <ManualClosingForm key={row?.id ?? "new"} row={row} ownerId={row?.owner_id ?? ownerId} day={row ? dayOf(row.closed_at) : day} options={options} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function ManualClosingForm({ row, ownerId, day, options, onClose }: { row: ClosingRow | null; ownerId: string | null; day: string; options: PerformanceOptions; onClose: () => void }) {
  const qc = useQueryClient();
  const people = options.employees.filter((e) => e.active || e.id === ownerId);
  const [f, setF] = useState({
    owner_id: ownerId ?? "",
    closed_on: day,
    amount: row ? String(row.amount) : "",
    channel: (row?.channel ?? "whatsapp") as ManualChannel,
    client_name: row?.client_name ?? "",
    company_name: row?.company_name ?? "",
    contact_number: row?.contact_number ?? "",
    service_id: row?.service_id ?? "",
    payment_status: row && ["paid", "partial", "unpaid"].includes(row.payment_status) ? row.payment_status : "",
    remarks: row?.remarks ?? "",
    reason: "",
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF((v) => ({ ...v, [k]: e.target.value }));
  const save = useMutation({
    mutationFn: () => {
      const body = JSON.stringify({ ...f, amount: Number(f.amount), service_id: f.service_id || null, payment_status: f.payment_status || null });
      return row
        ? api(`/v1/sales-performance/manual-closings/${row.id}`, { method: "PATCH", body })
        : api("/v1/sales-performance/manual-closings", { method: "POST", body });
    },
    onSuccess: () => {
      toast.success(row ? "Closing updated" : "Closing added");
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const ready = f.owner_id && f.closed_on && Number(f.amount) > 0 && f.client_name.trim() && (!row || f.reason.trim());
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="mc-owner">BDM *</Label>
          <select id="mc-owner" className={`${selectCls} w-full`} value={f.owner_id} onChange={set("owner_id")}>
            <option value="">Choose…</option>
            {people.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        </div>
        <div className="space-y-1.5"><Label htmlFor="mc-date">Closing date *</Label><Input id="mc-date" type="date" max={options.today} value={f.closed_on} onChange={set("closed_on")} /></div>
        <div className="space-y-1.5"><Label htmlFor="mc-amount">Amount (₹, excl. GST) *</Label><Input id="mc-amount" type="number" min={1} value={f.amount} onChange={set("amount")} /></div>
        <div className="space-y-1.5">
          <Label htmlFor="mc-channel">Won through *</Label>
          <select id="mc-channel" className={`${selectCls} w-full`} value={f.channel} onChange={set("channel")}>
            {(Object.keys(CHANNEL_LABELS) as ManualChannel[]).map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
          </select>
        </div>
        <div className="space-y-1.5"><Label htmlFor="mc-client">Client name *</Label><Input id="mc-client" value={f.client_name} onChange={set("client_name")} /></div>
        <div className="space-y-1.5"><Label htmlFor="mc-company">Company</Label><Input id="mc-company" value={f.company_name} onChange={set("company_name")} /></div>
        <div className="space-y-1.5"><Label htmlFor="mc-phone">Contact number</Label><Input id="mc-phone" value={f.contact_number} onChange={set("contact_number")} /></div>
        <div className="space-y-1.5">
          <Label htmlFor="mc-service">Service</Label>
          <select id="mc-service" className={`${selectCls} w-full`} value={f.service_id} onChange={set("service_id")}>
            <option value="">Not specified</option>
            {options.services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mc-payment">Payment status</Label>
          <select id="mc-payment" className={`${selectCls} w-full`} value={f.payment_status} onChange={set("payment_status")}>
            <option value="">Not recorded</option><option value="paid">Paid</option><option value="partial">Partially paid</option><option value="unpaid">Unpaid</option>
          </select>
        </div>
        <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="mc-remarks">Remarks</Label><textarea id="mc-remarks" rows={2} className={textareaCls} value={f.remarks} onChange={set("remarks")} /></div>
        {row && <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="mc-reason">Reason for the change *</Label><Input id="mc-reason" value={f.reason} onChange={set("reason")} /></div>}
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={save.isPending || !ready}>{save.isPending ? "Saving…" : row ? "Save changes" : "Add closing"}</Button>
      </DialogFooter>
    </>
  );
}

function RemoveClosingDialog({ closing, onClose }: { closing: ClosingRow | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const remove = useMutation({
    mutationFn: () => api(`/v1/sales-performance/manual-closings/${closing!.id}`, { method: "DELETE", body: JSON.stringify({ reason }) }),
    onSuccess: () => {
      toast.success("Closing removed");
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
      setReason("");
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Dialog open={!!closing} onOpenChange={(o) => { if (!o) { setReason(""); onClose(); } }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove closing</DialogTitle>
          <DialogDescription>{closing?.client_name} · {rupees(closing?.amount)}. It stops counting in every report; the audit trail keeps it.</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5"><Label htmlFor="rm-reason">Reason *</Label><Input id="rm-reason" value={reason} onChange={(e) => setReason(e.target.value)} /></div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="destructive" onClick={() => remove.mutate()} disabled={remove.isPending || !reason.trim()}>{remove.isPending ? "Removing…" : "Remove"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CorrectClosingDialog({ closing, onClose }: { closing: ClosingRow | null; onClose: () => void }) {
  return (
    <Dialog open={!!closing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Correct closing</DialogTitle>
          <DialogDescription>{closing?.client_name} · the change and its reason are kept in the audit trail</DialogDescription>
        </DialogHeader>
        {closing && <CorrectClosingForm key={closing.id} closing={closing} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function CorrectClosingForm({ closing, onClose }: { closing: ClosingRow; onClose: () => void }) {
  const qc = useQueryClient();
  const [amount, setAmount] = useState(String(closing.amount));
  const [payment, setPayment] = useState(["paid", "partial", "unpaid"].includes(closing.payment_status) ? closing.payment_status : "");
  const [remarks, setRemarks] = useState(closing.remarks ?? "");
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: () =>
      api(`/v1/sales-performance/closings/${closing.id}`, { method: "PATCH", body: JSON.stringify({ amount: Number(amount), payment_status: payment || null, remarks, reason }) }),
    onSuccess: () => {
      toast.success("Closing corrected");
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <>
      <div className="space-y-3">
        <div className="space-y-1.5"><Label>Closing amount (₹, excl. GST)</Label><Input type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} /></div>
        <div className="space-y-1.5">
          <Label>Payment status</Label>
          <select className={`${selectCls} w-full`} value={payment} onChange={(e) => setPayment(e.target.value)}>
            <option value="">Not recorded</option><option value="paid">Paid</option><option value="partial">Partially paid</option><option value="unpaid">Unpaid</option>
          </select>
        </div>
        <div className="space-y-1.5"><Label>Closing remarks</Label><textarea rows={2} className={textareaCls} value={remarks} onChange={(e) => setRemarks(e.target.value)} /></div>
        <div className="space-y-1.5"><Label>Reason for the correction *</Label><Input value={reason} onChange={(e) => setReason(e.target.value)} /></div>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={save.isPending || !reason.trim()}>{save.isPending ? "Saving…" : "Save correction"}</Button>
      </DialogFooter>
    </>
  );
}

/** Why the target was not achieved: the BDM's own (or management on their behalf) */
export function ReasonDialog({ row, period, options, onClose }: { row: PerformanceRow | null; period: ReportPeriod; options: PerformanceOptions; onClose: () => void }) {
  return (
    <Dialog open={!!row} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Reason for not achieving the target</DialogTitle>
          <DialogDescription>
            {row?.name} · {period.label}
            {row && row.user_id !== options.user_id ? " · recorded on their behalf (audit-logged)" : ""}
          </DialogDescription>
        </DialogHeader>
        {row && <ReasonForm key={`${row.user_id}:${period.periodStart}`} row={row} period={period} options={options} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function ReasonForm({ row, period, options, onClose }: { row: PerformanceRow; period: ReportPeriod; options: PerformanceOptions; onClose: () => void }) {
  const qc = useQueryClient();
  const [code, setCode] = useState(row.reason_code ?? "");
  const [details, setDetails] = useState(row.reason_details ?? "");
  const save = useMutation({
    mutationFn: () =>
      api("/v1/sales-performance/reasons", {
        method: "POST",
        body: JSON.stringify({ user_id: row.user_id, period_type: period.basis, period_start: period.periodStart, reason_code: code, details }),
      }),
    onSuccess: () => {
      toast.success("Reason saved");
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <>
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label>Reason</Label>
          <select className={`${selectCls} w-full`} value={code} onChange={(e) => setCode(e.target.value)} aria-label="Reason">
            <option value="">Choose a reason</option>
            {options.reasons.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label>Explanation {code === "other" ? "*" : "(optional)"}</Label>
          <textarea rows={3} className={textareaCls} value={details} onChange={(e) => setDetails(e.target.value)} placeholder="What happened with your leads and clients" />
        </div>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={save.isPending || !code || (code === "other" && !details.trim())}>{save.isPending ? "Saving…" : "Submit reason"}</Button>
      </DialogFooter>
    </>
  );
}

type Remark = { id: string; period_type: string; period_start: string; reason_label: string; details: string | null; updated_at: string; reviewed_at: string | null; review_note: string | null; submitted_by_name: string | null };

/** The reasons under a week or month: the period's own and each day's */
export function RemarksDialog({ row, query, onClose }: { row: PerformanceRow | null; query: string; onClose: () => void }) {
  const qs = row ? withBdm(query, row.user_id) : "";
  const { data, isLoading } = useQuery({
    queryKey: ["sales-performance", "remarks", qs],
    queryFn: () => api<{ data: Remark[] }>(`/v1/sales-performance/reasons?${qs}`).then((r) => r.data),
    enabled: !!row,
  });
  return (
    <Dialog open={!!row} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Reasons and daily remarks · {row?.name}</DialogTitle>
          <DialogDescription>Everything submitted for this period</DialogDescription>
        </DialogHeader>
        {isLoading || !data ? <LoadingBlock rows={3} /> : data.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">No reasons submitted</p> : (
          <ul className="divide-y divide-border">
            {data.map((r) => (
              <li key={r.id} className="py-2.5 text-sm">
                <p className="font-semibold">{r.reason_label}<span className="ml-2 badge badge-gray capitalize">{r.period_type} · {r.period_start}</span></p>
                {r.details && <p className="text-muted-foreground whitespace-pre-wrap">{r.details}</p>}
                <p className="text-xs text-muted-foreground mt-0.5">{r.submitted_by_name ?? "—"} · {fmt(r.updated_at)}{r.reviewed_at ? ` · reviewed${r.review_note ? `: ${r.review_note}` : ""}` : ""}</p>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ReviewReasonButton({ reasonId, name }: { reasonId: string; name: string }) {
  const qc = useQueryClient();
  const review = useMutation({
    mutationFn: () => api(`/v1/sales-performance/reasons/${reasonId}/review`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: () => {
      toast.success(`${name}'s reason marked reviewed`);
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return <Button size="sm" variant="outline" onClick={() => review.mutate()} disabled={review.isPending}>Mark reason reviewed</Button>;
}
