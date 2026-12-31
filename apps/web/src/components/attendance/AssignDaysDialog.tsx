"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDay } from "@/lib/crm";
import { daysText } from "@/lib/attendance";
import { ErrorState, LoadingBlock, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Day = {
  date: string;
  off: "WEEKLY_OFF" | "HOLIDAY" | null;
  status: string | null;
  punched: boolean;
  leave: { status: string; type: string } | null;
};
type Calendar = {
  name: string;
  month: string;
  today: string;
  days: Day[];
  leaveTypes: Array<{ leaveTypeId: string; name: string; isPaid: boolean; available: number | null; allowHalfDay: boolean }>;
  absentAhead: boolean;
};
type Mark = "PRESENT" | "LEAVE" | "HALF_DAY" | "ABSENT" | "WEEKLY_OFF" | "HOLIDAY" | "CLEAR";
type Result = { saved: number; skipped: Array<{ date: string; reason: string }> };

const MARKS: Array<[Mark, string]> = [["PRESENT", "Present"], ["LEAVE", "On Leave"], ["HALF_DAY", "Half Day"], ["ABSENT", "Absent"], ["WEEKLY_OFF", "Weekly Off"], ["HOLIDAY", "Holiday"], ["CLEAR", "Remove advance absence"]];
// The half-day choice that takes no leave
const NO_LEAVE = "none";
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const STATUS_SHORT: Record<string, [string, string]> = {
  PRESENT: ["Present", "text-green-600 dark:text-green-400"],
  ABSENT: ["Absent", "text-red-600 dark:text-red-400"],
  HALF_DAY: ["Half", "text-amber-600 dark:text-amber-400"],
  LEAVE: ["Leave", "text-purple-600 dark:text-purple-400"],
  WEEKLY_OFF: ["Off", "text-muted-foreground"],
  HOLIDAY: ["Holiday", "text-muted-foreground"],
};
const shiftMonth = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};

/**
 * One employee's month as a calendar: pick a day, several days or every working day, past ones included, then mark
 * them with any attendance status or leave. Shift-click picks the working days from the last day clicked; a weekly off
 * or holiday is picked by clicking it.
 */
export function AssignDaysDialog({ userId, initialMonth, onClose, onViewRecord }: { userId: string; initialMonth: string; onClose: () => void; onViewRecord?: () => void }) {
  const queryClient = useQueryClient();
  const [month, setMonth] = useState(initialMonth);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [mark, setMark] = useState<Mark>("PRESENT");
  const [leaveTypeId, setLeaveTypeId] = useState("");
  const [session, setSession] = useState("FIRST_HALF");
  const [reason, setReason] = useState("");

  const { data, isError, error } = useQuery({
    queryKey: ["attendance", "assign", userId, month],
    queryFn: () => api<Calendar>(`/attendance/assign?userId=${userId}&month=${month}`),
  });

  const types = data?.leaveTypes.filter((t) => mark !== "HALF_DAY" || t.allowHalfDay) ?? [];
  const noLeave = mark === "HALF_DAY" && (leaveTypeId === NO_LEAVE || !types.length);
  const isLeave = mark === "LEAVE" || (mark === "HALF_DAY" && !noLeave);
  const typeId = types.some((t) => t.leaveTypeId === leaveTypeId) ? leaveTypeId : (types[0]?.leaveTypeId ?? "");
  // Leave skips weekly offs and holidays; ahead of time only leave, or (HR and admins) an absence, can be set
  const open = (d: Day) => {
    if (!data || d.leave) return false;
    if (isLeave) return !d.off;
    const ahead = d.date > data.today;
    if (mark === "CLEAR") return ahead && d.status === "ABSENT";
    return !ahead || (mark === "ABSENT" && data.absentAhead && !d.off);
  };
  const working = (d: Day) => !d.off && open(d);
  const days = data?.days ?? [];
  const chosen = days.filter((d) => picked.has(d.date) && open(d)).map((d) => d.date);

  const toggle = (date: string, range: boolean) => {
    setPicked((current) => {
      const next = new Set(current);
      if (range && anchor) {
        const [from, to] = anchor < date ? [anchor, date] : [date, anchor];
        for (const d of days) if (d.date >= from && d.date <= to && working(d)) next.add(d.date);
      } else if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });
    setAnchor(date);
  };
  const goTo = (next: string) => {
    setMonth(next);
    setPicked(new Set());
    setAnchor(null);
  };

  const save = useMutation({
    mutationFn: () =>
      api<Result>("/attendance/assign", {
        method: "POST",
        body: JSON.stringify({
          userId,
          dates: chosen,
          mark,
          reason: reason.trim() || undefined,
          ...(isLeave && { leaveTypeId: typeId }),
          ...(isLeave && mark === "HALF_DAY" && { halfDaySession: session }),
        }),
      }),
    onSuccess: (res) => {
      const left = res.skipped.length ? ` Left unchanged: ${res.skipped.map((s) => `${fmtDay(s.date)} (${s.reason.toLowerCase()})`).join(", ")}.` : "";
      toast.success(`${res.saved ? `Saved ${daysText(res.saved)} for ${data?.name}.` : "Nothing changed."}${left}`);
      setPicked(new Set());
      setReason("");
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
      queryClient.invalidateQueries({ queryKey: ["leave"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const lead = data ? new Date(`${data.month}-01T00:00:00Z`).getUTCDay() : 0;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Assign days{data ? ` — ${data.name}` : ""}</DialogTitle>
          <DialogDescription>Pick one or more days (Shift-click for a range), then choose what to mark them.</DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="outline" size="sm" aria-label="Previous month" onClick={() => goTo(shiftMonth(month, -1))}><ChevronLeft /></Button>
          <input type="month" className={`${selectCls} font-semibold`} value={month} onChange={(e) => e.target.value && goTo(e.target.value)} aria-label="Month" />
          <Button type="button" variant="outline" size="sm" aria-label="Next month" onClick={() => goTo(shiftMonth(month, 1))}><ChevronRight /></Button>
        </div>

        {isError ? <ErrorState message={(error as Error).message} /> : !data ? <LoadingBlock rows={5} /> : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <div className="grid grid-cols-7 gap-1 text-center">
              {WEEKDAYS.map((w) => <span key={w} className="text-[11px] font-semibold text-muted-foreground">{w}</span>)}
              {Array.from({ length: lead }, (_, i) => <span key={`blank-${i}`} />)}
              {data.days.map((d) => {
                const selected = picked.has(d.date) && open(d);
                const [label, tone] = d.leave
                  ? [d.leave.status === "PENDING" ? "Pending" : "Leave", "text-purple-600 dark:text-purple-400"]
                  : d.off ? STATUS_SHORT[d.off]
                  : d.status ? STATUS_SHORT[d.status]
                  : ["", ""];
                return (
                  <button
                    key={d.date}
                    type="button"
                    disabled={!open(d)}
                    aria-pressed={selected}
                    aria-label={`${fmtDay(d.date)}${label ? `, ${label}` : ""}`}
                    title={d.leave ? `${d.leave.type} (${d.leave.status.toLowerCase()})` : d.punched ? "Punched in" : undefined}
                    onClick={(e) => toggle(d.date, e.shiftKey)}
                    className={`h-12 rounded-md border text-sm tabular-nums disabled:opacity-50 disabled:cursor-not-allowed ${selected ? "border-primary bg-primary/20 ring-1 ring-primary" : "border-border/60 hover:bg-muted/50"}`}
                  >
                    <span className="block font-semibold">{Number(d.date.slice(8))}</span>
                    <span className={`block text-[10px] leading-tight ${tone}`}>{label}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setPicked(new Set(data.days.filter(working).map((d) => d.date)))}>All working days</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setPicked(new Set(data.days.filter((d) => working(d) && !d.status).map((d) => d.date)))}>Unmarked days</Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setPicked(new Set())}>Clear</Button>
              <span className="ml-auto text-sm text-muted-foreground">{chosen.length} selected</span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="assign-mark">Mark as</Label>
                <select id="assign-mark" className={`${selectCls} w-full`} value={mark} onChange={(e) => setMark(e.target.value as Mark)}>
                  {MARKS.filter(([v]) => (v !== "LEAVE" || data.leaveTypes.length > 0) && (v !== "CLEAR" || data.absentAhead)).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </div>
              {(isLeave || mark === "HALF_DAY") && (
                <div className="space-y-1.5">
                  <Label htmlFor="assign-type">Leave type</Label>
                  <select id="assign-type" required className={`${selectCls} w-full`} value={noLeave ? NO_LEAVE : typeId} onChange={(e) => setLeaveTypeId(e.target.value)}>
                    {types.map((t) => <option key={t.leaveTypeId} value={t.leaveTypeId}>{t.name}{t.available === null ? "" : ` (${t.available} left)`}</option>)}
                    {mark === "HALF_DAY" && <option value={NO_LEAVE}>No leave (attendance only)</option>}
                  </select>
                </div>
              )}
              {isLeave && mark === "HALF_DAY" && (
                <div className="space-y-1.5">
                  <Label htmlFor="assign-session">Which half</Label>
                  <select id="assign-session" className={`${selectCls} w-full`} value={session} onChange={(e) => setSession(e.target.value)}>
                    <option value="FIRST_HALF">First half</option>
                    <option value="SECOND_HALF">Second half</option>
                  </select>
                </div>
              )}
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="assign-reason">Reason {!isLeave && <span className="font-normal text-muted-foreground">(required when changing a recorded day)</span>}</Label>
                <Input id="assign-reason" required={isLeave} minLength={isLeave ? 3 : undefined} value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>
            </div>

            <DialogFooter className="gap-2">
              {onViewRecord && <Button type="button" variant="ghost" className="sm:mr-auto" onClick={onViewRecord}>View full record</Button>}
              <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
              <Button type="submit" disabled={save.isPending || !chosen.length || (isLeave && !typeId)}>
                Assign {chosen.length ? daysText(chosen.length) : "days"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
