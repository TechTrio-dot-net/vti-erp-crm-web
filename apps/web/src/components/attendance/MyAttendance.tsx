"use client";

import { useState } from "react";
import { AlarmClock, CalendarCheck, CalendarMinus, CalendarX, Clock, Plane, Timer, TrendingUp } from "lucide-react";
import { fmtDay, today } from "@/lib/crm";
import { DAY_STATUS, FLAG_LABEL, SOURCE_LABEL, hoursText, timeLabel, type MyDay } from "@/lib/attendance";
import { ErrorState, FilterBar, LoadingBlock, StatCard, selectCls } from "@/components/crm/ui";
import { Input } from "@/components/ui/input";
import { useAttendanceMe } from "./AttendanceCard";
import { ChangeHistoryButton } from "./ChangeHistory";
import { AttendanceDownload } from "./AttendanceDownload";

export function DayBadges({ day }: { day: Pick<MyDay, "dayStatus" | "flags"> }) {
  const [label, cls] = DAY_STATUS[day.dayStatus] ?? [day.dayStatus, "badge-gray"];
  const flags = day.flags.filter((f) => f !== "MISSING_PUNCH_IN" && f !== "MISSING_PUNCH_OUT");
  return (
    <span className="flex flex-wrap items-center gap-1">
      <span className={`badge ${cls}`}>{label}</span>
      {flags.map((f) => <span key={f} className={`badge ${FLAG_LABEL[f][1]}`}>{FLAG_LABEL[f][0]}</span>)}
    </span>
  );
}

const sourceText = (d: Pick<MyDay, "checkInSource" | "checkOutSource">) => {
  const s = [...new Set([d.checkInSource, d.checkOutSource].filter(Boolean))] as Array<keyof typeof SOURCE_LABEL>;
  return s.length ? s.map((x) => SOURCE_LABEL[x]).join(" · ") : "—";
};

/** The employee's own attendance: every day of a month or a date range, with its punches, hours and totals */
export function MyAttendance({ userId }: { userId: string }) {
  const [mode, setMode] = useState<"month" | "range">("month");
  const [month, setMonth] = useState(() => today().slice(0, 7));
  const [range, setRange] = useState(() => ({ from: `${today().slice(0, 7)}-01`, to: today() }));
  const query = mode === "month" ? `month=${month}` : `from=${range.from}&to=${range.to}`;
  const { data, isLoading, isError, error } = useAttendanceMe(query);

  return (
    <div className="space-y-4">
      <FilterBar>
        <select className={selectCls} value={mode} onChange={(e) => setMode(e.target.value as "month" | "range")} aria-label="Show by">
          <option value="month">Month</option>
          <option value="range">Date range</option>
        </select>
        {mode === "month" ? (
          <Input type="month" className="h-9 w-44" value={month} max={today().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
        ) : (
          <>
            <Input type="date" className="h-9 w-40" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange((r) => ({ ...r, from: e.target.value }))} aria-label="From" />
            <span className="text-sm text-muted-foreground">to</span>
            <Input type="date" className="h-9 w-40" value={range.to} min={range.from} max={today()} onChange={(e) => e.target.value && setRange((r) => ({ ...r, to: e.target.value }))} aria-label="To" />
          </>
        )}
        <div className="ml-auto">
          {/* Your own days only: the server never sends anyone else's */}
          <AttendanceDownload
            options={[
              { key: "period", label: mode === "month" ? "This month" : "This date range", sub: "One line per date", query: { kind: "detailed", userId, ...(mode === "month" ? { month } : range) } },
              { key: "overall", label: "Overall", sub: "Every record since joining", query: { kind: "detailed", userId, overall: "1" } },
            ]}
          />
        </div>
      </FilterBar>
      {isError ? <ErrorState message={(error as Error).message} /> : isLoading || !data ? <LoadingBlock rows={6} /> : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatCard label="Present" value={data.summary.present} icon={CalendarCheck} tone="green" />
            <StatCard label="Absent" value={data.summary.absent} icon={CalendarX} tone="red" />
            <StatCard label="Half Days" value={data.summary.halfDays} icon={Clock} tone="amber" />
            <StatCard label="Late Arrivals" value={data.summary.late} icon={AlarmClock} tone="amber" />
            <StatCard
              label="Late Deduction"
              value={`${data.summary.lateDeductionDays} day${data.summary.lateDeductionDays === 1 ? "" : "s"}`}
              sub={data.lateRule.perHalfDay ? `Deducted from leave by HR · every ${data.lateRule.perHalfDay} late arrivals in a month = ½ day` : "Not applied"}
              icon={CalendarMinus}
              tone="red"
            />
            <StatCard label="Approved Leave" value={data.summary.leave} icon={Plane} tone="purple" />
            <StatCard label="Hours Worked" value={hoursText(data.summary.workedMinutes)} icon={Timer} tone="blue" />
            <StatCard label="Overtime" value={hoursText(data.summary.overtimeMinutes)} icon={TrendingUp} tone="sky" />
          </div>
          <section className="card" aria-label="Daily attendance">
            <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
              <p className="text-[15px] font-semibold">Daily Attendance</p>
              <span className="badge badge-gray">{data.days.length}</span>
              {data.summary.missingPunches > 0 && <span className="badge badge-red">{data.summary.missingPunches} missing punch{data.summary.missingPunches === 1 ? "" : "es"}</span>}
            </div>
            <div className="hidden lg:block">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground border-b border-border/50">
                    <th className="px-4 py-2 font-semibold">Date</th><th className="px-3 py-2 font-semibold">Status</th>
                    <th className="px-3 py-2 font-semibold">Punch In</th><th className="px-3 py-2 font-semibold">Punch Out</th>
                    <th className="px-3 py-2 font-semibold">Break</th><th className="px-3 py-2 font-semibold">Hours</th>
                    <th className="px-3 py-2 font-semibold">Late</th><th className="px-3 py-2 font-semibold">Overtime</th>
                    <th className="px-3 py-2 font-semibold">Source</th><th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {data.days.map((d) => (
                    <tr key={d.date}>
                      <td className="px-4 py-2.5 whitespace-nowrap font-medium">{fmtDay(d.date)}</td>
                      <td className="px-3 py-2.5"><DayBadges day={d} /></td>
                      <td className="px-3 py-2.5 tabular-nums">{d.checkInAt ? timeLabel(d.checkInAt) : "—"}</td>
                      <td className="px-3 py-2.5 tabular-nums">{d.checkOutAt ? timeLabel(d.checkOutAt) : "—"}</td>
                      <td className="px-3 py-2.5 tabular-nums">{d.breakMinutes ? `${d.breakMinutes}m` : "—"}</td>
                      <td className="px-3 py-2.5 tabular-nums font-semibold">{hoursText(d.netMinutes)}</td>
                      <td className="px-3 py-2.5 tabular-nums">{d.lateMinutes ? `${d.lateMinutes}m` : "—"}</td>
                      <td className="px-3 py-2.5 tabular-nums">{hoursText(d.overtimeMinutes)}</td>
                      <td className="px-3 py-2.5 text-xs text-muted-foreground">{sourceText(d)}</td>
                      <td className="px-3 py-2.5 text-right">{d.id && <ChangeHistoryButton userId={userId} date={d.date} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="lg:hidden divide-y divide-border/50">
              {data.days.map((d) => (
                <li key={d.date} className="px-4 py-3 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold flex-1">{fmtDay(d.date)}</p>
                    <DayBadges day={d} />
                  </div>
                  <p className="text-sm text-muted-foreground tabular-nums">
                    In {d.checkInAt ? timeLabel(d.checkInAt) : "—"} · Out {d.checkOutAt ? timeLabel(d.checkOutAt) : "—"} · {hoursText(d.netMinutes)}
                    {d.breakMinutes ? ` · break ${d.breakMinutes}m` : ""}{d.lateMinutes ? ` · ${d.lateMinutes}m late` : ""}
                  </p>
                  {d.id && <ChangeHistoryButton userId={userId} date={d.date} />}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
