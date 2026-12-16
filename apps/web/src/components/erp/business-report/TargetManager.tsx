"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { mondayOf, rupees, type PerformanceOptions, type TargetPeriod } from "@/lib/erp/salesPerformance";
import { LoadingBlock, selectCls, textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Target = { id: string; user_id: string; user_name: string; period_type: TargetPeriod; period_start: string; period_end: string; amount: number; remarks: string | null; updated_at: string; updated_by_name: string | null; changes: number };
type Audit = { id: string; entity: string; action: string; subject_name: string | null; period_type: string | null; period_start: string | null; previous_amount: number | null; new_amount: number | null; reason: string | null; changed_by_name: string | null; created_at: string; after: Record<string, unknown> | null };

const PERIOD_LABEL: Record<TargetPeriod, string> = { daily: "Daily", weekly: "Weekly", monthly: "Monthly" };
const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const periodText = (type: string | null, start: string | null) => {
  if (!start) return "—";
  const d = new Date(`${start}T00:00:00Z`);
  const day = (x: Date) => x.toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
  if (type === "monthly") return d.toLocaleDateString("en-IN", { timeZone: "UTC", month: "long", year: "numeric" });
  if (type === "weekly") {
    const end = new Date(d);
    end.setUTCDate(end.getUTCDate() + 6);
    return `${day(d)} – ${day(end)}`;
  }
  return day(d);
};

/** Assign daily / weekly / monthly targets to one or many BDMs, see what is set, and the history of every change */
export function TargetManager({ open, onClose, options }: { open: boolean; onClose: () => void; options: PerformanceOptions }) {
  const [view, setView] = useState<"assign" | "list" | "history">("assign");
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Target management</DialogTitle>
          <DialogDescription>Targets are in ₹, excluding GST. Every change is kept in the history with who made it and why.</DialogDescription>
        </DialogHeader>
        <div className="flex gap-1 border-b border-border">
          {([["assign", "Assign target"], ["list", "Current targets"], ["history", "Change history"]] as const).map(([v, label]) => (
            <button key={v} type="button" onClick={() => setView(v)}
              className={`px-3 py-2 text-sm font-medium border-b-2 -mb-px ${view === v ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              {label}
            </button>
          ))}
        </div>
        {view === "assign" ? <AssignForm options={options} onSaved={() => setView("list")} /> : view === "list" ? <TargetList options={options} /> : <History options={options} />}
      </DialogContent>
    </Dialog>
  );
}

function AssignForm({ options, onSaved }: { options: PerformanceOptions; onSaved: () => void }) {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [type, setType] = useState<TargetPeriod>("monthly");
  const [date, setDate] = useState(options.today);
  const [month, setMonth] = useState(options.today.slice(0, 7));
  const [until, setUntil] = useState("");
  const [amount, setAmount] = useState("");
  const [remarks, setRemarks] = useState("");
  const [reason, setReason] = useState("");
  const [needsReason, setNeedsReason] = useState(false);

  const people = useMemo(() => {
    const s = search.trim().toLowerCase();
    return options.assignable.filter((p) => !s || p.name.toLowerCase().includes(s));
  }, [options.assignable, search]);
  const allShown = people.length > 0 && people.every((p) => selected.includes(p.id));
  const toggle = (id: string) => setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  const save = useMutation({
    mutationFn: () =>
      api<{ data: { created: number; updated: number; unchanged: number } }>("/v1/sales-performance/targets", {
        method: "POST",
        body: JSON.stringify({
          user_ids: selected,
          period_type: type,
          date: type === "monthly" ? month : type === "weekly" ? mondayOf(date) : date,
          until_date: type === "daily" && until ? until : null,
          amount: amount === "" ? "" : Number(amount),
          remarks,
          reason,
        }),
      }),
    onSuccess: ({ data }) => {
      toast.success(`Targets saved: ${data.created} new, ${data.updated} changed${data.unchanged ? `, ${data.unchanged} unchanged` : ""}`);
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
      setSelected([]);
      setAmount("");
      setRemarks("");
      setReason("");
      setNeedsReason(false);
      onSaved();
    },
    onError: (e: Error) => {
      if (/reason/i.test(e.message)) setNeedsReason(true);
      toast.error(e.message);
    },
  });

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label>BDMs * <span className="text-muted-foreground font-normal">({selected.length} selected)</span></Label>
          <button type="button" className="text-xs font-medium hover:underline"
            onClick={() => setSelected(allShown ? selected.filter((id) => !people.some((p) => p.id === id)) : [...new Set([...selected, ...people.map((p) => p.id)])])}>
            {allShown ? "Clear shown" : "Select all shown"}
          </button>
        </div>
        <Input placeholder="Search employees" value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="max-h-44 overflow-y-auto rounded-md border border-border divide-y divide-border/60">
          {people.length === 0 ? <p className="p-3 text-sm text-muted-foreground">No employees found</p> : people.map((p) => (
            <label key={p.id} className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-muted/40">
              <input type="checkbox" checked={selected.includes(p.id)} onChange={() => toggle(p.id)} className="accent-primary" />
              <span className="flex-1">{p.name}</span>
              <span className="text-xs text-muted-foreground">{p.role === "SALES" ? "BDM" : p.role.replace(/_/g, " ").toLowerCase()}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label>Target type *</Label>
          <select className={`${selectCls} w-full`} value={type} onChange={(e) => setType(e.target.value as TargetPeriod)} aria-label="Target type">
            <option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option>
          </select>
        </div>
        {type === "monthly" ? (
          <div className="space-y-1.5"><Label>Month *</Label><Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></div>
        ) : (
          <div className="space-y-1.5">
            <Label>{type === "weekly" ? "Any day in the week *" : "Date *"}</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            {type === "weekly" && date && <p className="text-xs text-muted-foreground">{periodText("weekly", mondayOf(date))}</p>}
          </div>
        )}
        {type === "daily" && (
          <div className="space-y-1.5">
            <Label>Repeat each day until</Label>
            <Input type="date" value={until} min={date} onChange={(e) => setUntil(e.target.value)} />
            <p className="text-xs text-muted-foreground">Optional · up to 92 days</p>
          </div>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5"><Label>Target amount (₹) *</Label><Input type="number" min={0} step="1" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="e.g. 50000" /></div>
        <div className="space-y-1.5"><Label>Remarks</Label><Input value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="Optional" /></div>
      </div>
      <div className="space-y-1.5">
        <Label>Reason for change {needsReason ? "*" : "(needed when changing an existing target)"}</Label>
        <textarea rows={2} className={textareaCls} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="flex justify-end">
        <Button type="submit" disabled={save.isPending || !selected.length || amount === ""}>{save.isPending ? "Saving…" : `Save target${selected.length > 1 ? `s for ${selected.length} BDMs` : ""}`}</Button>
      </div>
    </form>
  );
}

function TargetList({ options }: { options: PerformanceOptions }) {
  const qc = useQueryClient();
  const [bdm, setBdm] = useState("");
  const [type, setType] = useState("");
  const [removing, setRemoving] = useState<Target | null>(null);
  const [reason, setReason] = useState("");
  const qs = new URLSearchParams({ ...(bdm ? { bdm } : {}), ...(type ? { period_type: type } : {}) }).toString();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["sales-performance", "targets", qs],
    queryFn: () => api<{ data: Target[] }>(`/v1/sales-performance/targets?${qs}`).then((r) => r.data),
  });
  const remove = useMutation({
    mutationFn: () => api(`/v1/sales-performance/targets/${removing!.id}?reason=${encodeURIComponent(reason)}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success("Target removed");
      qc.invalidateQueries({ queryKey: ["sales-performance"] });
      setRemoving(null);
      setReason("");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <select className={selectCls} value={bdm} onChange={(e) => setBdm(e.target.value)} aria-label="BDM">
          <option value="">All employees</option>
          {options.assignable.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select className={selectCls} value={type} onChange={(e) => setType(e.target.value)} aria-label="Target type">
          <option value="">All types</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option>
        </select>
      </div>
      {isError ? <p className="text-sm text-destructive">{(error as Error).message}</p> : isLoading || !data ? <LoadingBlock rows={4} /> : data.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">No targets assigned yet</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="border-b border-border text-left text-xs text-muted-foreground"><th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Type</th><th className="py-2 pr-3">Period</th><th className="py-2 pr-3 text-right">Target</th><th className="py-2 pr-3">Last change</th><th /></tr></thead>
            <tbody>
              {data.map((t) => (
                <tr key={t.id} className="border-b border-border/50">
                  <td className="py-2 pr-3 font-medium">{t.user_name}{t.remarks && <p className="text-xs text-muted-foreground font-normal">{t.remarks}</p>}</td>
                  <td className="py-2 pr-3">{PERIOD_LABEL[t.period_type]}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">{periodText(t.period_type, t.period_start)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums font-semibold">{rupees(t.amount)}</td>
                  <td className="py-2 pr-3 text-xs text-muted-foreground">{t.updated_by_name ?? "—"} · {fmt(t.updated_at)}{t.changes ? ` · ${t.changes} change${t.changes === 1 ? "" : "s"}` : ""}</td>
                  <td className="py-2 text-right"><Button size="sm" variant="ghost" aria-label={`Remove ${t.user_name}'s target`} onClick={() => setRemoving(t)}><Trash2 /></Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {removing && (
        <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2">
          <p className="text-sm">Remove <b>{removing.user_name}</b>&apos;s {PERIOD_LABEL[removing.period_type].toLowerCase()} target of {rupees(removing.amount)} for {periodText(removing.period_type, removing.period_start)}?</p>
          <Input placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setRemoving(null); setReason(""); }}>Cancel</Button>
            <Button size="sm" variant="destructive" disabled={!reason.trim() || remove.isPending} onClick={() => remove.mutate()}>{remove.isPending ? "Removing…" : "Remove target"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function History({ options }: { options: PerformanceOptions }) {
  const [bdm, setBdm] = useState("");
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["sales-performance", "audit", bdm],
    queryFn: () => api<{ data: Audit[] }>(`/v1/sales-performance/audit${bdm ? `?bdm=${bdm}` : ""}`).then((r) => r.data),
  });
  const what = (a: Audit) => (a.entity === "target" ? `${a.period_type ?? ""} target` : a.entity === "reason" ? "reason" : "closing");
  return (
    <div className="space-y-3">
      <select className={selectCls} value={bdm} onChange={(e) => setBdm(e.target.value)} aria-label="Employee">
        <option value="">All employees</option>
        {options.assignable.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {isError ? <p className="text-sm text-destructive">{(error as Error).message}</p> : isLoading || !data ? <LoadingBlock rows={4} /> : data.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">No changes recorded yet</p>
      ) : (
        <ul className="divide-y divide-border">
          {data.map((a) => (
            <li key={a.id} className="py-2.5 text-sm">
              <p>
                <b>{a.changed_by_name ?? "System"}</b> {a.action} {a.subject_name ? <>{a.subject_name}&apos;s </> : ""}{what(a)}
                {a.period_start && <span className="text-muted-foreground"> · {periodText(a.period_type, a.period_start)}</span>}
              </p>
              {(a.previous_amount !== null || a.new_amount !== null) && (
                <p className="text-xs tabular-nums">{a.previous_amount !== null ? rupees(a.previous_amount) : "—"} → {a.new_amount !== null ? rupees(a.new_amount) : "removed"}</p>
              )}
              {a.reason && <p className="text-xs text-muted-foreground">Reason: {a.reason}</p>}
              <p className="text-xs text-muted-foreground">{fmt(a.created_at)}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
