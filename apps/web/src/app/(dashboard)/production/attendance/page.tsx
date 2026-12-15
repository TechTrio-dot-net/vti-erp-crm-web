"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CalendarCheck, CalendarOff, CalendarX, Plane, UserMinus } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDateTime, fmtDay, today } from "@/lib/crm";
import { PRODUCTION_ROLE_LABELS, PRODUCTION_ROLES } from "@/lib/production";
import { UNPAID_REASON, type UnpaidReason } from "@/lib/leave";
import { DataTable, ErrorState, FilterBar, LoadingBlock, PageHeader, StatCard, selectCls } from "@/components/crm/ui";
import { DateRange } from "@/components/production/TaskTable";

type Row = {
  userId: string; name: string; role: string; roleLabel: string; date: string; status: string; checkInAt: string | null; checkOutAt: string | null;
  note: string | null; workingMinutes: number;
  /** Set when an approved leave application wrote this day */
  leaveType?: string | null; leavePaid?: boolean | null; halfDaySession?: "FIRST_HALF" | "SECOND_HALF" | null;
  /** Away without approved leave: 1, 0.5 or 0 days of unpaid leave */
  unpaidDays?: number; unpaidReason?: UnpaidReason | null;
};
type Data = { from: string; to: string; rows: Row[]; summary: { present: number; absent: number; leave: number; notCheckedIn: number; unpaidDays: number }; canManage: boolean };

const STATUS_BADGE: Record<string, [string, string]> = {
  PRESENT: ["badge-green", "Present"], HALF_DAY: ["badge-yellow", "Half day"], ABSENT: ["badge-red", "Absent"], LEAVE: ["badge-purple", "Leave"],
  NOT_CHECKED_IN: ["badge-orange", "Not checked in"],
};

/** Attendance of every employee (production roles first), separate from task time tracking */
export default function AttendancePage() {
  const queryClient = useQueryClient();
  const [range, setRange] = useState({ from: today(), to: today() });
  const [role, setRole] = useState("");
  const params = new URLSearchParams(Object.entries({ ...range, role }).filter(([, v]) => v));
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["attendance", "all", params.toString()],
    queryFn: () => api<Data>(`/attendance?${params}`),
    refetchInterval: 60_000,
  });
  const mark = useMutation({
    mutationFn: ({ userId, date, status }: { userId: string; date: string; status: string }) =>
      api(`/attendance/${userId}/${date}`, { method: "PUT", body: JSON.stringify({ status }) }),
    onSuccess: () => { toast.success("Attendance updated"); queryClient.invalidateQueries({ queryKey: ["attendance"] }); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isError) return <div className="page"><ErrorState message={(error as Error).message} /></div>;
  return (
    <div className="page space-y-6">
      <PageHeader title="Attendance" subtitle="Check-in, check-out and leave. Task timers never mark anyone present." />
      <FilterBar>
        <DateRange label="Dates" from={range.from} to={range.to} onChange={(from, to) => setRange({ from: from || today(), to: to || from || today() })} />
        <select className={selectCls} value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          <option value="">All roles</option>
          {PRODUCTION_ROLES.map((r) => <option key={r} value={r}>{PRODUCTION_ROLE_LABELS[r]}</option>)}
          <option value="VTI_COORDINATION">Coordinator</option>
          <option value="SALES">BDM</option>
        </select>
      </FilterBar>
      {isLoading || !data ? <LoadingBlock rows={8} /> : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-4">
            <StatCard label="Present" value={data.summary.present} icon={CalendarCheck} tone="green" />
            <StatCard label="Not checked in" value={data.summary.notCheckedIn} icon={UserMinus} tone="amber" />
            <StatCard label="Absent" value={data.summary.absent} icon={CalendarX} tone="red" />
            <StatCard label="On leave" value={data.summary.leave} icon={Plane} tone="purple" />
            <StatCard label="Unpaid leave" value={data.summary.unpaidDays} sub="Days without approved leave" icon={CalendarOff} tone="red" />
          </div>
          <DataTable
            title={data.from === data.to ? `Attendance · ${fmtDay(data.from)}` : `Attendance · ${fmtDay(data.from)} – ${fmtDay(data.to)}`}
            rows={data.rows as unknown as Array<Record<string, unknown>>}
            csvName="attendance"
            empty="No employees match"
            columns={[
              { key: "date", label: "Date", render: (r) => fmtDay(r.date as string) },
              { key: "name", label: "Employee", className: "font-semibold" },
              { key: "roleLabel", label: "Role" },
              { key: "status", label: "Status", render: (r) => {
                const [cls, label] = STATUS_BADGE[r.status as string] ?? ["badge-gray", r.status as string];
                const leaveType = r.leaveType as string | null | undefined;
                const session = r.halfDaySession === "FIRST_HALF" ? " · first half" : r.halfDaySession === "SECOND_HALF" ? " · second half" : "";
                const unpaid = Number(r.unpaidDays ?? 0);
                return (
                  <span className="flex flex-wrap items-center gap-1">
                    <span className={`badge ${cls}`}>{label}</span>
                    {leaveType && <span className={`badge ${r.leavePaid ? "badge-blue" : "badge-gray"}`} title={`${leaveType}${session}`}>{r.leavePaid ? "Paid" : "Unpaid"} · {leaveType}</span>}
                    {unpaid > 0 && (
                      <span className="badge badge-red" title={r.unpaidReason ? UNPAID_REASON[r.unpaidReason as UnpaidReason] : undefined}>
                        Unpaid leave{unpaid === 0.5 ? " · ½ day" : ""}
                      </span>
                    )}
                  </span>
                );
              }, csv: (r) => `${(STATUS_BADGE[r.status as string] ?? ["", r.status as string])[1]}${r.leaveType ? ` (${r.leavePaid ? "Paid" : "Unpaid"} ${r.leaveType as string})` : ""}${Number(r.unpaidDays ?? 0) > 0 ? ` · Unpaid leave ${r.unpaidDays as number} day` : ""}` },
              { key: "checkInAt", label: "Check-in", render: (r) => fmtDateTime(r.checkInAt as string | null) },
              { key: "checkOutAt", label: "Check-out", render: (r) => fmtDateTime(r.checkOutAt as string | null) },
              { key: "workingMinutes", label: "Working hours", align: "right", render: (r) => {
                const m = r.workingMinutes as number;
                return m ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : "—";
              } },
              { key: "note", label: "Note" },
              ...(data.canManage ? [{
                key: "mark", label: "Mark", render: (r: Record<string, unknown>) => (
                  <select
                    className={`${selectCls} h-8 text-xs`}
                    value=""
                    aria-label={`Mark attendance for ${r.name as string}`}
                    disabled={mark.isPending}
                    onChange={(e) => e.target.value && mark.mutate({ userId: r.userId as string, date: r.date as string, status: e.target.value })}
                  >
                    <option value="">Set…</option>
                    <option value="PRESENT">Present</option><option value="HALF_DAY">Half day</option><option value="LEAVE">Leave</option><option value="ABSENT">Absent</option>
                  </select>
                ),
              }] : []),
            ]}
          />
        </>
      )}
    </div>
  );
}
