import { asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { taskStatusPeriods, type TaskStatus } from '../db/schema';

/**
 * Time a task has spent In Progress and in Review, added up across every round
 * (work → review → changes → re-review …). Running periods count up to "now" (asOf).
 */
export interface TaskTiming {
  inProgressMs: number;
  reviewMs: number;
  /** How many times the task entered the status: 2 in-progress rounds = one round of changes */
  inProgressRounds: number;
  reviewRounds: number;
  /** When the task entered its current status */
  statusSince: string | null;
  asOf: string;
}

const EMPTY = (asOf: string): TaskTiming => ({ inProgressMs: 0, reviewMs: 0, inProgressRounds: 0, reviewRounds: 0, statusSince: null, asOf });

export async function timingForTasks(taskIds: string[]): Promise<Map<string, TaskTiming>> {
  const out = new Map<string, TaskTiming>();
  if (!taskIds.length) return out;
  const p = taskStatusPeriods;
  const ms = sql`extract(epoch from (coalesce(${p.endedAt}, now()) - ${p.startedAt})) * 1000`;
  const rows = await db
    .select({
      taskId: p.taskId,
      inProgressMs: sql<number>`coalesce(sum(${ms}) filter (where ${p.status} = 'IN_PROGRESS'), 0)::float8`,
      reviewMs: sql<number>`coalesce(sum(${ms}) filter (where ${p.status} = 'REVIEW'), 0)::float8`,
      inProgressRounds: sql<number>`count(*) filter (where ${p.status} = 'IN_PROGRESS')::int`,
      reviewRounds: sql<number>`count(*) filter (where ${p.status} = 'REVIEW')::int`,
      statusSince: sql<string | null>`max(${p.startedAt}) filter (where ${p.endedAt} is null)`,
      asOf: sql<string>`now()`,
    })
    .from(p)
    .where(inArray(p.taskId, taskIds))
    .groupBy(p.taskId);
  const asOf = rows[0] ? new Date(rows[0].asOf).toISOString() : new Date().toISOString();
  for (const id of taskIds) out.set(id, EMPTY(asOf));
  for (const r of rows) {
    out.set(r.taskId, {
      inProgressMs: Math.round(Number(r.inProgressMs)),
      reviewMs: Math.round(Number(r.reviewMs)),
      inProgressRounds: r.inProgressRounds,
      reviewRounds: r.reviewRounds,
      statusSince: r.statusSince ? new Date(r.statusSince).toISOString() : null,
      asOf: new Date(r.asOf).toISOString(),
    });
  }
  return out;
}

/** Adds `timeTracking` to each task (one grouped query for the whole list) */
export async function withTiming<T extends { id: string }>(rows: T[]): Promise<Array<T & { timeTracking: TaskTiming }>> {
  const timing = await timingForTasks(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, timeTracking: timing.get(r.id)! }));
}

export interface StatusPeriod {
  status: TaskStatus;
  startedAt: Date;
  endedAt: Date | null;
}

/** Every status period of one task, oldest first */
export function statusHistory(taskId: string): Promise<StatusPeriod[]> {
  const p = taskStatusPeriods;
  return db
    .select({ status: p.status, startedAt: p.startedAt, endedAt: p.endedAt })
    .from(p)
    .where(eq(p.taskId, taskId))
    .orderBy(asc(p.startedAt), asc(sql`coalesce(${p.endedAt}, 'infinity'::timestamptz)`));
}

/**
 * The timestamps production reports on, read from a task's status periods: first and latest start of production,
 * review, revision requests, plus totals. Waiting (Backlog / To Do), Revision Required and time after completion
 * count towards neither production nor review.
 */
export interface TaskMilestones {
  createdAt: string;
  assignedAt: string | null;
  productionStartedAt: string | null;
  /** End of the latest production session; null while one is running */
  productionEndedAt: string | null;
  reviewStartedAt: string | null;
  reviewEndedAt: string | null;
  revisionRequestedAt: string | null;
  revisionRequests: string[];
  /** Start of the latest production session after a revision request */
  revisionProductionStartedAt: string | null;
  approvedAt: string | null;
  completedAt: string | null;
  productionMs: number;
  reviewMs: number;
  totalTrackedMs: number;
  /** Creation to completion, or to now while open */
  turnaroundMs: number;
  productionSessions: number;
  reviewSessions: number;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export function milestonesFrom(
  history: StatusPeriod[],
  task: { createdAt: Date; assignedAt?: Date | null; completedAt?: Date | null; approvedAt?: Date | null },
  now = new Date()
): TaskMilestones {
  const of = (status: TaskStatus) => history.filter((p) => p.status === status);
  const span = (p: StatusPeriod) => (p.endedAt ?? now).getTime() - p.startedAt.getTime();
  const production = of('IN_PROGRESS');
  const review = of('REVIEW');
  const revisions = of('REVISION');
  const lastProduction = production.at(-1);
  const lastReview = review.at(-1);
  const productionMs = production.reduce((sum, p) => sum + span(p), 0);
  const reviewMs = review.reduce((sum, p) => sum + span(p), 0);
  return {
    createdAt: iso(task.createdAt)!,
    assignedAt: iso(task.assignedAt),
    productionStartedAt: iso(production[0]?.startedAt),
    productionEndedAt: lastProduction ? iso(lastProduction.endedAt) : null,
    reviewStartedAt: iso(review[0]?.startedAt),
    reviewEndedAt: lastReview ? iso(lastReview.endedAt) : null,
    revisionRequestedAt: iso(revisions.at(-1)?.startedAt),
    revisionRequests: revisions.map((p) => iso(p.startedAt)!),
    revisionProductionStartedAt: production.length > 1 ? iso(lastProduction!.startedAt) : null,
    approvedAt: iso(task.approvedAt ?? task.completedAt),
    completedAt: iso(task.completedAt),
    productionMs,
    reviewMs,
    totalTrackedMs: productionMs + reviewMs,
    turnaroundMs: (task.completedAt ?? now).getTime() - new Date(task.createdAt).getTime(),
    productionSessions: production.length,
    reviewSessions: review.length,
  };
}
