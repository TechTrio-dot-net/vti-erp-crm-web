"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlarmClock, AlertTriangle, ArrowLeft, ChevronLeft, ChevronRight, CalendarCheck, CalendarMinus, CalendarPlus, CalendarOff, CalendarX, Plane, Plus, Save, Undo2, UserMinus } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api } from "@/lib/api";
import { fmtDay, today } from "@/lib/crm";
import { RECORD_STATUSES, SOURCE_LABEL, daysText, hoursText, timeIn, timeLabel, type TeamData, type TeamRow } from "@/lib/attendance";
import { ErrorState, FilterBar, LoadingBlock, StatCard, selectCls, textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ChangeHistoryButton } from "./ChangeHistory";
import { DayBadges } from "./MyAttendance";
import { AttendanceDownload, type DownloadOption } from "./AttendanceDownload";
import { AssignDaysDialog } from "./AssignDaysDialog";

type Options = { departments: Array<{ id: string; name: string }>; designations: Array<{ id: string; name: string }>; employees: Array<{ id: string; name: string }> };
type Draft = { checkIn: string; checkOut: string; breakMinutes: string; status: string; note: string; reason: string };
type Filters = { from: string; to: string; departmentId: string; designationId: string; userId: string; status: string; issues: string; q: string };
const FILTER_KEYS: Array<keyof Filters> = ["from", "to", "departmentId", "designationId", "userId", "status", "issues", "q"];

/** Where "Back to Attendance" returns to (the overview's URL with its filters) and how far it was scrolled */
export const RETURN_KEY = "attendance:return";
const RESTORE_SCROLL_KEY = "attendance:restore-scroll";
const scroller = () => document.querySelector("main") as HTMLElement | null;

/** The filters a URL carries: ?from=&to= (or ?date= for one day), department, designation, employee, status, issues, search */
function filtersFromUrl(params: URLSearchParams | null): Partial<Filters> {
  const out: Partial<Filters> = {};
  if (!params) return out;
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const date = params.get("date");
  if (date && day.test(date)) Object.assign(out, { from: date, to: date });
  const from = params.get("from");
  const to = params.get("to");
  if (from && day.test(from)) Object.assign(out, { from, to: to && day.test(to) && to >= from ? to : from });
  for (const k of ["departmentId", "designationId", "userId", "status", "q"] as const) {
    const v = params.get(k);
    if (v) out[k] = v.slice(0, 100);
  }
  if (params.get("issues") === "1") out.issues = "1";
  return out;
}
const monthBounds = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const t = today();
  return { from: `${month}-01`, to: last > t ? t : last };
};
const shiftMonth = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", month: "long", year: "numeric" });

const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const keyOf = (r: Pick<TeamRow, "userId" | "date">) => `${r.userId}:${r.date}`;
const initial = (r: TeamRow): Draft => ({
  checkIn: timeIn(r.checkInAt),
  checkOut: timeIn(r.checkOutAt),
  breakMinutes: String(r.breakMinutes ?? 0),
  status: r.recordedStatus ?? "",
  note: r.note ?? "",
  reason: "",
});
const isDirty = (r: TeamRow, d: Draft | undefined) => {
  if (!d) return false;
  const o = initial(r);
  return d.checkIn !== o.checkIn || d.checkOut !== o.checkOut || d.breakMinutes !== o.breakMinutes || d.status !== o.status || d.note !== o.note;
};

/** Hours from HH:MM times, a punch-out before the punch-in being the next morning, less the break */
function previewMinutes(d: Draft): number | null {
  if (!d.checkIn || !d.checkOut) return null;
  const [ih, im] = d.checkIn.split(":").map(Number);
  const [oh, om] = d.checkOut.split(":").map(Number);
  let mins = oh * 60 + om - (ih * 60 + im);
  if (mins <= 0) mins += 24 * 60;
  return Math.max(0, mins - (Number(d.breakMinutes) || 0));
}

const STATUS_FILTERS: Array<[string, string]> = [
  ["", "All statuses"], ["PRESENT", "Present"], ["WORKING", "Punched in"], ["NOT_PUNCHED_IN", "Not punched in"], ["ABSENT", "Absent"],
  ["HALF_DAY", "Half day"], ["LEAVE", "On leave"], ["WEEKLY_OFF", "Weekly off"], ["HOLIDAY", "Holiday"], ["LATE", "Late arrival"],
  ["EARLY_DEPARTURE", "Early departure"], ["MISSING_PUNCH_IN", "Missing punch in"], ["MISSING_PUNCH_OUT", "Missing punch out"], ["OVERTIME", "Overtime"],
];

/**
 * Daily Attendance for HR, Admin and Super Admin (editable) and for managers and coordination (read only): every
 * employee's punches for a day or range, with filters. HR types the biometric machine's times straight into the
 * table and saves all changed rows at once; changing an existing record asks for a reason, and replacing an
 * employee's own punch asks for confirmation first.
 */
export function ManageAttendance({ initialFilters, onReviewLate, employeeId }: { initialFilters?: Partial<Filters>; onReviewLate?: () => void; employeeId?: string }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname() ?? "/attendance";
  const search = useSearchParams();
  // One employee's own page (/attendance/employee/[id]): their days only, a month at a time by default
  const detail = !!employeeId;
  const defaults = (): Filters => ({
    from: detail ? `${today().slice(0, 7)}-01` : today(), to: today(), departmentId: "", designationId: "", userId: employeeId ?? "", status: "", issues: "", q: "",
  });
  const [filters, setFilters] = useState<Filters>(() => ({ ...defaults(), ...initialFilters, ...filtersFromUrl(search), ...(employeeId && { userId: employeeId }) }));
  // The filters live in the URL, so a refresh, a shared link and "Back to Attendance" all bring the same view back
  const written = useRef<string | null>(null);
  const serialize = (f: Filters) => FILTER_KEYS.map((k) => (detail && k === "userId" ? "" : f[k])).join("|");
  useEffect(() => {
    const q = new URLSearchParams(search?.toString() ?? "");
    q.delete("date");
    for (const k of FILTER_KEYS) {
      const v = detail && k === "userId" ? "" : filters[k];
      if (v) q.set(k, v);
      else q.delete(k);
    }
    const next = q.toString();
    if (next !== (search?.toString() ?? "")) {
      written.current = next;
      router.replace(`${pathname}?${next}`, { scroll: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);
  // A link that lands here with other filters (a notification, the browser's back button) shows them
  useEffect(() => {
    const cur = search?.toString() ?? "";
    if (cur === written.current) return;
    const fromUrl: Filters = { ...defaults(), ...filtersFromUrl(search), ...(employeeId && { userId: employeeId }) };
    if (serialize(fromUrl) !== serialize(filters)) {
      setFilters(fromUrl);
      setDrafts({});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [confirm, setConfirm] = useState<TeamRow[] | null>(null);
  const [adding, setAdding] = useState(false);
  // The employee whose assignment calendar is open
  const [assigning, setAssigning] = useState<string | null>(null);
  // The filters to return to after opening one employee's days
  const [back, setBack] = useState<Filters | null>(null);
  const listRef = useRef<HTMLElement>(null);
  // Opening an employee brings their days into view once they have loaded
  const scrollPending = useRef(false);
  const params = new URLSearchParams(Object.entries(filters).filter(([k, v]) => v && k !== "q")).toString();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["attendance", "team", params],
    queryFn: () => api<TeamData>(`/attendance?${params}`),
    refetchInterval: 60_000,
  });
  const options = useQuery({ queryKey: ["attendance", "filter-options"], queryFn: () => api<Options>("/attendance/filter-options"), staleTime: 5 * 60_000 });
  // Back from an employee's page: the list where it was
  useEffect(() => {
    if (!data || detail) return;
    const saved = sessionStorage.getItem(RESTORE_SCROLL_KEY);
    if (saved === null) return;
    sessionStorage.removeItem(RESTORE_SCROLL_KEY);
    requestAnimationFrame(() => {
      const el = scroller();
      if (el) el.scrollTop = Number(saved) || 0;
      else window.scrollTo(0, Number(saved) || 0);
    });
  }, [data, detail]);
  useEffect(() => {
    if (!scrollPending.current || !data || !listRef.current) return;
    scrollPending.current = false;
    listRef.current.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [data]);
  const canManage = !!data?.canManage;
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const assignable = useMemo(() => new Set(data?.assignable ?? []), [data]);
  // The name search narrows the list on screen (the cards and downloads keep the other filters)
  const shown = useMemo(() => {
    const term = filters.q.trim().toLowerCase();
    return term ? rows.filter((r) => r.name.toLowerCase().includes(term)) : rows;
  }, [rows, filters.q]);
  const dirty = rows.filter((r) => isDirty(r, drafts[keyOf(r)]));
  const missingReason = dirty.filter((r) => r.attendanceId && !drafts[keyOf(r)]?.reason.trim());

  const set = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setDrafts({});
  };
  // A range shows one line per employee; their name opens their days, one editable row per date
  const perEmployee = !filters.userId && filters.from !== filters.to;
  // An employee's name opens their own page; the overview (filters, search, scroll) is kept to come back to
  const openEmployee = (r: Pick<TeamRow, "userId">) => {
    const single = filters.from === filters.to;
    const range = single ? { from: `${filters.from.slice(0, 7)}-01`, to: filters.to } : { from: filters.from, to: filters.to };
    try {
      sessionStorage.setItem(RETURN_KEY, JSON.stringify({ url: `${pathname}?${search?.toString() ?? ""}`, scroll: scroller()?.scrollTop ?? window.scrollY }));
    } catch {
      // Storage off: Back to Attendance falls back to the overview
    }
    router.push(`/attendance/employee/${r.userId}?${new URLSearchParams(range)}`);
  };
  // A name opens the calendar to assign days, for those the viewer may assign to; otherwise their record
  const clickName = (r: Pick<TeamRow, "userId">) => (assignable.has(r.userId) ? setAssigning(r.userId) : openEmployee(r));
  const goBack = () => {
    if (back) setFilters(back);
    else set({ userId: "" });
    setBack(null);
    setDrafts({});
  };
  const selectedName = filters.userId ? (rows[0]?.name ?? options.data?.employees.find((e) => e.id === filters.userId)?.name ?? "Employee") : null;
  const nameCell = (r: TeamRow) =>
    filters.userId ? (
      // One employee's days: each line is a date
      <p className="font-semibold">{WEEKDAY[new Date(`${r.date}T00:00:00Z`).getUTCDay()]}, {fmtDay(r.date)}</p>
    ) : (
      <button type="button" className="font-semibold text-left hover:underline underline-offset-2" onClick={() => clickName(r)} title={assignable.has(r.userId) ? `Assign attendance or leave to ${r.name}` : `Open ${r.name}'s attendance by date`}>
        {r.name}
      </button>
    );
  const edit = (r: TeamRow, patch: Partial<Draft>) => setDrafts((all) => ({ ...all, [keyOf(r)]: { ...(all[keyOf(r)] ?? initial(r)), ...patch } }));

  const save = useMutation({
    mutationFn: (list: TeamRow[]) =>
      api<{ saved: number }>("/attendance/entries", {
        method: "POST",
        body: JSON.stringify({
          entries: list.map((r) => {
            const d = drafts[keyOf(r)]!;
            const o = initial(r);
            return {
              userId: r.userId,
              date: r.date,
              ...(d.checkIn !== o.checkIn && { checkIn: d.checkIn || null }),
              ...(d.checkOut !== o.checkOut && { checkOut: d.checkOut || null }),
              ...(d.breakMinutes !== o.breakMinutes && { breakMinutes: Number(d.breakMinutes) || 0 }),
              ...(d.status !== o.status && d.status && { status: d.status }),
              ...(d.note !== o.note && { note: d.note }),
              reason: d.reason.trim() || undefined,
              expectedUpdatedAt: r.updatedAt ?? undefined,
            };
          }),
        }),
      }),
    onSuccess: (res) => {
      toast.success(`Saved ${res.saved} attendance record${res.saved === 1 ? "" : "s"}`);
      setDrafts({});
      setConfirm(null);
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
    },
    onError: (e: Error & { status?: number }) => {
      toast.error(e.message);
      setConfirm(null);
      if (e.message.includes("refreshed")) queryClient.invalidateQueries({ queryKey: ["attendance", "team"] });
    },
  });

  const submit = () => {
    if (missingReason.length) {
      toast.error(`Give a reason for changing ${missingReason.map((r) => r.name).join(", ")}`);
      return;
    }
    // Replacing a time the employee punched themselves needs a second look
    const overwrites = dirty.filter((r) => {
      const d = drafts[keyOf(r)]!;
      const o = initial(r);
      return (r.checkInSource === "SELF" && d.checkIn !== o.checkIn) || (r.checkOutSource === "SELF" && d.checkOut !== o.checkOut);
    });
    if (overwrites.length) setConfirm(overwrites);
    else save.mutate(dirty);
  };

  const timeInput = (r: TeamRow, field: "checkIn" | "checkOut", d: Draft) => (
    <Input
      type="time"
      className="h-8 w-[108px] px-2 tabular-nums"
      value={d[field]}
      onChange={(e) => edit(r, { [field]: e.target.value })}
      aria-label={`${field === "checkIn" ? "Punch in" : "Punch out"} for ${r.name} on ${fmtDay(r.date)}`}
    />
  );
  const statusSelect = (r: TeamRow, d: Draft) => (
    <select className={`${selectCls} h-8 text-xs w-[118px]`} value={d.status} onChange={(e) => edit(r, { status: e.target.value })} aria-label={`Status for ${r.name}`}>
      <option value="">{r.recordedStatus ? "—" : "Automatic"}</option>
      {RECORD_STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
  const sourceOf = (r: TeamRow) => {
    const s = [...new Set([r.checkInSource, r.checkOutSource].filter(Boolean))] as Array<keyof typeof SOURCE_LABEL>;
    return s.length ? s.map((x) => SOURCE_LABEL[x]).join(" · ") : "—";
  };
  const hoursOf = (r: TeamRow, d: Draft | undefined) => {
    if (d && isDirty(r, d)) {
      const m = previewMinutes(d);
      return m === null ? "—" : <span className="text-primary-text">{hoursText(m)}</span>;
    }
    return r.checkInAt ? hoursText(r.netMinutes) : "—";
  };
  const lateNote = (r: TeamRow) =>
    r.lateInMonth && !filters.userId ? (
      <p className={`text-xs ${r.lateDeductionDays ? "text-red-600 dark:text-red-400" : "text-muted-foreground"}`}>
        Late {r.lateInMonth}× this month{r.lateDeductionDays ? ` · ${daysText(r.lateDeductionDays)} due${r.lateDeductionPending ? ", to review" : ""}` : ""}
      </p>
    ) : null;
  const editable = (r: TeamRow) => canManage && r.date <= today();
  const extraFields = (r: TeamRow, d: Draft) =>
    isDirty(r, d) && (
      <div className="grid gap-2 sm:grid-cols-2">
        <Input className="h-8" placeholder="Remarks (optional)" value={d.note} onChange={(e) => edit(r, { note: e.target.value })} aria-label={`Remarks for ${r.name}`} />
        {r.attendanceId && (
          <Input
            className={`h-8 ${d.reason.trim() ? "" : "border-red-500/70"}`}
            placeholder="Reason for the change (required)"
            value={d.reason}
            onChange={(e) => edit(r, { reason: e.target.value })}
            aria-label={`Reason for changing ${r.name}'s attendance`}
          />
        )}
      </div>
    );

  if (isError) return <ErrorState message={(error as Error).message} />;
  const s = data?.summary;

  return (
    <div className="space-y-4">
      {detail && (
        <EmployeeHeader
          name={selectedName ?? "Employee"}
          sub={rows[0] ? [rows[0].designation ?? rows[0].roleLabel, rows[0].department].filter(Boolean).join(" · ") : null}
          downloads={[
            { key: "period", label: "This period", sub: `${fmtDay(filters.from)} – ${fmtDay(filters.to)}, one line per date`, query: { kind: "detailed", userId: employeeId, from: filters.from, to: filters.to } },
            ...(filters.from.slice(0, 7) === filters.to.slice(0, 7) ? [] : [{ key: "month", label: "This month", sub: monthName(filters.to.slice(0, 7)), query: { kind: "detailed", userId: employeeId, month: filters.to.slice(0, 7) } }]),
            { key: "overall", label: "Overall", sub: "Every record since joining", query: { kind: "detailed", userId: employeeId, overall: "1" } },
            { key: "punches", label: "Punch log (this period)", sub: "Every punch, entry and correction", query: { kind: "punches", userId: employeeId, from: filters.from, to: filters.to } },
          ]}
        />
      )}
      <FilterBar>
        {detail && (
          <div className="flex items-center gap-1">
            <Button variant="outline" size="sm" aria-label="Previous month" onClick={() => set(monthBounds(shiftMonth(filters.from.slice(0, 7), -1)))}><ChevronLeft /></Button>
            <span className="min-w-[8.5rem] text-center text-sm font-semibold">{monthName(filters.from.slice(0, 7))}</span>
            <Button variant="outline" size="sm" aria-label="Next month" disabled={filters.from.slice(0, 7) >= today().slice(0, 7)} onClick={() => set(monthBounds(shiftMonth(filters.from.slice(0, 7), 1)))}><ChevronRight /></Button>
          </div>
        )}
        <Input type="date" className="h-9 w-40" value={filters.from} max={today()} onChange={(e) => e.target.value && set({ from: e.target.value, to: e.target.value > filters.to ? e.target.value : filters.to })} aria-label="From date" />
        <span className="text-sm text-muted-foreground">to</span>
        <Input type="date" className="h-9 w-40" value={filters.to} min={filters.from} onChange={(e) => e.target.value && set({ to: e.target.value })} aria-label="To date" />
        <Button variant="outline" size="sm" onClick={() => set({ from: today(), to: today() })}>Today</Button>
        <Button variant="outline" size="sm" onClick={() => set({ from: `${today().slice(0, 7)}-01`, to: today() })}>This month</Button>
        {!detail && (<>
        <Input type="search" className="h-9 w-44" placeholder="Search employee" value={filters.q} onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))} aria-label="Search employee" />
        <select className={selectCls} value={filters.departmentId} onChange={(e) => set({ departmentId: e.target.value })} aria-label="Department">
          <option value="">All departments</option>
          {options.data?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select className={selectCls} value={filters.designationId} onChange={(e) => set({ designationId: e.target.value })} aria-label="Designation">
          <option value="">All designations</option>
          {options.data?.designations.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select className={selectCls} value={filters.userId} onChange={(e) => set({ userId: e.target.value })} aria-label="Employee">
          <option value="">All employees</option>
          {options.data?.employees.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        </>)}
        <select className={selectCls} value={filters.status} onChange={(e) => set({ status: e.target.value })} aria-label="Status">
          {STATUS_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={filters.issues === "1"} onChange={(e) => set({ issues: e.target.checked ? "1" : "" })} />
          Needs review
        </label>
        <div className="ml-auto flex items-center gap-2">
          {!detail && (
            <AttendanceDownload
              options={[
                { key: "detailed", label: "Detailed attendance", sub: "One line per employee per date, this period", query: { kind: "detailed", ...filterQuery(filters) } },
                { key: "summary", label: "Employee-wise summary", sub: "Totals and attendance % per employee", query: { kind: "summary", ...filterQuery(filters) } },
                { key: "punches", label: "Punch log", sub: "Every punch, entry and correction", query: { kind: "punches", ...filterQuery(filters) } },
                { key: "overall", label: "Overall (all records)", sub: "Every date since the first record", query: { kind: "detailed", ...filterQuery({ ...filters, from: "", to: "" }), overall: "1" } },
              ]}
            />
          )}
          {detail && assignable.has(employeeId) && <Button onClick={() => setAssigning(employeeId)}><CalendarPlus />Assign days</Button>}
          {canManage && <Button variant="outline" onClick={() => setAdding(true)}><Plus />Add entry</Button>}
        </div>
      </FilterBar>

      {isLoading || !data || !s ? <LoadingBlock rows={8} /> : (
        <>
          {detail ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatCard label="Present" value={s.present} icon={CalendarCheck} tone="green" />
            <StatCard label="Absent" value={s.absent} icon={CalendarX} tone="red" />
            <StatCard label="Leave" value={s.leave} icon={Plane} tone="purple" />
            <StatCard label="Late" value={s.late} icon={AlarmClock} tone="amber" />
          </div>
          ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 2xl:grid-cols-9 gap-3">
            <StatCard label="Present" value={s.present} icon={CalendarCheck} tone="green" />
            <StatCard label="Not Punched In" value={s.notCheckedIn} icon={UserMinus} tone="amber" />
            <StatCard label="Absent" value={s.absent} icon={CalendarX} tone="red" />
            <StatCard label="On Leave" value={s.leave} icon={Plane} tone="purple" />
            <StatCard label="Late Arrivals" value={s.late} icon={AlarmClock} tone="amber" />
            <StatCard label="Missing Punches" value={s.missingPunches} icon={AlertTriangle} tone="red" onClick={() => set({ issues: filters.issues ? "" : "1" })} active={filters.issues === "1"} />
            <StatCard label="Punched on Leave" value={s.discrepancies} icon={AlertTriangle} tone="red" />
            <StatCard
              label="Late Deductions"
              value={s.lateDeductionsPending ? daysText(s.lateDeductionsPending) : "0"}
              sub={s.lateDeductionsPending ? "Waiting for your review" : "Nothing to review"}
              icon={CalendarMinus}
              tone="red"
              onClick={canManage && onReviewLate ? onReviewLate : undefined}
            />
            <StatCard label="Unpaid Leave" value={s.unpaidDays} sub="Days without approved leave" icon={CalendarOff} tone="red" />
          </div>
          )}

          <section ref={listRef} className="card scroll-mt-4" aria-label="Daily attendance">
            <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
              {filters.userId && !detail && (
                <Button variant="ghost" size="sm" className="-ml-2" onClick={goBack}><ArrowLeft />All employees</Button>
              )}
              <p className="text-[15px] font-semibold">
                {selectedName ? `${selectedName} · ` : ""}
                {data.from === data.to ? `${selectedName ? "" : "Daily Attendance · "}${fmtDay(data.from)}` : `${fmtDay(data.from)} – ${fmtDay(data.to)}`}
              </p>
              {!perEmployee && !filters.userId && <span className="badge badge-gray">{shown.length}</span>}
              {filters.userId && !detail && rows[0] && (
                <span className="text-xs text-muted-foreground">
                  {[rows[0].department, rows[0].designation ?? rows[0].roleLabel].filter(Boolean).join(" · ")}
                  {rows[0].lateInMonth ? ` · late ${rows[0].lateInMonth}× this month` : ""}
                  {rows[0].lateDeductionDays ? ` · ${daysText(rows[0].lateDeductionDays)} due for late arrivals${rows[0].lateDeductionPending ? ", to review" : ""}` : ""}
                </span>
              )}
              {perEmployee && <span className="text-xs text-muted-foreground">{assignable.size ? "Click a name to assign Present or leave; click the rest of the row to see each date." : "Click an employee to see and update each date."}</span>}
              {canManage && !perEmployee && <span className="text-xs text-muted-foreground">Type the biometric machine&apos;s times; working hours update as you type.</span>}
              {canManage && dirty.length > 0 && (
                <div className="ml-auto flex items-center gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setDrafts({})}><Undo2 />Discard</Button>
                  <Button size="sm" onClick={submit} disabled={save.isPending}><Save />Save {dirty.length} change{dirty.length === 1 ? "" : "s"}</Button>
                </div>
              )}
            </div>
            {shown.length === 0 ? <p className="py-10 text-center text-sm text-muted-foreground">{detail ? "No attendance in this period" : "No employees match"}</p> : perEmployee ? (
              <EmployeeSummary rows={shown} onOpen={openEmployee} onName={clickName} />
            ) : (
              <>
                <div className="hidden xl:block">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-muted-foreground border-b border-border/50">
                        <th className="px-4 py-2 font-semibold">Employee</th>
                        <th className="px-2 py-2 font-semibold hidden 2xl:table-cell">Department</th>
                        <th className="px-2 py-2 font-semibold hidden 2xl:table-cell">Designation</th>
                        <th className="px-2 py-2 font-semibold">Date</th>
                        <th className="px-2 py-2 font-semibold">Punch In</th>
                        <th className="px-2 py-2 font-semibold">Punch Out</th>
                        <th className="px-2 py-2 font-semibold">Break</th>
                        <th className="px-2 py-2 font-semibold">Hours</th>
                        <th className="px-2 py-2 font-semibold">Status</th>
                        <th className="px-2 py-2 font-semibold hidden xl:table-cell">Source</th>
                        <th className="px-2 py-2" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {shown.map((r) => {
                        const d = drafts[keyOf(r)] ?? initial(r);
                        const changed = isDirty(r, drafts[keyOf(r)]);
                        const canEdit = editable(r);
                        return (
                          <Fragment key={keyOf(r)}>
                          <tr className={changed ? "bg-primary/5" : undefined}>
                            <td className="px-4 py-2 align-top">
                              {nameCell(r)}
                            {lateNote(r)}
                              {!filters.userId && <p className="text-xs text-muted-foreground 2xl:hidden">{[r.department, r.designation ?? r.roleLabel].filter(Boolean).join(" · ")}</p>}
                            </td>
                            <td className="px-2 py-2 align-top hidden 2xl:table-cell">{r.department ?? "—"}</td>
                            <td className="px-2 py-2 align-top hidden 2xl:table-cell">{r.designation ?? r.roleLabel}</td>
                            <td className="px-2 py-2 align-top whitespace-nowrap">{fmtDay(r.date)}</td>
                            <td className="px-2 py-2 align-top tabular-nums">{canEdit ? timeInput(r, "checkIn", d) : r.checkInAt ? timeLabel(r.checkInAt) : "—"}</td>
                            <td className="px-2 py-2 align-top tabular-nums">{canEdit ? timeInput(r, "checkOut", d) : r.checkOutAt ? timeLabel(r.checkOutAt) : "—"}</td>
                            <td className="px-2 py-2 align-top tabular-nums">
                              {canEdit ? (
                                <Input type="number" min={0} max={720} step={5} className="h-8 w-[68px] px-2" value={d.breakMinutes} onChange={(e) => edit(r, { breakMinutes: e.target.value })} aria-label={`Break minutes for ${r.name}`} />
                              ) : r.breakMinutes ? `${r.breakMinutes}m` : "—"}
                            </td>
                            <td className="px-2 py-2 align-top tabular-nums font-semibold whitespace-nowrap">{hoursOf(r, drafts[keyOf(r)])}</td>
                            <td className="px-2 py-2 align-top">
                              <div className="space-y-1">
                                <DayBadges day={r} />
                                {canEdit && statusSelect(r, d)}
                              </div>
                            </td>
                            <td className="px-2 py-2 align-top text-xs text-muted-foreground hidden xl:table-cell max-w-[160px]">{sourceOf(r)}{r.corrected && <span className="block">Corrected{r.updatedByName ? ` by ${r.updatedByName}` : ""}</span>}</td>
                            <td className="px-2 py-2 align-top text-right">{r.attendanceId && <ChangeHistoryButton userId={r.userId} date={r.date} name={r.name} compact />}</td>
                          </tr>
                          {changed && (
                            <tr className="bg-primary/5 border-t-0">
                              <td colSpan={11} className="px-4 pb-2.5 pt-0">{extraFields(r, d)}</td>
                            </tr>
                          )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <ul className="xl:hidden divide-y divide-border/50">
                  {shown.map((r) => {
                    const d = drafts[keyOf(r)] ?? initial(r);
                    const changed = isDirty(r, drafts[keyOf(r)]);
                    const canEdit = editable(r);
                    return (
                      <li key={keyOf(r)} className={`px-4 py-3 space-y-2 ${changed ? "bg-primary/5" : ""}`}>
                        <div className="flex flex-wrap items-start gap-2">
                          <div className="min-w-0 flex-1">
                            {nameCell(r)}
                            {lateNote(r)}
                            {!filters.userId && <p className="text-xs text-muted-foreground">{[fmtDay(r.date), r.department, r.designation ?? r.roleLabel].filter(Boolean).join(" · ")}</p>}
                          </div>
                          <DayBadges day={r} />
                        </div>
                        {canEdit ? (
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                            <label className="text-xs text-muted-foreground space-y-1"><span>Punch In</span>{timeInput(r, "checkIn", d)}</label>
                            <label className="text-xs text-muted-foreground space-y-1"><span>Punch Out</span>{timeInput(r, "checkOut", d)}</label>
                            <label className="text-xs text-muted-foreground space-y-1"><span>Break (min)</span>
                              <Input type="number" min={0} max={720} step={5} className="h-8 w-[90px] px-2" value={d.breakMinutes} onChange={(e) => edit(r, { breakMinutes: e.target.value })} aria-label={`Break minutes for ${r.name}`} />
                            </label>
                            <label className="text-xs text-muted-foreground space-y-1"><span>Status</span>{statusSelect(r, d)}</label>
                          </div>
                        ) : (
                          <p className="text-sm tabular-nums text-muted-foreground">In {r.checkInAt ? timeLabel(r.checkInAt) : "—"} · Out {r.checkOutAt ? timeLabel(r.checkOutAt) : "—"}{r.breakMinutes ? ` · break ${r.breakMinutes}m` : ""}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="font-semibold tabular-nums">Hours: {hoursOf(r, drafts[keyOf(r)])}</span>
                          <span className="text-xs text-muted-foreground flex-1">{sourceOf(r)}</span>
                          {r.attendanceId && <ChangeHistoryButton userId={r.userId} date={r.date} name={r.name} />}
                        </div>
                        {changed && extraFields(r, d)}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
        </>
      )}

      <Dialog open={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Replace the employee&apos;s own punch?</DialogTitle>
            <DialogDescription>These employees punched in or out themselves. Saving replaces their times with yours; the original times stay in the history.</DialogDescription>
          </DialogHeader>
          <ul className="text-sm space-y-1.5 rounded-lg bg-muted/50 p-3">
            {confirm?.map((r) => {
              const d = drafts[keyOf(r)]!;
              return (
                <li key={keyOf(r)}>
                  <b>{r.name}</b> · {fmtDay(r.date)}: {timeLabel(r.checkInAt)} – {timeLabel(r.checkOutAt)} → {d.checkIn || "--:--"} – {d.checkOut || "--:--"}
                </li>
              );
            })}
          </ul>
          <DialogFooter className="gap-2">
            <Button variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button>
            <Button onClick={() => save.mutate(dirty)} disabled={save.isPending}>Replace and save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {assigning && (
        <AssignDaysDialog
          userId={assigning}
          initialMonth={filters.to.slice(0, 7)}
          onClose={() => setAssigning(null)}
          onViewRecord={detail ? undefined : () => openEmployee({ userId: assigning })}
        />
      )}
      {canManage && <AddEntryDialog open={adding} onClose={() => setAdding(false)} employees={options.data?.employees ?? []} />}
    </div>
  );
}

/** One employee's day from the attendance machine: employee, date, times, break, status, remarks */
function AddEntryDialog({ open, onClose, employees }: { open: boolean; onClose: () => void; employees: Options["employees"] }) {
  const queryClient = useQueryClient();
  const blank = { userId: "", date: today(), checkIn: "", checkOut: "", breakMinutes: "", status: "", note: "", reason: "" };
  const [form, setForm] = useState(blank);
  const set = (patch: Partial<typeof blank>) => setForm((f) => ({ ...f, ...patch }));
  const save = useMutation({
    mutationFn: () =>
      api<{ saved: number }>("/attendance/entries", {
        method: "POST",
        body: JSON.stringify({
          entries: [{
            userId: form.userId,
            date: form.date,
            ...(form.checkIn && { checkIn: form.checkIn }),
            ...(form.checkOut && { checkOut: form.checkOut }),
            ...(form.breakMinutes !== "" && { breakMinutes: Number(form.breakMinutes) }),
            ...(form.status && { status: form.status }),
            ...(form.note && { note: form.note }),
            reason: form.reason.trim() || undefined,
            source: "BIOMETRIC_HR",
          }],
        }),
      }),
    onSuccess: (res) => {
      toast.success(res.saved ? "Attendance saved" : "Nothing changed");
      setForm(blank);
      onClose();
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const preview = previewMinutes({ checkIn: form.checkIn, checkOut: form.checkOut, breakMinutes: form.breakMinutes, status: "", note: "", reason: "" });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add attendance entry</DialogTitle>
          <DialogDescription>Times from the biometric machine, in office time. A punch-out earlier than the punch-in is the next morning.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="entry-employee">Employee</Label>
            <select id="entry-employee" required className={`${selectCls} w-full`} value={form.userId} onChange={(e) => set({ userId: e.target.value })}>
              <option value="">Choose…</option>
              {employees.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="entry-date">Date</Label>
            <Input id="entry-date" type="date" required max={today()} value={form.date} onChange={(e) => set({ date: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="entry-status">Status</Label>
            <select id="entry-status" className={`${selectCls} w-full`} value={form.status} onChange={(e) => set({ status: e.target.value })}>
              <option value="">Automatic</option>
              {RECORD_STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="entry-in">Punch In</Label>
            <Input id="entry-in" type="time" value={form.checkIn} onChange={(e) => set({ checkIn: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="entry-out">Punch Out</Label>
            <Input id="entry-out" type="time" value={form.checkOut} onChange={(e) => set({ checkOut: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="entry-break">Break (minutes)</Label>
            <Input id="entry-break" type="number" min={0} max={720} step={5} placeholder="Default" value={form.breakMinutes} onChange={(e) => set({ breakMinutes: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label>Working hours</Label>
            <p className="h-9 flex items-center font-semibold tabular-nums">{preview === null ? "—" : hoursText(preview)}</p>
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="entry-note">Remarks</Label>
            <textarea id="entry-note" rows={2} className={textareaCls} value={form.note} onChange={(e) => set({ note: e.target.value })} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="entry-reason">Reason <span className="font-normal text-muted-foreground">(required when the day already has a record)</span></Label>
            <Input id="entry-reason" value={form.reason} onChange={(e) => set({ reason: e.target.value })} />
          </div>
          <DialogFooter className="gap-2 sm:col-span-2">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={save.isPending || !form.userId}>Save attendance</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type EmployeeTotals = {
  userId: string; name: string; department: string | null; designation: string;
  present: number; absent: number; leave: number; late: number; missing: number; netMinutes: number; lateDeduction: number; latePending: number; unpaid: number;
};

/** A range of days, one line per employee: their totals, and their name opens their days to update */
function EmployeeSummary({ rows, onOpen, onName }: { rows: TeamRow[]; onOpen: (r: Pick<TeamRow, "userId">) => void; onName: (r: Pick<TeamRow, "userId">) => void }) {
  const list = useMemo(() => {
    const by = new Map<string, EmployeeTotals & { months: Map<string, number>; pending: Map<string, number> }>();
    for (const r of rows) {
      const t = by.get(r.userId) ?? {
        userId: r.userId, name: r.name, department: r.department ?? null, designation: r.designation ?? r.roleLabel,
        present: 0, absent: 0, leave: 0, late: 0, missing: 0, netMinutes: 0, lateDeduction: 0, latePending: 0, unpaid: 0, months: new Map(), pending: new Map<string, number>(),
      };
      if (["PRESENT", "WORKING", "HALF_DAY", "MISSING_PUNCH_IN", "MISSING_PUNCH_OUT"].includes(r.dayStatus)) t.present += r.dayStatus === "HALF_DAY" ? 0.5 : 1;
      if (r.dayStatus === "ABSENT") t.absent += 1;
      if (r.dayStatus === "LEAVE") t.leave += 1;
      if (r.flags.includes("LATE")) t.late += 1;
      if (r.flags.includes("MISSING_PUNCH_IN") || r.flags.includes("MISSING_PUNCH_OUT")) t.missing += 1;
      t.netMinutes += r.netMinutes;
      t.unpaid += r.unpaidDays ?? 0;
      // The deduction is per calendar month: the month's figure, counted once
      t.months.set(r.date.slice(0, 7), Math.max(t.months.get(r.date.slice(0, 7)) ?? 0, r.lateDeductionDays ?? 0));
      t.pending.set(r.date.slice(0, 7), Math.max(t.pending.get(r.date.slice(0, 7)) ?? 0, r.lateDeductionPending ?? 0));
      by.set(r.userId, t);
    }
    return [...by.values()]
      .map((t) => ({ ...t, lateDeduction: [...t.months.values()].reduce((n, v) => n + v, 0), latePending: [...t.pending.values()].reduce((n, v) => n + v, 0) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [rows]);
  const num = (n: number, tone?: string) => <span className={n && tone ? tone : n ? "" : "text-muted-foreground"}>{n || "—"}</span>;

  return (
    <>
      <div className="hidden lg:block">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground border-b border-border/50">
              <th className="px-4 py-2 font-semibold">Employee</th>
              <th className="px-2 py-2 font-semibold hidden xl:table-cell">Department</th>
              <th className="px-2 py-2 font-semibold text-right">Present</th>
              <th className="px-2 py-2 font-semibold text-right">Absent</th>
              <th className="px-2 py-2 font-semibold text-right">Leave</th>
              <th className="px-2 py-2 font-semibold text-right">Late</th>
              <th className="px-2 py-2 font-semibold text-right">Late Deduction</th>
              <th className="px-2 py-2 font-semibold text-right">Missing Punches</th>
              <th className="px-2 py-2 font-semibold text-right">Hours</th>
              <th className="px-2 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {list.map((t) => (
              <tr key={t.userId} className="cursor-pointer hover:bg-muted/40" onClick={() => onOpen(t)}>
                <td className="px-4 py-2.5">
                  <button type="button" className="font-semibold text-left hover:underline underline-offset-2" onClick={(e) => { e.stopPropagation(); onName(t); }}>{t.name}</button>
                  <p className="text-xs text-muted-foreground">{t.designation}</p>
                </td>
                <td className="px-2 py-2.5 hidden xl:table-cell">{t.department ?? "—"}</td>
                <td className="px-2 py-2.5 text-right tabular-nums">{num(t.present)}</td>
                <td className="px-2 py-2.5 text-right tabular-nums">{num(t.absent, "text-red-600 dark:text-red-400")}</td>
                <td className="px-2 py-2.5 text-right tabular-nums">{num(t.leave)}</td>
                <td className="px-2 py-2.5 text-right tabular-nums">{num(t.late, "text-amber-600 dark:text-amber-400")}</td>
                <td className="px-2 py-2.5 text-right tabular-nums">
                  {t.lateDeduction ? (
                    <span className={t.latePending ? "text-red-600 dark:text-red-400" : ""}>{daysText(t.lateDeduction)}{t.latePending ? " · to review" : ""}</span>
                  ) : num(0)}
                </td>
                <td className="px-2 py-2.5 text-right tabular-nums">{num(t.missing, "text-red-600 dark:text-red-400")}</td>
                <td className="px-2 py-2.5 text-right tabular-nums font-semibold">{t.netMinutes ? hoursText(t.netMinutes) : "—"}</td>
                <td className="px-2 py-2.5 text-right text-muted-foreground"><ChevronRight className="size-4 inline" /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="lg:hidden divide-y divide-border/50">
        {list.map((t) => (
          <li key={t.userId}>
            <div className="px-4 pt-3">
              <button type="button" className="font-semibold text-left hover:underline underline-offset-2" onClick={() => onName(t)}>{t.name}</button>
            </div>
            <button type="button" className="w-full px-4 pb-3 pt-1 text-left flex items-center gap-3 hover:bg-muted/40" onClick={() => onOpen(t)}>
              <div className="min-w-0 flex-1 space-y-1">
                <p><span className="font-normal text-xs text-muted-foreground">{t.designation}</span></p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  Present {t.present} · Absent {t.absent} · Leave {t.leave} · Late {t.late}
                  {t.lateDeduction ? ` · ${daysText(t.lateDeduction)} for late arrivals${t.latePending ? " (to review)" : ""}` : ""}{t.missing ? ` · ${t.missing} missing` : ""} · {t.netMinutes ? hoursText(t.netMinutes) : "0h"}
                </p>
              </div>
              <ChevronRight className="size-4 text-muted-foreground shrink-0" />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** The filters the downloads use (the name search only narrows the screen) */
function filterQuery(f: Filters): Record<string, string> {
  const q: Record<string, string> = {};
  for (const k of ["from", "to", "departmentId", "designationId", "userId", "status", "issues"] as const) if (f[k]) q[k] = f[k];
  return q;
}

/** Back to Attendance (the overview as it was left), the employee's name and the downloads */
function EmployeeHeader({ name, sub, downloads }: { name: string; sub: string | null; downloads: DownloadOption[] }) {
  const router = useRouter();
  const fallback = "/attendance?tab=manage";
  const goBack = (e: React.MouseEvent) => {
    e.preventDefault();
    let target = fallback;
    try {
      const saved = JSON.parse(sessionStorage.getItem(RETURN_KEY) ?? "null") as { url?: string; scroll?: number } | null;
      // Only ever back into Attendance
      if (saved?.url && /^\/attendance(\?|$)/.test(saved.url)) target = saved.url;
      if (typeof saved?.scroll === "number") sessionStorage.setItem(RESTORE_SCROLL_KEY, String(saved.scroll));
    } catch {
      // Nothing saved (a direct link): the overview
    }
    router.push(target);
  };
  return (
    <div className="space-y-3">
      <Link href={fallback} onClick={goBack} className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" />Back to Attendance
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground font-semibold">
            {name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase()}
          </span>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight truncate">Employee Attendance — {name}</h2>
            {sub && <p className="text-sm text-muted-foreground">{sub}</p>}
          </div>
        </div>
        <AttendanceDownload options={downloads} />
      </div>
    </div>
  );
}
