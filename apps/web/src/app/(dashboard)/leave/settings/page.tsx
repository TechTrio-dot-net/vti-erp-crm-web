"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Plus, Save, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { WEEKDAYS, shortDay, type LeaveBalance } from "@/lib/leave";
import { useMe } from "@/lib/erp/me";
import { ErrorState, LoadingBlock, PageHeader, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type LeaveType = { id: string; code: string; name: string; isPaid: boolean; annualQuota: number | null; allowHalfDay: boolean; requiresDocument: boolean; active: boolean; sortOrder: number };
type Settings = { year: number; types: LeaveType[]; holidays: Array<{ id: string; date: string; name: string }>; policy: { weeklyOffs: number[]; maxBackdateDays: number; maxAdvanceDays: number; unpaidFrom: string | null } };

const thisYear = new Date().getFullYear();

function Section({ title, subtitle, children, actions }: { title: string; subtitle?: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="card">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
        <div className="flex-1 min-w-0"><p className="text-[15px] font-semibold">{title}</p>{subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}</div>
        {actions}
      </div>
      <div className="p-5">{children}</div>
    </section>
  );
}

function TypeRow({ type, onSave, saving }: { type: LeaveType; onSave: (id: string, values: Partial<LeaveType>) => void; saving: boolean }) {
  const [draft, setDraft] = useState(type);
  const [base, setBase] = useState(type);
  if (base !== type) { setBase(type); setDraft(type); }
  const changed = JSON.stringify(draft) !== JSON.stringify(type);
  const check = (key: "isPaid" | "allowHalfDay" | "requiresDocument" | "active", label: string) => (
    <label className="flex items-center gap-1.5 text-sm whitespace-nowrap"><input type="checkbox" checked={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })} />{label}</label>
  );
  return (
    <li className={`grid gap-3 py-3 md:grid-cols-[1.4fr_8rem_1fr_auto] md:items-center ${draft.active ? "" : "opacity-60"}`}>
      <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} aria-label="Leave type name" />
      <div className="flex items-center gap-1.5">
        <Input type="number" min={0} max={365} step={0.5} value={draft.annualQuota ?? ""} placeholder="No limit" onChange={(e) => setDraft({ ...draft, annualQuota: e.target.value === "" ? null : Number(e.target.value) })} aria-label={`${type.name} days a year`} />
        <span className="text-xs text-muted-foreground whitespace-nowrap">/ year</span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">{check("isPaid", "Paid")}{check("allowHalfDay", "Half day")}{check("requiresDocument", "Document required")}{check("active", "Active")}</div>
      <Button size="sm" disabled={!changed || saving || !draft.name.trim()} onClick={() => onSave(type.id, { name: draft.name, annualQuota: draft.annualQuota, isPaid: draft.isPaid, allowHalfDay: draft.allowHalfDay, requiresDocument: draft.requiresDocument, active: draft.active })}>
        <Save className="size-3.5" />Save
      </Button>
    </li>
  );
}

function Entitlements({ types }: { types: LeaveType[] }) {
  const queryClient = useQueryClient();
  const [userId, setUserId] = useState("");
  const [year, setYear] = useState(thisYear);
  const people = useQuery({ queryKey: ["leave", "employees"], queryFn: () => api<Array<{ id: string; name: string; department: string | null }>>("/leave/employees") });
  const balances = useQuery({
    queryKey: ["leave", "balances", userId, year],
    queryFn: () => api<{ balances: LeaveBalance[] }>(`/leave/balances?userId=${userId}&year=${year}`),
    enabled: !!userId,
  });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [draftFor, setDraftFor] = useState(`${userId}:${year}`);
  if (draftFor !== `${userId}:${year}`) { setDraftFor(`${userId}:${year}`); setDraft({}); }
  const save = useMutation({
    mutationFn: ({ leaveTypeId, allocated }: { leaveTypeId: string; allocated: string }) =>
      api("/leave/balances", { method: "PUT", body: JSON.stringify({ userId, leaveTypeId, year, allocated: allocated === "" ? null : Number(allocated) }) }),
    onSuccess: () => { toast.success("Entitlement saved"); queryClient.invalidateQueries({ queryKey: ["leave"] }); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Section title="Employee entitlements" subtitle="Leave blank to follow the leave type's yearly entitlement.">
      <div className="flex flex-wrap gap-2 mb-4">
        <select className={`${selectCls} min-w-56`} value={userId} onChange={(e) => setUserId(e.target.value)} aria-label="Employee">
          <option value="">Choose an employee…</option>
          {people.data?.map((p) => <option key={p.id} value={p.id}>{p.name}{p.department ? ` · ${p.department}` : ""}</option>)}
        </select>
        <select className={selectCls} value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Year">
          {[thisYear - 1, thisYear, thisYear + 1].map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>
      {!userId ? <p className="text-sm text-muted-foreground">Choose an employee to see and change their leave entitlement.</p> : balances.isLoading ? <LoadingBlock rows={3} /> : (
        <ul className="divide-y divide-border/60">
          {balances.data?.balances.map((b) => {
            const type = types.find((t) => t.id === b.leaveTypeId);
            const value = draft[b.leaveTypeId] ?? "";
            return (
              <li key={b.leaveTypeId} className="grid gap-2 py-2.5 sm:grid-cols-[1fr_9rem_auto] sm:items-center">
                <div>
                  <p className="font-medium">{b.name}</p>
                  <p className="text-xs text-muted-foreground">{b.tracked ? `${b.allocated} allowed · ${b.used} taken · ${b.pending} pending · ${b.available} available` : `No limit · ${b.used} taken`}</p>
                </div>
                <Input type="number" min={0} max={365} step={0.5} value={value} placeholder={type?.annualQuota != null ? `Default ${type.annualQuota}` : "No limit"} onChange={(e) => setDraft({ ...draft, [b.leaveTypeId]: e.target.value })} aria-label={`${b.name} entitlement`} />
                <div className="flex gap-1.5">
                  <Button size="sm" disabled={save.isPending || value === ""} onClick={() => save.mutate({ leaveTypeId: b.leaveTypeId, allocated: value })}>Set</Button>
                  <Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => save.mutate({ leaveTypeId: b.leaveTypeId, allocated: "" })}>Default</Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/** HR's leave configuration: leave types and entitlements, weekly offs, holidays, and per-employee entitlements */
export default function LeaveSettingsPage() {
  const queryClient = useQueryClient();
  const me = useMe();
  const allowed = me.can("leave.settings");
  const [year, setYear] = useState(thisYear);
  const { data, isLoading, isError, error } = useQuery({ queryKey: ["leave", "settings", year], queryFn: () => api<Settings>(`/leave/settings?year=${year}`), enabled: allowed });
  const [policy, setPolicy] = useState<Settings["policy"] | null>(null);
  const [policyFrom, setPolicyFrom] = useState<Settings | undefined>(undefined);
  if (data && data !== policyFrom) { setPolicyFrom(data); setPolicy(data.policy); }
  const [holiday, setHoliday] = useState({ date: "", name: "" });
  const [adding, setAdding] = useState(false);
  const [newType, setNewType] = useState({ name: "", annualQuota: "", isPaid: true });
  const [removing, setRemoving] = useState<{ id: string; name: string; date: string } | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["leave"] });
  const onError = (e: Error) => toast.error(e.message);
  const savePolicy = useMutation({ mutationFn: () => api("/leave/settings/policy", { method: "PUT", body: JSON.stringify(policy) }), onSuccess: () => { toast.success("Leave policy saved"); refresh(); }, onError });
  const saveType = useMutation({ mutationFn: ({ id, values }: { id: string; values: Partial<LeaveType> }) => api(`/leave/types/${id}`, { method: "PUT", body: JSON.stringify(values) }), onSuccess: () => { toast.success("Leave type saved"); refresh(); }, onError });
  const addType = useMutation({
    mutationFn: () => api("/leave/types", { method: "POST", body: JSON.stringify({ name: newType.name, annualQuota: newType.annualQuota === "" ? null : Number(newType.annualQuota), isPaid: newType.isPaid, sortOrder: (data?.types.length ?? 0) + 1 }) }),
    onSuccess: () => { toast.success("Leave type added"); setAdding(false); setNewType({ name: "", annualQuota: "", isPaid: true }); refresh(); },
    onError,
  });
  const addHoliday = useMutation({ mutationFn: () => api("/leave/holidays", { method: "POST", body: JSON.stringify(holiday) }), onSuccess: () => { toast.success("Holiday added"); setHoliday({ date: "", name: "" }); refresh(); }, onError });
  const removeHoliday = useMutation({ mutationFn: (id: string) => api(`/leave/holidays/${id}`, { method: "DELETE" }), onSuccess: () => { toast.success("Holiday removed"); setRemoving(null); refresh(); }, onError });

  if (me.isLoading) return <div className="page"><LoadingBlock rows={6} /></div>;
  if (!allowed) return <div className="page"><ErrorState message="Leave Settings is for HR" /></div>;
  if (isError) return <div className="page"><ErrorState message={(error as Error).message} /></div>;

  return (
    <div className="page space-y-6">
      <PageHeader title="Leave Settings" subtitle="Leave types, yearly entitlements, weekly offs and holidays. Changes apply to new applications." />
      {isLoading || !data || !policy ? <LoadingBlock rows={8} /> : (
        <>
          <Section title="Leave types & yearly entitlement" subtitle="Days away without approved leave count as unpaid on their own, so no unpaid type is needed. Leave the yearly entitlement empty for a type that keeps no balance." actions={<Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus className="size-3.5" />Add type</Button>}>
            <ul className="divide-y divide-border/60 -my-3">
              {data.types.map((t) => <TypeRow key={t.id} type={t} saving={saveType.isPending} onSave={(id, values) => saveType.mutate({ id, values })} />)}
            </ul>
          </Section>

          <Section title="Weekly offs & limits" actions={<Button size="sm" disabled={savePolicy.isPending} onClick={() => savePolicy.mutate()}>{savePolicy.isPending && <Loader2 className="size-3.5 animate-spin" />}Save policy</Button>}>
            <p className="text-sm font-medium mb-2">Weekly off days (never counted as leave)</p>
            <div className="flex flex-wrap gap-3 mb-4">
              {WEEKDAYS.map((d, i) => (
                <label key={d} className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={policy.weeklyOffs.includes(i)} onChange={(e) => setPolicy({ ...policy, weeklyOffs: e.target.checked ? [...policy.weeklyOffs, i].sort() : policy.weeklyOffs.filter((x) => x !== i) })} />{d}
                </label>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-2 max-w-xl">
              <label className="text-sm space-y-1"><span>Apply up to this many days back</span><Input type="number" min={0} max={365} value={policy.maxBackdateDays} onChange={(e) => setPolicy({ ...policy, maxBackdateDays: Number(e.target.value) })} /></label>
              <label className="text-sm space-y-1"><span>Apply up to this many days ahead</span><Input type="number" min={1} max={730} value={policy.maxAdvanceDays} onChange={(e) => setPolicy({ ...policy, maxAdvanceDays: Number(e.target.value) })} /></label>
              <label className="text-sm space-y-1 sm:col-span-2">
                <span>Count unpaid leave from</span>
                <Input type="date" max={new Date().toLocaleDateString("en-CA")} value={policy.unpaidFrom ?? ""} onChange={(e) => setPolicy({ ...policy, unpaidFrom: e.target.value || null })} className="max-w-[12rem]" />
                <span className="block text-xs text-muted-foreground">
                  From this date, working days an employee is absent without approved leave (none applied, rejected, withdrawn or still pending) count as unpaid leave.
                  Leave it empty to count from each employee&apos;s first attendance record.
                </span>
              </label>
            </div>
          </Section>

          <Section title="Holidays" subtitle="Company holidays are never counted as leave days." actions={
            <select className={selectCls} value={year} onChange={(e) => setYear(Number(e.target.value))} aria-label="Year">{[thisYear - 1, thisYear, thisYear + 1].map((y) => <option key={y} value={y}>{y}</option>)}</select>
          }>
            <form className="flex flex-wrap gap-2 mb-4" onSubmit={(e) => { e.preventDefault(); addHoliday.mutate(); }}>
              <input type="date" className={selectCls} value={holiday.date} onChange={(e) => setHoliday({ ...holiday, date: e.target.value })} aria-label="Holiday date" required />
              <Input className="w-56" value={holiday.name} onChange={(e) => setHoliday({ ...holiday, name: e.target.value })} placeholder="e.g. Diwali" aria-label="Holiday name" required />
              <Button type="submit" size="sm" className="h-9" disabled={addHoliday.isPending}><Plus className="size-3.5" />Add holiday</Button>
            </form>
            {data.holidays.length === 0 ? <p className="text-sm text-muted-foreground">No holidays in {year}.</p> : (
              <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {data.holidays.map((h) => (
                  <li key={h.id} className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm">
                    <span className="font-semibold tabular-nums w-16">{shortDay(h.date)}</span><span className="flex-1 truncate">{h.name}</span>
                    <button type="button" onClick={() => setRemoving(h)} className="text-muted-foreground hover:text-destructive" aria-label={`Remove ${h.name}`}><Trash2 className="size-4" /></button>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Entitlements types={data.types} />
        </>
      )}

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent>
          <DialogHeader><DialogTitle>Add leave type</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <Input value={newType.name} onChange={(e) => setNewType({ ...newType, name: e.target.value })} placeholder="e.g. Maternity Leave" aria-label="Name" />
            <Input type="number" min={0} max={365} step={0.5} value={newType.annualQuota} onChange={(e) => setNewType({ ...newType, annualQuota: e.target.value })} placeholder="Days a year (empty: no limit)" aria-label="Days a year" />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={newType.isPaid} onChange={(e) => setNewType({ ...newType, isPaid: e.target.checked })} />Paid leave</label>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setAdding(false)}>Cancel</Button>
            <Button disabled={!newType.name.trim() || addType.isPending} onClick={() => addType.mutate()}>Add</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Remove holiday?</DialogTitle></DialogHeader>
          <p className="text-sm">Remove <b>{removing?.name}</b> ({removing && shortDay(removing.date)})? Leave applied for after this counts that day. Existing applications keep their days.</p>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setRemoving(null)}>Keep</Button>
            <Button variant="destructive" disabled={removeHoliday.isPending} onClick={() => removing && removeHoliday.mutate(removing.id)}>Remove</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
