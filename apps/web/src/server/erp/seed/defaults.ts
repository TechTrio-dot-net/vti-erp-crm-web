import { sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { companySettings, leaveTypes, roles, type SettingType } from '../../db/schema';
import { SYSTEM_ROLES } from '../../lib/erpPermissions';
import { todayLocal } from '../../lib/crm';
import { invalidateRoleCache } from '../context';
import { flushSettings } from '../settings';
import { ensureAddedServices, ensureVideoEditingService } from './catalog';

export const ADDRESS = '306, Venus Benecia Building, Pakwan Cross Road, S.G.Highway, Ahmedabad, Gujarat';

/** Standard text users can insert into a quotation's details paragraph */
export const DEFAULT_DETAILS =
  'Voice Tunes India is a premier multimedia production company specializing in a wide range of video solutions. ' +
  'We offer comprehensive services including Script Writing, Translation in Major Languages, And Professional Voice overs. ' +
  'Our expertise extends to All Kinds of Advertisement and Promotional Video Development, Including Normal Graphic Videos, ' +
  'Motion Graphic Videos, Explainer Videos, 2D And 3D Animations, Corporate Shoots, Product Shoots, Chroma Shoots, Anchor Shoots, ' +
  'Social Media Marketing and More. With a focus on creativity and quality, we ensure every project effectively communicates ' +
  'your message and engages your audience.';

export const TERMS = [
  'Quotation is exclusive of GST (18%).',
  '50% advance payment required before project initiation.',
  'Balance 50% on completion & before delivery of final output.',
  'Standard delivery timelines will be mutually agreed upon based on project duration and complexity.',
  'Includes two rounds of minor revisions. Additional changes will be charged separately.',
  'Final deliverables : Full HD video file (other formats available on request).',
].join('\n');

/** group, key, type, label, default */
export const SETTINGS: [string, string, SettingType, string, unknown][] = [
  ['company', 'company.name', 'string', 'Company name', 'Voice Tunes India'],
  ['company', 'company.address', 'text', 'Address (printed below the logo on quotations)', ADDRESS],
  ['company', 'company.email', 'string', 'Email', 'contact@voicetunes.in'],
  ['company', 'company.phone', 'string', 'Phone', '89808 21377'],
  ['company', 'company.gstin', 'string', 'GSTIN', ''],
  ['company', 'company.website', 'string', 'Website', ''],

  ['quotation', 'quotation.number_prefix', 'string', 'Quotation number prefix', 'QT'],
  ['quotation', 'quotation.currency', 'string', 'Currency code', 'INR'],
  ['quotation', 'quotation.quantity_presets', 'list', 'Quantity dropdown values', [1, 2, 3, 4, 5, 10]],
  ['quotation', 'quotation.default_details', 'text', 'Standard quotation details (company introduction)', DEFAULT_DETAILS],
  ['quotation', 'quotation.terms', 'text', 'Default terms & conditions (one per line)', TERMS],

  ['tax', 'tax.gst_enabled', 'boolean', 'Apply GST', true],
  ['tax', 'tax.gst_rate', 'number', 'GST rate (%)', 18],

  // Daily Business Report scheduling. Not in Admin → Settings: only a Super Admin changes these, from the report.
  ['business_report', 'business_report.snapshot_enabled', 'boolean', 'Finalize the Daily Business Report every day', true],
  ['business_report', 'business_report.snapshot_time', 'string', 'Time the day is finalized (HH:MM, business timezone)', '23:59'],
  ['business_report', 'business_report.email_enabled', 'boolean', 'Email the finalized report', false],
  ['business_report', 'business_report.email_recipients', 'list', 'Email the finalized report to', []],

  // Leave policy. Not in Admin → Settings: HR edits these in Leave Settings (leave.settings).
  ['leave', 'leave.weekly_offs', 'list', 'Weekly off days (0 = Sunday … 6 = Saturday)', [0]],
  ['leave', 'leave.max_backdate_days', 'number', 'How many days back an employee may apply for leave', 30],
  ['leave', 'leave.max_advance_days', 'number', 'How many days ahead an employee may apply for leave', 365],
  // Absences without approved leave count as unpaid from this date on. Defaults to the day the setting is first
  // created (the deploy), so days before the rule existed are never charged.
  ['leave', 'leave.unpaid_from', 'string', 'Count absences without approved leave as unpaid from (YYYY-MM-DD)', todayLocal()],
  // Attendance policy. HR edits these on the Attendance page (attendance.manage).
  ['attendance', 'attendance.office_start', 'string', 'Office start time (HH:MM)', '10:30'],
  ['attendance', 'attendance.office_end', 'string', 'Office end time (HH:MM)', '19:00'],
  ['attendance', 'attendance.late_grace_minutes', 'number', 'Minutes after the start time before a punch in counts as late', 15],
  ['attendance', 'attendance.early_grace_minutes', 'number', 'Minutes before the end time a punch out may be without counting as early', 0],
  ['attendance', 'attendance.late_marks_per_half_day', 'number', 'Late arrivals in a month that count as half a day of leave (0 = off)', 3],
  ['attendance', 'attendance.full_day_minutes', 'number', 'Working minutes (after breaks) for a full day; more is overtime', 510],
  ['attendance', 'attendance.half_day_minutes', 'number', 'Working minutes (after breaks) below which a day counts as short', 240],
  ['attendance', 'attendance.default_break_minutes', 'number', 'Break minutes deducted when none is entered', 0],
  ['attendance', 'attendance.punch_out_reminder_minutes', 'number', 'Minutes after the end time to remind an employee who has not punched out', 30],
];

/** code, name, paid, yearly entitlement (null: no balance kept), order. HR edits them in Leave Settings. */
export const LEAVE_TYPES: [string, string, boolean, number | null, number][] = [
  ['PRIVILEGE', 'Privilege Leave', true, 15, 1],
  ['CASUAL', 'Casual Leave', true, 7, 2],
  ['SICK', 'Sick Leave', true, 7, 3],
];

/**
 * Idempotent, and safe on every API start: creates the system roles (with their default permissions)
 * and the company settings that are missing. Labels and ordering are kept current; permissions an
 * admin granted or revoked and setting values an admin edited are never overwritten.
 */
export async function ensureErpDefaults(): Promise<void> {
  await db
    .insert(roles)
    .values(SYSTEM_ROLES.map(([slug, name, description, permissions]) => ({ slug, name, description, permissions, isSystem: true })))
    .onConflictDoUpdate({ target: roles.slug, set: { isSystem: true } });

  await db
    .insert(companySettings)
    .values(SETTINGS.map(([group, key, type, label, value], order) => ({ group, key, type, label, value: value as never, sortOrder: order })))
    .onConflictDoUpdate({
      target: companySettings.key,
      set: { group: sql`excluded."group"`, type: sql`excluded."type"`, label: sql`excluded."label"`, sortOrder: sql`excluded."sort_order"` },
    });

  // Missing leave types only: names, entitlements and switched-off types HR changed stay as they are
  await db
    .insert(leaveTypes)
    .values(LEAVE_TYPES.map(([code, name, isPaid, annualQuota, sortOrder]) => ({ code, name, isPaid, annualQuota, sortOrder })))
    .onConflictDoNothing({ target: leaveTypes.code });

  await ensureAddedServices();
  await ensureVideoEditingService();

  invalidateRoleCache();
  flushSettings();
}
