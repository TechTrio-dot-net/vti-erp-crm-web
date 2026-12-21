/**
 * BDM sales targets, reasons for missed targets and closing corrections. Every change is written to
 * sales_report_audit (before / after, who, when and why) and the BDM is notified.
 *
 * Targets are kept per period: assigning next month's target adds a row and never touches this month's.
 * Changing an existing period's amount updates that one row and records the previous amount.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { MANUAL_CLOSING_CHANNELS, TARGET_PERIODS, type ManualClosingChannel, type TargetPeriod } from '../../db/schema';
import { HttpError, isUuid } from '../../lib/http';
import { ValidationError } from '../../erp/errors';
import { addDays, dayIn, startOfDay } from '../../erp/time';
import { notifyUsers } from '../activityService';
import { dayLabel, isDay, monthLabel, periodBounds } from './periods';
import { REASON_CODES, REASON_LABELS, type ReasonCode } from './report';

const MAX_DAILY_RANGE = 92;
const MAX_AMOUNT = 1_000_000_000;
const num = (v: unknown) => Number(v ?? 0) || 0;
const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export function periodName(type: TargetPeriod, start: string): string {
  if (type === 'daily') return dayLabel(start);
  if (type === 'weekly') return `week of ${dayLabel(start)}`;
  return monthLabel(start);
}

/** The Business Reports link for a period */
export function reportLink(type: TargetPeriod, start: string): string {
  if (type === 'daily') return `/business-report?tab=daily&date=${start}`;
  if (type === 'weekly') return `/business-report?tab=weekly&date=${start}`;
  return `/business-report?tab=monthly&month=${start.slice(0, 7)}`;
}

async function audit(entry: {
  entity: 'target' | 'reason' | 'closing';
  entityId: string | null;
  action: string;
  subjectUserId: string | null;
  periodType?: string | null;
  periodStart?: string | null;
  previousAmount?: number | null;
  newAmount?: number | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  reason?: string | null;
  changedBy: string;
}) {
  await db.execute(sql`
    INSERT INTO sales_report_audit (entity, entity_id, action, subject_user_id, period_type, period_start, previous_amount, new_amount, before, after, reason, changed_by)
    VALUES (${entry.entity}, ${entry.entityId}, ${entry.action}, ${entry.subjectUserId}, ${entry.periodType ?? null}, ${entry.periodStart ?? null},
      ${entry.previousAmount ?? null}, ${entry.newAmount ?? null}, ${entry.before ? JSON.stringify(entry.before) : null}::jsonb,
      ${entry.after ? JSON.stringify(entry.after) : null}::jsonb, ${entry.reason ?? null}, ${entry.changedBy})`);
}

// ─── Targets ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface TargetInput {
  userIds: string[];
  periodType: TargetPeriod;
  /** A day inside the period (daily: the first day) */
  date: string;
  /** Daily only: assign the same target to every day up to this one */
  untilDate?: string | null;
  amount: number;
  remarks: string | null;
  /** Why an existing target is being changed (recorded in the audit trail) */
  reason: string | null;
}

export function parseTargetInput(body: Record<string, unknown>): TargetInput {
  const errors: Record<string, string> = {};
  const raw = Array.isArray(body.user_ids) ? body.user_ids : body.user_id ? [body.user_id] : [];
  const userIds = [...new Set(raw.filter((v): v is string => isUuid(v)))];
  if (!userIds.length) errors.user_ids = 'Select at least one BDM.';
  if (userIds.length > 200) errors.user_ids = 'Select at most 200 BDMs at once.';
  const periodType = String(body.period_type) as TargetPeriod;
  if (!TARGET_PERIODS.includes(periodType)) errors.period_type = 'Choose Daily, Weekly or Monthly.';
  let date = typeof body.date === 'string' ? body.date : '';
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(date)) date = `${date}-01`;
  if (!isDay(date)) errors.date = 'Choose the target date or period.';
  const untilDate = typeof body.until_date === 'string' && body.until_date ? body.until_date : null;
  if (untilDate && periodType === 'daily') {
    if (!isDay(untilDate) || untilDate < date) errors.until_date = 'The last day must be on or after the first day.';
    else if (addDays(date, MAX_DAILY_RANGE - 1) < untilDate) errors.until_date = `Assign at most ${MAX_DAILY_RANGE} days at once.`;
  }
  const amount = Number(body.amount);
  if (body.amount === '' || body.amount === null || body.amount === undefined || !Number.isFinite(amount) || amount < 0) errors.amount = 'Enter the target amount in ₹ (0 or more).';
  else if (amount > MAX_AMOUNT) errors.amount = 'The target is too large.';
  if (Object.keys(errors).length) throw ValidationError.of(errors);
  return {
    userIds,
    periodType,
    date,
    untilDate: periodType === 'daily' ? untilDate : null,
    amount: Math.round(amount * 100) / 100,
    remarks: text(body.remarks, 1000),
    reason: text(body.reason, 1000),
  };
}

/** Assigns (or changes) the target of each BDM for each period. Returns what was created, changed and left alone. */
export async function saveTargets(input: TargetInput, actor: { id: string; name: string }) {
  const { rows: valid } = await db.execute<{ id: string; name: string }>(sql`
    SELECT id, name FROM users WHERE id = ANY(${`{${input.userIds.join(',')}}`}::uuid[]) AND is_active AND role = 'SALES'`);
  if (valid.length !== input.userIds.length) throw ValidationError.of({ user_ids: 'Targets can be given to active BDMs only.' });
  const names = new Map(valid.map((u) => [u.id, u.name]));

  const starts: string[] = [];
  if (input.periodType === 'daily') {
    for (let d = input.date; d <= (input.untilDate ?? input.date); d = addDays(d, 1)) starts.push(d);
  } else {
    starts.push(periodBounds(input.periodType, input.date).start);
  }

  const result = { created: 0, updated: 0, unchanged: 0 };
  const changedFor = new Map<string, { created: number; updated: number; firstStart: string; previous: number | null }>();
  await db.transaction(async (tx) => {
    for (const userId of input.userIds) {
      for (const start of starts) {
        const { end } = periodBounds(input.periodType, start);
        const { rows: existing } = await tx.execute<{ id: string; amount: string; remarks: string | null }>(sql`
          SELECT id, amount, remarks FROM sales_targets WHERE user_id = ${userId} AND period_type = ${input.periodType} AND period_start = ${start}::date FOR UPDATE`);
        const prev = existing[0];
        if (prev && num(prev.amount) === input.amount && (input.remarks ?? null) === (prev.remarks ?? null)) {
          result.unchanged++;
          continue;
        }
        if (prev && num(prev.amount) !== input.amount && !input.reason) {
          throw ValidationError.of({ reason: `Give a reason for changing ${names.get(userId)}'s ${periodName(input.periodType, start)} target.` });
        }
        const { rows: saved } = await tx.execute<{ id: string }>(sql`
          INSERT INTO sales_targets (user_id, period_type, period_start, period_end, amount, remarks, created_by, updated_by)
          VALUES (${userId}, ${input.periodType}, ${start}::date, ${end}::date, ${input.amount}, ${input.remarks}, ${actor.id}, ${actor.id})
          ON CONFLICT (user_id, period_type, period_start) DO UPDATE SET amount = EXCLUDED.amount, remarks = EXCLUDED.remarks, updated_by = EXCLUDED.updated_by, updated_at = now()
          RETURNING id`);
        await tx.execute(sql`
          INSERT INTO sales_report_audit (entity, entity_id, action, subject_user_id, period_type, period_start, previous_amount, new_amount, before, after, reason, changed_by)
          VALUES ('target', ${saved[0].id}, ${prev ? 'updated' : 'created'}, ${userId}, ${input.periodType}, ${start}::date,
            ${prev ? num(prev.amount) : null}, ${input.amount},
            ${prev ? JSON.stringify({ amount: num(prev.amount), remarks: prev.remarks }) : null}::jsonb,
            ${JSON.stringify({ amount: input.amount, remarks: input.remarks })}::jsonb, ${input.reason}, ${actor.id})`);
        if (prev) result.updated++;
        else result.created++;
        const c = changedFor.get(userId) ?? { created: 0, updated: 0, firstStart: start, previous: prev ? num(prev.amount) : null };
        if (prev) c.updated++;
        else c.created++;
        changedFor.set(userId, c);
      }
    }
  });

  // One notification per BDM per save (a 30-day daily assignment is one message, not thirty)
  for (const [userId, c] of changedFor) {
    const span = starts.length > 1 ? `${dayLabel(starts[0])} – ${dayLabel(starts[starts.length - 1])} (each day)` : periodName(input.periodType, c.firstStart);
    const kind = input.periodType === 'daily' ? 'Daily' : input.periodType === 'weekly' ? 'Weekly' : 'Monthly';
    const modified = c.updated > 0 && c.created === 0;
    await notifyUsers([userId], {
      title: modified ? `${kind} target updated: ${inr(input.amount)}` : `New ${kind.toLowerCase()} target: ${inr(input.amount)}`,
      body: `${actor.name} ${modified ? `changed your ${kind.toLowerCase()} target${c.previous !== null ? ` from ${inr(c.previous)}` : ''} to ${inr(input.amount)}` : `set your ${kind.toLowerCase()} target to ${inr(input.amount)}`} for ${span}.${input.remarks ? ` ${input.remarks}` : ''}`,
      type: 'sales-target',
      link: reportLink(input.periodType, c.firstStart),
      metadata: { periodType: input.periodType, periodStart: c.firstStart, amount: input.amount },
    });
  }
  return result;
}

export async function deleteTarget(id: string, reason: string | null, actor: { id: string }) {
  if (!isUuid(id)) throw new HttpError(404, 'Target not found');
  if (!reason) throw ValidationError.of({ reason: 'Give a reason for removing the target.' });
  const { rows } = await db.execute<{ id: string; user_id: string; period_type: TargetPeriod; period_start: string; amount: string; remarks: string | null }>(sql`
    DELETE FROM sales_targets WHERE id = ${id} RETURNING id, user_id, period_type, period_start::text, amount, remarks`);
  const row = rows[0];
  if (!row) throw new HttpError(404, 'Target not found');
  await audit({
    entity: 'target', entityId: row.id, action: 'deleted', subjectUserId: row.user_id, periodType: row.period_type, periodStart: row.period_start,
    previousAmount: num(row.amount), newAmount: null, before: { amount: num(row.amount), remarks: row.remarks }, reason, changedBy: actor.id,
  });
  await notifyUsers([row.user_id], {
    title: 'Target removed',
    body: `Your ${periodName(row.period_type, row.period_start)} target of ${inr(num(row.amount))} was removed. ${reason}`,
    type: 'sales-target',
    link: reportLink(row.period_type, row.period_start),
    dedupeKey: `sales-target-removed:${row.id}`,
  });
}

/** Targets with their BDM, newest period first (history included) */
export async function listTargets(q: { userId?: string; periodType?: string; from?: string; to?: string; ownUserId?: string }) {
  const userId = q.ownUserId ?? (isUuid(q.userId) ? q.userId : undefined);
  const type = TARGET_PERIODS.includes(q.periodType as TargetPeriod) ? q.periodType : undefined;
  const { rows } = await db.execute(sql`
    SELECT t.id, t.user_id, u.name AS user_name, t.period_type, t.period_start::text, t.period_end::text, t.amount::float8 AS amount, t.remarks,
      t.updated_at, ub.name AS updated_by_name,
      (SELECT count(*) FROM sales_report_audit a WHERE a.entity = 'target' AND a.entity_id = t.id AND a.action = 'updated')::int AS changes
    FROM sales_targets t JOIN users u ON u.id = t.user_id LEFT JOIN users ub ON ub.id = t.updated_by
    WHERE TRUE
      ${userId ? sql`AND t.user_id = ${userId}::uuid` : sql``}
      ${type ? sql`AND t.period_type = ${type}` : sql``}
      ${isDay(q.from) ? sql`AND t.period_end >= ${q.from}::date` : sql``}
      ${isDay(q.to) ? sql`AND t.period_start <= ${q.to}::date` : sql``}
    ORDER BY t.period_start DESC, u.name, t.period_type
    LIMIT 1000`);
  return rows;
}

/** The audit trail: targets, reasons and closings (optionally for one BDM or one record) */
export async function auditTrail(q: { userId?: string; entityId?: string; ownUserId?: string }) {
  const userId = q.ownUserId ?? (isUuid(q.userId) ? q.userId : undefined);
  const { rows } = await db.execute(sql`
    SELECT a.id, a.entity, a.entity_id, a.action, a.subject_user_id, su.name AS subject_name, a.period_type, a.period_start::text,
      a.previous_amount::float8 AS previous_amount, a.new_amount::float8 AS new_amount, a.before, a.after, a.reason,
      a.changed_by, cb.name AS changed_by_name, a.created_at
    FROM sales_report_audit a LEFT JOIN users su ON su.id = a.subject_user_id LEFT JOIN users cb ON cb.id = a.changed_by
    WHERE TRUE
      ${userId ? sql`AND a.subject_user_id = ${userId}::uuid` : sql``}
      ${isUuid(q.entityId) ? sql`AND a.entity_id = ${q.entityId}::uuid` : sql``}
    ORDER BY a.created_at DESC
    LIMIT 500`);
  return rows;
}

// ─── Reasons ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ReasonInput {
  userId: string;
  periodType: TargetPeriod;
  periodStart: string;
  code: ReasonCode;
  details: string | null;
}

export function parseReasonInput(body: Record<string, unknown>, fallbackUserId: string): ReasonInput {
  const errors: Record<string, string> = {};
  const userId = isUuid(body.user_id) ? body.user_id : fallbackUserId;
  const periodType = String(body.period_type) as TargetPeriod;
  if (!TARGET_PERIODS.includes(periodType)) errors.period_type = 'Choose the report period.';
  let date = typeof body.period_start === 'string' ? body.period_start : '';
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(date)) date = `${date}-01`;
  if (!isDay(date)) errors.period_start = 'Choose the report period.';
  const code = String(body.reason_code) as ReasonCode;
  if (!REASON_CODES.includes(code)) errors.reason_code = 'Choose a reason.';
  const details = text(body.details, 2000);
  if (code === 'other' && !details) errors.details = 'Explain the reason.';
  if (Object.keys(errors).length) throw ValidationError.of(errors);
  const periodStart = periodBounds(periodType, date).start;
  if (periodStart > dayIn(new Date())) throw ValidationError.of({ period_start: 'A reason can be given once the period has started.' });
  return { userId, periodType, periodStart, code, details };
}

/** A BDM's own reason (or an admin's on their behalf, audit-logged as such) */
export async function saveReason(input: ReasonInput, actor: { id: string; name: string }, asAdmin: boolean) {
  const { rows: existing } = await db.execute<{ id: string; reason_code: string; details: string | null }>(sql`
    SELECT id, reason_code, details FROM sales_target_reasons WHERE user_id = ${input.userId} AND period_type = ${input.periodType} AND period_start = ${input.periodStart}::date`);
  const prev = existing[0];
  const { rows } = await db.execute<{ id: string }>(sql`
    INSERT INTO sales_target_reasons (user_id, period_type, period_start, reason_code, details, submitted_by)
    VALUES (${input.userId}, ${input.periodType}, ${input.periodStart}::date, ${input.code}, ${input.details}, ${actor.id})
    ON CONFLICT (user_id, period_type, period_start) DO UPDATE SET reason_code = EXCLUDED.reason_code, details = EXCLUDED.details,
      submitted_by = EXCLUDED.submitted_by, updated_at = now(), reviewed_at = NULL, reviewed_by = NULL, review_note = NULL
    RETURNING id`);
  await audit({
    entity: 'reason', entityId: rows[0].id, action: prev ? (asAdmin ? 'admin_updated' : 'updated') : asAdmin ? 'admin_submitted' : 'submitted',
    subjectUserId: input.userId, periodType: input.periodType, periodStart: input.periodStart,
    before: prev ? { reason_code: prev.reason_code, details: prev.details } : null,
    after: { reason_code: input.code, details: input.details }, changedBy: actor.id,
  });
  if (asAdmin && input.userId !== actor.id) {
    await notifyUsers([input.userId], {
      title: 'Your target reason was updated',
      body: `${actor.name} recorded "${REASON_LABELS[input.code]}" for ${periodName(input.periodType, input.periodStart)}.`,
      type: 'sales-target-reason',
      link: reportLink(input.periodType, input.periodStart),
    });
  }
  return { id: rows[0].id };
}

export async function reviewReason(id: string, note: string | null, actor: { id: string }) {
  if (!isUuid(id)) throw new HttpError(404, 'Reason not found');
  const { rows } = await db.execute<{ id: string; user_id: string; period_type: string; period_start: string }>(sql`
    UPDATE sales_target_reasons SET reviewed_by = ${actor.id}, reviewed_at = now(), review_note = ${note}, updated_at = now()
    WHERE id = ${id} RETURNING id, user_id, period_type, period_start::text`);
  if (!rows[0]) throw new HttpError(404, 'Reason not found');
  await audit({ entity: 'reason', entityId: id, action: 'reviewed', subjectUserId: rows[0].user_id, periodType: rows[0].period_type, periodStart: rows[0].period_start, after: { review_note: note }, changedBy: actor.id });
}

/** The reasons behind a week or month: the period's own and the BDM's daily remarks inside it */
export async function reasonsInPeriod(userId: string, from: string, to: string) {
  const { rows } = await db.execute(sql`
    SELECT r.id, r.period_type, r.period_start::text, r.reason_code, r.details, r.updated_at, r.reviewed_at, r.review_note,
      sb.name AS submitted_by_name, rb.name AS reviewed_by_name
    FROM sales_target_reasons r LEFT JOIN users sb ON sb.id = r.submitted_by LEFT JOIN users rb ON rb.id = r.reviewed_by
    WHERE r.user_id = ${userId} AND r.period_start BETWEEN ${from}::date AND ${to}::date
    ORDER BY r.period_start, r.period_type`);
  return rows.map((r) => ({ ...r, reason_label: REASON_LABELS[r.reason_code as ReasonCode] ?? r.reason_code }));
}

// ─── Closing corrections ─────────────────────────────────────────────────────────────────────────────────────────

/** An authorized correction of a CRM closing: amount, service, payment status or remarks (audit-logged) */
export async function correctClosing(id: string, body: Record<string, unknown>, actor: { id: string }) {
  if (!isUuid(id)) throw new HttpError(404, 'Closing not found');
  const reason = text(body.reason, 1000);
  if (!reason) throw ValidationError.of({ reason: 'Give a reason for the correction.' });
  const { rows } = await db.execute<{ id: string; owner_id: string | null; amount: string; service_id: string | null; payment_status: string | null; remarks: string | null; status: string }>(sql`
    SELECT id, owner_id, amount, service_id, payment_status, remarks, status FROM crm_closings WHERE id = ${id}`);
  const prev = rows[0];
  if (!prev) throw new HttpError(404, 'Closing not found');
  const next = { amount: num(prev.amount), service_id: prev.service_id, payment_status: prev.payment_status, remarks: prev.remarks };
  const errors: Record<string, string> = {};
  if (body.amount !== undefined) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) errors.amount = 'Enter the closing amount in ₹.';
    else next.amount = Math.round(amount * 100) / 100;
  }
  if (body.service_id !== undefined) {
    if (!isUuid(body.service_id)) errors.service_id = 'Choose a service.';
    else next.service_id = body.service_id;
  }
  if (body.payment_status !== undefined) {
    const p = body.payment_status === '' || body.payment_status === null ? null : String(body.payment_status);
    if (p !== null && !['paid', 'partial', 'unpaid'].includes(p)) errors.payment_status = 'Choose paid, partial or unpaid.';
    else next.payment_status = p;
  }
  if (body.remarks !== undefined) next.remarks = text(body.remarks, 2000);
  if (Object.keys(errors).length) throw ValidationError.of(errors);
  await db.execute(sql`
    UPDATE crm_closings SET amount = ${next.amount}, service_id = ${next.service_id}, payment_status = ${next.payment_status}, remarks = ${next.remarks},
      amount_locked = amount_locked OR ${next.amount !== num(prev.amount)}, updated_by = ${actor.id}, updated_at = now()
    WHERE id = ${id}`);
  await audit({
    entity: 'closing', entityId: id, action: 'corrected', subjectUserId: prev.owner_id,
    previousAmount: num(prev.amount), newAmount: next.amount,
    before: { amount: num(prev.amount), service_id: prev.service_id, payment_status: prev.payment_status, remarks: prev.remarks },
    after: next, reason, changedBy: actor.id,
  });
  return next;
}

// ─── Manual closings (WhatsApp chats, offline meetings) ────────────────────────────────────────────────────────

interface ManualClosingValues {
  owner_id: string;
  amount: number;
  closed_on: string;
  channel: ManualClosingChannel;
  client_name: string;
  company_name: string | null;
  contact_number: string | null;
  service_id: string | null;
  payment_status: string | null;
  remarks: string | null;
}

/** Checks a manual closing; `prev` fills in what an edit leaves out */
export function parseManualClosing(body: Record<string, unknown>, prev?: ManualClosingValues): ManualClosingValues {
  const errors: Record<string, string> = {};
  const has = (k: string) => body[k] !== undefined || !prev;
  const out = { ...(prev ?? {}) } as ManualClosingValues;
  if (has('owner_id')) {
    if (!isUuid(body.owner_id)) errors.owner_id = 'Choose the BDM.';
    else out.owner_id = body.owner_id;
  }
  if (has('amount')) {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) errors.amount = 'Enter the closing amount in ₹.';
    else out.amount = Math.round(amount * 100) / 100;
  }
  if (has('closed_on')) {
    const d = typeof body.closed_on === 'string' ? body.closed_on : '';
    if (!isDay(d)) errors.closed_on = 'Choose the closing date.';
    else if (d > dayIn(new Date())) errors.closed_on = 'The closing date cannot be in the future.';
    else out.closed_on = d;
  }
  if (has('channel')) {
    const c = String(body.channel ?? 'other') as ManualClosingChannel;
    if (!MANUAL_CLOSING_CHANNELS.includes(c)) errors.channel = 'Choose WhatsApp, offline meeting or other.';
    else out.channel = c;
  }
  if (has('client_name')) {
    const name = text(body.client_name, 200);
    if (!name) errors.client_name = 'Enter the client name.';
    else out.client_name = name;
  }
  if (has('company_name')) out.company_name = text(body.company_name, 200);
  if (has('contact_number')) out.contact_number = text(body.contact_number, 40);
  if (has('service_id')) {
    if (body.service_id === null || body.service_id === '' || body.service_id === undefined) out.service_id = null;
    else if (!isUuid(body.service_id)) errors.service_id = 'Choose a service.';
    else out.service_id = body.service_id;
  }
  if (has('payment_status')) {
    const p = body.payment_status === '' || body.payment_status == null ? null : String(body.payment_status);
    if (p !== null && !['paid', 'partial', 'unpaid'].includes(p)) errors.payment_status = 'Choose paid, partial or unpaid.';
    else out.payment_status = p;
  }
  if (has('remarks')) out.remarks = text(body.remarks, 2000);
  if (Object.keys(errors).length) throw ValidationError.of(errors);
  return out;
}

/** Midday of the day in India, so the closing falls inside that day's report whatever the time zone */
const closedAtOf = (day: string) => new Date(startOfDay(day).getTime() + 12 * 3600_000).toISOString();

async function assertOwner(ownerId: string) {
  const { rows } = await db.execute(sql`SELECT 1 FROM users WHERE id = ${ownerId}::uuid`);
  if (!rows.length) throw ValidationError.of({ owner_id: 'Choose the BDM.' });
}

async function assertService(serviceId: string | null) {
  if (!serviceId) return;
  const { rows } = await db.execute(sql`SELECT 1 FROM services WHERE id = ${serviceId}::uuid`);
  if (!rows.length) throw ValidationError.of({ service_id: 'Choose a service.' });
}

export async function addManualClosing(body: Record<string, unknown>, actor: { id: string }) {
  const v = parseManualClosing(body);
  await assertOwner(v.owner_id);
  await assertService(v.service_id);
  const { rows } = await db.execute<{ id: string }>(sql`
    INSERT INTO manual_closings (owner_id, amount, closed_at, channel, client_name, company_name, contact_number, service_id, payment_status, remarks, created_by, updated_by)
    VALUES (${v.owner_id}, ${v.amount}, ${closedAtOf(v.closed_on)}::timestamptz, ${v.channel}, ${v.client_name}, ${v.company_name}, ${v.contact_number}, ${v.service_id}, ${v.payment_status}, ${v.remarks}, ${actor.id}, ${actor.id})
    RETURNING id`);
  const id = rows[0]!.id;
  await audit({ entity: 'closing', entityId: id, action: 'added', subjectUserId: v.owner_id, newAmount: v.amount, after: { ...v }, reason: text(body.reason, 1000), changedBy: actor.id });
  return { id, ...v };
}

async function loadManual(id: string): Promise<ManualClosingValues & { status: string }> {
  if (!isUuid(id)) throw new HttpError(404, 'Closing not found');
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    SELECT owner_id, amount, (closed_at AT TIME ZONE 'Asia/Kolkata')::date::text AS closed_on, channel, client_name, company_name, contact_number,
      service_id, payment_status, remarks, status
    FROM manual_closings WHERE id = ${id}`);
  const r = rows[0];
  if (!r || r.status !== 'active') throw new HttpError(404, 'Closing not found');
  return { ...(r as unknown as ManualClosingValues & { status: string }), amount: num(r.amount) };
}

export async function editManualClosing(id: string, body: Record<string, unknown>, actor: { id: string }) {
  const reason = text(body.reason, 1000);
  if (!reason) throw ValidationError.of({ reason: 'Give a reason for the change.' });
  const { status: _status, ...prev } = await loadManual(id);
  const next = parseManualClosing(body, prev);
  if (next.owner_id !== prev.owner_id) await assertOwner(next.owner_id);
  if (next.service_id !== prev.service_id) await assertService(next.service_id);
  await db.execute(sql`
    UPDATE manual_closings SET owner_id = ${next.owner_id}, amount = ${next.amount}, closed_at = ${closedAtOf(next.closed_on)}::timestamptz, channel = ${next.channel},
      client_name = ${next.client_name}, company_name = ${next.company_name}, contact_number = ${next.contact_number}, service_id = ${next.service_id},
      payment_status = ${next.payment_status}, remarks = ${next.remarks}, updated_by = ${actor.id}, updated_at = now()
    WHERE id = ${id}`);
  await audit({ entity: 'closing', entityId: id, action: 'edited', subjectUserId: next.owner_id, previousAmount: prev.amount, newAmount: next.amount, before: { ...prev }, after: { ...next }, reason, changedBy: actor.id });
  return { id, ...next };
}

/** Removing a manual closing cancels it: it leaves every report, and the audit trail keeps it */
export async function removeManualClosing(id: string, reasonValue: unknown, actor: { id: string }) {
  const reason = text(reasonValue, 1000);
  if (!reason) throw ValidationError.of({ reason: 'Give a reason for removing it.' });
  const { status: _status, ...prev } = await loadManual(id);
  await db.execute(sql`UPDATE manual_closings SET status = 'cancelled', cancelled_at = now(), updated_by = ${actor.id}, updated_at = now() WHERE id = ${id}`);
  await audit({ entity: 'closing', entityId: id, action: 'removed', subjectUserId: prev.owner_id, previousAmount: prev.amount, newAmount: 0, before: { ...prev }, reason, changedBy: actor.id });
}
