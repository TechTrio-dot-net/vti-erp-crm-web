"use client";

import { useEffect, useState } from "react";
import { ApiError, api } from "@/lib/erp/api";
import { useApi } from "@/lib/erp/use-api";
import { formatDateTime } from "@/lib/erp/format";
import type { SnapshotMeta } from "@/lib/erp/businessReport";
import { Modal } from "@/components/erp/ui/Modal";
import { Button } from "@/components/erp/ui/Button";
import { Alert } from "@/components/erp/ui/Card";
import { useToast } from "@/components/erp/ui/Toast";

interface Schedule {
  enabled: boolean;
  time: string;
  email_enabled: boolean;
  email_recipients: string[];
  email_available: boolean;
  whatsapp_available: boolean;
}

interface Run {
  id: string;
  reportDate: string;
  trigger: string;
  status: string;
  message: string | null;
  createdAt: string;
  durationMs: number | null;
}

/**
 * For a single-day company-wide report: switch between the live report and that day's finalized
 * snapshots, and regenerate (always a new version).
 */
export function SnapshotBar({
  day,
  today,
  selected,
  onSelect,
  canRegenerate,
}: {
  day: string;
  today: string;
  selected: string | null;
  onSelect: (id: string | null) => void;
  canRegenerate: boolean;
}) {
  const toast = useToast();
  const { data, reload } = useApi<{ data: SnapshotMeta[] }>(`/business-report/snapshots?date=${day}`);
  const [busy, setBusy] = useState(false);
  const versions = data?.data ?? [];

  async function regenerate() {
    setBusy(true);
    try {
      const res = await api.post<{ data: SnapshotMeta }>("/business-report/snapshots", { date: day });
      toast.success(`Version ${res.data.version} finalized.`);
      reload();
      onSelect(res.data.id);
    } catch (e) {
      toast.error((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="no-print flex flex-wrap items-center gap-2 text-sm">
      <div className="inline-flex overflow-hidden rounded-md ring-1 ring-neutral-300">
        <button
          type="button"
          onClick={() => onSelect(null)}
          className={`px-3 py-1.5 text-xs font-medium ${selected === null ? "bg-ink text-paper" : "bg-paper text-neutral-700 hover:bg-neutral-50"}`}
        >
          Live
        </button>
        {versions.map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() => onSelect(v.id)}
            title={`${v.trigger === "scheduled" ? "Scheduled" : "Manual"} · ${formatDateTime(v.generated_at)}`}
            className={`border-l border-neutral-300 px-3 py-1.5 text-xs font-medium ${selected === v.id ? "bg-ink text-paper" : "bg-paper text-neutral-700 hover:bg-neutral-50"}`}
          >
            Finalized v{v.version}
          </button>
        ))}
      </div>
      {canRegenerate && day <= today && (
        <Button size="sm" variant="secondary" loading={busy} onClick={regenerate} title="Freeze this day's report as a new version; earlier versions are kept">
          {versions.length ? "Regenerate snapshot" : "Finalize now"}
        </Button>
      )}
    </div>
  );
}

/** Super Admin: when the day is finalized and whether the snapshot is emailed; plus the generation log */
export function ScheduleModal({ open, onClose, canEdit }: { open: boolean; onClose: () => void; canEdit: boolean }) {
  const toast = useToast();
  const schedule = useApi<{ data: Schedule }>(open ? "/business-report/schedule" : null);
  const runs = useApi<{ data: Run[] }>(open ? "/business-report/runs" : null);
  const [form, setForm] = useState<Schedule | null>(null);
  const [recipients, setRecipients] = useState("");
  const [error, setError] = useState<ApiError | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (schedule.data?.data) {
      setForm(schedule.data.data);
      setRecipients(schedule.data.data.email_recipients.join(", "));
    }
  }, [schedule.data]);

  async function save() {
    if (!form) return;
    setSaving(true);
    setError(null);
    try {
      await api.put("/business-report/schedule", {
        enabled: form.enabled,
        time: form.time,
        email_enabled: form.email_enabled,
        email_recipients: recipients.split(/[,\s]+/).filter(Boolean),
      });
      toast.success("Schedule saved.");
      schedule.reload();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="End-of-day snapshot"
      description="Each day's company-wide report is frozen once its snapshot time has passed (business timezone)."
      size="lg"
      footer={
        canEdit && (
          <Button onClick={save} loading={saving} disabled={!form}>
            Save schedule
          </Button>
        )
      }
    >
      {form && (
        <div className="space-y-4 text-sm">
          {error && <Alert>{error.message}</Alert>}
          {!canEdit && <Alert tone="info">Only a Super Admin can change the schedule.</Alert>}
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={form.enabled} disabled={!canEdit} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
            Finalize the report automatically every day
          </label>
          <label className="flex items-center gap-3">
            <span className="w-40 text-neutral-600">Snapshot time</span>
            <input
              type="time"
              value={form.time}
              disabled={!canEdit}
              onChange={(e) => setForm({ ...form, time: e.target.value })}
              className="rounded-md border border-neutral-300 px-2 py-1"
            />
            {error?.field("time") && <span className="text-xs text-red-600">{error.field("time")}</span>}
          </label>
          <p className="text-xs text-neutral-500">
            Runs from the background job scheduler (every 5 minutes while the site or cron is active). If nothing triggers it overnight, the day is finalized on the
            next run, with the same figures unless records for that day were changed in between.
          </p>
          <div className="rounded-lg border border-neutral-200 p-3">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.email_enabled} disabled={!canEdit} onChange={(e) => setForm({ ...form, email_enabled: e.target.checked })} />
              Email the finalized report
            </label>
            <input
              value={recipients}
              disabled={!canEdit}
              onChange={(e) => setRecipients(e.target.value)}
              placeholder="name@company.com, other@company.com"
              className="mt-2 w-full rounded-md border border-neutral-300 px-2 py-1"
            />
            {error?.field("email_recipients") && <p className="mt-1 text-xs text-red-600">{error.field("email_recipients")}</p>}
            {!form.email_available && <p className="mt-1 text-xs text-amber-700">Email is not configured on this server (RESEND_API_KEY), so nothing will be sent.</p>}
            <p className="mt-1 text-xs text-neutral-500">WhatsApp delivery is not available: the ERP has no WhatsApp sending service, only a message log.</p>
          </div>
          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-neutral-500">Generation log</p>
            <ul className="max-h-56 divide-y divide-neutral-100 overflow-y-auto rounded-lg border border-neutral-200 text-xs">
              {(runs.data?.data ?? []).map((r) => (
                <li key={r.id} className="flex flex-wrap gap-x-3 px-3 py-1.5">
                  <span className="font-medium">{r.reportDate}</span>
                  <span className={r.status === "failed" ? "text-red-600" : r.status === "skipped" ? "text-amber-700" : "text-emerald-700"}>{r.status}</span>
                  <span className="text-neutral-500">{r.trigger}</span>
                  <span className="text-neutral-500">{formatDateTime(r.createdAt)}</span>
                  {r.message && <span className="w-full text-neutral-600">{r.message}</span>}
                </li>
              ))}
              {runs.data && !runs.data.data.length && <li className="px-3 py-2 text-neutral-500">No snapshots generated yet.</li>}
            </ul>
          </div>
        </div>
      )}
    </Modal>
  );
}
