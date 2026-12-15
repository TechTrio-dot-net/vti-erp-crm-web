"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarPlus, Info, Loader2, Paperclip, X } from "lucide-react";
import { api } from "@/lib/api";
import { today } from "@/lib/crm";
import { DURATION_LABEL, SESSION_LABEL, UNPAID_RULE, daysLabel, useLeaveMe, type HalfDaySession, type LeaveDuration } from "@/lib/leave";
import { selectCls, textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";

const MAX_BYTES = 4 * 1024 * 1024;
const ACCEPT = "application/pdf,image/jpeg,image/png,image/webp";

type Preview = { totalDays: number; days: Array<{ date: string; weight: number }>; skipped: Array<{ date: string; reason: string }> };

/** The leave application form. Name, department and designation come from the employee record. */
export function ApplyLeaveDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient();
  const me = useLeaveMe(open);
  const [leaveTypeId, setLeaveTypeId] = useState("");
  const [durationType, setDurationType] = useState<LeaveDuration>("FULL_DAY");
  const [halfDaySession, setHalfDaySession] = useState<HalfDaySession>("FIRST_HALF");
  const [fromDate, setFromDate] = useState(today());
  const [toDate, setToDate] = useState(today());
  const [reason, setReason] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");

  // A fresh form every time the dialog opens (state adjusted during render, not in an effect)
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setLeaveTypeId(""); setDurationType("FULL_DAY"); setHalfDaySession("FIRST_HALF");
      setFromDate(today()); setToDate(today()); setReason(""); setFile(null); setError("");
    }
  }

  const type = me.data?.types.find((t) => t.id === leaveTypeId);
  const balance = me.data?.balances.find((b) => b.leaveTypeId === leaveTypeId);
  const end = durationType === "MULTI_DAY" ? toDate : fromDate;
  const previewParams = new URLSearchParams({ durationType, fromDate, toDate: end }).toString();
  const preview = useQuery({
    queryKey: ["leave", "preview", previewParams],
    queryFn: () => api<Preview>(`/leave/preview?${previewParams}`),
    enabled: open && !!fromDate && !!end && end >= fromDate,
    staleTime: 60_000,
  });

  const problem = useMemo(() => {
    if (!leaveTypeId) return "Choose the leave type";
    if (!fromDate) return "Choose the start date";
    if (durationType === "MULTI_DAY" && (!toDate || toDate <= fromDate)) return "For multiple days, the end date must be after the start date";
    if (durationType === "HALF_DAY" && type && !type.allowHalfDay) return `${type.name} can't be taken as a half day`;
    if (preview.data && preview.data.totalDays <= 0) return "Every day you chose is a weekly off or a holiday";
    if (balance?.tracked && preview.data && balance.available! < preview.data.totalDays) return `Only ${balance.available} ${balance.name} day(s) left`;
    if (reason.trim().length < 3) return "Write the reason for your leave";
    if (type?.requiresDocument && !file) return `${type.name} needs a supporting document`;
    return "";
  }, [leaveTypeId, fromDate, toDate, durationType, type, preview.data, balance, reason, file]);

  const submit = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append("leaveTypeId", leaveTypeId);
      form.append("durationType", durationType);
      form.append("fromDate", fromDate);
      form.append("toDate", end);
      if (durationType === "HALF_DAY") form.append("halfDaySession", halfDaySession);
      form.append("reason", reason.trim());
      if (file) form.append("document", file);
      return api("/leave/applications", { method: "POST", body: form });
    },
    onSuccess: () => {
      toast.success("Leave application submitted. Your approvers have been notified.");
      queryClient.invalidateQueries({ queryKey: ["leave"] });
      onOpenChange(false);
    },
    onError: (e: Error) => setError(e.message),
  });

  const pickFile = (f: File | null) => {
    setError("");
    if (f && f.size > MAX_BYTES) { setError("The document must be 4 MB or smaller"); return; }
    setFile(f);
  };

  const profile = me.data?.profile;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><CalendarPlus className="size-5" />Apply for Leave</DialogTitle>
          <DialogDescription>Your application goes to HR, admins and your manager for approval.</DialogDescription>
        </DialogHeader>
        {me.isLoading ? (
          <div className="py-10 flex justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
        ) : me.isError ? (
          <p className="text-sm text-destructive">{(me.error as Error).message}</p>
        ) : (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (problem) setError(problem); else submit.mutate(); }}>
            <div className="grid gap-3 sm:grid-cols-3 rounded-lg bg-muted/50 p-3 text-sm">
              <div className="min-w-0"><p className="text-xs text-muted-foreground">Employee</p><p className="font-semibold truncate">{profile?.name}</p></div>
              <div className="min-w-0"><p className="text-xs text-muted-foreground">Department</p><p className="font-semibold truncate">{profile?.department ?? "—"}</p></div>
              <div className="min-w-0"><p className="text-xs text-muted-foreground">Designation</p><p className="font-semibold truncate">{profile?.designation}</p></div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="leave-type">Leave type</Label>
                <select id="leave-type" className={`${selectCls} w-full`} value={leaveTypeId} onChange={(e) => { setLeaveTypeId(e.target.value); setError(""); }}>
                  <option value="">Choose…</option>
                  {me.data?.types.map((t) => {
                    const b = me.data!.balances.find((x) => x.leaveTypeId === t.id);
                    return <option key={t.id} value={t.id}>{t.name}{b?.tracked ? ` — ${b.available} left` : ""}{t.isPaid ? "" : " (unpaid)"}</option>;
                  })}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="leave-duration">Duration</Label>
                <select id="leave-duration" className={`${selectCls} w-full`} value={durationType} onChange={(e) => { setDurationType(e.target.value as LeaveDuration); setError(""); }}>
                  {(Object.keys(DURATION_LABEL) as LeaveDuration[]).map((d) => (
                    <option key={d} value={d} disabled={d === "HALF_DAY" && !!type && !type.allowHalfDay}>{DURATION_LABEL[d]}</option>
                  ))}
                </select>
              </div>
            </div>

            {durationType === "HALF_DAY" && (
              <fieldset className="flex flex-wrap gap-4 text-sm">
                <legend className="sr-only">Which half</legend>
                {(Object.keys(SESSION_LABEL) as HalfDaySession[]).map((s) => (
                  <label key={s} className="flex items-center gap-2"><input type="radio" name="half" checked={halfDaySession === s} onChange={() => setHalfDaySession(s)} />{SESSION_LABEL[s]}</label>
                ))}
              </fieldset>
            )}

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="leave-from">{durationType === "MULTI_DAY" ? "From date" : "Date"}</Label>
                <input id="leave-from" type="date" className={`${selectCls} w-full`} value={fromDate} onChange={(e) => { setFromDate(e.target.value); if (toDate < e.target.value) setToDate(e.target.value); setError(""); }} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="leave-to">To date</Label>
                <input id="leave-to" type="date" className={`${selectCls} w-full`} value={end} min={fromDate} disabled={durationType !== "MULTI_DAY"} onChange={(e) => { setToDate(e.target.value); setError(""); }} />
              </div>
              <div className="space-y-1.5">
                <Label>Total leave days</Label>
                <div className="h-9 flex items-center rounded-lg border border-input bg-muted/40 px-3 text-sm font-semibold tabular-nums" aria-live="polite">
                  {preview.isFetching ? <Loader2 className="size-4 animate-spin" /> : preview.data ? daysLabel(preview.data.totalDays) : "—"}
                </div>
              </div>
            </div>
            {!!preview.data?.skipped.length && (
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <Info className="size-3.5 mt-0.5 shrink-0" />
                Not counted: {preview.data.skipped.slice(0, 6).map((s) => `${s.date.slice(8)}/${s.date.slice(5, 7)} (${s.reason})`).join(", ")}{preview.data.skipped.length > 6 ? "…" : ""}
              </p>
            )}
            {balance?.tracked && (
              <p className="text-xs text-muted-foreground">
                {balance.name}: {balance.allocated} a year · {balance.used} taken · {balance.pending} pending · <b className="text-foreground">{balance.available} available</b>
              </p>
            )}
            <p className="text-xs text-muted-foreground">{UNPAID_RULE}</p>

            <div className="space-y-1.5">
              <Label htmlFor="leave-reason">Reason for leave</Label>
              <textarea id="leave-reason" rows={3} maxLength={1000} className={textareaCls} value={reason} onChange={(e) => { setReason(e.target.value); setError(""); }} placeholder="e.g. Personal work" />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="leave-doc">Supporting document {type?.requiresDocument ? "(required)" : "(optional)"}</Label>
              {file ? (
                <div className="flex items-center gap-2 text-sm rounded-lg border border-border px-3 py-2">
                  <Paperclip className="size-4 shrink-0" /><span className="truncate flex-1">{file.name}</span>
                  <button type="button" onClick={() => pickFile(null)} className="text-muted-foreground hover:text-foreground" aria-label="Remove document"><X className="size-4" /></button>
                </div>
              ) : (
                <input id="leave-doc" type="file" accept={ACCEPT} onChange={(e) => pickFile(e.target.files?.[0] ?? null)} className="block w-full text-sm file:mr-3 file:rounded-md file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm" />
              )}
              <p className="text-xs text-muted-foreground">PDF, JPG, PNG or WebP, up to 4 MB.</p>
            </div>

            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={submit.isPending}>{submit.isPending && <Loader2 className="size-4 animate-spin" />}Submit Application</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** "Apply for Leave" button that opens the form */
export function ApplyLeaveButton({ size = "default", className }: { size?: "default" | "sm"; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size={size} className={className} onClick={() => setOpen(true)}><CalendarPlus className="size-4" />Apply for Leave</Button>
      <ApplyLeaveDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
