"use client";

import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlarmClock, AlertTriangle, ClipboardCheck, Eye, PencilLine } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { timeLabel } from "@/lib/attendance";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Snapshot = { checkInAt: string | null; checkOutAt: string | null; breakMinutes: number; status: string | null } | null;
type Popup = {
  id: string; type: string; title: string; body: string | null; link: string | null; createdAt: string;
  metadata: { date?: string; before?: Snapshot; after?: Snapshot; reason?: string | null; by?: string | null } | null;
};

const ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  "attendance-corrected": PencilLine,
  "attendance-entered": ClipboardCheck,
  "attendance-punch-out-reminder": AlarmClock,
  "attendance-missing-punch-out": AlarmClock,
  "attendance-discrepancy": AlertTriangle,
  "attendance-review": AlertTriangle,
};

const times = (s: Snapshot) => (s ? `${timeLabel(s.checkInAt)} – ${timeLabel(s.checkOutAt)}${s.status ? ` · ${s.status.replace(/_/g, " ").toLowerCase()}` : ""}` : "—");

/**
 * Attendance notices that pop up once on any page: HR's entries and corrections (with the times before and after
 * and the reason), punch-out reminders, and HR's review notices. Waits while a leave pop-up is open.
 */
export function AttendancePopups() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const role = useAuthStore((s) => s.user?.role);
  const { data } = useQuery({
    queryKey: ["attendance", "popups"],
    queryFn: () => api<Popup[]>("/attendance/popups"),
    enabled: !!role && role !== "CLIENT",
    refetchInterval: 60_000,
  });
  // The leave pop-ups' own query (LeavePopups loads it); read here only to wait while one is open
  const leave = useQuery({ queryKey: ["leave", "popups"], queryFn: () => api<unknown[]>("/leave/popups"), enabled: false });
  const dismiss = useMutation({
    mutationFn: (id: string) => api(`/attendance/popups/${id}/dismiss`, { method: "POST" }),
    onMutate: (id) => queryClient.setQueryData<Popup[]>(["attendance", "popups"], (old) => old?.filter((p) => p.id !== id)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["attendance", "popups"] }),
  });
  const popup = (leave.data?.length ?? 0) > 0 ? undefined : data?.[0];
  if (!popup) return null;
  const Icon = ICON[popup.type] ?? ClipboardCheck;
  const warn = popup.type === "attendance-discrepancy" || popup.type === "attendance-review" || popup.type === "attendance-missing-punch-out";
  const m = popup.metadata;

  return (
    <Dialog open onOpenChange={(open) => !open && dismiss.mutate(popup.id)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <div className={`icon-chip size-10 ${warn ? "icon-chip-red" : "icon-chip-amber"}`}><Icon className="size-5" /></div>
            <div className="min-w-0 text-left">
              <DialogTitle>{popup.title}</DialogTitle>
              {(data?.length ?? 0) > 1 && <p className="text-xs text-muted-foreground">{data!.length - 1} more waiting</p>}
            </div>
          </div>
          {popup.type !== "attendance-corrected" && popup.body && <DialogDescription className="pt-2 text-left">{popup.body}</DialogDescription>}
        </DialogHeader>
        {popup.type === "attendance-corrected" && m && (
          <dl className="space-y-1.5 rounded-lg bg-muted/50 p-3 text-sm">
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-muted-foreground">Previous</dt><dd className="line-through decoration-muted-foreground/60">{times(m.before ?? null)}</dd></div>
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-muted-foreground">Updated</dt><dd className="font-semibold">{times(m.after ?? null)}</dd></div>
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-muted-foreground">Reason</dt><dd>{m.reason ?? "—"}</dd></div>
            {m.by && <div className="flex gap-3"><dt className="w-24 shrink-0 text-muted-foreground">Changed by</dt><dd>{m.by}</dd></div>}
          </dl>
        )}
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => dismiss.mutate(popup.id)}>Dismiss</Button>
          {popup.link && (
            <Button variant="outline" onClick={() => { dismiss.mutate(popup.id); router.push(popup.link!); }}>
              <Eye className="size-4" />View attendance
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
