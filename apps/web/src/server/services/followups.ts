import { desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { leadFollowups, leads, type BusinessType, type FollowupOutcome, type LeadStage } from '../db/schema';
import { dayIn } from '../erp/time';
import { CLOSED_STAGES } from '../lib/crm';
import { HttpError, optionalDate } from '../lib/http';
import { syncLeadStatusLater } from './sheetStatusSync';

export const STAGES: LeadStage[] = ['AWARENESS', 'CONTACTED', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST'];
export const OUTCOMES: FollowupOutcome[] = ['CONNECTED', 'CALL_BACK', 'NOT_REACHABLE', 'INTERESTED', 'NOT_INTERESTED', 'CONVERTED', 'LOST'];
const STAGE_ORDER: Record<string, number> = { AWARENESS: 0, CONTACTED: 1, PROPOSAL: 2, NEGOTIATION: 3, WON: 4, LOST: 4 };

/** Labels as the website shows them (apps/web/src/lib/crm.ts), for the phone app's form */
export const STAGE_LABELS: Record<LeadStage, string> = {
  AWARENESS: 'New', CONTACTED: 'Contacted', PROPOSAL: 'Interested', NEGOTIATION: 'Negotiation', WON: 'Won', LOST: 'Lost',
};
export const OUTCOME_LABELS: Record<FollowupOutcome, string> = {
  CONNECTED: 'Connected', CALL_BACK: 'Call back', NOT_REACHABLE: 'Not reachable', INTERESTED: 'Interested',
  NOT_INTERESTED: 'Not interested', CONVERTED: 'Converted (won)', LOST: 'Lost',
};
export const LOST_REASONS = ['Price too high', 'Not interested', 'Chose competitor', 'Not reachable', 'Location / timing', 'Duplicate / invalid', 'Other'];

/**
 * How long to leave a lead nobody answers before trying again: tomorrow, then two days, then four.
 * A fourth day of silence gives up and closes the lead, so an unreachable number stops eating the
 * BDM's day after about a week instead of being redialled forever.
 */
export const NOT_REACHABLE_BACKOFF_DAYS = [1, 2, 4];
export const NOT_REACHABLE_LOST_REASON = 'Not reachable';
const DAY_MS = 86_400_000;

type LeadRow = typeof leads.$inferSelect;

/**
 * Days running on which this lead has been called without an answer, today included. Any other
 * outcome ends the run — getting through resets the schedule — and several unanswered calls on one
 * day count once: the gaps above are in days, so an afternoon of redials can't bury a lead by tea time.
 */
async function silentDaysRunning(leadId: string, now: Date): Promise<number> {
  const recent = await db
    .select({ outcome: leadFollowups.outcome, createdAt: leadFollowups.createdAt })
    .from(leadFollowups)
    .where(eq(leadFollowups.leadId, leadId))
    .orderBy(desc(leadFollowups.createdAt))
    .limit(50);
  const days = new Set([dayIn(now)]);
  for (const row of recent) {
    if (row.outcome !== 'NOT_REACHABLE') break;
    days.add(dayIn(row.createdAt));
  }
  return days.size;
}

export interface FollowupInput {
  outcome: unknown;
  note?: unknown;
  nextFollowupAt?: unknown;
  estimatedValue?: unknown;
  lostReason?: unknown;
  stage?: unknown;
  /** Call details: what happened, the status in the BDM's words, how long, and why it was lost */
  callActivity?: string | null;
  statusLabel?: string | null;
  callDurationSec?: number | null;
  reason?: string | null;
  /** After-call form answers */
  connected?: boolean;
  interested?: boolean;
  sampleShared?: boolean;
  businessType?: BusinessType;
  /** Won without a quotation: the service sold, closing remarks and payment status (Business Reports) */
  serviceId?: unknown;
  closingRemarks?: unknown;
  paymentStatus?: unknown;
}

/**
 * A lead marked Won without an accepted quotation is a CRM closing: its final amount and the service sold are what
 * the Business Reports count, so both are required. With an accepted quotation the quotation's amount counts.
 */
export async function assertClosingDetails(leadId: string, amount: unknown, serviceId: unknown): Promise<void> {
  const { rows } = await db.execute(sql`SELECT 1 FROM quotations WHERE lead_id = ${leadId} AND status = 'accepted' AND deleted_at IS NULL LIMIT 1`);
  if (rows.length) return;
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) throw new HttpError(400, 'Enter the final closing amount (₹) to mark this client as won');
  if (typeof serviceId !== 'string' || !serviceId) throw new HttpError(400, 'Choose the service purchased to mark this client as won');
}

const PAYMENT_STATUSES = ['paid', 'partial', 'unpaid'];

/**
 * Logs a call / follow-up on a lead and moves the lead along: first/last contact, stage (Connected →
 * Contacted, Interested → Interested, Converted → Won, Lost / Not interested → Lost), the next follow-up
 * and reopening a closed lead. Used by the website's lead drawer and the phone app's after-call form.
 *
 * Not reachable is the one outcome that sets its own date, on the backoff above: whatever the caller
 * sent is overwritten, and the fourth silent day closes the lead instead of booking another try.
 *
 * With a `clientRef` the same form sent twice (the phone retrying after a dropped connection) is saved
 * once; the result says whether this call saved it.
 */
export async function logFollowup(
  lead: LeadRow,
  userId: string,
  input: FollowupInput,
  extra: { source?: 'web' | 'phone'; callLogId?: string | null; clientRef?: string | null; at?: Date } = {}
): Promise<{ saved: boolean }> {
  const outcome = input.outcome as FollowupOutcome;
  if (!OUTCOMES.includes(outcome)) throw new HttpError(400, 'Choose a call outcome');
  const nextFollowupAt = optionalDate(input.nextFollowupAt, 'nextFollowupAt') ?? null;
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 5000) : '';
  const now = extra.at ?? new Date();
  // Read before anything is written, so it counts the calls before this one. A form sent twice is
  // thrown away by its clientRef below, so a retry can never push the lead a second step along.
  const silentDays = outcome === 'NOT_REACHABLE' ? await silentDaysRunning(lead.id, now) : 0;

  const updates: Partial<typeof leads.$inferInsert> = {
    lastContactAt: now,
    firstContactAt: lead.firstContactAt ?? now,
    nextFollowupAt,
    updatedBy: userId,
  };
  const advanceTo = (stage: LeadStage) => {
    if (STAGE_ORDER[stage] > STAGE_ORDER[lead.stage]) updates.stage = stage;
  };
  if (outcome === 'CONNECTED' || outcome === 'CALL_BACK') advanceTo('CONTACTED');
  if (outcome === 'INTERESTED') advanceTo('PROPOSAL');
  const winning = (outcome === 'CONVERTED' || input.stage === 'WON') && lead.stage !== 'WON';
  const serviceId = typeof input.serviceId === 'string' && /^[0-9a-f-]{36}$/i.test(input.serviceId) ? input.serviceId : undefined;
  if (winning) {
    const amount = input.estimatedValue !== undefined && input.estimatedValue !== null && input.estimatedValue !== '' ? input.estimatedValue : lead.estimatedValue;
    await assertClosingDetails(lead.id, amount, serviceId ?? lead.serviceId);
    if (serviceId) updates.serviceId = serviceId;
  }
  if (outcome === 'CONVERTED') {
    updates.stage = 'WON';
    updates.closedAt = now;
    updates.nextFollowupAt = null;
    if (input.estimatedValue !== undefined && input.estimatedValue !== null && input.estimatedValue !== '') {
      updates.estimatedValue = Number(input.estimatedValue) || 0;
    }
  }
  if (outcome === 'LOST' || outcome === 'NOT_INTERESTED') {
    updates.stage = 'LOST';
    updates.closedAt = now;
    updates.nextFollowupAt = null;
    updates.lostReason = (typeof input.lostReason === 'string' && input.lostReason.trim()) || (outcome === 'NOT_INTERESTED' ? 'Not interested' : 'Other');
  }
  // Nobody picked up: the next try backs off a day, then two, then four, and a fourth silent day
  // closes the lead. The date is the CRM's to set, not the caller's — whatever came in is overwritten.
  if (outcome === 'NOT_REACHABLE') {
    if (silentDays > NOT_REACHABLE_BACKOFF_DAYS.length) {
      updates.stage = 'LOST';
      updates.closedAt = now;
      updates.nextFollowupAt = null;
      updates.lostReason = NOT_REACHABLE_LOST_REASON;
    } else {
      updates.nextFollowupAt = new Date(now.getTime() + NOT_REACHABLE_BACKOFF_DAYS[silentDays - 1] * DAY_MS);
    }
  }
  if (input.businessType) updates.businessType = input.businessType;
  if (input.sampleShared && !lead.sampleSharedAt) updates.sampleSharedAt = now;
  if (typeof input.stage === 'string' && STAGES.includes(input.stage as LeadStage)) {
    updates.stage = input.stage as LeadStage;
    updates.closedAt = CLOSED_STAGES.includes(input.stage as (typeof CLOSED_STAGES)[number]) ? now : null;
  }
  // The lead's status (as on the BDM dashboard) follows the call; a stage change without one ends the old
  // status. So does closing the lead again: re-marking a lost lead lost (say, "Not reachable" → a new
  // reason) must not leave the old status showing.
  const closesLead = outcome === 'LOST' || outcome === 'NOT_INTERESTED' || outcome === 'CONVERTED';
  if (input.statusLabel) updates.statusLabel = input.statusLabel;
  else if ((updates.stage && updates.stage !== lead.stage) || closesLead) updates.statusLabel = outcome === 'NOT_INTERESTED' ? 'Not Interested' : null;
  if (!CLOSED_STAGES.includes((updates.stage ?? lead.stage) as (typeof CLOSED_STAGES)[number]) && lead.closedAt) {
    updates.closedAt = null; // reopened
    updates.lostReason = null;
  }

  const result = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(leadFollowups)
      .values({
        leadId: lead.id,
        userId,
        outcome,
        note: note || null,
        nextFollowupAt: updates.nextFollowupAt ?? null,
        source: extra.source ?? 'web',
        callLogId: extra.callLogId ?? null,
        clientRef: extra.clientRef ?? null,
        callActivity: input.callActivity ?? null,
        statusLabel: input.statusLabel ?? null,
        callDurationSec: input.callDurationSec ?? null,
        reason: input.reason ?? (outcome === 'LOST' || outcome === 'NOT_INTERESTED' ? (updates.lostReason ?? null) : null),
        connected: input.connected ?? null,
        interested: input.interested ?? null,
        sampleShared: input.sampleShared ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: leadFollowups.id });
    if (!inserted.length) return { saved: false };
    await tx.update(leads).set(updates).where(eq(leads.id, lead.id));
    // The won deal's closing record (created by the crm_closings_sync trigger): which call / follow-up won it, the
    // closing remarks and payment status. A repeated "Converted" on a lead already won adds nothing.
    if (winning) {
      const remarks = typeof input.closingRemarks === 'string' && input.closingRemarks.trim() ? input.closingRemarks.trim().slice(0, 2000) : note || null;
      const payment = typeof input.paymentStatus === 'string' && PAYMENT_STATUSES.includes(input.paymentStatus) ? input.paymentStatus : null;
      await tx.execute(sql`
        UPDATE crm_closings SET followup_id = ${inserted[0].id}, call_log_id = ${extra.callLogId ?? null}, remarks = ${remarks},
          payment_status = coalesce(${payment}, payment_status), created_by = coalesce(created_by, ${userId}::uuid), updated_at = now()
        WHERE lead_id = ${lead.id} AND status = 'active'`);
    }
    return { saved: true };
  });
  // The lead's Google Sheet row follows its status (only when it actually changed)
  // A new lost reason counts too: the sheet always shows the latest one
  const changed = (key: 'stage' | 'statusLabel' | 'lostReason') => key in updates && updates[key] !== lead[key];
  if (result.saved && (changed('stage') || changed('statusLabel') || changed('lostReason'))) {
    syncLeadStatusLater(lead.id);
  }
  return result;
}
