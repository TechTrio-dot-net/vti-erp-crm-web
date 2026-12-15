"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { durationText, leaveDates, type LeaveApplication } from "@/lib/leave";
import { textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";

export type LeaveAction = "approve" | "reject" | "cancel" | "keep" | "withdraw" | "requestCancel";

const META: Record<LeaveAction, { title: string; button: string; done: string; field?: string; fieldLabel?: string; required?: boolean; destructive?: boolean; path: string }> = {
  approve: { title: "Approve leave", button: "Approve", done: "Leave approved", field: "remarks", fieldLabel: "Remarks (optional)", path: "approve" },
  reject: { title: "Reject leave", button: "Reject", done: "Leave rejected", field: "reason", fieldLabel: "Reason for rejection (required)", required: true, destructive: true, path: "reject" },
  cancel: { title: "Cancel approved leave", button: "Cancel leave", done: "Leave cancelled — balance and attendance restored", field: "reason", fieldLabel: "Reason for cancelling (required)", required: true, destructive: true, path: "cancel" },
  keep: { title: "Decline cancellation", button: "Keep leave", done: "The leave stays approved", field: "remarks", fieldLabel: "Why the leave stays (required)", required: true, path: "keep" },
  withdraw: { title: "Withdraw application", button: "Withdraw", done: "Application withdrawn", destructive: true, path: "withdraw" },
  requestCancel: { title: "Request cancellation", button: "Send request", done: "Cancellation requested. An approver will decide.", field: "reason", fieldLabel: "Why should the leave be cancelled? (required)", required: true, path: "request-cancel" },
};

/** Confirmation for every leave action; rejection, cancellation and their requests need a written reason */
export function LeaveActionDialog({ application, action, onClose, onDone }: {
  application: LeaveApplication | null; action: LeaveAction | null; onClose: () => void; onDone?: () => void;
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  // Clear the text when another application or action comes in
  const target = `${application?.id ?? ""}:${action ?? ""}`;
  const [shownFor, setShownFor] = useState(target);
  if (target !== shownFor) { setShownFor(target); setText(""); setError(""); }
  const meta = action ? META[action] : null;

  const run = useMutation({
    mutationFn: () =>
      api(`/leave/applications/${application!.id}/${meta!.path}`, {
        method: "POST",
        body: JSON.stringify(meta!.field ? { [meta!.field]: text.trim() } : {}),
      }),
    onSuccess: () => {
      toast.success(meta!.done);
      queryClient.invalidateQueries({ queryKey: ["leave"] });
      queryClient.invalidateQueries({ queryKey: ["notifications"] });
      onDone?.();
      onClose();
    },
    onError: (e: Error) => {
      setError(e.message);
      // Someone else may have decided it meanwhile: show the current state everywhere
      queryClient.invalidateQueries({ queryKey: ["leave"] });
    },
  });

  return (
    <Dialog open={!!application && !!action} onOpenChange={(open) => !open && !run.isPending && onClose()}>
      <DialogContent>
        {application && meta && (
          <form onSubmit={(e) => {
            e.preventDefault();
            if (meta.required && text.trim().length < 3) { setError("Please write a reason (at least 3 characters)"); return; }
            run.mutate();
          }} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{meta.title}</DialogTitle>
              <DialogDescription>
                {application.employeeName} · {application.leaveTypeName} · {durationText(application)} · {leaveDates(application.fromDate, application.toDate)}
              </DialogDescription>
            </DialogHeader>
            {action === "withdraw" && <p className="text-sm">Withdraw this pending application? Approvers will no longer see it as pending.</p>}
            {action === "approve" && (
              <p className="text-sm text-muted-foreground">Approving marks attendance as On Leave{application.durationType === "HALF_DAY" ? " (half day)" : ""} for these dates and deducts the leave balance.</p>
            )}
            {meta.field && (
              <div className="space-y-1.5">
                <Label htmlFor="leave-action-text">{meta.fieldLabel}</Label>
                <textarea id="leave-action-text" rows={3} maxLength={1000} className={textareaCls} value={text} onChange={(e) => { setText(e.target.value); setError(""); }} autoFocus />
              </div>
            )}
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" onClick={onClose} disabled={run.isPending}>Back</Button>
              <Button type="submit" variant={meta.destructive ? "destructive" : "default"} disabled={run.isPending}>
                {run.isPending && <Loader2 className="size-4 animate-spin" />}{meta.button}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
