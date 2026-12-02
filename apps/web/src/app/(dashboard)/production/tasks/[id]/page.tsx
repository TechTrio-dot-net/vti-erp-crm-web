"use client";

import { useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle, ArrowLeft, Building2, CalendarClock, CheckCircle2, ClipboardList, FileText, FolderOpen, HardDrive, Loader2, MessageSquare,
  Paperclip, Play, RotateCcw, Send, UserCog, X,
} from "lucide-react";
import { api } from "@/lib/api";
import { fmtDate, fmtDateTime } from "@/lib/crm";
import { PRODUCTION_EXTENSIONS, PRODUCTION_ROLE_LABELS } from "@/lib/production";
import { ErrorState, LoadingBlock, selectCls, textareaCls } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmDialog } from "@/components/erp/ui/ConfirmDialog";
import { TaskTimeBreakdown, formatDuration, type StatusPeriod } from "@/components/tasks/TaskTimeTracking";
import {
  ActivityTimeline, DeadlineText, ExternalLink, FileItem, LiveTimer, PriorityBadge, RawDataList, StatusBadge, roleLabel, toLocalInput, uploadProductionFile,
  type Activity, type FileInfo, type RawItem, type Timing,
} from "@/components/production/shared";

type Submission = {
  id: string; version: number; kind: string; content: string | null; files: FileInfo[]; externalLink: string | null; storagePath: string | null;
  handoverConfirmed: boolean; remarks: string | null; submitterName: string | null; submittedAt: string;
  reviewStatus: "PENDING" | "APPROVED" | "REVISION_REQUESTED"; reviewerName: string | null; reviewedAt: string | null; feedback: string | null;
};
type Approved = {
  id: string; taskTitle: string; step: string | null; itemNo: number | null; version: number; kind: string; content: string | null; files: FileInfo[];
  externalLink: string | null; storagePath: string | null; remarks: string | null; reviewedAt: string | null;
};
type Milestones = {
  createdAt: string; assignedAt: string | null; productionStartedAt: string | null; productionEndedAt: string | null; reviewStartedAt: string | null;
  reviewEndedAt: string | null; revisionRequestedAt: string | null; revisionRequests: string[]; revisionProductionStartedAt: string | null;
  approvedAt: string | null; completedAt: string | null; productionMs: number; reviewMs: number; totalTrackedMs: number; turnaroundMs: number;
};
type Detail = {
  task: {
    id: string; title: string; status: string; priority: string; deadline: string | null; description: string | null; workflowStep: string;
    stepLabel: string; itemNo: number | null; productionRole: string | null; revisionCount: number; details: Record<string, string>;
    projectId: string; rule: { role: string; submission: "script" | "shoot" | "audio" | "video"; needsDeliverable: boolean };
  };
  assignee: { id: string; name: string; role: string } | null;
  assignedBy: { id: string; name: string; role: string } | null;
  project: {
    id: string; projectName: string; projectType: string | null; description: string | null; startDate: string | null; endDate: string | null;
    clientName: string; clientContact: string; itemCount: number; itemLabel: string;
  };
  rawData: RawItem[];
  approvedScripts: Approved[];
  upstream: Approved[];
  submissions: Submission[];
  timeTracking: Timing;
  statusHistory: StatusPeriod[];
  milestones: Milestones;
  activity: Activity[];
  can: { start: boolean; submit: boolean; review: boolean; manage: boolean; report: boolean };
};

const DETAIL_LABELS: Record<string, string> = {
  shootDate: "Shoot date & time", shootLocation: "Shoot location", language: "Language", voiceRequirements: "Voice requirements",
  pronunciation: "Pronunciation guidelines", recordingInstructions: "Recording instructions", editingInstructions: "Editing instructions",
  referenceNotes: "Reference notes",
};
const REVIEW_BADGE = { PENDING: "badge-purple", APPROVED: "badge-green", REVISION_REQUESTED: "badge-orange" } as const;
const REVIEW_LABEL = { PENDING: "Awaiting review", APPROVED: "Approved", REVISION_REQUESTED: "Revision requested" } as const;

function Section({ title, icon: Icon, children, actions }: { title: string; icon: typeof FileText; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="card">
      <div className="flex items-center gap-2 px-5 py-3 border-b border-border/50">
        <Icon className="size-4 text-muted-foreground" />
        <p className="text-[15px] font-semibold flex-1">{title}</p>
        {actions}
      </div>
      <div className="p-5">{children}</div>
    </section>
  );
}

function ApprovedBlock({ items, empty }: { items: Approved[]; empty: string }) {
  if (!items.length) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="space-y-3">
      {items.map((a) => (
        <div key={a.id} className="rounded-lg border border-emerald-300/60 p-3 space-y-2">
          <p className="text-sm font-semibold">{a.taskTitle} <span className="badge badge-green ml-1">Approved v{a.version}</span></p>
          {a.content && <pre className="text-sm whitespace-pre-wrap font-sans rounded-md bg-muted/50 p-3 max-h-96 overflow-auto">{a.content}</pre>}
          {a.storagePath && <p className="text-sm"><HardDrive className="size-3.5 inline mr-1" />Footage location: <b>{a.storagePath}</b></p>}
          {a.externalLink && <ExternalLink href={a.externalLink} />}
          {a.remarks && <p className="text-sm text-muted-foreground whitespace-pre-wrap">Remarks: {a.remarks}</p>}
          {a.files.map((f) => <FileItem key={f.id} compact file={f} />)}
        </div>
      ))}
    </div>
  );
}

export default function ProductionTaskPage() {
  const id = useParams()!.id as string;
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error, dataUpdatedAt } = useQuery({
    queryKey: ["production", "task", id],
    queryFn: () => api<Detail>(`/production/tasks/${id}`),
    refetchInterval: 60_000,
  });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["production"] });
    queryClient.invalidateQueries({ queryKey: ["project"] });
  };
  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: object }) => api(`/production/tasks/${id}/${path}`, { method: "POST", body: JSON.stringify(body ?? {}) }),
    onSuccess: (_d, v) => {
      const done: Record<string, string> = { start: "Started — the timer is running", submit: "Submitted for review", approve: "Approved", "request-revision": "Revision requested", notes: "Remark added", reassign: "Task reassigned" };
      toast.success(done[v.path] ?? "Saved");
      refresh();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  if (isError) {
    return (
      <div className="page">
        <ErrorState message={(error as Error)?.message || "Task not available"} />
        <div className="text-center mt-4"><Button variant="outline" onClick={() => router.push("/production")}><ArrowLeft className="size-4" />Back</Button></div>
      </div>
    );
  }
  if (isLoading || !data) return <div className="page"><LoadingBlock rows={10} /></div>;

  const { task, project, can } = data;
  const resume = task.status === "REVISION";
  const latest = data.submissions[0];

  return (
    <div className="page space-y-5">
      <div className="flex flex-wrap items-start gap-3">
        <Button variant="ghost" size="icon" onClick={() => router.back()} aria-label="Back"><ArrowLeft className="size-4" /></Button>
        <div className="flex-1 min-w-0">
          <h1 className="page-title">{task.title}</h1>
          <p className="page-subtitle">
            {project.projectName} · {project.clientName} · {task.stepLabel} · {roleLabel(task.productionRole ?? task.rule.role)}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <StatusBadge status={task.status} />
            <PriorityBadge priority={task.priority} />
            {task.revisionCount > 0 && <span className="badge badge-orange">{task.revisionCount} revision{task.revisionCount > 1 ? "s" : ""}</span>}
            <span className="text-xs text-muted-foreground inline-flex items-center gap-1"><CalendarClock className="size-3.5" />Due <DeadlineText deadline={task.deadline} status={task.status} /></span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {can.start && (
            <Button onClick={() => act.mutate({ path: "start" })} disabled={act.isPending}>
              {act.isPending ? <Loader2 className="size-4 animate-spin" /> : resume ? <RotateCcw className="size-4" /> : <Play className="size-4" />}
              {resume ? "Resume production" : task.workflowStep === "shoot" ? "Start shoot" : "Start task"}
            </Button>
          )}
          {task.status === "BACKLOG" && data.assignee && <span className="badge badge-gray self-center">Waiting for an earlier stage</span>}
        </div>
      </div>

      {task.status === "REVISION" && latest?.feedback && (
        <div className="card p-4 border-orange-300 bg-orange-50/60 dark:bg-orange-400/5">
          <p className="text-sm font-semibold text-orange-700 dark:text-orange-300 flex items-center gap-1.5"><RotateCcw className="size-4" />Revision requested by {latest.reviewerName}</p>
          <p className="text-sm whitespace-pre-wrap mt-1">{latest.feedback}</p>
        </div>
      )}

      <div className="grid xl:grid-cols-3 gap-5">
        <div className="xl:col-span-2 space-y-5">
          <Section title="Task instructions" icon={ClipboardList}>
            <div className="space-y-3">
              {task.description ? <p className="text-sm whitespace-pre-wrap">{task.description}</p> : <p className="text-sm text-muted-foreground">No specific instructions</p>}
              {Object.keys(task.details ?? {}).length > 0 && (
                <dl className="grid sm:grid-cols-2 gap-3">
                  {Object.entries(task.details).map(([k, v]) => (
                    <div key={k} className="rounded-lg bg-muted/40 p-3">
                      <dt className="text-xs text-muted-foreground">{DETAIL_LABELS[k] ?? k}</dt>
                      <dd className="text-sm font-medium whitespace-pre-wrap">{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
              <p className="text-xs text-muted-foreground">
                Assigned to {data.assignee?.name ?? "nobody yet"}{data.assignedBy ? ` by ${data.assignedBy.name}` : ""}{data.milestones.assignedAt ? ` · ${fmtDateTime(data.milestones.assignedAt)}` : ""}
              </p>
            </div>
          </Section>

          {(task.rule.submission !== "script" || data.approvedScripts.length > 0) && (
            <Section title="Approved script" icon={FileText}>
              <ApprovedBlock items={data.approvedScripts} empty="No approved script for this project yet" />
            </Section>
          )}

          {data.upstream.length > 0 && (
            <Section title="Approved work from earlier stages" icon={FolderOpen}>
              <ApprovedBlock items={data.upstream} empty="" />
            </Section>
          )}

          <Section title="Client raw data & requirements" icon={Building2}>
            <div className="space-y-3">
              <div className="text-sm">
                <p><b>{project.projectName}</b> for {project.clientName}{project.clientContact ? ` (${project.clientContact})` : ""}</p>
                {project.description && <p className="text-muted-foreground whitespace-pre-wrap mt-1">{project.description}</p>}
                <p className="text-xs text-muted-foreground mt-1">{fmtDate(project.startDate)} → {fmtDate(project.endDate)}</p>
              </div>
              <RawDataList items={data.rawData} />
            </div>
          </Section>

          {can.submit && <SubmitForm detail={data} pending={act.isPending} onSubmit={(body) => act.mutate({ path: "submit", body })} />}

          {can.review && latest?.reviewStatus === "PENDING" && (
            <ReviewPanel detail={data} submission={latest} pending={act.isPending} onAct={(path, body) => act.mutate({ path, body })} />
          )}

          <Section title={`Submissions${data.submissions.length ? ` (${data.submissions.length})` : ""}`} icon={Paperclip}>
            {data.submissions.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing submitted yet</p>
            ) : (
              <ol className="space-y-4">
                {data.submissions.map((s) => (
                  <li key={s.id} className="rounded-lg border border-border/70 p-4 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-sm">Version {s.version}</span>
                      <span className={`badge ${REVIEW_BADGE[s.reviewStatus]}`}>{REVIEW_LABEL[s.reviewStatus]}</span>
                      <span className="text-xs text-muted-foreground ml-auto">{s.submitterName} · {fmtDateTime(s.submittedAt)}</span>
                    </div>
                    {s.content && <pre className="text-sm whitespace-pre-wrap font-sans rounded-md bg-muted/50 p-3 max-h-80 overflow-auto">{s.content}</pre>}
                    {s.storagePath && <p className="text-sm"><HardDrive className="size-3.5 inline mr-1" />Footage location: <b>{s.storagePath}</b></p>}
                    {s.externalLink && <ExternalLink href={s.externalLink} />}
                    {s.kind === "shoot" && <p className="text-xs text-muted-foreground">Footage handover {s.handoverConfirmed ? "confirmed by the employee" : "not confirmed"}</p>}
                    {s.remarks && <p className="text-sm text-muted-foreground whitespace-pre-wrap">Remarks: {s.remarks}</p>}
                    {s.files.map((f) => <FileItem key={f.id} compact file={f} />)}
                    {s.feedback && (
                      <div className="rounded-md bg-muted/50 p-2 text-sm">
                        <p className="text-xs text-muted-foreground">{s.reviewerName} · {fmtDateTime(s.reviewedAt)}</p>
                        <p className="whitespace-pre-wrap">{s.feedback}</p>
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </div>

        <div className="space-y-5">
          <section className="card p-5 space-y-4">
            <div className="grid grid-cols-2 gap-3 text-center">
              <div className="rounded-lg bg-amber-50/70 dark:bg-amber-400/5 p-3">
                <p className="text-xs text-muted-foreground">Production time</p>
                <p className="text-xl"><LiveTimer status={task.status} timing={data.timeTracking} fetchedAt={dataUpdatedAt} /></p>
              </div>
              <div className="rounded-lg bg-purple-50/70 dark:bg-purple-400/5 p-3">
                <p className="text-xs text-muted-foreground">Review time</p>
                <p className="text-xl"><LiveTimer status={task.status} timing={data.timeTracking} fetchedAt={dataUpdatedAt} kind="review" /></p>
              </div>
            </div>
            <TaskTimeBreakdown status={task.status} timing={data.timeTracking} history={data.statusHistory} fetchedAt={dataUpdatedAt} />
            <Milestones m={data.milestones} />
          </section>

          {can.report && <NoteForm pending={act.isPending} onSend={(body) => act.mutate({ path: "notes", body })} />}
          {can.manage && task.status !== "COMPLETED" && <ManagePanel detail={data} onDone={refresh} />}

          <Section title="Task activity" icon={MessageSquare}>
            <ActivityTimeline rows={data.activity} />
          </Section>
        </div>
      </div>
    </div>
  );
}

function Milestones({ m }: { m: Milestones }) {
  const rows: Array<[string, string | null]> = [
    ["Created", m.createdAt],
    ["Assigned", m.assignedAt],
    ["Production started", m.productionStartedAt],
    ["Production ended", m.productionEndedAt],
    ["Review started", m.reviewStartedAt],
    ["Review ended", m.reviewEndedAt],
    ["Last revision requested", m.revisionRequestedAt],
    ["Revision production started", m.revisionProductionStartedAt],
    ["Approved", m.approvedAt],
    ["Completed", m.completedAt],
  ];
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium">Timeline</p>
      <dl className="text-xs space-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-2">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular-nums">{value ? fmtDateTime(value) : "—"}</dd>
          </div>
        ))}
        <div className="flex justify-between gap-2 pt-1 border-t border-border/50">
          <dt className="text-muted-foreground">Production + review</dt><dd className="font-semibold">{formatDuration(m.totalTrackedMs)}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-muted-foreground">Turnaround</dt><dd className="font-semibold">{formatDuration(m.turnaroundMs)}</dd>
        </div>
        {m.revisionRequests.length > 0 && (
          <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Revision requests</dt><dd>{m.revisionRequests.length}</dd></div>
        )}
      </dl>
    </div>
  );
}

const ACCEPT = PRODUCTION_EXTENSIONS.join(",");

function SubmitForm({ detail, pending, onSubmit }: { detail: Detail; pending: boolean; onSubmit: (body: object) => void }) {
  const { task, project } = detail;
  const kind = task.rule.submission;
  const artistOnShoot = kind === "shoot" && task.productionRole === "ARTIST";
  const [content, setContent] = useState("");
  const [link, setLink] = useState("");
  const [storagePath, setStoragePath] = useState("");
  const [handover, setHandover] = useState(false);
  const [remarks, setRemarks] = useState("");
  const [uploaded, setUploaded] = useState<FileInfo[]>([]);
  const [uploading, setUploading] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setUploading(true);
    try {
      for (const f of Array.from(list)) {
        const info = await uploadProductionFile(f, project.id, task.id);
        setUploaded((u) => [...u, info]);
      }
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };
  const missing = task.rule.needsDeliverable && !content.trim() && !uploaded.length && !link.trim();
  const title = kind === "script" ? "Submit the script" : kind === "audio" ? "Upload the audio" : kind === "video" ? "Upload the edited video" : artistOnShoot ? "Mark your participation complete" : "Complete the shoot";

  return (
    <Section title={title} icon={Send}>
      <div className="space-y-4">
        {kind === "script" && (
          <div className="space-y-1.5">
            <Label htmlFor="script-text">Script text</Label>
            <textarea id="script-text" className={textareaCls} rows={10} value={content} onChange={(e) => setContent(e.target.value)} placeholder="Paste or write the script, or attach a document below" />
          </div>
        )}
        {kind === "shoot" && !artistOnShoot && (
          <div className="rounded-lg bg-muted/40 p-3 text-sm text-muted-foreground">
            Raw footage is not uploaded to the ERP. Record where it is stored and confirm the handover.
          </div>
        )}
        {kind === "shoot" && !artistOnShoot && (
          <div className="grid sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="storage">Local storage reference / folder path</Label>
              <Input id="storage" value={storagePath} onChange={(e) => setStoragePath(e.target.value)} placeholder="e.g. NAS-01/Shoots/2026-12/Client" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ext">External storage link</Label>
              <Input id="ext" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://drive.google.com/…" />
            </div>
            <label className="flex items-center gap-2 text-sm sm:col-span-2">
              <input type="checkbox" checked={handover} onChange={(e) => setHandover(e.target.checked)} />Footage handed over to the company storage
            </label>
          </div>
        )}
        {kind !== "shoot" && (
          <>
            <div className="space-y-1.5">
              <Label>Files</Label>
              <div className="flex flex-wrap items-center gap-2">
                <input ref={fileRef} type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => upload(e.target.files)} aria-label="Choose files" />
                <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={uploading}>
                  {uploading ? <Loader2 className="size-3.5 animate-spin" /> : <Paperclip className="size-3.5" />}Attach {kind === "audio" ? "audio" : kind === "video" ? "video" : "document"}
                </Button>
                <span className="text-xs text-muted-foreground">{kind === "audio" ? "MP3, WAV, M4A, AAC, OGG, FLAC" : kind === "video" ? "MP4, MOV, WEBM" : "PDF, DOC, DOCX, TXT"}</span>
              </div>
              {uploaded.map((f) => (
                <div key={f.id} className="flex items-center gap-2 text-sm">
                  <span className="truncate flex-1">{f.filename}</span>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setUploaded((u) => u.filter((x) => x.id !== f.id))} aria-label={`Remove ${f.filename}`}><X className="size-3.5" /></Button>
                </div>
              ))}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="link">Or a link to the file</Label>
              <Input id="link" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" />
            </div>
          </>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="remarks">{kind === "shoot" ? "Completion remarks" : "Remarks"}</Label>
          <textarea id="remarks" className={textareaCls} rows={3} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
        </div>
        {missing && <p className="text-xs text-muted-foreground">Add {kind === "script" ? "the script text or a file" : "a file or a link"} to submit.</p>}
        <Button onClick={() => setConfirm(true)} disabled={pending || uploading || missing}><Send className="size-4" />Submit for review</Button>
      </div>
      <ConfirmDialog
        open={confirm}
        tone="primary"
        title="Submit for review?"
        message="Production time stops and coordination reviews this version. You can resume if they request changes."
        confirmLabel="Submit"
        loading={pending}
        onClose={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          onSubmit({ content, fileIds: uploaded.map((f) => f.id), externalLink: link || undefined, storagePath, handoverConfirmed: handover, remarks });
        }}
      />
    </Section>
  );
}

function ReviewPanel({ detail, submission, pending, onAct }: { detail: Detail; submission: Submission; pending: boolean; onAct: (path: string, body: object) => void }) {
  const [feedback, setFeedback] = useState("");
  const [handover, setHandover] = useState(false);
  const [confirm, setConfirm] = useState<"approve" | "revise" | null>(null);
  const footage = detail.task.workflowStep === "shoot" && detail.task.productionRole !== "ARTIST";
  const tooShort = feedback.trim().length < 3;
  return (
    <Section title={`Review version ${submission.version}`} icon={CheckCircle2}>
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="feedback">Feedback (required to request a revision)</Label>
          <textarea id="feedback" className={textareaCls} rows={4} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What needs to change, or a note with the approval" />
        </div>
        {footage && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={handover} onChange={(e) => setHandover(e.target.checked)} />
            I confirm the footage was handed over{submission.storagePath ? ` (${submission.storagePath})` : ""}
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setConfirm("approve")} disabled={pending || (footage && !handover)}><CheckCircle2 className="size-4" />{footage ? "Confirm handover & approve" : "Approve"}</Button>
          <Button variant="outline" onClick={() => setConfirm("revise")} disabled={pending || tooShort}><RotateCcw className="size-4" />Request revision</Button>
        </div>
      </div>
      <ConfirmDialog
        open={!!confirm}
        tone={confirm === "approve" ? "primary" : "danger"}
        title={confirm === "approve" ? "Approve this version?" : "Request a revision?"}
        message={confirm === "approve" ? "The task completes and the next stage becomes ready." : "The task goes back to the employee with your feedback."}
        confirmLabel={confirm === "approve" ? "Approve" : "Send back"}
        loading={pending}
        onClose={() => setConfirm(null)}
        onConfirm={() => {
          const which = confirm;
          setConfirm(null);
          if (which === "approve") onAct("approve", { feedback, handoverConfirmed: handover });
          else onAct("request-revision", { feedback });
        }}
      />
    </Section>
  );
}

function NoteForm({ pending, onSend }: { pending: boolean; onSend: (body: object) => void }) {
  const [note, setNote] = useState("");
  const [blocker, setBlocker] = useState(false);
  return (
    <section className="card p-5 space-y-2">
      <p className="text-sm font-semibold flex items-center gap-1.5"><AlertTriangle className="size-4 text-muted-foreground" />Remarks, blockers or delays</p>
      <textarea className={textareaCls} rows={3} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Remark" />
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={blocker} onChange={(e) => setBlocker(e.target.checked)} />This is a blocker (notify coordination)</label>
      <Button size="sm" variant="outline" disabled={pending || !note.trim()} onClick={() => { onSend({ note, blocker }); setNote(""); setBlocker(false); }}>Add</Button>
    </section>
  );
}

type Employee = { id: string; name: string; roleLabel: string; available: boolean; attendanceStatus: string | null; checkInAt: string | null; checkOutAt: string | null; workload: number; overdue: number };

function ManagePanel({ detail, onDone }: { detail: Detail; onDone: () => void }) {
  const { task } = detail;
  const role = task.productionRole ?? task.rule.role;
  const [assignee, setAssignee] = useState("");
  const [deadline, setDeadline] = useState(toLocalInput(task.deadline));
  const [priority, setPriority] = useState(task.priority);
  const staff = useQuery({ queryKey: ["production", "employees", role], queryFn: () => api<Employee[]>(`/production/employees?roles=${role}`) });
  const reassign = useMutation({
    mutationFn: () => api(`/production/tasks/${task.id}/reassign`, { method: "POST", body: JSON.stringify({ assignedTo: assignee }) }),
    onSuccess: () => { toast.success("Task reassigned"); setAssignee(""); onDone(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const save = useMutation({
    mutationFn: () => api(`/production/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ deadline: deadline ? new Date(deadline).toISOString() : null, priority }) }),
    onSuccess: () => { toast.success("Task updated"); onDone(); },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <section className="card p-5 space-y-4">
      <p className="text-sm font-semibold flex items-center gap-1.5"><UserCog className="size-4 text-muted-foreground" />Manage task</p>
      <div className="space-y-1.5">
        <Label htmlFor="reassign">Reassign to another {PRODUCTION_ROLE_LABELS[role] ?? role}</Label>
        <select id="reassign" className={`${selectCls} w-full`} value={assignee} onChange={(e) => setAssignee(e.target.value)}>
          <option value="">Choose…</option>
          {(staff.data ?? []).filter((e) => e.id !== detail.assignee?.id).map((e) => (
            <option key={e.id} value={e.id}>{e.name} · {e.available ? "present" : e.attendanceStatus === "LEAVE" ? "on leave" : "not checked in"} · {e.workload} open{e.overdue ? ` · ${e.overdue} overdue` : ""}</option>
          ))}
        </select>
        <Button size="sm" variant="outline" disabled={!assignee || reassign.isPending} onClick={() => reassign.mutate()}>Reassign</Button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1.5">
          <Label htmlFor="deadline">Deadline</Label>
          <Input id="deadline" type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="priority">Priority</Label>
          <select id="priority" className={`${selectCls} w-full`} value={priority} onChange={(e) => setPriority(e.target.value)}>
            <option value="HIGH">High</option><option value="MEDIUM">Medium</option><option value="LOW">Low</option>
          </select>
        </div>
      </div>
      <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => save.mutate()}>Save</Button>
    </section>
  );
}
