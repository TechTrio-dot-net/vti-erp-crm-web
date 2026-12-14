import crypto from 'crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index';
import { callLogs, leads, type CallDirection, type CallSource } from '../db/schema';
import { chunk } from '../lib/batch';
import { normalizePhone } from '../lib/crm';

export interface IncomingCall {
  phone: string;
  direction: CallDirection;
  startedAt: Date;
  durationSec: number;
  contactName?: string | null;
}

/** A call "connected" when someone actually talked */
export const isConnected = (c: { direction: string; durationSec: number }) =>
  (c.direction === 'outgoing' || c.direction === 'incoming') && c.durationSec > 0;

/**
 * Finds the lead a phone number belongs to: the caller's own open lead first, then any open lead,
 * then the most recent lead with that number.
 */
async function matchLeads(userId: string | null, phones: string[]) {
  if (!phones.length) return new Map<string, { id: string; assignedTo: string | null }>();
  const rows = await db
    .select({ id: leads.id, phone: leads.phoneNormalized, assignedTo: leads.assignedTo, stage: leads.stage, createdAt: leads.createdAt })
    .from(leads)
    .where(inArray(leads.phoneNormalized, phones))
    .orderBy(desc(leads.createdAt));
  const rank = (l: (typeof rows)[number]) => (l.assignedTo === userId ? 0 : 2) + (l.stage === 'WON' || l.stage === 'LOST' ? 1 : 0);
  const best = new Map<string, (typeof rows)[number]>();
  for (const l of rows) {
    const current = best.get(l.phone!);
    if (!current || rank(l) < rank(current)) best.set(l.phone!, l);
  }
  return new Map([...best].map(([phone, l]) => [phone, { id: l.id, assignedTo: l.assignedTo }]));
}

type CallForLead = { userId: string | null; direction: string; durationSec: number; startedAt: Date };

/**
 * Marks the lead as contacted after a connected call by its owner: first/last contact times and
 * New → Contacted. Calls from before the lead was assigned don't count as the first response.
 */
export async function applyCallToLead(leadId: string, call: CallForLead) {
  await applyCallsToLeads([{ ...call, leadId }]);
}

/**
 * applyCallToLead for many calls in one UPDATE per thousand calls (instead of one UPDATE per call).
 * Per lead it gives what applying the calls one by one in time order would: the latest call becomes the last
 * contact, the earliest call made after assignment becomes the first contact, and New → Contacted. A call
 * by someone other than the lead's owner is ignored, as before.
 */
export async function applyCallsToLeads(calls: Array<CallForLead & { leadId: string }>) {
  const connected = calls.filter(isConnected);
  for (const part of chunk(connected)) {
    const rows = sql.join(
      part.map((c) => sql`(${c.leadId}::uuid, ${c.userId}::uuid, ${c.startedAt}::timestamptz)`),
      sql`, `
    );
    await db.execute(sql`
      UPDATE leads AS l SET
        last_contact_at = GREATEST(coalesce(l.last_contact_at, c.last_at), c.last_at),
        first_contact_at = CASE WHEN l.first_contact_at IS NULL AND c.first_at IS NOT NULL THEN c.first_at ELSE l.first_contact_at END,
        stage = CASE WHEN l.stage = 'AWARENESS' THEN 'CONTACTED' ELSE l.stage END
      FROM (
        SELECT v.lead_id,
          max(v.started_at) AS last_at,
          min(v.started_at) FILTER (WHERE x.assigned_at IS NULL OR v.started_at >= x.assigned_at - interval '5 minutes') AS first_at
        FROM (VALUES ${rows}) AS v(lead_id, user_id, started_at)
        JOIN leads x ON x.id = v.lead_id
        WHERE v.user_id IS NULL OR x.assigned_to = v.user_id OR x.assigned_to IS NULL
        GROUP BY v.lead_id
      ) AS c
      WHERE l.id = c.lead_id`);
  }
}

export const deviceCallId = (userId: string, c: IncomingCall) =>
  crypto
    .createHash('sha1')
    .update([userId, normalizePhone(c.phone) ?? c.phone, c.startedAt.getTime(), c.durationSec, c.direction].join('|'))
    .digest('hex');

/** Stores calls from a phone, skipping ones already synced, and links them to leads */
export async function recordDeviceCalls(userId: string, deviceId: string, incoming: IncomingCall[], options: { leadsOnly?: boolean } = {}) {
  const phones = [...new Set(incoming.map((c) => normalizePhone(c.phone)).filter((p): p is string => !!p))];
  const matches = await matchLeads(userId, phones);
  // Personal phones: keep only calls with numbers that are CRM leads (other numbers never reach the database)
  const calls = options.leadsOnly ? incoming.filter((c) => matches.has(normalizePhone(c.phone) ?? '')) : incoming;
  const values = calls.map((c) => {
    const phoneNormalized = normalizePhone(c.phone);
    return {
      source: 'device' as CallSource,
      externalId: deviceCallId(userId, c),
      userId,
      leadId: phoneNormalized ? matches.get(phoneNormalized)?.id ?? null : null,
      phone: c.phone,
      phoneNormalized,
      contactName: c.contactName ?? null,
      direction: c.direction,
      status: 'completed',
      startedAt: c.startedAt,
      durationSec: Math.max(0, Math.round(c.durationSec)),
      deviceId,
    };
  });

  const inserted: Array<{ leadId: string | null; direction: string; durationSec: number; startedAt: Date }> = [];
  for (let i = 0; i < values.length; i += 500) {
    const rows = await db
      .insert(callLogs)
      .values(values.slice(i, i + 500))
      .onConflictDoNothing()
      .returning({ leadId: callLogs.leadId, direction: callLogs.direction, durationSec: callLogs.durationSec, startedAt: callLogs.startedAt });
    inserted.push(...rows);
  }
  await applyCallsToLeads(inserted.filter((c) => c.leadId).map((c) => ({ ...c, leadId: c.leadId!, userId })));
  return {
    received: incoming.length,
    skippedPersonal: incoming.length - calls.length,
    inserted: inserted.length,
    matched: inserted.filter((c) => c.leadId).length,
    connected: inserted.filter(isConnected).length,
  };
}

/** Links earlier unmatched calls to a lead once it exists (e.g. created from an unknown number) */
export async function linkCallsToLead(leadId: string, phoneNormalized: string | null) {
  if (!phoneNormalized) return 0;
  const linked = await db
    .update(callLogs)
    .set({ leadId })
    .where(and(eq(callLogs.phoneNormalized, phoneNormalized), sql`${callLogs.leadId} IS NULL`))
    .returning({ userId: callLogs.userId, direction: callLogs.direction, durationSec: callLogs.durationSec, startedAt: callLogs.startedAt });
  await applyCallsToLeads(linked.map((c) => ({ ...c, leadId })));
  return linked.length;
}

export { matchLeads };
