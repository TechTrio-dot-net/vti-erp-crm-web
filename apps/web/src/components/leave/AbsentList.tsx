"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { today } from "@/lib/crm";
import { shortDay } from "@/lib/leave";
import { ErrorState, LoadingBlock, selectCls } from "@/components/crm/ui";

type Row = { userId: string; name: string; date: string; department: string | null; designation: string | null; markedBy: string | null };
type Absent = { today: string; date: string; rows: Row[]; upcoming: Row[] };

function Rows({ title, rows, empty, dated }: { title: string; rows: Row[]; empty: string; dated?: boolean }) {
  return (
    <section className="card" aria-label={title}>
      <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50">
        <p className="text-[15px] font-semibold">{title}</p>
        <span className="badge badge-gray">{rows.length}</span>
      </div>
      {rows.length === 0 ? <p className="py-10 text-center text-sm text-muted-foreground">{empty}</p> : (
        <ul className="divide-y divide-border/50">
          {rows.map((r) => (
            <li key={`${r.userId}-${r.date}`} className="px-5 py-3 flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{r.name}</p>
                <p className="text-xs text-muted-foreground">{[r.designation, r.department].filter(Boolean).join(" · ") || "—"}</p>
              </div>
              {dated && <span className="text-sm tabular-nums">{shortDay(r.date)}</span>}
              <span className="badge badge-red">{r.markedBy ? `Marked by ${r.markedBy}` : "Did not check in"}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Who is absent on a chosen day (today to start with), and the absences marked for the coming days */
export function AbsentList({ query }: { query: string }) {
  const [date, setDate] = useState(today);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["leave", "absent", date, query],
    queryFn: () => api<Absent>(`/leave/absent?date=${date}${query ? `&${query}` : ""}`),
    refetchInterval: 60_000,
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input type="date" className={selectCls} value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Absent on" />
        <span className="text-xs text-muted-foreground">Today and coming days list those marked Absent. Past days also list anyone who did not check in and had no approved leave.</span>
      </div>
      {isError ? <ErrorState message={(error as Error).message} /> : isLoading || !data ? <LoadingBlock rows={3} /> : (
        <>
          <Rows title={`Absent ${data.date === data.today ? "today" : "on"} · ${shortDay(data.date)}`} rows={data.rows} empty="Nobody is absent on this day" />
          <Rows title="Marked absent in advance · next 30 days" rows={data.upcoming} empty="No absences marked ahead" dated />
        </>
      )}
    </div>
  );
}
