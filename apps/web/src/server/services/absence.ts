import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index';
import { addDays, todayLocal } from '../lib/crm';
import { NO_PERSONAL_LEAVE_ROLES } from '../../lib/leaveRoles';
import { unpaidLeave } from './leave';

export interface AbsentDay {
  userId: string;
  name: string;
  date: string;
  department: string | null;
  designation: string | null;
  /** Who marked the day Absent; null when the person simply never checked in */
  markedBy: string | null;
}

/** The viewer's scope and filters, as conditions on users (u) */
export interface AbsentScope {
  userIds?: string[];
  scope?: SQL;
}

const listed = (who: AbsentScope) => sql`u.is_active AND u.role NOT IN (${sql.join(NO_PERSONAL_LEAVE_ROLES.map((r) => sql`${r}`), sql`, `)})
  ${who.userIds ? sql`AND u.id IN (${sql.join(who.userIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``}
  ${who.scope ? sql`AND ${who.scope}` : sql``}`;

const profile = sql`LEFT JOIN employees e ON e.user_id = u.id
  LEFT JOIN departments dep ON dep.id = e.department_id
  LEFT JOIN designations des ON des.id = e.designation_id`;

/** Days marked Absent between two dates, coming days included */
export async function markedAbsent(from: string, to: string, who: AbsentScope): Promise<AbsentDay[]> {
  const { rows } = await db.execute<AbsentDay & Record<string, unknown>>(sql`
    SELECT u.id AS "userId", u.name, a.date::text AS date, dep.name AS department, des.name AS designation, m.name AS "markedBy"
    FROM attendance a
    JOIN users u ON u.id = a.user_id
    ${profile}
    LEFT JOIN users m ON m.id = a.marked_by
    WHERE a.status = 'ABSENT' AND a.check_in_at IS NULL AND a.check_out_at IS NULL
      AND a.date BETWEEN ${from} AND ${to} AND ${listed(who)}
    ORDER BY a.date, u.name`);
  return rows;
}

/**
 * Who was or will be absent on one day. Today and later: those marked Absent (today isn't over, so not having punched
 * in yet is not an absence). Past days also list whoever never checked in and had no approved leave.
 */
export async function absentOn(date: string, who: AbsentScope): Promise<AbsentDay[]> {
  const marked = await markedAbsent(date, date, who);
  if (date >= todayLocal()) return marked;
  const known = new Set(marked.map((r) => r.userId));
  const missed = (await unpaidLeave({ from: date, to: date, ...who })).filter((d) => d.days === 1 && !known.has(d.userId));
  if (!missed.length) return marked;
  const { rows } = await db.execute<AbsentDay & Record<string, unknown>>(sql`
    SELECT u.id AS "userId", u.name, ${date}::text AS date, dep.name AS department, des.name AS designation, NULL AS "markedBy"
    FROM users u
    ${profile}
    WHERE u.id IN (${sql.join(missed.map((d) => sql`${d.userId}::uuid`), sql`, `)}) AND ${listed(who)}`);
  return [...marked, ...rows].sort((a, b) => a.name.localeCompare(b.name));
}

/** Absences already marked for the next 30 days */
export const upcomingAbsences = (who: AbsentScope) => markedAbsent(addDays(todayLocal(), 1), addDays(todayLocal(), 30), who);
