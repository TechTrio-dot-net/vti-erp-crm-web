"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, X } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDateTime, today } from "@/lib/crm";
import { daysText, type LateDeductionLine } from "@/lib/attendance";
import { ErrorState, FilterBar, LoadingBlock, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Review = { month: string; perHalfDay: number; lines: LateDeductionLine[] };

/**
 * Late Deductions for HR: who reached 3, 6, … late arrivals in a month and what that comes to. Nothing is taken
 * from anyone's leave until HR approves it (choosing the leave to deduct from); HR can waive it with a reason.
 */
export function LateDeductions({ initialMonth }: { initialMonth?: string | null }) {
  const [month, setMonth] = useState(initialMonth && /^\d{4}-\d{2}$/.test(initialMonth) ? initialMonth : today().slice(0, 7));
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["attendance", "late-deductions", month],
    queryFn: () => api<Review>(`/attendance/late-deductions?month=${month}`),
  });
  const pending = data?.lines.filter((l) => l.pendingDays > 0) ?? [];
  const settled = data?.lines.filter((l) => l.pendingDays === 0) ?? [];

  return (
    <div className="space-y-4">
      <FilterBar>
        <Input type="month" className="h-9 w-44" value={month} max={today().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
        <p className="text-sm text-muted-foreground">
          {data?.perHalfDay
            ? `Every ${data.perHalfDay} late arrivals in a month come to half a day. Leave is deducted only when you approve it.`
            : "Late deductions are turned off in Settings."}
        </p>
      </FilterBar>
      {isError ? <ErrorState message={(error as Error).message} /> : isLoading || !data ? <LoadingBlock rows={4} /> : (
        <>
          <section className="card" aria-label="Late deductions to review">
            <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50">
              <p className="text-[15px] font-semibold">To review</p>
              <span className="badge badge-gray">{pending.length}</span>
            </div>
            {pending.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">Nothing waiting for this month</p>
            ) : (
              <ul className="divide-y divide-border/50">{pending.map((l) => <PendingLine key={l.userId} line={l} month={month} />)}</ul>
            )}
          </section>
          {settled.length > 0 && (
            <section className="card" aria-label="Late arrivals this month">
              <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50">
                <p className="text-[15px] font-semibold">Late arrivals this month</p>
                <span className="badge badge-gray">{settled.length}</span>
              </div>
              <ul className="divide-y divide-border/50">
                {settled.map((l) => (
                  <li key={l.userId} className="px-5 py-3 space-y-1">
                    <Who line={l} />
                    <Decisions line={l} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function Who({ line }: { line: LateDeductionLine }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p className="font-semibold">{line.name}</p>
      <span className="text-xs text-muted-foreground">{[line.department, line.designation].filter(Boolean).join(" · ")}</span>
      <span className="badge badge-orange">Late {line.lateCount}×</span>
      {line.approvedDays > 0 && <span className="badge badge-red">{daysText(line.approvedDays)} deducted</span>}
      {line.waivedDays > 0 && <span className="badge badge-gray">{daysText(line.waivedDays)} waived</span>}
    </div>
  );
}

function Decisions({ line }: { line: LateDeductionLine }) {
  if (!line.decisions.length) return null;
  return (
    <ul className="text-xs text-muted-foreground space-y-0.5">
      {line.decisions.map((d) => (
        <li key={d.id}>
          {d.status === "APPROVED" ? `${daysText(d.days)} deducted from ${d.leaveType ?? "leave"}` : `${daysText(d.days)} waived`} at {d.lateCount} late
          arrivals · {d.decidedBy ?? "—"} · {fmtDateTime(d.createdAt)}{d.remarks ? ` · ${d.remarks}` : ""}
        </li>
      ))}
    </ul>
  );
}

function PendingLine({ line, month }: { line: LateDeductionLine; month: string }) {
  const queryClient = useQueryClient();
  // Default to the first leave with enough left; unpaid or untracked leave always has room
  const fits = line.balances.find((b) => b.available === null || b.available >= line.pendingDays);
  const [leaveTypeId, setLeaveTypeId] = useState(fits?.leaveTypeId ?? "");
  const [remarks, setRemarks] = useState("");
  const decide = useMutation({
    mutationFn: (action: "APPROVE" | "WAIVE") =>
      api("/attendance/late-deductions", { method: "POST", body: JSON.stringify({ userId: line.userId, month, action, leaveTypeId, remarks }) }),
    onSuccess: (_d, action) => {
      toast.success(action === "APPROVE" ? `${daysText(line.pendingDays)} deducted from ${line.name}'s leave` : `Deduction waived for ${line.name}`);
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
      queryClient.invalidateQueries({ queryKey: ["leave"] });
    },
    onError: (e: Error) => {
      toast.error(e.message);
      queryClient.invalidateQueries({ queryKey: ["attendance", "late-deductions"] });
    },
  });

  return (
    <li className="px-5 py-4 space-y-3">
      <Who line={line} />
      <p className="text-sm">
        <b className="text-red-600 dark:text-red-400">{daysText(line.pendingDays)}</b> of leave due for {line.lateCount} late arrivals.
      </p>
      <Decisions line={line} />
      <div className="flex flex-wrap items-center gap-2">
        <select className={`${selectCls} min-w-52`} value={leaveTypeId} onChange={(e) => setLeaveTypeId(e.target.value)} aria-label={`Leave to deduct from for ${line.name}`}>
          <option value="">Deduct from…</option>
          {line.balances.map((b) => (
            <option key={b.leaveTypeId} value={b.leaveTypeId} disabled={b.available !== null && b.available < line.pendingDays}>
              {b.name}{b.available === null ? (b.isPaid ? "" : " (unpaid)") : ` (${b.available} left)`}
            </option>
          ))}
        </select>
        <Input className="h-9 flex-1 min-w-48" placeholder="Remarks (required to waive)" value={remarks} onChange={(e) => setRemarks(e.target.value)} aria-label={`Remarks for ${line.name}`} />
        <Button variant="outline" onClick={() => decide.mutate("WAIVE")} disabled={decide.isPending || !remarks.trim()}><X />Waive</Button>
        <Button onClick={() => decide.mutate("APPROVE")} disabled={decide.isPending || !leaveTypeId}><Check />Approve &amp; deduct</Button>
      </div>
    </li>
  );
}
