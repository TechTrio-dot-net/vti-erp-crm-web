/**
 * End-of-day Daily Business Report snapshots: the company-wide, unfiltered report of one day, frozen.
 *
 * The scheduler (jobs/runner.ts, every 5 minutes, on /api/cron/tick or site traffic) finalizes a day
 * once its snapshot time (default 23:59, business timezone) has passed. A partial unique index allows
 * only one scheduled snapshot per day, so overlapping instances cannot generate it twice. A manual
 * regenerate always writes the next version; earlier versions are kept. Every attempt is logged in
 * business_report_runs.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { businessReportRuns, businessReportSnapshots, type BusinessReportTrigger } from '../../db/schema';
import { pgError } from '../../erp/errors';
import { getBoolean, getSetting, getString, updateSettings } from '../../erp/settings';
import { addDays, dayIn, startOfDay } from '../../erp/time';
import { sendEmail } from '../emailService';
import { dealsList } from './lists';
import { computeSummary, type Summary } from './summary';
import type { ReportFilters } from './filters';

export const SCHEDULE_KEYS = {
  enabled: 'business_report.snapshot_enabled',
  time: 'business_report.snapshot_time',
  emailEnabled: 'business_report.email_enabled',
  recipients: 'business_report.email_recipients',
} as const;

export interface Schedule {
  enabled: boolean;
  time: string;
  email_enabled: boolean;
  email_recipients: string[];
  /** Whether email can actually be sent (RESEND_API_KEY set) */
  email_available: boolean;
  /** WhatsApp sending is not built into the ERP (only a message log), so delivery there is unavailable */
  whatsapp_available: false;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function getSchedule(): Promise<Schedule> {
  const time = await getString(SCHEDULE_KEYS.time, '23:59');
  const recipients = await getSetting<unknown>(SCHEDULE_KEYS.recipients, []);
  return {
    enabled: await getBoolean(SCHEDULE_KEYS.enabled, true),
    time: TIME_RE.test(time) ? time : '23:59',
    email_enabled: await getBoolean(SCHEDULE_KEYS.emailEnabled, false),
    email_recipients: Array.isArray(recipients) ? recipients.map(String).filter((r) => EMAIL_RE.test(r)) : [],
    email_available: !!process.env.RESEND_API_KEY,
    whatsapp_available: false,
  };
}

/** Validates and saves the schedule; returns field errors instead when the input is invalid */
export async function saveSchedule(body: Record<string, unknown>): Promise<Record<string, string> | null> {
  const errors: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') errors.enabled = 'Choose on or off.';
    else values[SCHEDULE_KEYS.enabled] = body.enabled;
  }
  if (body.time !== undefined) {
    if (typeof body.time !== 'string' || !TIME_RE.test(body.time)) errors.time = 'Enter a time as HH:MM (24-hour).';
    else values[SCHEDULE_KEYS.time] = body.time;
  }
  if (body.email_enabled !== undefined) {
    if (typeof body.email_enabled !== 'boolean') errors.email_enabled = 'Choose on or off.';
    else values[SCHEDULE_KEYS.emailEnabled] = body.email_enabled;
  }
  if (body.email_recipients !== undefined) {
    const list = Array.isArray(body.email_recipients) ? body.email_recipients.map((r) => String(r).trim()).filter(Boolean) : null;
    if (!list || list.length > 20 || list.some((r) => !EMAIL_RE.test(r))) errors.email_recipients = 'Enter up to 20 valid email addresses.';
    else values[SCHEDULE_KEYS.recipients] = list;
  }
  if (Object.keys(errors).length) return errors;
  await updateSettings(values);
  return null;
}

/** The instant `day`'s snapshot becomes due: HH:MM on that day in the business timezone */
export function dueAt(day: string, time: string): Date {
  const [h, m] = time.split(':').map(Number);
  return new Date(startOfDay(day).getTime() + (h * 60 + m) * 60_000);
}

/** The days whose scheduled snapshot is due now: yesterday always, today once its time has passed */
export function dueDays(now: Date, time: string): string[] {
  const today = dayIn(now);
  const days = [addDays(today, -1)];
  if (now.getTime() >= dueAt(today, time).getTime()) days.push(today);
  return days;
}

export interface SnapshotData {
  summary: Summary;
  deals: Record<string, unknown>[];
  deals_total: number;
}

const DEALS_IN_SNAPSHOT = 1000;

async function buildData(day: string): Promise<SnapshotData> {
  const filters: ReportFilters = { preset: 'custom', from: day, to: day };
  const [summary, deals] = await Promise.all([computeSummary(filters, {}), dealsList(filters, {}, { page: 1, perPage: DEALS_IN_SNAPSHOT })]);
  return { summary, deals: deals.data, deals_total: deals.total };
}

async function logRun(entry: typeof businessReportRuns.$inferInsert) {
  await db.insert(businessReportRuns).values(entry);
}

/**
 * Generates and stores a snapshot of `day`. Scheduled generation happens at most once per day (the
 * unique index refuses a second); manual generation writes the next version.
 */
export async function generateSnapshot(day: string, trigger: BusinessReportTrigger, userId: string | null = null) {
  const started = Date.now();
  try {
    const data = await buildData(day);
    let snapshot: typeof businessReportSnapshots.$inferSelect | undefined;
    for (let attempt = 0; attempt < 3 && !snapshot; attempt++) {
      try {
        const [row] = await db
          .insert(businessReportSnapshots)
          .values({
            reportDate: day,
            version: sql`(SELECT coalesce(max(version), 0) + 1 FROM business_report_snapshots WHERE report_date = ${day}::date)`,
            trigger,
            data: data as unknown as Record<string, unknown>,
            generatedBy: userId,
          })
          .returning();
        snapshot = row;
      } catch (err) {
        const pg = pgError(err);
        if (pg?.code !== '23505') throw err;
        if (pg.constraint === 'business_report_snapshots_scheduled_unique') {
          await logRun({ reportDate: day, trigger, status: 'skipped', message: 'This day was already finalized by the scheduler.', userId, durationMs: Date.now() - started });
          return null;
        }
        // Two manual regenerations raced for the same version number: take the next one
      }
    }
    if (!snapshot) throw new Error('Could not allocate a snapshot version.');
    const delivery = trigger === 'scheduled' ? await deliver(day, snapshot.version, data.summary) : null;
    await logRun({
      reportDate: day,
      trigger,
      status: 'success',
      message: `Version ${snapshot.version} generated${delivery ? `; ${delivery}` : ''}.`,
      snapshotId: snapshot.id,
      userId,
      durationMs: Date.now() - started,
    });
    return snapshot;
  } catch (err) {
    await logRun({ reportDate: day, trigger, status: 'failed', message: String((err as Error)?.message ?? err).slice(0, 500), userId, durationMs: Date.now() - started }).catch(() => {});
    throw err;
  }
}

/** Emails the finalized report when a Super Admin turned it on and email is configured (off by default) */
async function deliver(day: string, version: number, s: Summary): Promise<string | null> {
  const schedule = await getSchedule();
  if (!schedule.email_enabled || !schedule.email_recipients.length) return null;
  if (!schedule.email_available) return 'email skipped: RESEND_API_KEY is not set';
  const inr = (v: number) => `₹${Math.round(v).toLocaleString('en-IN')}`;
  const row = (label: string, value: string) => `<tr><td style="padding:4px 12px 4px 0;color:#555">${label}</td><td style="padding:4px 0;font-weight:600">${value}</td></tr>`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111">
    <h2 style="margin:0 0 4px">Daily Business Report — ${day}</h2>
    <p style="margin:0 0 12px;color:#555">Finalized snapshot, version ${version}.</p>
    <table>${[
      row('Business generated (excl. GST)', inr(s.business.value_excl_gst)),
      row('GST', inr(s.business.gst)),
      row('Business incl. GST', inr(s.business.value_incl_gst)),
      row('Deals closed', String(s.business.deals)),
      row('Unique clients', String(s.business.unique_clients)),
      row('Payments received', inr(s.business.payments_received_in_period)),
      row('Quotations created / accepted / rejected', `${s.quotations.created.count} / ${s.quotations.accepted.count} / ${s.quotations.rejected.count}`),
      row('New leads / converted', `${s.leads.new} / ${s.leads.converted}`),
      row('Follow-ups completed / pending / overdue', `${s.followups.completed} / ${s.followups.pending} / ${s.followups.overdue}`),
    ].join('')}</table>
    <p style="margin-top:12px">${s.executive_summary.replace(/</g, '&lt;')}</p></div>`;
  const result = await sendEmail(schedule.email_recipients, `Daily Business Report — ${day}`, html, 'business-report');
  return result.error ? `email failed: ${result.error.message}` : `emailed to ${schedule.email_recipients.length} recipient(s)`;
}

/** The scheduler's job: finalize every due day that has no scheduled snapshot yet */
export async function runScheduledSnapshots(now = new Date()): Promise<string[]> {
  const schedule = await getSchedule();
  if (!schedule.enabled) return [];
  const done: string[] = [];
  const days = dueDays(now, schedule.time);
  if (!days.length) return done;
  // Which due days are already finalized, in one query rather than one per day
  const finalized = await db
    .select({ day: sql<string>`${businessReportSnapshots.reportDate}::text` })
    .from(businessReportSnapshots)
    .where(and(inArray(businessReportSnapshots.reportDate, days), sql`${businessReportSnapshots.trigger} = 'scheduled'`));
  const existing = new Set(finalized.map((f) => f.day));
  for (const day of days) {
    if (existing.has(day)) continue;
    if (await generateSnapshot(day, 'scheduled')) done.push(day);
  }
  return done;
}

export async function listSnapshots(day?: string) {
  const query = db
    .select({
      id: businessReportSnapshots.id,
      report_date: businessReportSnapshots.reportDate,
      version: businessReportSnapshots.version,
      trigger: businessReportSnapshots.trigger,
      generated_at: businessReportSnapshots.generatedAt,
      generated_by: businessReportSnapshots.generatedBy,
    })
    .from(businessReportSnapshots)
    .orderBy(desc(businessReportSnapshots.reportDate), desc(businessReportSnapshots.version))
    .limit(60);
  return day ? query.where(eq(businessReportSnapshots.reportDate, day)) : query;
}

export async function findSnapshot(id: string) {
  const [row] = await db.select().from(businessReportSnapshots).where(eq(businessReportSnapshots.id, id)).limit(1);
  return row ?? null;
}

export async function listRuns() {
  return db.select().from(businessReportRuns).orderBy(desc(businessReportRuns.createdAt)).limit(50);
}
