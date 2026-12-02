"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle, CalendarClock, Download, Eye, FileText, Film, Globe, Image as ImageIcon, Link2, Loader2, LogIn, LogOut, Music, Paperclip, Trash2,
} from "lucide-react";
import { api, apiDownload, authedFetch } from "@/lib/api";
import { fmtDateTime } from "@/lib/crm";
import { PRODUCTION_ROLE_LABELS, PRODUCTION_STATUS, RAW_DATA_LABELS } from "@/lib/production";
import { formatDuration } from "@/components/tasks/TaskTimeTracking";
import { Button } from "@/components/ui/button";

// ─── Types (match /api/production) ─────────────────────────────────────────────────────────────────────────────

export type Timing = { inProgressMs: number; reviewMs: number; inProgressRounds: number; reviewRounds: number; statusSince: string | null; asOf: string };
export type FileInfo = { id: string; filename: string; mimeType: string; size: number };
export type TaskRow = {
  id: string; title: string; status: string; priority: string; deadline: string | null; workflowStep: string | null; itemNo: number | null;
  productionRole: string | null; revisionCount: number; assignedAt: string | null; completedAt: string | null; createdAt: string; updatedAt: string;
  projectId: string; projectName: string; projectType: string | null; clientId: string; clientName: string;
  assignedTo: string | null; assigneeName: string | null; assigneeRole: string | null; timeTracking?: Timing;
};
export type RawItem = {
  id: string; kind: string; title: string; description: string | null; content: string | null; url: string | null;
  fileId: string | null; fileName: string | null; mimeType: string | null; fileSize: number | null;
  uploadedBy: string | null; uploaderName: string | null; uploaderRole: string | null; createdAt: string;
};
export type Activity = { id: string; action: string; metadata: Record<string, unknown> | null; createdAt: string; actorId?: string | null; projectName?: string };

// ─── Badges and formatting ──────────────────────────────────────────────────────────────────────────────────────

export function StatusBadge({ status }: { status: string }) {
  const meta = PRODUCTION_STATUS[status] ?? { label: status, badge: "badge-gray" };
  return <span className={`badge ${meta.badge}`}>{meta.label}</span>;
}

const PRIORITY_BADGE: Record<string, string> = { HIGH: "badge-red", MEDIUM: "badge-amber", LOW: "badge-gray" };
export const PriorityBadge = ({ priority }: { priority: string }) => (
  <span className={`badge ${PRIORITY_BADGE[priority] ?? "badge-gray"}`}>{priority.charAt(0) + priority.slice(1).toLowerCase()}</span>
);

const OTHER_ROLE_LABELS: Record<string, string> = {
  VTI_COORDINATION: "Coordinator", COORDINATION: "Coordinator", SALES: "BDM", VTI_ADMIN: "Admin", ADMIN: "Admin",
  SUPER_ADMIN: "Super Admin", MANAGEMENT: "Management", PROJECT_MANAGER: "Project Manager",
};
export const roleLabel = (role?: string | null) =>
  role ? PRODUCTION_ROLE_LABELS[role] ?? OTHER_ROLE_LABELS[role] ?? role.replace(/_/g, " ") : "—";

export const fileSize = (bytes?: number | null) => {
  if (!bytes) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

export function DeadlineText({ deadline, status }: { deadline: string | null; status: string }) {
  const now = useTick(false, 60_000);
  if (!deadline) return <span className="text-muted-foreground">—</span>;
  const late = status !== "COMPLETED" && new Date(deadline).getTime() < now;
  return (
    <span className={late ? "text-destructive font-semibold inline-flex items-center gap-1" : undefined}>
      {late && <AlertTriangle className="size-3.5" />}{fmtDateTime(deadline)}
    </span>
  );
}

/** Current time, re-read every second while `active` */
export function useTick(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [active, ms]);
  return now;
}

/** "01:24:07" */
export function clock(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Accumulated production (or review) time that keeps counting while the task is in that status. The total comes
 * from the server's status periods as of `fetchedAt`, so a refresh or new sign-in shows the same running clock.
 */
export function LiveTimer({ status, timing, fetchedAt, kind = "production", format = "clock" }: {
  status: string; timing?: Timing; fetchedAt: number; kind?: "production" | "review"; format?: "clock" | "short";
}) {
  const runningStatus = kind === "production" ? "IN_PROGRESS" : "REVIEW";
  const running = status === runningStatus;
  const now = useTick(running);
  const base = kind === "production" ? timing?.inProgressMs ?? 0 : timing?.reviewMs ?? 0;
  const ms = base + (running && fetchedAt ? Math.max(0, now - fetchedAt) : 0);
  return (
    <span className={`tabular-nums ${running ? (kind === "production" ? "text-amber-600 font-semibold" : "text-purple-600 font-semibold") : ""}`}>
      {format === "clock" ? clock(ms) : ms > 0 ? formatDuration(ms) : "—"}
    </span>
  );
}

// ─── Files ──────────────────────────────────────────────────────────────────────────────────────────────────────

const iconFor = (mime?: string | null) =>
  mime?.startsWith("audio/") ? Music : mime?.startsWith("video/") ? Film : mime?.startsWith("image/") ? ImageIcon : FileText;

const previewable = (mime?: string | null) =>
  !!mime && (mime.startsWith("audio/") || mime.startsWith("video/") || mime.startsWith("image/") || mime === "application/pdf");

/** Uploads one file to the production file store (raw data when no task is given) */
export async function uploadProductionFile(file: File, projectId: string, taskId?: string): Promise<FileInfo> {
  const form = new FormData();
  form.append("projectId", projectId);
  if (taskId) form.append("taskId", taskId);
  form.append("file", file);
  const res = await authedFetch("/production/files", { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { message?: string }).message || "Upload failed");
  return data as FileInfo;
}

/**
 * A protected file: name, size, download, and an in-page preview (audio / video player, image, PDF). Players can't
 * send the sign-in token, so the file comes through a short-lived signed link (R2) or is fetched into the page.
 */
export function FileItem({ file, compact = false }: { file: FileInfo | { id: string; filename: string | null; mimeType: string | null; size?: number | null }; compact?: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const Icon = iconFor(file.mimeType);
  useEffect(() => () => { if (src?.startsWith("blob:")) URL.revokeObjectURL(src); }, [src]);

  const preview = async () => {
    if (src) { setSrc(null); return; }
    setLoading(true);
    try {
      const link = await api<{ url: string | null }>(`/production/files/${file.id}/link`);
      if (link.url) setSrc(link.url);
      else {
        const res = await authedFetch(`/production/files/${file.id}`);
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Could not open the file");
        setSrc(URL.createObjectURL(await res.blob()));
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setLoading(false);
    }
  };
  const download = () => apiDownload(`/production/files/${file.id}?download=1`, file.filename ?? "file").catch((e: Error) => toast.error(e.message));

  return (
    <div className={`rounded-lg border border-border/70 ${compact ? "p-2" : "p-3"} space-y-2`}>
      <div className="flex items-center gap-2 min-w-0">
        <Icon className="size-4 text-muted-foreground shrink-0" />
        <span className="text-sm font-medium truncate flex-1" title={file.filename ?? ""}>{file.filename}</span>
        {"size" in file && file.size ? <span className="text-xs text-muted-foreground shrink-0">{fileSize(file.size)}</span> : null}
        {previewable(file.mimeType) && (
          <Button size="sm" variant="ghost" onClick={preview} disabled={loading} aria-label={`Preview ${file.filename}`}>
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Eye className="size-3.5" />}{src ? "Hide" : "Preview"}
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={download} aria-label={`Download ${file.filename}`}><Download className="size-3.5" />Download</Button>
      </div>
      {src && file.mimeType?.startsWith("audio/") && <audio controls src={src} className="w-full" />}
      {src && file.mimeType?.startsWith("video/") && <video controls src={src} className="w-full max-h-[420px] rounded-md bg-black" />}
      {src && file.mimeType?.startsWith("image/") && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={file.filename ?? ""} className="max-h-[420px] rounded-md" />
      )}
      {src && file.mimeType === "application/pdf" && <iframe src={src} title={file.filename ?? "PDF"} className="w-full h-[480px] rounded-md border" />}
    </div>
  );
}

export function ExternalLink({ href, label }: { href: string; label?: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1.5 text-sm text-primary-text underline underline-offset-2 break-all">
      <Link2 className="size-3.5 shrink-0" />{label ?? href}
    </a>
  );
}

// ─── Client raw data ────────────────────────────────────────────────────────────────────────────────────────────

const RAW_ICON: Record<string, typeof FileText> = { website: Globe, social: Globe, drive: Link2, image: ImageIcon, video: Film, audio: Music };

export function RawDataList({ items, onRemove }: { items: RawItem[]; onRemove?: (item: RawItem) => void }) {
  if (!items.length) return <p className="text-sm text-muted-foreground py-6 text-center">No client raw data yet</p>;
  return (
    <ul className="space-y-3">
      {items.map((item) => {
        const Icon = RAW_ICON[item.kind] ?? Paperclip;
        return (
          <li key={item.id} className="rounded-lg border border-border/70 p-3 space-y-2">
            <div className="flex items-start gap-2">
              <Icon className="size-4 mt-0.5 text-muted-foreground shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold">{item.title} <span className="badge badge-gray ml-1">{RAW_DATA_LABELS[item.kind] ?? item.kind}</span></p>
                <p className="text-xs text-muted-foreground">
                  {item.uploaderName ?? "Unknown"} · {roleLabel(item.uploaderRole)} · {fmtDateTime(item.createdAt)}
                </p>
              </div>
              {onRemove && (
                <Button size="sm" variant="ghost" onClick={() => onRemove(item)} aria-label={`Remove ${item.title}`}><Trash2 className="size-3.5" /></Button>
              )}
            </div>
            {item.description && <p className="text-sm text-muted-foreground whitespace-pre-wrap">{item.description}</p>}
            {item.content && <p className="text-sm whitespace-pre-wrap rounded-md bg-muted/50 p-2">{item.content}</p>}
            {item.url && <ExternalLink href={item.url} />}
            {item.fileId && <FileItem compact file={{ id: item.fileId, filename: item.fileName, mimeType: item.mimeType, size: item.fileSize }} />}
          </li>
        );
      })}
    </ul>
  );
}

// ─── Activity timeline ──────────────────────────────────────────────────────────────────────────────────────────

export const ACTIVITY_LABELS: Record<string, string> = {
  raw_data_uploaded: "Client raw data uploaded",
  raw_data_removed: "Client raw data removed",
  task_assigned: "Task assigned",
  task_reassigned: "Employee reassigned",
  task_unassigned: "Employee unassigned",
  item_deadline_changed: "Deadline changed",
  task_updated: "Task details updated",
  task_started: "Task started",
  shoot_started: "Shoot task started",
  production_resumed: "Production resumed",
  script_submitted: "Script submitted",
  audio_uploaded: "Audio uploaded",
  video_uploaded: "Video uploaded",
  shoot_completed: "Shoot completed",
  participation_completed: "Shoot participation completed",
  revision_requested: "Revision requested",
  script_approved: "Script approved",
  shoot_verified: "Shoot completion verified",
  footage_handover_confirmed: "Footage handover confirmed",
  deliverable_approved: "Deliverable approved",
  task_completed: "Task completed",
  stage_skipped: "Stage skipped",
  blocker_reported: "Blocker reported",
  remark_added: "Remark added",
  project_completed: "Project production completed",
};

const TONE: Record<string, string> = {
  revision_requested: "bg-orange-500", blocker_reported: "bg-red-500", project_completed: "bg-emerald-600",
  script_approved: "bg-emerald-500", deliverable_approved: "bg-emerald-500", shoot_verified: "bg-emerald-500", task_completed: "bg-emerald-500",
  footage_handover_confirmed: "bg-emerald-500",
};

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

export function ActivityTimeline({ rows, showProject = false }: { rows: Activity[]; showProject?: boolean }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground py-6 text-center">No activity yet</p>;
  return (
    <ol className="relative space-y-4 pl-5 before:absolute before:left-[5px] before:top-1 before:bottom-1 before:w-px before:bg-border">
      {rows.map((a) => {
        const m = (a.metadata ?? {}) as Record<string, string | number | null | undefined>;
        const label = ACTIVITY_LABELS[a.action] ?? a.action.replace(/_/g, " ");
        const moved = m.fromStatus && m.toStatus ? `${PRODUCTION_STATUS[m.fromStatus as string]?.label ?? m.fromStatus} → ${PRODUCTION_STATUS[m.toStatus as string]?.label ?? m.toStatus}` : null;
        return (
          <li key={a.id} className="relative">
            <span className={`absolute -left-5 top-1.5 size-2.5 rounded-full ring-2 ring-background ${TONE[a.action] ?? "bg-primary"}`} />
            <p className="text-sm">
              <span className="font-semibold">{label}</span>
              {m.taskTitle ? <span className="text-muted-foreground"> · {m.taskTitle}</span> : null}
              {m.stepLabel ? <span className="text-muted-foreground"> · {m.stepLabel}</span> : null}
              {a.action === "item_deadline_changed" ? (
                <span className="text-muted-foreground">
                  {" "}· {m.itemLabel} · {m.fromDeadline ? fmtDate(m.fromDeadline as string) : "none"} → {m.toDeadline ? fmtDate(m.toDeadline as string) : "none"}
                </span>
              ) : null}
              {m.title && a.action.startsWith("raw_data") ? <span className="text-muted-foreground"> · {m.title}</span> : null}
              {m.version ? <span className="text-muted-foreground"> · v{m.version}</span> : null}
            </p>
            <p className="text-xs text-muted-foreground">
              {m.actorName ?? "Someone"}{m.actorRole ? ` (${roleLabel(m.actorRole as string)})` : ""} · {fmtDateTime(a.createdAt)}
              {moved ? ` · ${moved}` : ""}
              {m.assigneeName ? ` · to ${m.assigneeName}` : ""}
              {showProject && a.projectName ? ` · ${a.projectName}` : ""}
            </p>
            {m.remarks ? <p className="text-sm mt-1 whitespace-pre-wrap rounded-md bg-muted/50 px-2 py-1">{m.remarks}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}

// ─── Attendance ─────────────────────────────────────────────────────────────────────────────────────────────────

type AttendanceRow = { status: string; checkInAt: string | null; checkOutAt: string | null } | null;

/** Check-in / check-out card for the employee dashboard (attendance only: it never starts or stops a task timer) */
export function AttendanceCard() {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["attendance", "me"],
    queryFn: () => api<{ today: AttendanceRow }>("/attendance/me"),
  });
  const mutate = useMutation({
    mutationFn: (action: "check-in" | "check-out") => api(`/attendance/${action}`, { method: "POST" }),
    onSuccess: (_d, action) => {
      toast.success(action === "check-in" ? "Checked in" : "Checked out");
      queryClient.invalidateQueries({ queryKey: ["attendance"] });
      queryClient.invalidateQueries({ queryKey: ["production", "me"] });
    },
    onError: (err: Error) => toast.error(err.message),
  });
  const today = data?.today;
  const checkedIn = !!today?.checkInAt && !today?.checkOutAt;
  const now = useTick(checkedIn, 60_000);
  const done = !!today?.checkOutAt;
  const onLeave = today?.status === "LEAVE";
  const minutes = today?.checkInAt ? Math.round(((today.checkOutAt ? new Date(today.checkOutAt).getTime() : now) - new Date(today.checkInAt).getTime()) / 60000) : 0;

  return (
    <div className="card p-5 flex flex-col gap-3">
      <div className="flex items-start justify-between">
        <p className="text-[13px] font-medium text-muted-foreground">Attendance today</p>
        <div className="icon-chip size-9 icon-chip-sky"><CalendarClock className="size-4" /></div>
      </div>
      {isLoading ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <>
          <p className="text-lg font-bold">
            {onLeave ? "On leave" : checkedIn ? "Present" : done ? "Checked out" : today?.status === "ABSENT" ? "Absent" : "Not checked in"}
          </p>
          <p className="text-xs text-muted-foreground">
            {today?.checkInAt ? `In ${fmtDateTime(today.checkInAt)}` : "Check in when you start your day"}
            {today?.checkOutAt ? ` · Out ${fmtDateTime(today.checkOutAt)}` : ""}
            {minutes > 0 ? ` · ${Math.floor(minutes / 60)}h ${minutes % 60}m` : ""}
          </p>
          {!onLeave && !done && (
            <Button size="sm" variant={checkedIn ? "outline" : "default"} disabled={mutate.isPending} onClick={() => mutate.mutate(checkedIn ? "check-out" : "check-in")}>
              {checkedIn ? <><LogOut className="size-3.5" />Check out</> : <><LogIn className="size-3.5" />Check in</>}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

export const attendanceBadge = (status?: string | null, checkInAt?: string | null, checkOutAt?: string | null) => {
  if (status === "LEAVE") return <span className="badge badge-purple">On leave</span>;
  if (status === "ABSENT") return <span className="badge badge-red">Absent</span>;
  if (checkInAt && !checkOutAt) return <span className="badge badge-green">Present</span>;
  if (checkOutAt) return <span className="badge badge-gray">Checked out</span>;
  return <span className="badge badge-orange">Not checked in</span>;
};

/** An ISO time as the value of a datetime-local input, in the browser's time zone */
export const toLocalInput = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
