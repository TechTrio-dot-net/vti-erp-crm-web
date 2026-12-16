/**
 * Business Reports — the four reporting periods. Days are Asia/Kolkata calendar days; a week runs Monday to
 * Sunday; a month is a calendar month. The Overall report covers a custom range and compares it with ONE target
 * basis (monthly, weekly or daily targets), never a mix, so the cumulative target is not inflated.
 */
import { TARGET_PERIODS, type TargetPeriod } from '../../db/schema';
import { ValidationError } from '../../erp/errors';
import { addDays, dayIn } from '../../erp/time';

export const REPORT_TABS = ['daily', 'weekly', 'monthly', 'overall'] as const;
export type ReportTab = (typeof REPORT_TABS)[number];

export interface ReportPeriod {
  tab: ReportTab;
  from: string;
  to: string;
  /** The target rows compared with this period */
  basis: TargetPeriod;
  /** The period's own start (daily / weekly / monthly), the key its targets and reasons are stored under */
  periodStart: string | null;
  /** The period is over: a missed target without a reason now shows "Reason Not Submitted" */
  ended: boolean;
  /** Short key for file names: 2026-12-16, 2026-12-14-to-2026-12-20, 2026-12, overall */
  fileKey: string;
  label: string;
  today: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isDay = (v: unknown): v is string => typeof v === 'string' && DATE_RE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Monday of the week containing `day` */
export function mondayOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

export const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
export function monthEnd(day: string): string {
  const [y, m] = day.slice(0, 7).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** [start, end] of the target period of `type` that contains `day` */
export function periodBounds(type: TargetPeriod, day: string): { start: string; end: string } {
  if (type === 'weekly') {
    const start = mondayOf(day);
    return { start, end: addDays(start, 6) };
  }
  if (type === 'monthly') return { start: monthStart(day), end: monthEnd(day) };
  return { start: day, end: day };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const dayLabel = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
export const monthLabel = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

/** Earliest day the Overall report starts at when no range is chosen */
export const OVERALL_DEFAULT_FROM = '2020-01-01';

/**
 * The period from the query string:
 *   tab=daily&date=YYYY-MM-DD · tab=weekly&date=<any day of the week> · tab=monthly&month=YYYY-MM
 *   tab=overall&from=&to=&basis=monthly|weekly|daily
 * Defaults to the current day / week / month; Overall defaults to everything up to today.
 */
export function resolvePeriod(query: Record<string, unknown>, today = dayIn(new Date())): ReportPeriod {
  const tab = (REPORT_TABS as readonly string[]).includes(String(query.tab)) ? (query.tab as ReportTab) : 'daily';
  const errors: Record<string, string> = {};

  if (tab === 'daily') {
    const date = query.date === undefined || query.date === '' ? today : String(query.date);
    if (!isDay(date)) throw ValidationError.of({ date: 'Choose a valid date.' });
    return { tab, from: date, to: date, basis: 'daily', periodStart: date, ended: date < today, fileKey: date, label: dayLabel(date), today };
  }
  if (tab === 'weekly') {
    const date = query.date === undefined || query.date === '' ? today : String(query.date);
    if (!isDay(date)) throw ValidationError.of({ date: 'Choose a valid week.' });
    const { start, end } = periodBounds('weekly', date);
    return { tab, from: start, to: end, basis: 'weekly', periodStart: start, ended: end < today, fileKey: `${start}-to-${end}`, label: `${dayLabel(start)} – ${dayLabel(end)}`, today };
  }
  if (tab === 'monthly') {
    const month = query.month === undefined || query.month === '' ? today.slice(0, 7) : String(query.month);
    if (!MONTH_RE.test(month)) throw ValidationError.of({ month: 'Choose a valid month.' });
    const start = `${month}-01`;
    const end = monthEnd(start);
    return { tab, from: start, to: end, basis: 'monthly', periodStart: start, ended: end < today, fileKey: month, label: monthLabel(start), today };
  }

  // Overall: a custom range (default: all time up to today) and one target basis
  const from = query.from ? String(query.from) : OVERALL_DEFAULT_FROM;
  const to = query.to ? String(query.to) : today;
  if (!isDay(from)) errors.from = 'Enter a valid start date.';
  if (!isDay(to)) errors.to = 'Enter a valid end date.';
  if (!errors.from && !errors.to && from > to) errors.to = 'The end date must be on or after the start date.';
  const basis = (TARGET_PERIODS as readonly string[]).includes(String(query.basis)) ? (query.basis as TargetPeriod) : 'monthly';
  if (Object.keys(errors).length) throw ValidationError.of(errors);
  const custom = !!query.from || !!query.to;
  return {
    tab,
    from,
    to,
    basis,
    periodStart: null,
    ended: to < today,
    fileKey: custom ? `${from}-to-${to}` : 'overall',
    label: custom ? `${dayLabel(from)} – ${dayLabel(to)}` : `All time to ${dayLabel(to)}`,
    today,
  };
}
