import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Request, Response, NextFunction } from 'express';
import { actAs, type AuthRequest } from './auth';
import { HttpError } from './http';
import { loadErpUser } from '../erp/context';

/** Business day boundaries (reports bucket by local date, not UTC) */
export const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Kolkata';

export const BDM_ROLE = 'SALES';
export const CRM_ADMIN_ROLES = ['SUPER_ADMIN', 'MANAGEMENT'];
export const HR_ROLES = ['SUPER_ADMIN', 'MANAGEMENT', 'HR'];
/** Roles that may open the sales CRM at all */
const CRM_ROLES = ['SUPER_ADMIN', 'MANAGEMENT', 'PROJECT_MANAGER', 'SALES'];
/** Coordination (the imported VTI role, or a custom COORDINATION role): hands won clients over to production */
export const COORDINATION_ROLES = ['VTI_COORDINATION', 'COORDINATION'];
export const isCoordination = (role?: string) => !!role && COORDINATION_ROLES.includes(role);
/** The only CRM reads open to coordination: its reports, the lead drawer and the BDM filter */
const COORDINATION_CRM_READS = [/^\/reports\/(closed|bdm-time|lost|weekly-targets)$/, /^\/leads\/[^/]+$/, /^\/bdms$/];

export const OPEN_STAGES = ['AWARENESS', 'CONTACTED', 'PROPOSAL', 'NEGOTIATION'] as const;
export const CLOSED_STAGES = ['WON', 'LOST'] as const;

export const isCrmAdmin = (role?: string) => !!role && CRM_ADMIN_ROLES.includes(role);

function requireRoles(roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!actAs(req as AuthRequest, (role) => roles.includes(role), 'crm')) {
      res.status(403).json({ message: 'Forbidden' });
      return;
    }
    next();
  };
}

export const requireCrmAdmin = requireRoles(CRM_ADMIN_ROLES);

/**
 * Super Admin alone. Deliberately stricter than requireCrmAdmin (which also lets Management through)
 * and not reachable through Roles & Permissions: used for allotting lead-retargeting batches.
 */
export const requireSuperAdmin = requireRoles(['SUPER_ADMIN']);

/**
 * CRM requests a role without CRM access may still make when Roles & Permissions grants it the permission (an
 * Ads Team member given "Campaign lead – BDM adjustment rules", say). The route checks the permission again.
 */
const PERMISSION_CRM_REQUESTS: { path: RegExp; method?: string; permissions: string[] }[] = [
  { path: /^\/campaigns(\/(rules|reassign))?$/, permissions: ['crm.campaigns.manage'] },
  { path: /^\/(transfer|assignments)$/, permissions: ['crm.transfer'] },
  { path: /^\/leaves(\/[^/]+)?$/, permissions: ['crm.transfer'] },
  { path: /^\/bdms$/, method: 'GET', permissions: ['crm.transfer', 'crm.campaigns.manage', 'crm.leads.assign'] },
  { path: /^\/leads\/[^/]+\/assign$/, method: 'POST', permissions: ['crm.leads.assign'] },
  { path: /^\/leads\/[^/]+$/, method: 'DELETE', permissions: ['crm.leads.delete'] },
  { path: /^\/bdms(\/[^/]+)?$/, method: 'POST', permissions: ['masters.bdm'] },
  { path: /^\/bdms\/[^/]+$/, method: 'PATCH', permissions: ['masters.bdm'] },
];

/**
 * CRM roles pass; coordination may only make the read-only requests in COORDINATION_CRM_READS; anyone else only
 * the requests in PERMISSION_CRM_REQUESTS their permissions allow.
 */
export function requireCrm(req: Request, res: Response, next: NextFunction): void {
  const path = (req.baseUrl + req.path).replace(/^\/api\/crm/, '');
  const user = (req as AuthRequest).user;
  // Someone who is also a CRM admin or project manager keeps that wider access
  const wider = !!user?.roles.some((role) => role !== BDM_ROLE && CRM_ROLES.includes(role));
  if (!wider && req.method === 'GET' && COORDINATION_CRM_READS.some((re) => re.test(path)) && actAs(req as AuthRequest, isCoordination)) return next();
  // A ticked menu page (lib/menuApi.ts) is handled by the role check below
  if (user && !user.roles.some((role) => CRM_ROLES.includes(role)) && !(req as { menuGrant?: string[] }).menuGrant) {
    const rule = PERMISSION_CRM_REQUESTS.find((r) => r.path.test(path) && (!r.method || r.method === req.method));
    if (rule) {
      loadErpUser(user.id)
        .then((erp) => (erp && rule.permissions.some((p) => erp.can(p)) ? next() : void res.status(403).json({ message: 'Forbidden' })))
        .catch(next);
      return;
    }
  }
  requireRoles(CRM_ROLES)(req, res, next);
}

/** CRM admin reports that coordination may also read (lost leads, weekly targets) */
export function requireCrmAdminOrCoordination(req: Request, res: Response, next: NextFunction): void {
  if (actAs(req as AuthRequest, (role) => isCrmAdmin(role) || isCoordination(role))) return next();
  requireCrmAdmin(req, res, next);
}
export const requireHr = requireRoles(HR_ROLES);

/**
 * BDMs only ever see their own leads; admins may narrow to one BDM with ?bdm=.
 * Returns the user id to filter on, or undefined for "everyone".
 */
export function bdmScope(req: AuthRequest, requestedBdm?: unknown): string | undefined {
  if (req.user!.role === BDM_ROLE) return req.user!.id;
  return typeof requestedBdm === 'string' && requestedBdm ? requestedBdm : undefined;
}

/** Keeps the last 10 digits, so +91 98765 43210 and 09876543210 match */
export function normalizePhone(phone: unknown): string | null {
  if (typeof phone !== 'string' && typeof phone !== 'number') return null;
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 6 ? digits.slice(-10) : null;
}

/**
 * International format for storing and showing a number: 919864176066, 09864176066 and 98641 76066 all
 * become +919864176066. Numbers that already carry a + (or a 00 prefix) keep their own country code;
 * anything we can't recognise is returned trimmed, unchanged.
 */
export function formatPhone(phone: unknown): string | null {
  if (typeof phone !== 'string' && typeof phone !== 'number') return null;
  const text = String(phone).trim();
  if (!text) return null;
  let digits = text.replace(/\D/g, '');
  if (!digits) return text;
  if (text.startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00') && digits.length > 11) return `+${digits.slice(2)}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return text;
}

export function isPhoneNumber(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!/^\+?\d[\d\s().-]*$/.test(text)) return false;
  const digits = text.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15;
}

export function isEmailAddress(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export function phoneFromNotes(notes: string | null | undefined): string | null {
  for (const line of notes?.split(/\r?\n/) ?? []) {
    const value = line.match(/:\s*(\+?\d[\d\s().-]*)\s*$/)?.[1]?.trim();
    if (value && isPhoneNumber(value)) return value;
  }
  return null;
}

export function resolveLeadPhone(phone: string | null | undefined, notes?: string | null): string | null {
  if (isPhoneNumber(phone)) return formatPhone(phone);
  return formatPhone(phoneFromNotes(notes));
}

export function resolveLeadContacts<T extends { phone: string | null; email: string | null; notes?: string | null }>(lead: T): T {
  return {
    ...lead,
    phone: resolveLeadPhone(lead.phone, lead.notes),
    email: isEmailAddress(lead.email) ? lead.email : null,
  };
}

/** `column` converted to the business-local calendar date */
export const localDate = (column: PgColumn | SQL) => sql`(${column} AT TIME ZONE ${APP_TIMEZONE})::date`;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date (YYYY-MM-DD) in the business timezone */
export function todayLocal(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIMEZONE }).format(new Date());
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Validated ?from=&to= (YYYY-MM-DD), defaulting to the last `defaultDays` days */
export function dateRange(query: Request['query'], defaultDays = 7): { from: string; to: string } {
  const to = typeof query.to === 'string' && DATE_RE.test(query.to) ? query.to : todayLocal();
  const from = typeof query.from === 'string' && DATE_RE.test(query.from) ? query.from : addDays(to, -(defaultDays - 1));
  if (from > to) throw new HttpError(400, '"from" must be on or before "to"');
  return { from, to };
}

export function isDateString(value: unknown): value is string {
  return typeof value === 'string' && DATE_RE.test(value);
}
