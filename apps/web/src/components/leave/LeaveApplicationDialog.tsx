"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Check, FileText, Loader2, Undo2, X, XCircle } from "lucide-react";
import { api, authedFetch } from "@/lib/api";
import { fmtDateTime } from "@/lib/crm";
import {
  EVENT_LABEL, LEAVE_STATUS, SESSION_LABEL, approverRemarks, decidedBy, durationText, leaveDates,
  type LeaveApplication, type LeaveBalance, type LeaveEvent, type LeaveStatus,
} from "@/lib/leave";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LeaveActionDialog, type LeaveAction } from "./LeaveActionDialog";

export function LeaveStatusBadge({ status, cancelRequested }: { status: LeaveStatus; cancelRequested?: boolean }) {
  const meta = LEAVE_STATUS[status] ?? { label: status, badge: "badge-gray" };
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <span className={`badge ${meta.badge}`}>{meta.label}</span>
      {cancelRequested && status === "APPROVED" && <span className="badge badge-orange">Cancel requested</span>}
    </span>
  );
}

/** Opens the supporting document with the signed-in user's token */
export async function openLeaveDocument(applicationId: string) {
  const res = await authedFetch(`/leave/applications/${applicationId}/document`);
  if (!res.ok) {
    toast.error("Could not open the document");
    return;
  }
  const url = URL.createObjectURL(await res.blob());
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** The buttons an application offers the viewer (approve, reject, cancel, withdraw…) */
export function LeaveActionButtons({ application, onAction, size = "sm" }: { application: LeaveApplication; onAction: (a: LeaveAction) => void; size?: "sm" | "default" }) {
  const a = application.actions;
  return (
    <div className="flex flex-wrap gap-1.5">
      {a.approve && <Button size={size} onClick={() => onAction("approve")} className="bg-emerald-600 hover:bg-emerald-700 text-white"><Check className="size-3.5" />Approve</Button>}
      {a.reject && <Button size={size} variant="destructive" onClick={() => onAction("reject")}><X className="size-3.5" />Reject</Button>}
      {a.keep && <Button size={size} variant="outline" onClick={() => onAction("keep")}>Keep leave</Button>}
      {a.cancel && <Button size={size} variant="outline" onClick={() => onAction("cancel")}><XCircle className="size-3.5" />Cancel leave</Button>}
      {a.withdraw && <Button size={size} variant="outline" onClick={() => onAction("withdraw")}><Undo2 className="size-3.5" />Withdraw</Button>}
      {a.requestCancel && <Button size={size} variant="outline" onClick={() => onAction("requestCancel")}>Request cancellation</Button>}
    </div>
  );
}

type Detail = LeaveApplication & { events: LeaveEvent[]; balance: LeaveBalance | null };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="text-sm font-medium break-words">{children ?? "—"}</div>
    </div>
  );
}

/** One application in full: details, approver remarks, audit trail and the actions the viewer may take */
export function LeaveApplicationDialog({ applicationId, onClose }: { applicationId: string | null; onClose: () => void }) {
  const [action, setAction] = useState<LeaveAction | null>(null);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["leave", "application", applicationId],
    queryFn: () => api<Detail>(`/leave/applications/${applicationId}`),
    enabled: !!applicationId,
  });

  return (
    <>
      <Dialog open={!!applicationId && !action} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle>Leave application {data?.code ?? ""}</DialogTitle></DialogHeader>
          {isLoading ? (
            <div className="py-10 flex justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
          ) : isError || !data ? (
            <p className="text-sm text-destructive">{(error as Error)?.message ?? "Not found"}</p>
          ) : (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center gap-2">
                <LeaveStatusBadge status={data.status} cancelRequested={!!data.cancelRequestedAt} />
                <span className={`badge ${data.isPaid ? "badge-blue" : "badge-gray"}`}>{data.isPaid ? "Paid" : "Unpaid"}</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                <Field label="Employee">{data.employeeName}</Field>
                <Field label="Department">{data.departmentName}</Field>
                <Field label="Designation">{data.designationName}</Field>
                <Field label="Leave type">{data.leaveTypeName}</Field>
                <Field label="Duration">{data.durationType === "HALF_DAY" ? `Half Day · ${SESSION_LABEL[data.halfDaySession ?? "FIRST_HALF"]}` : durationText(data)}</Field>
                <Field label="Dates">{leaveDates(data.fromDate, data.toDate)}</Field>
                <Field label="Applied on">{fmtDateTime(data.createdAt)}</Field>
                <Field label="Approved / Rejected by">{decidedBy(data)}</Field>
                <Field label="Decided on">{fmtDateTime(data.status === "CANCELLED" ? data.cancelledAt : data.decidedAt)}</Field>
              </div>
              <Field label="Reason"><span className="font-normal whitespace-pre-wrap">{data.reason}</span></Field>
              {approverRemarks(data) && <Field label="Approver remarks"><span className="font-normal whitespace-pre-wrap">{approverRemarks(data)}</span></Field>}
              {data.cancelRequestedAt && (
                <div className="rounded-lg border border-orange-300 bg-orange-50 dark:bg-orange-950/30 p-3 text-sm">
                  <b>Cancellation requested</b> {fmtDateTime(data.cancelRequestedAt)}: {data.cancelRequestReason}
                </div>
              )}
              {data.attendanceSkipped.length > 0 && (
                <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />Attendance not changed on {data.attendanceSkipped.join(", ")}: the employee had already checked in.
                </p>
              )}
              {data.balance?.tracked && (
                <p className="text-xs text-muted-foreground">
                  {data.balance.name} balance: {data.balance.allocated} a year · {data.balance.used} taken · {data.balance.pending} pending · <b className="text-foreground">{data.balance.available} available</b>
                </p>
              )}
              {data.document && (
                <Button variant="outline" size="sm" onClick={() => openLeaveDocument(data.id)}><FileText className="size-4" />{data.document.name}</Button>
              )}
              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">History</p>
                <ol className="space-y-1.5 text-sm border-l-2 border-border pl-3">
                  {data.events.map((e) => (
                    <li key={e.id}>
                      <b>{EVENT_LABEL[e.action] ?? e.action}</b> by {e.actorName ?? "—"} · <span className="text-muted-foreground">{fmtDateTime(e.createdAt)}</span>
                      {e.remarks && <span className="block text-muted-foreground">“{e.remarks}”</span>}
                    </li>
                  ))}
                </ol>
              </div>
              <LeaveActionButtons application={data} onAction={setAction} size="default" />
            </div>
          )}
        </DialogContent>
      </Dialog>
      <LeaveActionDialog application={data ?? null} action={action} onClose={() => setAction(null)} />
    </>
  );
}
