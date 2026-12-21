"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Eye, Timer } from "lucide-react";

/** Matches the API's task `timeTracking` (server/lib/taskTiming.ts) */
export type TaskTiming = {
  inProgressMs: number;
  reviewMs: number;
  inProgressRounds: number;
  reviewRounds: number;
  statusSince: string | null;
  asOf: string;
};
export type StatusPeriod = { status: string; startedAt: string; endedAt: string | null };

/** "1d 4h", "4h 20m", "12m", "<1m" (calendar time: a day is 24 hours) */
export function formatDuration(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60000);
  if (mins < 1) return "<1m";
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Current time, re-read every `intervalMs` (null = never), so running clocks tick without refetching */
function useNow(intervalMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!intervalMs) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

const isTracked = (status: string) => status === "IN_PROGRESS" || status === "REVIEW";

/**
 * The totals arrive as of the moment the data was fetched (`fetchedAt`, client clock); the running
 * status keeps counting from there.
 */
function useLiveTotals(status: string, timing: TaskTiming | undefined, fetchedAt: number) {
  const now = useNow(isTracked(status) ? 30_000 : null);
  const extra = isTracked(status) && fetchedAt ? Math.max(0, now - fetchedAt) : 0;
  return {
    inProgressMs: (timing?.inProgressMs ?? 0) + (status === "IN_PROGRESS" ? extra : 0),
    reviewMs: (timing?.reviewMs ?? 0) + (status === "REVIEW" ? extra : 0),
    extra,
  };
}

/** Compact "⏱ 1d 4h · 👁 4h" line for a board card */
export function TaskTimeBadges({ status, timing, fetchedAt }: { status: string; timing?: TaskTiming; fetchedAt: number }) {
  const { inProgressMs, reviewMs } = useLiveTotals(status, timing, fetchedAt);
  if (!timing || (inProgressMs < 60_000 && reviewMs < 60_000 && !isTracked(status))) return null;
  const changes = Math.max(0, timing.inProgressRounds - 1);
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-muted-foreground mb-2">
      {(inProgressMs > 0 || status === "IN_PROGRESS") && (
        <span
          className={`inline-flex items-center gap-1 ${status === "IN_PROGRESS" ? "text-amber-600 font-semibold" : ""}`}
          title={`In progress, total${changes ? ` (incl. ${changes} round${changes > 1 ? "s" : ""} of changes)` : ""}`}
        >
          <Timer className="size-3" />{formatDuration(inProgressMs)}
          {changes > 0 && <span className="opacity-70">· {changes} change{changes > 1 ? "s" : ""}</span>}
        </span>
      )}
      {(reviewMs > 0 || status === "REVIEW") && (
        <span
          className={`inline-flex items-center gap-1 ${status === "REVIEW" ? "text-purple-600 font-semibold" : ""}`}
          title={`In review, total${timing.reviewRounds > 1 ? ` (${timing.reviewRounds} reviews)` : ""}`}
        >
          <Eye className="size-3" />{formatDuration(reviewMs)}
          {timing.reviewRounds > 1 && <span className="opacity-70">· {timing.reviewRounds}×</span>}
        </span>
      )}
    </div>
  );
}

/** A finished task's card: In progress and In review are completed too, with the time each took */
export function CompletedStageTimes({ timing }: { timing?: TaskTiming }) {
  if (!timing) return null;
  return (
    <ul className="space-y-0.5 text-[11px] text-muted-foreground">
      {([["In progress", timing.inProgressRounds, timing.inProgressMs], ["In review", timing.reviewRounds, timing.reviewMs]] as const).map(([label, rounds, ms]) => (
        <li key={label} className="flex items-center gap-1">
          <CheckCircle2 className="size-3 shrink-0 text-emerald-600" />
          <span>{label}: <span className="font-medium text-emerald-600">Completed</span></span>
          <span className="ml-auto tabular-nums font-semibold text-foreground">{rounds > 0 ? formatDuration(ms) : "No time"}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Rounds behind the totals: Work, Changes 1, 2… for In Progress; Review, Re-review 1, 2… for Review.
 * The running round is the live total minus the finished rounds, so it ticks in step with the total.
 */
function rounds(history: StatusPeriod[], status: string, first: string, again: string, liveTotal: number) {
  const list = history.filter((p) => p.status === status);
  const closed = list.reduce((sum, p) => sum + (p.endedAt ? new Date(p.endedAt).getTime() - new Date(p.startedAt).getTime() : 0), 0);
  return list.map((p, i) => ({
    label: i === 0 ? first : `${again}${list.length > 2 ? ` ${i}` : ""}`,
    ms: p.endedAt ? new Date(p.endedAt).getTime() - new Date(p.startedAt).getTime() : liveTotal - closed,
    running: !p.endedAt,
    startedAt: p.startedAt,
  }));
}

const fmtDate = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

function TimeColumn({ title, total, items, tone, icon, completed }: {
  title: string; total: number; items: ReturnType<typeof rounds>; tone: string; icon: React.ReactNode; completed: boolean;
}) {
  return (
    <div className="rounded-lg border border-border p-3 space-y-2">
      <div className="flex items-center justify-between">
        <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${tone}`}>{icon}{title}</span>
        <span className="text-sm font-bold text-foreground">{total > 0 ? formatDuration(total) : "—"}</span>
      </div>
      {completed && <p className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600"><CheckCircle2 className="size-3.5" />Completed</p>}
      {items.length > 0 ? (
        <ul className="space-y-1">
          {items.map((r, i) => (
            <li key={i} className="flex items-center justify-between text-xs text-muted-foreground" title={`Started ${fmtDate(r.startedAt)}`}>
              <span>{r.label}{r.running && <span className={`ml-1 ${tone}`}>● now</span>}</span>
              <span className="tabular-nums">{formatDuration(r.ms)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">{completed ? "No time recorded" : "Not yet"}</p>
      )}
    </div>
  );
}

/** "Time tracking" section of the task dialog. `stagesCompleted`: a finished task shows both stages as completed */
export function TaskTimeBreakdown({ status, timing, history, fetchedAt, stagesCompleted = false }: {
  status: string; timing?: TaskTiming; history?: StatusPeriod[]; fetchedAt: number; stagesCompleted?: boolean;
}) {
  const { inProgressMs, reviewMs } = useLiveTotals(status, timing, fetchedAt);
  if (!timing || !history) return null;
  const work = rounds(history, "IN_PROGRESS", "Work", "Changes", inProgressMs);
  const review = rounds(history, "REVIEW", "Review", "Re-review", reviewMs);

  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium">Time tracking</p>
      <div className="grid grid-cols-2 gap-3">
        <TimeColumn title="In progress" total={inProgressMs} items={work} completed={stagesCompleted && status === "COMPLETED"} tone="text-amber-600" icon={<Timer className="size-3.5" />} />
        <TimeColumn title="In review" total={reviewMs} items={review} completed={stagesCompleted && status === "COMPLETED"} tone="text-purple-600" icon={<Eye className="size-3.5" />} />
      </div>
    </div>
  );
}
