"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarCheck, CalendarX, CalendarClock, Check, Eye, X } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/store/auth";
import { durationText, leaveDates, type LeaveApplication } from "@/lib/leave";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LeaveActionDialog, type LeaveAction } from "./LeaveActionDialog";
import { LeaveStatusBadge } from "./LeaveApplicationDialog";

type Popup = { notificationId: string; type: string; title: string; body: string | null; createdAt: string; application: LeaveApplication };

const ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  "leave-applied": CalendarClock,
  "leave-cancel-requested": CalendarClock,
  "leave-approved": CalendarCheck,
  "leave-cancel-declined": CalendarCheck,
  "leave-rejected": CalendarX,
  "leave-cancelled": CalendarX,
};

function Row({ label, value }: { label: string; value?: React.ReactNode }) {
  if (!value) return null;
  return (
    <div className="grid grid-cols-[7.5rem_1fr] gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium break-words">{value}</span>
    </div>
  );
}

/**
 * Dashboard pop-ups for leave: a new application (or cancellation request) for approvers, and the decision on
 * their own leave for employees. Loaded from the server, so a pop-up waits for someone who was offline; closing
 * one (Dismiss) never shows it again, and the notification stays in the notification centre. Mounted once, in the
 * dashboard layout; it refreshes when the live-update signal for leave changes.
 */
export function LeavePopups() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const token = useAuthStore((s) => s.token);
  const role = useAuthStore((s) => s.user?.role);
  const [action, setAction] = useState<{ app: LeaveApplication; action: LeaveAction; notificationId: string } | null>(null);
  const { data } = useQuery({
    queryKey: ["leave", "popups"],
    queryFn: () => api<Popup[]>("/leave/popups"),
    enabled: !!token && role !== "CLIENT",
    refetchInterval: 60_000,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => api(`/leave/popups/${id}/dismiss`, { method: "POST" }),
    onMutate: (id) => queryClient.setQueryData<Popup[]>(["leave", "popups"], (old) => old?.filter((p) => p.notificationId !== id)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["leave", "popups"] }),
  });

  const popup = data?.[0];
  if (!popup && !action) return null;

  const view = (p: Popup) => {
    dismiss.mutate(p.notificationId);
    router.push(p.type === "leave-applied" || p.type === "leave-cancel-requested" ? `/leave/manage?application=${p.application.id}` : `/leave?application=${p.application.id}`);
  };
  const a = popup?.application;
  const forApprover = popup?.type === "leave-applied" || popup?.type === "leave-cancel-requested";
  const Icon = ICON[popup?.type ?? ""] ?? CalendarClock;
  const tone = popup?.type === "leave-rejected" || popup?.type === "leave-cancelled" ? "icon-chip-red" : popup?.type === "leave-approved" || popup?.type === "leave-cancel-declined" ? "icon-chip-green" : "icon-chip-amber";

  return (
    <>
      <Dialog open={!!popup && !action} onOpenChange={(open) => !open && popup && dismiss.mutate(popup.notificationId)}>
        <DialogContent className="max-w-md">
          {popup && a && (
            <>
              <DialogHeader>
                <div className="flex items-center gap-3">
                  <div className={`icon-chip size-10 ${tone}`}><Icon className="size-5" /></div>
                  <div className="min-w-0 text-left">
                    <DialogTitle>{popup.title}</DialogTitle>
                    {(data?.length ?? 0) > 1 && <p className="text-xs text-muted-foreground">{data!.length - 1} more waiting</p>}
                  </div>
                </div>
                {!forApprover && popup.body && <DialogDescription className="pt-2 text-left">{popup.body}</DialogDescription>}
              </DialogHeader>
              <div className="space-y-1.5 rounded-lg bg-muted/50 p-3">
                {forApprover && <Row label="Employee" value={a.employeeName} />}
                {forApprover && <Row label="Department" value={a.departmentName ?? "—"} />}
                <Row label="Leave Type" value={`${a.leaveTypeName}${a.isPaid ? "" : " (unpaid)"}`} />
                <Row label="Duration" value={durationText(a)} />
                <Row label="Dates" value={leaveDates(a.fromDate, a.toDate)} />
                <Row label="Reason" value={a.reason} />
                {popup.type === "leave-cancel-requested" && <Row label="Cancel reason" value={a.cancelRequestReason} />}
                {!forApprover && (a.status === "REJECTED" || a.status === "APPROVED") && <Row label={a.status === "REJECTED" ? "Rejected By" : "Approved By"} value={a.decidedByName} />}
                {!forApprover && a.status === "REJECTED" && <Row label="Reason" value={a.decisionRemarks} />}
                {!forApprover && a.status === "APPROVED" && <Row label="Remarks" value={a.decisionRemarks} />}
                {!forApprover && a.status === "CANCELLED" && <Row label="Cancelled By" value={a.cancelledByName} />}
                <Row label="Status" value={<LeaveStatusBadge status={a.status} cancelRequested={!!a.cancelRequestedAt} />} />
              </div>
              <DialogFooter className="gap-2 flex-wrap sm:justify-between">
                <Button variant="ghost" onClick={() => dismiss.mutate(popup.notificationId)}>Dismiss</Button>
                <div className="flex flex-wrap gap-2 justify-end">
                  <Button variant="outline" onClick={() => view(popup)}><Eye className="size-4" />View Application</Button>
                  {popup.type === "leave-applied" && a.actions.reject && (
                    <Button variant="destructive" onClick={() => setAction({ app: a, action: "reject", notificationId: popup.notificationId })}><X className="size-4" />Reject</Button>
                  )}
                  {popup.type === "leave-applied" && a.actions.approve && (
                    <Button className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => setAction({ app: a, action: "approve", notificationId: popup.notificationId })}><Check className="size-4" />Approve</Button>
                  )}
                  {popup.type === "leave-cancel-requested" && a.actions.keep && (
                    <Button variant="outline" onClick={() => setAction({ app: a, action: "keep", notificationId: popup.notificationId })}>Keep leave</Button>
                  )}
                  {popup.type === "leave-cancel-requested" && a.actions.cancel && (
                    <Button variant="destructive" onClick={() => setAction({ app: a, action: "cancel", notificationId: popup.notificationId })}>Cancel leave</Button>
                  )}
                </div>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      <LeaveActionDialog
        application={action?.app ?? null}
        action={action?.action ?? null}
        onClose={() => setAction(null)}
        onDone={() => action && dismiss.mutate(action.notificationId)}
      />
    </>
  );
}
