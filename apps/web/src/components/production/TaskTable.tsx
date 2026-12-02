"use client";

import { Clock } from "lucide-react";
import { STEP_LABELS } from "@/lib/projectWorkflow";
import { DataTable, selectCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { DeadlineText, LiveTimer, PriorityBadge, StatusBadge, type TaskRow } from "@/components/production/shared";

export function DateRange({ label, from, to, onChange }: { label: string; from: string; to: string; onChange: (from: string, to: string) => void }) {
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground">
      {label}
      <input type="date" className={selectCls} value={from} onChange={(e) => onChange(e.target.value, to)} aria-label={`${label} from`} />
      –
      <input type="date" className={selectCls} value={to} onChange={(e) => onChange(from, e.target.value)} aria-label={`${label} to`} />
    </label>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  return (
    <tfoot>
      <tr>
        <td colSpan={20}>
          <div className="flex items-center justify-end gap-2 py-1">
            <span className="text-xs text-muted-foreground">Page {page} of {pages} · {total} tasks</span>
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</Button>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</Button>
          </div>
        </td>
      </tr>
    </tfoot>
  );
}

export function TaskTable({ rows, fetchedAt, onOpen, footer, empty, showAssignee = false, title = "Tasks" }: {
  rows: TaskRow[]; fetchedAt: number; onOpen: (id: string) => void; footer?: React.ReactNode; empty?: string; showAssignee?: boolean; title?: string;
}) {
  return (
    <DataTable
      title={title}
      rows={rows as unknown as Array<Record<string, unknown>>}
      empty={empty}
      onRowClick={(r) => onOpen(r.id as string)}
      footer={footer}
      columns={[
        { key: "title", label: "Task", className: "font-semibold", render: (r) => {
          const t = r as unknown as TaskRow;
          return (
            <div>
              <p>{t.title}</p>
              <p className="text-xs text-muted-foreground font-normal">{t.projectName} · {t.clientName}</p>
            </div>
          );
        } },
        { key: "workflowStep", label: "Stage", render: (r) => STEP_LABELS[(r as unknown as TaskRow).workflowStep ?? ""] ?? "—" },
        ...(showAssignee ? [{ key: "assigneeName", label: "Employee", render: (r: Record<string, unknown>) => (r.assigneeName as string) ?? <span className="badge badge-orange">Unassigned</span> }] : []),
        { key: "status", label: "Status", render: (r) => <StatusBadge status={r.status as string} /> },
        { key: "priority", label: "Priority", render: (r) => <PriorityBadge priority={r.priority as string} /> },
        { key: "deadline", label: "Deadline", render: (r) => <DeadlineText deadline={r.deadline as string | null} status={r.status as string} /> },
        { key: "revisionCount", label: "Revisions", align: "right" },
        { key: "time", label: "Production", align: "right", render: (r) => {
          const t = r as unknown as TaskRow;
          return <LiveTimer status={t.status} timing={t.timeTracking} fetchedAt={fetchedAt} format="short" />;
        } },
        { key: "review", label: "Review", align: "right", render: (r) => {
          const t = r as unknown as TaskRow;
          return <LiveTimer status={t.status} timing={t.timeTracking} fetchedAt={fetchedAt} kind="review" format="short" />;
        } },
        { key: "open", label: "", align: "right", render: () => <Clock className="size-3.5 text-muted-foreground inline" /> },
      ]}
    />
  );
}
