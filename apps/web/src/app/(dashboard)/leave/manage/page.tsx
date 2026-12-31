"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { CalendarCheck, CalendarClock, CalendarOff, CalendarX, ChevronLeft, ChevronRight, Hourglass, Plane, Settings2, UserX } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/crm";
import { LEAVE_STATUS, approverRemarks, decidedBy, durationText, leaveDates, shortDay, useCanApproveLeave, type LeaveApplication, type LeaveStatus } from "@/lib/leave";
import { useMe } from "@/lib/erp/me";
import { ErrorState, FilterBar, LoadingBlock, PageHeader, StatCard, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { LeaveActionDialog, type LeaveAction } from "@/components/leave/LeaveActionDialog";
import { LeaveActionButtons, LeaveApplicationDialog, LeaveStatusBadge } from "@/components/leave/LeaveApplicationDialog";
import { LeaveHistory } from "@/components/leave/LeaveHistory";
import { UnpaidLeaveReport } from "@/components/leave/UnpaidLeaveReport";
import { AssignLeaveList } from "@/components/leave/AssignLeaveList";
import { AbsentList } from "@/components/leave/AbsentList";

type Overview = {
  today: string; month: string; monthStart: string; monthEnd: string;
  stats: { pending: number; approved: number; rejected: number; withdrawn: number; cancelled: number; onLeaveToday: number; absentToday: number; upcoming: number; unpaidDays: number; unpaidPeople: number };
  onLeaveToday: LeaveApplication[]; upcoming: LeaveApplication[];
  departments: Array<{ department: string; pending: number; approved: number; rejected: number; approvedDays: number; onLeaveToday: number }>;
  calendar: LeaveApplication[];
};
type Options = { departments: Array<{ id: string; name: string }>; designations: string[]; types: Array<{ id: string; name: string }>; employees: Array<{ id: string; name: string }> };

const FILTER_KEYS = ["userId", "departmentId", "designation", "leaveTypeId", "status", "from", "to", "search"] as const;
const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const monthShift = (month: string, by: number) => {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1));
  return d.toISOString().slice(0, 7);
};
const monthLabel = (month: string) => new Date(`${month}-01T00:00:00`).toLocaleDateString("en-IN", { month: "long", year: "numeric" });

/** Month grid of approved (green) and pending (yellow) leave; a day list on narrow screens */
function LeaveCalendar({ month, apps, onMonth, onOpen }: { month: string; apps: LeaveApplication[]; onMonth: (m: string) => void; onOpen: (a: LeaveApplication) => void }) {
  const days = useMemo(() => {
    const first = new Date(`${month}-01T00:00:00Z`);
    const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    return Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
  }, [month]);
  const lead = new Date(`${month}-01T00:00:00Z`).getUTCDay();
  const on = (day: string) => apps.filter((a) => a.fromDate <= day && a.toDate >= day);
  const chip = (a: LeaveApplication, day: string) => (
    <button
      key={`${a.id}-${day}`}
      type="button"
      onClick={() => onOpen(a)}
      className={`badge ${LEAVE_STATUS[a.status].badge} w-full justify-start truncate text-left`}
      title={`${a.employeeName} · ${a.leaveTypeName} · ${LEAVE_STATUS[a.status].label}`}
    >
      {a.employeeName.split(" ")[0]}{a.durationType === "HALF_DAY" ? " ½" : ""}
    </button>
  );
  return (
    <section className="card" aria-label="Employee leave calendar">
      <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50">
        <p className="text-[15px] font-semibold flex-1">{monthLabel(month)}</p>
        <span className="hidden sm:inline-flex gap-1"><span className="badge badge-green">Approved</span><span className="badge badge-yellow">Pending</span></span>
        <Button size="icon" variant="outline" onClick={() => onMonth(monthShift(month, -1))} aria-label="Previous month"><ChevronLeft className="size-4" /></Button>
        <Button size="icon" variant="outline" onClick={() => onMonth(monthShift(month, 1))} aria-label="Next month"><ChevronRight className="size-4" /></Button>
      </div>
      <div className="hidden md:grid grid-cols-7 gap-px bg-border/50">
        {WEEK.map((d) => <div key={d} className="bg-muted/50 px-2 py-1 text-xs font-semibold text-muted-foreground">{d}</div>)}
        {Array.from({ length: lead }, (_, i) => <div key={`pad-${i}`} className="bg-card min-h-24" />)}
        {days.map((day) => {
          const list = on(day);
          return (
            <div key={day} className="bg-card min-h-24 p-1.5 space-y-1 min-w-0">
              <p className="text-xs font-semibold text-muted-foreground">{Number(day.slice(8))}</p>
              {list.slice(0, 3).map((a) => chip(a, day))}
              {list.length > 3 && <p className="text-[11px] text-muted-foreground">+{list.length - 3} more</p>}
            </div>
          );
        })}
      </div>
      <ul className="md:hidden divide-y divide-border/60">
        {days.filter((d) => on(d).length).map((day) => (
          <li key={day} className="px-4 py-2.5 space-y-1.5">
            <p className="text-xs font-semibold text-muted-foreground">{WEEK[new Date(`${day}T00:00:00Z`).getUTCDay()]} {shortDay(day)}</p>
            <div className="grid grid-cols-2 gap-1.5">{on(day).map((a) => chip(a, day))}</div>
          </li>
        ))}
        {!days.some((d) => on(d).length) && <li className="py-10 text-center text-sm text-muted-foreground">No leave this month</li>}
      </ul>
    </section>
  );
}

/** Leave Management for HR, admins, Super Admin (every department) and managers (their reporting employees) */
export default function LeaveManagementPage() {
  const router = useRouter();
  const pathname = usePathname() ?? "/leave/manage";
  const params = useSearchParams()!;
  const canApprove = useCanApproveLeave();
  const me = useMe();
  const [action, setAction] = useState<{ app: LeaveApplication; action: LeaveAction } | null>(null);
  const [month, setMonth] = useState<string | null>(null);
  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) ?? ""])) as Record<(typeof FILTER_KEYS)[number], string>;
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const openId = params.get("application");

  const setParam = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(changes)) if (v) next.set(k, v); else next.delete(k);
    const s = next.toString();
    router.replace(s ? `${pathname}?${s}` : pathname, { scroll: false });
  };

  const options = useQuery({ queryKey: ["leave", "filter-options"], queryFn: () => api<Options>("/leave/filter-options"), enabled: canApprove, staleTime: 5 * 60_000 });
  const overview = useQuery({
    queryKey: ["leave", "overview", query, month],
    queryFn: () => api<Overview>(`/leave/overview?${query}${month ? `${query ? "&" : ""}month=${month}` : ""}`),
    enabled: canApprove,
    refetchInterval: 60_000,
  });
  const list = useQuery({
    queryKey: ["leave", "applications", query],
    queryFn: () => api<LeaveApplication[]>(`/leave/applications?${query}`),
    enabled: canApprove,
    refetchInterval: 60_000,
  });

  if (me.isLoading) return <div className="page"><LoadingBlock rows={6} /></div>;
  if (!canApprove) return <div className="page"><ErrorState message="Leave Management is for HR, admins and managers" /></div>;
  if (overview.isError) return <div className="page"><ErrorState message={(overview.error as Error).message} /></div>;

  const o = overview.data;
  const columns = [
    { key: "code", label: "ID", render: (a: LeaveApplication) => <span className="font-mono text-xs">{a.code}</span> },
    { key: "employee", label: "Employee", render: (a: LeaveApplication) => <span><b>{a.employeeName}</b><span className="block text-xs text-muted-foreground">{a.departmentName ?? "—"} · {a.designationName}</span></span>, wide: true },
    { key: "type", label: "Leave Type", render: (a: LeaveApplication) => <span>{a.leaveTypeName}{!a.isPaid && <span className="block text-xs text-muted-foreground">Unpaid</span>}</span> },
    { key: "applied", label: "Applied On", render: (a: LeaveApplication) => fmtDate(a.createdAt) },
    { key: "dates", label: "Dates", render: (a: LeaveApplication) => leaveDates(a.fromDate, a.toDate) },
    { key: "days", label: "Total Days", render: (a: LeaveApplication) => durationText(a) },
    { key: "reason", label: "Reason", render: (a: LeaveApplication) => <span className="line-clamp-2">{a.reason}</span>, wide: true },
    { key: "status", label: "Status", render: (a: LeaveApplication) => <LeaveStatusBadge status={a.status} cancelRequested={!!a.cancelRequestedAt} /> },
    { key: "by", label: "Approved/Rejected By", render: (a: LeaveApplication) => <span>{decidedBy(a) ?? "—"}{approverRemarks(a) && <span className="block text-xs text-muted-foreground line-clamp-2">{approverRemarks(a)}</span>}</span> },
    { key: "actions", label: "Actions", render: (a: LeaveApplication) => <LeaveActionButtons application={a} onAction={(act) => setAction({ app: a, action: act })} /> },
  ];
  const pending = (list.data ?? []).filter((a) => a.status === "PENDING" || a.cancelRequestedAt);

  return (
    <div className="page space-y-6">
      <PageHeader title="Leave Management" subtitle="Assign leave and attendance, approve or reject requests, and see who is away.">
        {me.can("leave.settings") && <Button asChild variant="outline"><Link href="/leave/settings"><Settings2 className="size-4" />Leave Settings</Link></Button>}
      </PageHeader>

      <FilterBar>
        <select className={selectCls} value={filters.userId} onChange={(e) => setParam({ userId: e.target.value })} aria-label="Employee">
          <option value="">All employees</option>
          {options.data?.employees.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </select>
        <select className={selectCls} value={filters.departmentId} onChange={(e) => setParam({ departmentId: e.target.value })} aria-label="Department">
          <option value="">All departments</option>
          {options.data?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select className={selectCls} value={filters.designation} onChange={(e) => setParam({ designation: e.target.value })} aria-label="Designation">
          <option value="">All designations</option>
          {options.data?.designations.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <select className={selectCls} value={filters.leaveTypeId} onChange={(e) => setParam({ leaveTypeId: e.target.value })} aria-label="Leave type">
          <option value="">All leave types</option>
          {options.data?.types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <select className={selectCls} value={filters.status} onChange={(e) => setParam({ status: e.target.value })} aria-label="Status">
          <option value="">All statuses</option>
          {(Object.keys(LEAVE_STATUS) as LeaveStatus[]).map((s) => <option key={s} value={s}>{LEAVE_STATUS[s].label}</option>)}
        </select>
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" className={selectCls} value={filters.from} max={filters.to || undefined} onChange={(e) => setParam({ from: e.target.value })} aria-label="From date" />
          <span className="text-sm text-muted-foreground">to</span>
          <input type="date" className={selectCls} value={filters.to} min={filters.from || undefined} onChange={(e) => setParam({ to: e.target.value })} aria-label="To date" />
        </div>
        {query && <Button variant="ghost" size="sm" onClick={() => setParam(Object.fromEntries(FILTER_KEYS.map((k) => [k, null])))}>Clear filters</Button>}
      </FilterBar>

      {!o ? <LoadingBlock rows={2} /> : (
        <div className="grid grid-cols-2 md:grid-cols-4 2xl:grid-cols-7 gap-3 stagger">
          <StatCard label="Pending Requests" value={o.stats.pending} icon={Hourglass} tone="amber" onClick={() => setParam({ status: "PENDING" })} active={filters.status === "PENDING"} />
          <StatCard label="On Leave Today" value={o.stats.onLeaveToday} icon={Plane} tone="purple" />
          <StatCard label="Absent Today" value={o.stats.absentToday} icon={UserX} tone="red" />
          <StatCard label="Upcoming (30 days)" value={o.stats.upcoming} icon={CalendarClock} tone="sky" />
          <StatCard label="Approved" value={o.stats.approved} icon={CalendarCheck} tone="green" onClick={() => setParam({ status: "APPROVED" })} active={filters.status === "APPROVED"} />
          <StatCard label="Rejected" value={o.stats.rejected} icon={CalendarX} tone="red" onClick={() => setParam({ status: "REJECTED" })} active={filters.status === "REJECTED"} />
          <StatCard label="Unpaid Leave" value={o.stats.unpaidDays} sub={`${monthLabel(o.month)} · ${o.stats.unpaidPeople} ${o.stats.unpaidPeople === 1 ? "person" : "people"}`} icon={CalendarOff} tone="red" />
        </div>
      )}

      <Tabs defaultValue={openId || filters.status ? "requests" : "employees"} className="space-y-4">
        <TabsList className="flex-wrap h-auto">
          <TabsTrigger value="employees">Employees</TabsTrigger>
          <TabsTrigger value="requests">Requests{pending.length ? ` (${pending.length})` : ""}</TabsTrigger>
          <TabsTrigger value="today">On leave today</TabsTrigger>
          <TabsTrigger value="absent">Absent</TabsTrigger>
          <TabsTrigger value="upcoming">Upcoming</TabsTrigger>
          <TabsTrigger value="calendar">Calendar</TabsTrigger>
          <TabsTrigger value="departments">Departments</TabsTrigger>
          <TabsTrigger value="unpaid">Unpaid leave</TabsTrigger>
        </TabsList>

        <TabsContent value="employees">
          <AssignLeaveList />
        </TabsContent>

        <TabsContent value="requests">
          {list.isError ? <ErrorState message={(list.error as Error).message} /> : list.isLoading ? <LoadingBlock rows={5} /> : (
            <LeaveHistory
              title={filters.status ? `${LEAVE_STATUS[filters.status as LeaveStatus]?.label ?? ""} applications` : "All applications"}
              rows={list.data ?? []}
              columns={columns}
              csvName="leave-applications"
              empty="No leave applications match these filters"
              onOpen={(a) => setParam({ application: a.id })}
            />
          )}
        </TabsContent>

        <TabsContent value="today">
          {!o ? <LoadingBlock rows={3} /> : (
            <LeaveHistory title={`On leave today · ${shortDay(o.today)}`} rows={o.onLeaveToday} columns={columns.filter((c) => !["applied", "actions", "by"].includes(c.key))} empty="Nobody is on approved leave today" onOpen={(a) => setParam({ application: a.id })} />
          )}
        </TabsContent>

        <TabsContent value="absent">
          <AbsentList query={new URLSearchParams(Object.entries({ userId: filters.userId, departmentId: filters.departmentId, designation: filters.designation }).filter(([, v]) => v)).toString()} />
        </TabsContent>

        <TabsContent value="upcoming">
          {!o ? <LoadingBlock rows={3} /> : (
            <LeaveHistory title="Upcoming approved leave · next 30 days" rows={o.upcoming} columns={columns.filter((c) => !["applied", "by"].includes(c.key))} empty="No approved leave in the next 30 days" onOpen={(a) => setParam({ application: a.id })} />
          )}
        </TabsContent>

        <TabsContent value="calendar">
          {!o ? <LoadingBlock rows={6} /> : <LeaveCalendar month={o.month} apps={o.calendar} onMonth={setMonth} onOpen={(a) => setParam({ application: a.id })} />}
        </TabsContent>

        <TabsContent value="departments">
          {!o ? <LoadingBlock rows={4} /> : (
            <section className="card" aria-label="Department-wise leave summary">
              <div className="px-5 py-3 border-b border-border/50"><p className="text-[15px] font-semibold">Department-wise leave summary</p></div>
              {o.departments.length === 0 ? <p className="py-10 text-center text-sm text-muted-foreground">No leave applications yet</p> : (
                <div className="grid gap-px bg-border/50 sm:grid-cols-2 lg:grid-cols-3">
                  {o.departments.map((d) => (
                    <div key={d.department} className="bg-card p-4 space-y-2">
                      <p className="font-semibold">{d.department}</p>
                      <div className="flex flex-wrap gap-1.5 text-xs">
                        <span className="badge badge-yellow">{d.pending} pending</span>
                        <span className="badge badge-green">{d.approved} approved · {d.approvedDays} days</span>
                        <span className="badge badge-red">{d.rejected} rejected</span>
                        <span className="badge badge-purple">{d.onLeaveToday} on leave today</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </TabsContent>

        <TabsContent value="unpaid">
          <UnpaidLeaveReport
            query={new URLSearchParams(Object.entries({ userId: filters.userId, departmentId: filters.departmentId, designation: filters.designation, from: filters.from, to: filters.to }).filter(([, v]) => v)).toString()}
            onOpenApplication={(id) => setParam({ application: id })}
          />
        </TabsContent>
      </Tabs>

      <LeaveApplicationDialog applicationId={openId} onClose={() => setParam({ application: null })} />
      <LeaveActionDialog application={action?.app ?? null} action={action?.action ?? null} onClose={() => setAction(null)} />
    </div>
  );
}
