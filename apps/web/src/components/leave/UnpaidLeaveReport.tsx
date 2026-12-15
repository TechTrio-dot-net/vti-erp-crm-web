"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Download } from "lucide-react";
import { api } from "@/lib/api";
import { downloadCsv, fmtDate, today } from "@/lib/crm";
import { UNPAID_REASON, UNPAID_RULE, daysLabel, type UnpaidPerson } from "@/lib/leave";
import { ErrorState, LoadingBlock } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";

/**
 * Unpaid leave per employee for the filtered dates (this month by default): working days they were away without
 * approved leave. Read-only; it is worked out from attendance and leave, so fixing either changes it.
 */
export function UnpaidLeaveReport({ query, onOpenApplication }: { query: string; onOpenApplication: (id: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["leave", "unpaid", query],
    queryFn: () => api<{ from: string; to: string; people: UnpaidPerson[] }>(`/leave/unpaid${query ? `?${query}` : ""}`),
  });
  if (isError) return <ErrorState message={(error as Error).message} />;
  if (isLoading || !data) return <LoadingBlock rows={4} />;
  const total = Math.round(data.people.reduce((n, p) => n + p.days, 0) * 10) / 10;
  const exportCsv = () =>
    downloadCsv(
      `unpaid-leave-${today()}.csv`,
      ["Employee", "Department", "Designation", "Date", "Days", "Reason"],
      data.people.flatMap((p) => p.items.map((d) => [p.name, p.department, p.designation, d.date, d.days, UNPAID_REASON[d.reason]]))
    );

  return (
    <section className="card" aria-label="Unpaid leave">
      <div className="flex flex-wrap items-start gap-2 px-5 py-3 border-b border-border/50">
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold">
            Unpaid leave · {data.from > data.to ? fmtDate(data.from) : `${fmtDate(data.from)} – ${fmtDate(data.to)}`} · {daysLabel(total)}
          </p>
          <p className="text-xs text-muted-foreground">{UNPAID_RULE} Today is counted once it is over.</p>
        </div>
        {data.people.length > 0 && <Button variant="outline" size="sm" onClick={exportCsv}><Download className="size-3.5" />CSV</Button>}
      </div>
      {data.people.length === 0 ? (
        <p className="py-12 px-6 text-center text-sm text-muted-foreground">No unpaid leave for these dates</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {data.people.map((p) => {
            const expanded = open === p.userId;
            return (
              <li key={p.userId}>
                <button type="button" className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-muted/40" onClick={() => setOpen(expanded ? null : p.userId)} aria-expanded={expanded}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold">{p.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{[p.department, p.designation].filter(Boolean).join(" · ") || "—"}</span>
                  </span>
                  <span className="badge badge-red whitespace-nowrap">{daysLabel(p.days)} unpaid</span>
                  <ChevronDown className={`size-4 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} />
                </button>
                {expanded && (
                  <ul className="bg-muted/30 px-5 py-2 space-y-1.5">
                    {p.items.map((d) => (
                      <li key={d.date} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                        <span className="w-24 tabular-nums">{fmtDate(d.date)}</span>
                        <span className="text-xs font-medium">{d.days === 0.5 ? "Half day" : "Full day"}</span>
                        <span className="text-muted-foreground">{UNPAID_REASON[d.reason]}</span>
                        {d.applicationId && (
                          <button type="button" className="ml-auto text-xs underline underline-offset-2 text-muted-foreground hover:text-foreground" onClick={() => onOpenApplication(d.applicationId!)}>
                            View application
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
