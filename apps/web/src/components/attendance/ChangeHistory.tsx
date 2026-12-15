"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { History } from "lucide-react";
import { api } from "@/lib/api";
import { fmtDateTime, fmtDay } from "@/lib/crm";
import { SOURCE_LABEL, timeLabel, type AttendanceSource } from "@/lib/attendance";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Snap = { checkInAt: string | null; checkOutAt: string | null; breakMinutes: number; status: string | null; note: string | null } | null;
type Change = { id: string; action: string; source: AttendanceSource | null; reason: string | null; before: Snap; after: Snap; changedByName: string | null; createdAt: string };

const ACTION: Record<string, string> = { PUNCH_IN: "Punched in", PUNCH_OUT: "Punched out", HR_ENTRY: "Entered by HR", HR_CORRECTION: "Corrected" };
const snap = (s: Snap) => (s ? `${timeLabel(s.checkInAt)} – ${timeLabel(s.checkOutAt)} · ${s.status?.replace(/_/g, " ").toLowerCase() ?? "—"}${s.breakMinutes ? ` · break ${s.breakMinutes}m` : ""}` : "No record");

/** Every punch, entry and correction of one day: who, when, the times before and after, and the reason */
export function ChangeHistoryButton({ userId, date, name, compact = false }: { userId: string; date: string; name?: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: ["attendance", "changes", userId, date],
    queryFn: () => api<Change[]>(`/attendance/${userId}/${date}/changes`),
    enabled: open,
  });
  return (
    <>
      <Button size="sm" variant="ghost" className="h-8 px-2" title="Change history" onClick={() => setOpen(true)} aria-label={`Change history${name ? ` for ${name}` : ""} on ${fmtDay(date)}`}>
        <History className="size-3.5" />{!compact && "History"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>{name ? `${name} · ` : ""}{fmtDay(date)}</DialogTitle></DialogHeader>
          {isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : !data?.length ? <p className="text-sm text-muted-foreground">No changes recorded.</p> : (
            <ol className="space-y-3 max-h-[60vh] overflow-y-auto">
              {data.map((c) => (
                <li key={c.id} className="rounded-lg border border-border/60 p-3 text-sm space-y-1">
                  <p className="font-semibold">{ACTION[c.action] ?? c.action} <span className="font-normal text-muted-foreground">by {c.changedByName ?? "—"} · {fmtDateTime(c.createdAt)}</span></p>
                  {c.source && <p className="text-xs text-muted-foreground">{SOURCE_LABEL[c.source]}</p>}
                  {(c.action === "HR_CORRECTION" || c.action === "HR_ENTRY") && (
                    <>
                      {c.action === "HR_CORRECTION" && <p><span className="text-muted-foreground">Before:</span> {snap(c.before)}</p>}
                      <p><span className="text-muted-foreground">{c.action === "HR_CORRECTION" ? "After:" : "Entered:"}</span> {snap(c.after)}</p>
                    </>
                  )}
                  {c.reason && <p><span className="text-muted-foreground">Reason:</span> {c.reason}</p>}
                </li>
              ))}
            </ol>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
