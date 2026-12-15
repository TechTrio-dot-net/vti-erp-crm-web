"use client";

import { Download } from "lucide-react";
import { downloadCsv, today } from "@/lib/crm";
import { LEAVE_STATUS, approverRemarks, decidedBy, type LeaveApplication } from "@/lib/leave";
import { Button } from "@/components/ui/button";

/** Fixed widths for the short columns, so long text (reason, names) takes the rest and nothing breaks mid-word */
const WIDTH: Record<string, string> = {
  code: "w-[7.5rem]", type: "w-[7rem]", applied: "w-[7rem]", from: "w-[4.5rem]", to: "w-[4.5rem]", dates: "w-[7rem]",
  days: "w-[7rem]", status: "w-[7rem]", by: "w-[10rem]", actions: "w-[11rem]",
};

export type LeaveColumn = { key: string; label: string; render: (a: LeaveApplication) => React.ReactNode; wide?: boolean };

/**
 * Leave applications as a table on wide screens (2xl and up) and as cards on phones and tablets, so nothing scrolls sideways.
 * Clicking a row opens the application; the Actions cell keeps its own clicks.
 */
export function LeaveHistory({ title, rows, columns, empty, onOpen, csvName }: {
  title: string; rows: LeaveApplication[]; columns: LeaveColumn[]; empty: string; onOpen: (a: LeaveApplication) => void; csvName?: string;
}) {
  const exportCsv = () =>
    downloadCsv(
      `${csvName}-${today()}.csv`,
      ["Application ID", "Employee", "Department", "Designation", "Leave Type", "Paid", "Applied On", "From", "To", "Total Days", "Reason", "Status", "Approved/Rejected By", "Approver Remarks"],
      rows.map((a) => [a.code, a.employeeName, a.departmentName, a.designationName, a.leaveTypeName, a.isPaid ? "Paid" : "Unpaid", a.createdAt.slice(0, 10), a.fromDate, a.toDate, a.totalDays, a.reason, LEAVE_STATUS[a.status].label, decidedBy(a), approverRemarks(a)])
    );
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const actions = columns.find((c) => c.key === "actions");
  const fields = columns.filter((c) => c.key !== "actions");

  return (
    <section className="card" aria-label={title}>
      <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border/50">
        <p className="text-[15px] font-semibold">{title}</p>
        <span className="badge badge-gray">{rows.length}</span>
        {csvName && rows.length > 0 && <Button variant="outline" size="sm" className="ml-auto" onClick={exportCsv}><Download className="size-3.5" />CSV</Button>}
      </div>
      {rows.length === 0 ? (
        <div className="py-12 px-6 text-center text-sm text-muted-foreground">{empty}</div>
      ) : (
        <>
          <div className="hidden 2xl:block">
            <table className="data-table w-full table-fixed">
              <thead>
                <tr>{columns.map((c) => <th key={c.key} className={WIDTH[c.key]}>{c.label}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((a) => (
                  <tr key={a.id} className="cursor-pointer" onClick={() => onOpen(a)}>
                    {columns.map((c) => <td key={c.key} className={`align-top break-words ${c.key === "code" ? "whitespace-nowrap" : ""}`} onClick={c.key === "actions" ? stop : undefined}>{c.render(a)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="2xl:hidden divide-y divide-border/60">
            {rows.map((a) => (
              <li key={a.id} className="p-4 space-y-2">
                <button type="button" className="w-full text-left space-y-2" onClick={() => onOpen(a)}>
                  <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-x-4 gap-y-2 text-sm">
                    {fields.map((c) => (
                      <div key={c.key} className={`min-w-0 ${c.wide ? "col-span-2 sm:col-span-3 lg:col-span-2" : ""}`}>
                        <dt className="text-xs text-muted-foreground">{c.label}</dt>
                        <dd className="break-words">{c.render(a)}</dd>
                      </div>
                    ))}
                  </dl>
                </button>
                {actions && <div>{actions.render(a)}</div>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
