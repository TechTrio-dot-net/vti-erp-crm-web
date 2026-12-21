/**
 * Target notifications, run by the background job runner (hourly). Every notice carries a dedupe key, so however
 * often the job runs (or however many instances run it) each BDM hears about each event once:
 *  - a target reached for the current day / week / month (as soon as the closings reach it);
 *  - a period that ended without reaching the target, and a reminder when no reason was submitted;
 *  - for management (business_report.manage_targets holders and Super Admin): yesterday's sales summary with the
 *    reasons still missing.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import type { TargetPeriod } from '../../db/schema';
import { addDays, dayIn } from '../../erp/time';
import { notifyMany } from '../activityService';
import { periodBounds } from './periods';
import { buildReport, REASON_NOT_SUBMITTED } from './report';
import { periodName, reportLink } from './targets';
import { resolvePeriod } from './periods';

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

type Notice = Parameters<typeof notifyMany>[0][number];

function query(type: TargetPeriod, start: string): Record<string, string> {
  if (type === 'monthly') return { tab: 'monthly', month: start.slice(0, 7) };
  return { tab: type, date: start };
}

/** Management recipients of the daily summary */
async function managers(): Promise<string[]> {
  const { rows } = await db.execute<{ id: string }>(sql`
    SELECT DISTINCT u.id FROM users u LEFT JOIN roles r ON r.slug = ANY(u.role || u.extra_roles)
    WHERE u.is_active AND (u.role IN ('SUPER_ADMIN', 'MANAGEMENT') OR 'business_report.manage_targets' = ANY(coalesce(r.permissions, '{}')))`);
  return rows.map((r) => r.id);
}

export async function runSalesTargetChecks(now = new Date()) {
  const today = dayIn(now);
  const notices: Notice[] = [];

  // Reached: the running day, week and month
  for (const type of ['daily', 'weekly', 'monthly'] as TargetPeriod[]) {
    const start = periodBounds(type, today).start;
    const report = await buildReport(resolvePeriod(query(type, start), today), {}, {});
    for (const r of report.rows) {
      if (r.target > 0 && (r.status === 'achieved' || r.status === 'exceeded')) {
        notices.push({
          userIds: [r.user_id],
          notification: {
            title: `Target achieved: ${periodName(type, start)}`,
            body: `You closed ${inr(r.closing)} against your ${type} target of ${inr(r.target)}. Well done!`,
            type: 'sales-target-achieved',
            link: reportLink(type, start),
            dedupeKey: `sales-target-achieved:${type}:${start}`,
          },
        });
      }
    }
  }

  // Ended: yesterday, last week (once Monday comes) and last month (once the 1st comes)
  const ended: Array<[TargetPeriod, string]> = [['daily', addDays(today, -1)]];
  const lastWeek = periodBounds('weekly', addDays(today, -7)).start;
  if (periodBounds('weekly', today).start !== lastWeek) ended.push(['weekly', lastWeek]);
  ended.push(['monthly', periodBounds('monthly', addDays(periodBounds('monthly', today).start, -1)).start]);

  let summary: { closing: number; target: number; missing: string[]; achieved: number; below: number; leave: number } | null = null;
  for (const [type, start] of ended) {
    const report = await buildReport(resolvePeriod(query(type, start), today), {}, {});
    for (const r of report.rows) {
      if (r.status !== 'not_achieved') continue;
      notices.push({
        userIds: [r.user_id],
        notification: {
          title: `Target not achieved: ${periodName(type, start)}`,
          body: `You closed ${inr(r.closing)} against ${inr(r.target)} (${inr(r.remaining)} short).`,
          type: 'sales-target-missed',
          link: reportLink(type, start),
          dedupeKey: `sales-target-missed:${type}:${start}`,
        },
      });
      if (r.reason === REASON_NOT_SUBMITTED) {
        notices.push({
          userIds: [r.user_id],
          notification: {
            title: 'Reason not submitted',
            body: `Please submit why your ${periodName(type, start)} target was not achieved.`,
            type: 'sales-target-reason-missing',
            link: reportLink(type, start),
            dedupeKey: `sales-target-reason-missing:${type}:${start}`,
          },
        });
      }
    }
    if (type === 'daily') {
      summary = {
        closing: report.summary.business,
        target: report.summary.target,
        missing: report.rows.filter((r) => r.reason === REASON_NOT_SUBMITTED).map((r) => r.name),
        achieved: report.summary.achieved,
        below: report.summary.below,
        leave: report.summary.on_leave,
      };
    }
  }

  if (summary) {
    const day = addDays(today, -1);
    notices.push({
      userIds: await managers(),
      notification: {
        title: `Sales summary for ${periodName('daily', day)}`,
        body:
          `Business ${inr(summary.closing)} against ${inr(summary.target)} target · ${summary.achieved} achieved, ${summary.below} below, ${summary.leave} on leave.` +
          (summary.missing.length ? ` Reasons missing: ${summary.missing.slice(0, 8).join(', ')}${summary.missing.length > 8 ? ` and ${summary.missing.length - 8} more` : ''}.` : ''),
        type: 'sales-eod-summary',
        link: reportLink('daily', day),
        dedupeKey: `sales-eod-summary:${day}`,
      },
    });
  }

  await notifyMany(notices);
  return { notices: notices.length };
}
