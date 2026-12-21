/**
 * Permission slugs for the quotation, catalog and administration modules.
 *
 * Each role in the `roles` table holds a list of these (Admin → Roles & Permissions). Super Admin and
 * Management hold every one implicitly. The older CRM, project and HR screens are still governed by
 * the fixed role matrix in lib/permissions.ts; employees.*, departments.manage and designations.manage
 * extend HR access to roles outside that matrix.
 */

import { NAV_PAGES, navSlug } from '../../lib/navPages';

/** slug → [name, module] */
export const PERMISSIONS: Record<string, [string, string]> = {
  'dashboard.view': ['View quotation dashboard', 'dashboard'],

  'quotations.view': ['View own quotations', 'quotations'],
  'quotations.view_all': ['View all quotations', 'quotations'],
  'quotations.create': ['Create quotations', 'quotations'],
  'quotations.update': ['Edit quotations', 'quotations'],
  'quotations.delete': ['Delete quotations', 'quotations'],

  // On the quotations the user can see.
  'payments.record': ['Record and track payments', 'payments'],

  'services.manage': ['Manage services', 'catalog'],
  // Some services reserve the artist choice (video editing); this grants it.
  'artists.assign': ['Choose the artist where a service reserves it', 'catalog'],
  'artists.manage': ['Manage artists and performers', 'catalog'],
  'languages.manage': ['Manage languages', 'catalog'],
  'video_types.manage': ['Manage video types', 'catalog'],
  'durations.manage': ['Manage durations', 'catalog'],
  'pricing.manage': ['Manage pricing rules', 'catalog'],

  'employees.view': ['View employees', 'organization'],
  'employees.manage': ['Manage employees', 'organization'],
  'divisions.manage': ['Manage divisions', 'organization'],
  'departments.manage': ['Manage departments', 'organization'],
  'designations.manage': ['Manage designations', 'organization'],

  // Applying for leave needs no permission: every staff account can. These decide who approves and configures it.
  'leave.approve_all': ['Approve, reject and cancel leave of every department', 'leave'],
  'leave.approve_team': ['Approve, reject and cancel leave of their reporting employees and department', 'leave'],
  'leave.settings': ['Manage leave types, entitlements, holidays and weekly offs', 'leave'],

  // Punching is personal: Super Admin and Management never punch, whatever their role says (see canPunch)
  'attendance.punch': ['Punch in and out on their own dashboard', 'attendance'],
  'attendance.view_all': ['View every employee’s attendance', 'attendance'],
  'attendance.manage': ['Enter and correct attendance (biometric entries, corrections, attendance settings)', 'attendance'],

  'masters.bdm': ['Manage BDM Master (add, edit, calling rotation)', 'masters'],
  'masters.categories': ['Manage lead categories and sub-categories', 'masters'],

  'crm.leads.assign': ['Assign and reassign leads to BDMs', 'sales crm'],
  'crm.leads.delete': ['Delete leads', 'sales crm'],
  'crm.transfer': ['Lead transfer and BDM leave', 'sales crm'],
  'crm.campaigns.manage': ['Campaign lead \u2013 BDM adjustment rules', 'sales crm'],
  // Allotting a retargeting batch is Super Admin only and deliberately has no permission slug:
  // see requireSuperAdmin in lib/crm.ts.

  'users.manage': ['Assign any role, including Super Admin', 'administration'],
  'roles.manage': ['Manage roles and permissions', 'administration'],
  'settings.company': ['Manage company information', 'administration'],
  'settings.quotation': ['Manage quotation and tax settings', 'administration'],

  'reports.view': ['View reports', 'reports'],
  // Daily Business Report: company-wide, or only the user's own deals, quotations, leads and follow-ups.
  // Scheduling the end-of-day snapshot is Super Admin only and has no slug.
  'business_report.view_all': ['View the company-wide Daily Business Report', 'reports'],
  'business_report.view_own': ['View their own Daily Business Report', 'reports'],
  // Assign and change BDM sales targets, review reasons and correct closing amounts (audit-logged)
  'business_report.manage_targets': ['Manage BDM sales targets, reasons and closing corrections', 'reports'],
  'leads.quality.update': ['Set lead quality (Hot / Medium / Cold)', 'sales crm'],
  'activity_logs.view': ['View system activity', 'reports'],

  // One "menu" permission per sidebar page that has no permission of its own, grouped by sidebar section.
  ...Object.fromEntries(NAV_PAGES.map(([href, label, section]): [string, [string, string]] => [navSlug(href), [label, `Menu · ${section}`]])),
};

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS);

/**
 * Permissions that are no use without another: ticking one also gives what it needs, so a tick in Roles &
 * Permissions works on its own (editing a quotation needs seeing it, managing employees needs seeing them).
 */
export const IMPLIED_PERMISSIONS: Record<string, string[]> = {
  'quotations.view_all': ['quotations.view'],
  'quotations.update': ['quotations.view'],
  'quotations.delete': ['quotations.view'],
  'employees.manage': ['employees.view'],
  'attendance.manage': ['attendance.view_all'],
  'business_report.manage_targets': ['business_report.view_all'],
};

/** The permissions with everything they imply */
export function withImplied(permissions: readonly string[]): string[] {
  const out = new Set(permissions);
  for (const slug of permissions) for (const implied of IMPLIED_PERMISSIONS[slug] ?? []) out.add(implied);
  return [...out];
}

/** Roles that hold every permission, whatever their row says */
export const SUPER_ROLES = ['SUPER_ADMIN', 'MANAGEMENT'];

export const isSuperRole = (role: string | undefined | null): boolean => !!role && SUPER_ROLES.includes(role);

const EMPLOYEE = ['dashboard.view', 'quotations.view', 'quotations.create', 'payments.record', 'attendance.punch'];

/** Whether the user punches in and out: a personal permission, never implied by Super Admin or Management */
export const canPunch = (role: string, permissions: string[]): boolean => !isSuperRole(role) && role !== 'CLIENT' && permissions.includes('attendance.punch');

/** The built-in roles: slug (= users.role), name, description, permissions granted when the role is first created */
export const SYSTEM_ROLES: [string, string, string, string[]][] = [
  ['SUPER_ADMIN', 'Super Admin', 'Complete control over the system', ALL_PERMISSIONS],
  ['MANAGEMENT', 'Management', 'Complete control over the system', ALL_PERMISSIONS],
  [
    'PROJECT_MANAGER',
    'Project Manager',
    'Projects, team quotations and reports',
    [...EMPLOYEE, 'quotations.view_all', 'quotations.update', 'artists.assign', 'employees.view', 'reports.view', 'leave.approve_team', 'attendance.view_all'],
  ],
  ['SALES', 'Sales (BDM)', 'Sales CRM and their own quotations', [...EMPLOYEE, 'business_report.view_own', 'leads.quality.update']],
  [
    'HR',
    'HR',
    'Employee records, departments, designations and salaries',
    ['dashboard.view', 'payments.record', 'employees.view', 'employees.manage', 'departments.manage', 'designations.manage', 'leave.approve_all', 'leave.settings', 'attendance.punch', 'attendance.manage'],
  ],
  ['TEAM_MEMBER', 'Team Member', 'Tasks, time tracking and their own quotations', EMPLOYEE],
  ['DEVELOPER', 'Developer', 'Project tasks and time tracking', ['attendance.punch']],
  ['DESIGNER', 'Designer', 'Project tasks and content', ['attendance.punch']],
  ['MARKETING', 'Marketing', 'Marketing and content calendar', ['attendance.punch']],
  ['ADS_TEAM', 'Ads Team', 'Ad campaigns', ['attendance.punch']],
  ['SUPPORT', 'Support', 'Client support', ['attendance.punch']],
  ['CLIENT', 'Client', 'Client portal', []],
];

export const SYSTEM_ROLE_SLUGS = SYSTEM_ROLES.map(([slug]) => slug);
