"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CalendarPlus } from "lucide-react";
import { api } from "@/lib/api";
import { today } from "@/lib/crm";
import { ErrorState, LoadingBlock } from "@/components/crm/ui";
import { Input } from "@/components/ui/input";
import { AssignDaysDialog } from "@/components/attendance/AssignDaysDialog";

type Person = { id: string; name: string; role: string; designation: string | null; department: string | null; self: boolean };

/** Every user (never Super Admin or Admin): a name opens the calendar to assign leave or attendance */
export function AssignLeaveList() {
  const [search, setSearch] = useState("");
  const [assigning, setAssigning] = useState<string | null>(null);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["leave", "assign-people"],
    queryFn: () => api<Person[]>("/attendance/assign/people"),
  });
  if (isError) return <ErrorState message={(error as Error).message} />;
  if (isLoading || !data) return <LoadingBlock rows={5} />;
  const term = search.trim().toLowerCase();
  const shown = term ? data.filter((p) => p.name.toLowerCase().includes(term)) : data;

  return (
    <section className="card" aria-label="Assign leave and attendance">
      <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
        <p className="text-[15px] font-semibold">Employees</p>
        <span className="badge badge-gray">{shown.length}</span>
        <span className="text-xs text-muted-foreground">Click a name to assign leave or attendance, for past or coming days.</span>
        <Input type="search" className="h-9 w-48 ml-auto" placeholder="Search employee" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search employee" />
      </div>
      {shown.length === 0 ? <p className="py-10 text-center text-sm text-muted-foreground">No employees to show</p> : (
        <ul className="divide-y divide-border/50">
          {shown.map((p) => (
            <li key={p.id}>
              <button type="button" disabled={p.self} onClick={() => setAssigning(p.id)} className="w-full px-5 py-3 flex items-center gap-3 text-left enabled:hover:bg-muted/40 disabled:cursor-default">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{p.name}</p>
                  <p className="text-xs text-muted-foreground">{[p.designation ?? p.role, p.department].filter(Boolean).join(" · ")}</p>
                </div>
                {p.self
                  ? <span className="text-xs text-muted-foreground">You (someone else assigns yours)</span>
                  : <CalendarPlus className="size-4 text-muted-foreground shrink-0" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {assigning && <AssignDaysDialog userId={assigning} initialMonth={today().slice(0, 7)} onClose={() => setAssigning(null)} />}
    </section>
  );
}
