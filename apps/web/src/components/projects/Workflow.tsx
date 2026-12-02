"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  AudioLines, Camera, Check, Clapperboard, Code2, FileText, Languages, Loader2, Megaphone, Mic, Palette, Rocket, Send, SlidersHorizontal, Sparkles, Video,
} from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MAX_ITEMS, PROJECT_TYPES, WORKFLOW_STEPS, orderSteps } from "@/lib/projectWorkflow";

export { orderSteps, PROJECT_TYPES, WORKFLOW_STEPS };

export type WorkflowStatus = "PENDING" | "IN_PROGRESS" | "DONE";
export type WorkflowStep = { key: string; label: string; status: WorkflowStatus; updatedAt: string | null; done?: number; total?: number };

const STEP_ICONS: Record<string, typeof Camera> = {
  script: FileText, translation: Languages, shoot: Camera, recording: Mic, dubbing: Video, video_edit: Clapperboard,
  audio_edit: AudioLines, mixing: SlidersHorizontal, design: Palette, development: Code2, post: Send, ads: Megaphone, launch: Rocket,
};

export const STATUS_META: Record<WorkflowStatus, { label: string; chip: string; dot: string }> = {
  PENDING:     { label: "Pending",     chip: "bg-muted text-muted-foreground",                                   dot: "bg-muted-foreground/40" },
  IN_PROGRESS: { label: "In progress", chip: "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300", dot: "bg-amber-500" },
  DONE:        { label: "Done",        chip: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300", dot: "bg-emerald-500" },
};

/** Kanban columns, for the item-by-step grid */
export const TASK_STATUSES = [
  { value: "BACKLOG",     label: "Backlog",     chip: "bg-muted text-muted-foreground" },
  { value: "TO_DO",       label: "To Do",       chip: "bg-sky-100 text-sky-800 dark:bg-sky-400/15 dark:text-sky-300" },
  { value: "IN_PROGRESS", label: "In Progress", chip: "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300" },
  { value: "REVIEW",      label: "Review",      chip: "bg-violet-100 text-violet-800 dark:bg-violet-400/15 dark:text-violet-300" },
  { value: "REVISION",    label: "Changes",     chip: "bg-orange-100 text-orange-800 dark:bg-orange-400/15 dark:text-orange-300" },
  { value: "COMPLETED",   label: "Completed",   chip: "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300" },
] as const;

export const stepIcon = (key: string) => STEP_ICONS[key] ?? Check;

/** The project type whose usual steps are exactly these, if any */
export const typeOfSteps = (steps: string[]) =>
  PROJECT_TYPES.find((t) => t.steps.length === steps.length && t.steps.every((k) => steps.includes(k)))?.key ?? null;

const unitPlural = (unit: string, n: number) => (n === 1 ? unit : unit.endsWith("s") ? unit : `${unit}s`);

/** Compact row of step chips for cards and tables; multi-item projects show how many items finished each step */
export function WorkflowChips({ steps }: { steps?: WorkflowStep[] | null }) {
  if (!steps?.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {orderSteps(steps).map((s) => {
        const Icon = stepIcon(s.key);
        const counts = s.total && s.total > 1 ? ` ${s.done ?? 0}/${s.total}` : "";
        return (
          <span key={s.key} title={`${s.label}: ${STATUS_META[s.status].label}${counts}`} className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${STATUS_META[s.status].chip}`}>
            {s.status === "DONE" ? <Check className="size-3" /> : <Icon className="size-3" />}
            {s.label}{counts && <span className="tabular-nums opacity-80">{counts}</span>}
          </span>
        );
      })}
    </div>
  );
}

/** Service presets plus checkboxes for the steps every item goes through */
export function WorkflowStepPicker({ value, onChange }: { value: string[]; onChange: (steps: string[]) => void }) {
  const type = typeOfSteps(value);
  const [showAll, setShowAll] = useState(false);
  const preset = PROJECT_TYPES.find((t) => t.key === type);
  // The chosen type's steps and anything already ticked; "More steps" shows the whole list
  const visible = showAll ? WORKFLOW_STEPS : WORKFLOW_STEPS.filter((s) => value.includes(s.key) || (preset?.steps as readonly string[] | undefined)?.includes(s.key));
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap gap-1.5">
        {PROJECT_TYPES.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => onChange([...t.steps])}
            className={`px-3 h-8 rounded-lg text-xs font-semibold border transition-colors ${type === t.key ? "border-primary bg-primary/10 text-primary-text" : "border-input text-muted-foreground hover:text-foreground"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {visible.map(({ key, label }) => {
          const on = value.includes(key);
          const Icon = stepIcon(key);
          return (
            <label key={key} className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 cursor-pointer text-sm transition-colors ${on ? "border-primary bg-primary/5" : "border-input hover:bg-muted/50"}`}>
              <input
                type="checkbox"
                checked={on}
                onChange={() => onChange(on ? value.filter((k) => k !== key) : [...value, key])}
                className="size-4 accent-[var(--primary)]"
              />
              <Icon className="size-4 text-muted-foreground" />
              <span className="font-medium">{label}</span>
            </label>
          );
        })}
      </div>
      <button type="button" onClick={() => setShowAll((v) => !v)} className="text-xs font-medium text-muted-foreground hover:text-foreground underline-offset-2 hover:underline">
        {showAll ? "Show fewer steps" : "More steps…"}
      </button>
    </div>
  );
}

function useInvalidateProject(projectId: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    queryClient.invalidateQueries({ queryKey: ["projects"] });
    queryClient.invalidateQueries({ queryKey: ["coordination"] });
    queryClient.invalidateQueries({ queryKey: ["clients"] });
    queryClient.invalidateQueries({ queryKey: ["tasks"] });
  };
}

/** Project follow-ups: each step moves Pending → In progress → Done (for every item at once) */
export function WorkflowTracker({ projectId, steps, editable }: { projectId: string; steps: WorkflowStep[]; editable: boolean }) {
  const invalidate = useInvalidateProject(projectId);
  const mutation = useMutation({
    mutationFn: ({ key, status }: { key: string; status: WorkflowStatus }) =>
      api(`/projects/${projectId}/workflow/${key}`, { method: "PATCH", body: JSON.stringify({ status }) }),
    onSuccess: invalidate,
    onError: (err: Error) => toast.error("Couldn't update the follow-up", { description: err.message }),
  });

  const ordered = orderSteps(steps);
  const multi = ordered.some((s) => (s.total ?? 1) > 1);
  // Multi-item projects count finished tasks; single-item ones count finished steps
  const done = multi ? ordered.reduce((n, s) => n + (s.done ?? 0), 0) : ordered.filter((s) => s.status === "DONE").length;
  const total = multi ? ordered.reduce((n, s) => n + (s.total ?? 1), 0) : ordered.length;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <div className="h-2 flex-1 rounded-full bg-muted overflow-hidden">
          <div className="h-full bg-emerald-500 transition-all" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </div>
        <span className="text-sm text-muted-foreground tabular-nums">{done} / {total} {multi ? "tasks" : ""} done</span>
      </div>
      <div className="space-y-2">
        {ordered.map((step) => {
          const Icon = stepIcon(step.key);
          const pending = mutation.isPending && mutation.variables?.key === step.key;
          const counts = (step.total ?? 1) > 1;
          return (
            <div key={step.key} className="flex flex-wrap items-center gap-3 rounded-lg border border-border/60 px-3 py-2.5">
              <div className={`size-8 rounded-lg flex items-center justify-center ${STATUS_META[step.status].chip}`}>
                {step.status === "DONE" ? <Check className="size-4" /> : <Icon className="size-4" />}
              </div>
              <div className="flex-1 min-w-[8rem]">
                <p className="font-medium text-sm">
                  {step.label}
                  {counts && <span className="ml-2 text-xs font-semibold text-muted-foreground tabular-nums">{step.done ?? 0} / {step.total} done</span>}
                </p>
                <p className="text-xs text-muted-foreground">
                  {step.updatedAt ? `Updated ${new Date(step.updatedAt).toLocaleString()}` : "Not started"}
                </p>
              </div>
              {editable && !counts ? (
                <div className="flex items-center gap-1 bg-muted/50 rounded-lg p-1" role="radiogroup" aria-label={`${step.label} status`}>
                  {(Object.keys(STATUS_META) as WorkflowStatus[]).map((status) => (
                    <button
                      key={status}
                      type="button"
                      role="radio"
                      aria-checked={step.status === status}
                      disabled={mutation.isPending || step.status === status}
                      onClick={() => mutation.mutate({ key: step.key, status })}
                      className={`text-xs font-semibold px-2.5 py-1.5 rounded-md transition-all ${step.status === status ? `${STATUS_META[status].chip} shadow-sm` : "text-muted-foreground hover:bg-background"}`}
                    >
                      {STATUS_META[status].label}
                    </button>
                  ))}
                  {pending && <Loader2 className="size-3.5 animate-spin text-muted-foreground mx-1" />}
                </div>
              ) : (
                <span className={`text-xs font-semibold px-2.5 py-1 rounded-md ${STATUS_META[step.status].chip}`}>{STATUS_META[step.status].label}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

type StepTask = { id: string; status?: string; workflowStep?: string | null; itemNo?: number | null; assignedTo?: { name?: string } | null };

const PAGE = 25;

/**
 * One row per item, one column per step: where every video / voice over is right now. Each cell is that item's
 * task for the step and can be moved straight from here (the board shows the same tasks).
 */
export function ItemProgressGrid({ projectId, steps, tasks, itemCount, itemLabel, editable }: {
  projectId: string; steps: WorkflowStep[]; tasks: StepTask[]; itemCount: number; itemLabel: string; editable: boolean;
}) {
  const invalidate = useInvalidateProject(projectId);
  const [shown, setShown] = useState(PAGE);
  const [filter, setFilter] = useState<"all" | "open" | "done">("open");
  const ordered = orderSteps(steps);

  const cells = useMemo(() => {
    const map = new Map<string, StepTask>();
    for (const t of tasks) if (t.workflowStep) map.set(`${t.itemNo ?? 1}:${t.workflowStep}`, t);
    return map;
  }, [tasks]);

  const mutation = useMutation({
    mutationFn: ({ taskId, status }: { taskId: string; status: string }) => api(`/tasks/${taskId}`, { method: "PATCH", body: JSON.stringify({ status }) }),
    onSuccess: invalidate,
    onError: (err: Error) => toast.error("Couldn't move the task", { description: err.message }),
  });

  const items = Array.from({ length: itemCount }, (_, i) => i + 1).filter((n) => {
    if (filter === "all") return true;
    const finished = ordered.every((s) => cells.get(`${n}:${s.key}`)?.status === "COMPLETED");
    return filter === "done" ? finished : !finished;
  });
  const doneItems = Array.from({ length: itemCount }, (_, i) => i + 1).filter((n) => ordered.every((s) => cells.get(`${n}:${s.key}`)?.status === "COMPLETED")).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          <span className="font-semibold text-foreground tabular-nums">{doneItems} / {itemCount}</span> {unitPlural(itemLabel, itemCount).toLowerCase()} fully delivered
        </p>
        <div className="flex items-center gap-1 bg-muted/50 rounded-lg p-1 text-xs font-semibold">
          {(["open", "done", "all"] as const).map((f) => (
            <button key={f} type="button" onClick={() => { setFilter(f); setShown(PAGE); }} className={`px-2.5 py-1 rounded-md ${filter === f ? "bg-background shadow-sm" : "text-muted-foreground"}`}>
              {f === "open" ? "In production" : f === "done" ? "Delivered" : "All"}
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-x-auto rounded-lg border border-border/60">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-xs text-muted-foreground">
            <tr>
              <th className="text-left font-semibold px-3 py-2 w-28">{itemLabel}</th>
              {ordered.map((s) => {
                const Icon = stepIcon(s.key);
                return <th key={s.key} className="text-left font-semibold px-3 py-2"><span className="inline-flex items-center gap-1.5"><Icon className="size-3.5" />{s.label}</span></th>;
              })}
            </tr>
          </thead>
          <tbody>
            {items.slice(0, shown).map((n) => (
              <tr key={n} className="border-t border-border/60">
                <td className="px-3 py-2 font-medium whitespace-nowrap">{itemLabel} {n}</td>
                {ordered.map((s) => {
                  const task = cells.get(`${n}:${s.key}`);
                  if (!task) return <td key={s.key} className="px-3 py-2 text-xs text-muted-foreground">—</td>;
                  const meta = TASK_STATUSES.find((x) => x.value === task.status) ?? TASK_STATUSES[0];
                  const busy = mutation.isPending && mutation.variables?.taskId === task.id;
                  return (
                    <td key={s.key} className="px-3 py-1.5">
                      <div className="flex items-center gap-1.5">
                        {editable ? (
                          <select
                            aria-label={`${itemLabel} ${n} ${s.label} status`}
                            value={task.status}
                            disabled={busy}
                            onChange={(e) => mutation.mutate({ taskId: task.id, status: e.target.value })}
                            className={`h-7 rounded-md border-0 px-2 text-xs font-semibold cursor-pointer ${meta.chip}`}
                          >
                            {TASK_STATUSES.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
                          </select>
                        ) : (
                          <span className={`text-xs font-semibold px-2 py-1 rounded-md ${meta.chip}`}>{meta.label}</span>
                        )}
                        {busy && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
                        {task.assignedTo?.name && <span className="text-[11px] text-muted-foreground truncate max-w-[6rem]" title={task.assignedTo.name}>{task.assignedTo.name}</span>}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
            {!items.length && (
              <tr><td colSpan={ordered.length + 1} className="px-3 py-6 text-center text-sm text-muted-foreground">
                {filter === "done" ? "Nothing fully delivered yet." : "Everything is delivered."}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      {items.length > shown && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={() => setShown((v) => v + PAGE * 4)}>Show more ({items.length - shown} left)</Button>
        </div>
      )}
    </div>
  );
}

/** "12 videos · Change": adds items (with their tasks) or removes items nobody has started */
export function ItemCountEditor({ projectId, itemCount, itemLabel }: { projectId: string; itemCount: number; itemLabel: string }) {
  const invalidate = useInvalidateProject(projectId);
  const [editing, setEditing] = useState(false);
  const [count, setCount] = useState(String(itemCount));
  const [label, setLabel] = useState(itemLabel);
  const mutation = useMutation({
    mutationFn: () => api(`/projects/${projectId}/items`, { method: "PUT", body: JSON.stringify({ itemCount: Number(count), itemLabel: label }) }),
    onSuccess: () => { toast.success("Items updated"); setEditing(false); invalidate(); },
    onError: (err: Error) => toast.error("Couldn't change the items", { description: err.message }),
  });
  if (!editing) {
    return (
      <button type="button" onClick={() => { setCount(String(itemCount)); setLabel(itemLabel); setEditing(true); }} className="text-sm text-muted-foreground hover:text-foreground">
        <span className="font-semibold text-foreground tabular-nums">{itemCount}</span> {unitPlural(itemLabel, itemCount).toLowerCase()} · <span className="underline underline-offset-2">Change</span>
      </button>
    );
  }
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}>
      <Input type="number" min={1} max={MAX_ITEMS} value={count} onChange={(e) => setCount(e.target.value)} className="h-8 w-20" aria-label="Number of items" />
      <Input value={label} onChange={(e) => setLabel(e.target.value)} className="h-8 w-28" aria-label="What one item is called" />
      <Button type="submit" size="sm" disabled={mutation.isPending}>{mutation.isPending ? "Saving…" : "Save"}</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
    </form>
  );
}

const today = () => new Date().toISOString().slice(0, 10);

/** Starts a project for a client with the production steps to follow up */
export function CreateProjectDialog({ client, onClose }: { client: { id: string; companyName: string } | null; onClose: () => void }) {
  return (
    <Dialog open={!!client} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Create project{client ? ` — ${client.companyName}` : ""}</DialogTitle></DialogHeader>
        {/* Mounted per client, so every opening starts from a fresh form */}
        {client && <CreateProjectForm key={client.id} client={client} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

type Suggestion = { quotationId: string; quotationNumber: string | null; serviceName: string; quantity: number; description: string; projectType: string | null };

/** Number of items, what one is called, and what the client's quotation says they ordered */
export function ItemsField({ count, onCount, label, onLabel, suggestions, onPick }: {
  count: string; onCount: (v: string) => void; label: string; onLabel: (v: string) => void;
  suggestions?: Suggestion[]; onPick?: (s: Suggestion) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="cp-items">Number of items *</Label>
      <div className="flex items-center gap-2">
        <Input id="cp-items" type="number" min={1} max={MAX_ITEMS} value={count} onChange={(e) => onCount(e.target.value)} className="w-24" required />
        <Input value={label} onChange={(e) => onLabel(e.target.value)} className="w-36" aria-label="What one item is called" placeholder="Video" />
      </div>
      <p className="text-xs text-muted-foreground">Each item gets its own task for every step, so items move through production independently.</p>
      {!!suggestions?.length && onPick && (
        <div className="rounded-lg border border-dashed border-border px-3 py-2 space-y-1.5">
          <p className="text-xs font-semibold text-muted-foreground flex items-center gap-1"><Sparkles className="size-3.5" />From the client&apos;s quotation</p>
          <div className="flex flex-wrap gap-1.5">
            {suggestions.slice(0, 6).map((s, i) => (
              <button key={`${s.quotationId}-${i}`} type="button" onClick={() => onPick(s)} title={s.description}
                className="text-xs rounded-md border border-input px-2 py-1 hover:bg-muted/60 text-left">
                <span className="font-semibold">{s.serviceName}</span> × {s.quantity}
                {s.quotationNumber && <span className="text-muted-foreground"> · {s.quotationNumber}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function CreateProjectForm({ client, onClose }: { client: { id: string; companyName: string }; onClose: () => void }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const [name, setName] = useState(`${client.companyName} – Project`);
  const [steps, setSteps] = useState<string[]>(["shoot", "video_edit"]);
  const [count, setCount] = useState("1");
  const [unit, setUnit] = useState("Video");
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState("");
  const [description, setDescription] = useState("");

  const { data: suggestions } = useQuery({
    queryKey: ["projects", "suggestions", client.id],
    queryFn: () => api<Suggestion[]>(`/projects/suggestions?clientId=${client.id}`),
  });

  const chooseSteps = (next: string[]) => {
    setSteps(next);
    const type = PROJECT_TYPES.find((t) => t.key === typeOfSteps(next));
    if (type) setUnit(type.unit);
  };
  const pick = (s: Suggestion) => {
    const type = PROJECT_TYPES.find((t) => t.key === s.projectType);
    if (type) { setSteps([...type.steps]); setUnit(type.unit); }
    setCount(String(Math.max(1, s.quantity)));
    if (!description) setDescription(s.description);
  };

  const mutation = useMutation({
    mutationFn: (body: object) => api<{ id: string }>("/projects", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (project) => {
      toast.success("Project created", { action: { label: "Open", onClick: () => router.push(`/projects/${project.id}`) } });
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      queryClient.invalidateQueries({ queryKey: ["clients"] });
      queryClient.invalidateQueries({ queryKey: ["coordination"] });
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      onClose();
    },
  });

  return (
    <form
      className="space-y-4 pt-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!steps.length) { toast.error("Choose at least one step to follow up"); return; }
        mutation.mutate({
          projectName: name.trim(),
          clientId: client.id,
          workflow: steps,
          projectType: typeOfSteps(steps) ?? undefined,
          itemCount: Number(count) || 1,
          itemLabel: unit.trim() || undefined,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
          description: description.trim() || undefined,
        });
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="cp-name">Project name *</Label>
        <Input id="cp-name" value={name} onChange={(e) => setName(e.target.value)} required />
      </div>
      <div className="space-y-1.5">
        <Label>Service and steps *</Label>
        <WorkflowStepPicker value={steps} onChange={chooseSteps} />
      </div>
      <ItemsField count={count} onCount={setCount} label={unit} onLabel={setUnit} suggestions={suggestions} onPick={pick} />
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="cp-start">Start date</Label>
          <Input id="cp-start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cp-end">Delivery date</Label>
          <Input id="cp-end" type="date" value={endDate} min={startDate || undefined} onChange={(e) => setEndDate(e.target.value)} />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="cp-desc">Notes</Label>
        <textarea
          id="cp-desc"
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="What was finalised with the client"
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        />
      </div>
      {mutation.isError && <p className="text-sm text-destructive">{mutation.error.message}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={mutation.isPending}>
          {mutation.isPending ? "Creating…" : Number(count) > 1 ? `Create project (${Number(count) * steps.length} tasks)` : "Create project"}
        </Button>
      </DialogFooter>
    </form>
  );
}
