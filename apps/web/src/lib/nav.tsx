import { canAccessNav } from "./permissions";
import { NO_PERSONAL_LEAVE_ROLES } from "./leaveRoles";
import { COORDINATION_ROLES, CRM_ADMIN_ROLES, CRM_ROLES, HR_ROLES } from "./crm";
import { PRODUCTION_MONITOR_ROLES, PRODUCTION_ROLES, PRODUCTION_SUPER_ROLES } from "./production";
import { isNavSlug, navSlug } from "./navPages";
import { isPathEnabled } from "./modules";
import { canManageTaskBoards } from "./projectBoard";
import {
  LayoutDashboard, BarChart3, Users, Bell, Target, Building2,
  FolderKanban, CheckSquare, Clock, Calendar, TrendingUp,
  Megaphone, UserCog, Search, Headset, ShieldCheck, Database, Briefcase, Settings2,
  FileSignature, IndianRupee, Layers, Mic, Star, Tag, Globe, Film, Timer,
  Shield, SlidersHorizontal, Activity, PieChart, Sparkles, Clapperboard, ListTodo, CalendarCheck, CalendarDays, CalendarRange,
} from "lucide-react";

export type Permission = string | string[];
/**
 * `always`: every staff member sees it, whatever their role's menu settings. With `contentGrant` the page still has a
 * menu checkbox, which decides what it shows (the Task Board: projects and videos, or only your own tasks).
 */
/** `excludeRoles`: never shown to these roles, whatever else says so */
export type NavItem = { href: string; label: string; icon?: React.ComponentType<{ className?: string }>; roles?: string[]; permission?: Permission; always?: boolean; contentGrant?: boolean; excludeRoles?: string[] };
/** `standalone`: a single page shown as its own menu entry, without a section heading */
export type NavGroup = { section: string; icon: React.ComponentType<{ className?: string }>; roles?: string[]; standalone?: boolean; items: NavItem[] };

/** Coordination sees only some CRM pages, all under CRM; the rest stay with the CRM roles */
const CRM_AND_COORDINATION = [...CRM_ROLES, ...COORDINATION_ROLES];

/** Super Admin and Management always see the menu by role, whatever their permission list says */
const SUPER_ROLES = ["SUPER_ADMIN", "MANAGEMENT"];

/**
 * The sidebar. Items without a `permission` also get a menu permission (lib/navPages.ts) so they can be
 * ticked per role in Admin → Roles & Permissions.
 */
export const NAV: NavGroup[] = [
  { section: "Overview", icon: LayoutDashboard, items: [
    // Coordination's own dashboard, in place of the main one
    { href: "/coordination",  label: "Dashboard",     icon: LayoutDashboard, roles: COORDINATION_ROLES },
    { href: "/dashboard",     label: "Dashboard",     icon: LayoutDashboard },
    { href: "/assistant",     label: "AI Assistant",  icon: Sparkles, roles: ["SUPER_ADMIN"] },
    { href: "/reports",       label: "Reports",       icon: BarChart3 },
    { href: "/team",          label: "Team Workload", icon: Users },
    { href: "/search",        label: "Search",        icon: Search },
    { href: "/notifications", label: "Notifications", icon: Bell },
  ]},
  // Leave: every staff member applies (always shown); approving and configuring follow Roles & Permissions
  { section: "Attendance", icon: CalendarCheck, standalone: true, items: [
    // Everyone: their own attendance, plus the team view and HR's entry screen for those allowed (lib/attendance)
    { href: "/attendance", label: "Attendance", icon: CalendarCheck, always: true },
  ]},
  { section: "Leave", icon: CalendarDays, items: [
    { href: "/leave",          label: "My Leaves",        icon: CalendarDays,      always: true, excludeRoles: NO_PERSONAL_LEAVE_ROLES },
    { href: "/leave/manage",   label: "Leave Management", icon: CalendarRange,     permission: ["leave.approve_all", "leave.approve_team"] },
    { href: "/leave/settings", label: "Leave Settings",   icon: SlidersHorizontal, permission: "leave.settings" },
  ]},
  // Production workflow: employees' own tasks, coordination's control room, admins' overview and attendance
  { section: "Production", icon: Clapperboard, items: [
    // Switched off in lib/modules.ts for now; the section disappears while it has nothing to show
    { href: "/production/manage",     label: "Production Control",  icon: Clapperboard,  roles: [...COORDINATION_ROLES, ...PRODUCTION_SUPER_ROLES] },
    { href: "/production/admin",      label: "Production Overview", icon: BarChart3,     roles: [...COORDINATION_ROLES, ...PRODUCTION_SUPER_ROLES, ...PRODUCTION_MONITOR_ROLES] },
  ]},
  { section: "Quotations", icon: FileSignature, items: [
    { href: "/quotation-dashboard", label: "Quotation Dashboard", icon: PieChart,      permission: "dashboard.view" },
    { href: "/quotations",          label: "Quotations",          icon: FileSignature, permission: ["quotations.view", "quotations.view_all"] },
    { href: "/payments",            label: "Payments",            icon: IndianRupee,   permission: "payments.record" },
    // Admins see the company, BDMs their own figures (Super Admin / Management hold both implicitly)
    { href: "/business-report",     label: "Business Reports",      icon: BarChart3,   permission: ["business_report.view_all", "business_report.view_own"] },
  ]},
  { section: "CRM", icon: Headset, roles: CRM_AND_COORDINATION, items: [
    { href: "/crm",                     label: "Dashboard",                 roles: CRM_ROLES },
    { href: "/crm/leads",               label: "My Leads",                  roles: CRM_ROLES },
    { href: "/crm/retargeting",         label: "Lead Retargeting",          roles: CRM_ROLES },
    { href: "/crm/reorders",            label: "Re-order Calls",            roles: [...CRM_ADMIN_ROLES, "SALES"] },
    { href: "/crm/calls",               label: "Call Log",                  roles: CRM_ROLES },
    { href: "/crm/leaderboard",         label: "Leader Dashboard",          roles: CRM_ROLES },
    { href: "/crm/followups-datewise",  label: "Followup Date Wise Report", roles: CRM_ROLES },
    { href: "/crm/followups",           label: "Followup Report",           roles: CRM_ROLES },
    { href: "/crm/followup-pivot",      label: "Followup Pivot Report",     roles: CRM_ROLES },
    { href: "/crm/closed",              label: "Closed Lead Report" },
    { href: "/crm/transfer",            label: "Lead Transfer & Leave",     roles: CRM_ADMIN_ROLES, permission: "crm.transfer" },
    { href: "/crm/filter",              label: "Lead Filter",               roles: CRM_ROLES },
    { href: "/crm/bdm-time",            label: "BDM Time Analysis" },
    // CRM admin reports coordination may read; admins find them under CRM Admin
    { href: "/crm-admin/lost",          label: "Lost Leads Report",         roles: [...COORDINATION_ROLES, "SALES"] },
    { href: "/crm-admin/targets",       label: "Weekly Target Summary",     roles: COORDINATION_ROLES },
  ]},
  { section: "CRM Admin", icon: ShieldCheck, roles: CRM_ADMIN_ROLES, items: [
    { href: "/crm-admin/client-leisure", label: "Client Leisure",                 roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/lead-summary",   label: "Lead Weekly Summary",            roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/source-summary", label: "Source Weekly Summary",          roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/lost",           label: "Lost Leads Report" },
    { href: "/crm-admin/lost-analysis",  label: "Lost Leads Analysis",            roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/actual-vs-fb",   label: "Actual Leads Vs FB Leads",       roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/integrations",   label: "Google Sheet & Meta",            roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/communication",  label: "Communication & Calls",          roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/imports",        label: "Real Time Lead Data",            roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/verify",         label: "Verify Data (Lead)",             roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/bdm-status",     label: "BDM & Status Data",              roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/targets",        label: "Weekly Target Summary" },
    { href: "/crm-admin/whatsapp",       label: "WhatsApp Message Log",           roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/old-crm",        label: "Old CRM Archive",                roles: CRM_ADMIN_ROLES },
    { href: "/crm-admin/campaigns",      label: "Campaign Lead - BDM Adjustment", roles: CRM_ADMIN_ROLES, permission: "crm.campaigns.manage" },
  ]},
  // Everything that spends on ads or plans what goes out, in one place
  { section: "Meta Ads", icon: Megaphone, items: [
    { href: "/crm-admin/meta-ads", label: "Meta Ads Performance", icon: TrendingUp, roles: CRM_ADMIN_ROLES },
    { href: "/marketing",          label: "Marketing",            icon: Megaphone },
    { href: "/ads",                label: "Ads Tracking",         icon: TrendingUp },
    { href: "/content-calendar",   label: "Content Calendar",     icon: Calendar },
  ]},
  { section: "Masters", icon: Database, roles: CRM_ADMIN_ROLES, items: [
    { href: "/masters/bdm",      label: "BDM Master", roles: CRM_ADMIN_ROLES, permission: "masters.bdm" },
  ]},
  { section: "Catalog & Pricing", icon: Layers, items: [
    { href: "/catalog/services",      label: "Services",      icon: Layers, permission: "services.manage" },
    { href: "/catalog/artists",       label: "Artists",       icon: Mic,    permission: "artists.manage" },
    { href: "/catalog/performers",    label: "Performers",    icon: Star,   permission: "artists.manage" },
    { href: "/catalog/pricing-rules", label: "Pricing Rules", icon: Tag,    permission: "pricing.manage" },
    { href: "/catalog/languages",     label: "Languages",     icon: Globe,  permission: "languages.manage" },
    { href: "/catalog/video-types",   label: "Video Types",   icon: Film,   permission: "video_types.manage" },
    { href: "/catalog/durations",     label: "Durations",     icon: Timer,  permission: "durations.manage" },
  ]},
  { section: "Sales", icon: Target, items: [
    { href: "/clients", label: "Clients",       icon: Building2 },
  ]},
  { section: "Product", icon: FolderKanban, items: [
    { href: "/production",    label: "My Tasks",      icon: ListTodo, roles: [...PRODUCTION_ROLES] },
    { href: "/projects",      label: "Projects",      icon: FolderKanban },
    { href: "/tasks",         label: "Task Board",    icon: CheckSquare, always: true, contentGrant: true },
    { href: "/time-tracking", label: "Time Tracking", icon: Clock },
  ]},
  { section: "HR Department", icon: Briefcase, items: [
    { href: "/hr/divisions",    label: "Division",         roles: HR_ROLES },
    { href: "/hr/departments",  label: "Department",       roles: HR_ROLES, permission: "departments.manage" },
    { href: "/hr/designations", label: "Designation",      roles: HR_ROLES, permission: "designations.manage" },
    { href: "/hr/employees",    label: "Employee Details", roles: HR_ROLES, permission: "employees.view" },
    { href: "/hr/salaries",     label: "Monthly Salary",   roles: HR_ROLES },
  ]},
  { section: "Configuration", icon: Settings2, items: [
    { href: "/config/categories",     label: "Main Category Master", roles: CRM_ADMIN_ROLES },
    { href: "/config/sub-categories", label: "Sub Category Master",  roles: CRM_ADMIN_ROLES },
    { href: "/config/download-db",    label: "Download DB",          roles: CRM_ADMIN_ROLES },
    { href: "/users",                 label: "User Master",          icon: UserCog },
    { href: "/admin/roles",           label: "Roles & Permissions",  icon: Shield,            permission: "roles.manage" },
    { href: "/admin/settings",        label: "Company Settings",     icon: SlidersHorizontal, permission: ["settings.company", "settings.quotation"] },
    { href: "/admin/activity-logs",   label: "Activity Log",         icon: Activity,          permission: "activity_logs.view" },
  ]},
];

/**
 * A role "has menu settings" once a menu permission (nav.*) has been saved for it in Roles & Permissions.
 * From then on its pages without a permission of their own show exactly as ticked; before that they
 * follow the built-in role rules below. Super Admin and Management always follow the role rules.
 */
export const hasMenuSettings = (role: string, permissions: string[] | undefined): boolean =>
  !SUPER_ROLES.includes(role) && !!permissions?.some(isNavSlug);

/**
 * The built-in rule: an item with `roles` or `permission` shows when the user's role is listed or their
 * role grants the permission; other items follow the role matrix in lib/permissions.
 */
function legacyVisible(i: NavItem, g: NavGroup, role: string, can: (permission: Permission) => boolean): boolean {
  const inSection = !g.roles || g.roles.includes(role);
  // Outside the section's roles only its permission-granted items show, so a grant in
  // Roles & Permissions is enough to reach a page without also widening the section's roles.
  if (!inSection && !i.permission) return false;
  if (i.roles || i.permission) return (!!i.roles && i.roles.includes(role)) || (!!i.permission && can(i.permission));
  return g.roles ? true : canAccessNav(i.href, role);
}

/** The menu a role is entitled to, switched-off modules included */
function entitledGroups(role: string, can: (permission: Permission) => boolean, menuSettings: boolean): NavGroup[] {
  return NAV.map((g) => ({
    ...g,
    // With menu settings every item shows exactly as ticked: its own permission, or else its menu permission
    items: g.items.filter((i) =>
      i.excludeRoles?.includes(role) ? false : i.always ? role !== "CLIENT" : menuSettings ? can(i.permission ?? navSlug(i.href)) : legacyVisible(i, g, role, can)
    ),
  })).filter((g) => g.items.length > 0);
}

/** The sidebar: what the role is entitled to, less the modules switched off in lib/modules.ts; empty sections drop out */
export function visibleGroups(role: string, can: (permission: Permission) => boolean, menuSettings: boolean): NavGroup[] {
  return entitledGroups(role, can, menuSettings)
    .map((g) => ({ ...g, items: g.items.filter((i) => isPathEnabled(i.href)) }))
    .filter((g) => g.items.length > 0);
}

/**
 * The sidebar of someone holding several roles: every page any of them shows. Each role follows its own menu
 * settings. Pages the main role never has (a Super Admin's own leave page) stay hidden whatever the extra roles show.
 */
export function visibleGroupsForRoles(held: { slug: string; permissions: string[] }[]): NavGroup[] {
  const shown = new Set(
    held.flatMap(({ slug, permissions }) => {
      const can = (p: Permission) => (Array.isArray(p) ? p : [p]).some((s) => permissions.includes(s));
      return visibleGroups(slug, can, hasMenuSettings(slug, permissions)).flatMap((g) => g.items.map((i) => `${g.section}:${i.href}`));
    })
  );
  const main = held[0]?.slug ?? "";
  return NAV.map((g) => ({ ...g, items: g.items.filter((i) => shown.has(`${g.section}:${i.href}`) && !i.excludeRoles?.includes(main)) })).filter((g) => g.items.length > 0);
}

/**
 * Whether someone's Task Board holds projects and videos in production columns: managers, BDMs and production staff
 * whose role has the board ticked. Everybody else gets their own tasks in To-Do, In Progress, Review and Completed.
 */
export const showsProjectBoard = (held: { slug: string; permissions: string[] }[]): boolean =>
  held.some(({ slug, permissions }) => {
    if (canManageTaskBoards(slug)) return true;
    if (slug !== "SALES" && !(PRODUCTION_ROLES as readonly string[]).includes(slug)) return false;
    return hasMenuSettings(slug, permissions) ? permissions.includes(navSlug("/tasks")) : canAccessNav("/tasks", slug);
  });

/**
 * The menu permissions a role effectively holds before any have been saved for it: the pages the
 * built-in rules show it. Roles & Permissions pre-ticks these so saving keeps the menu as it was.
 */
export function defaultMenuPermissions(role: string, permissions: string[]): string[] {
  const can = (p: Permission) => (Array.isArray(p) ? p : [p]).some((slug) => permissions.includes(slug));
  // Switched-off pages stay ticked, so a role keeps them when the module is turned back on
  const slugs = entitledGroups(role, can, false).flatMap((g) => g.items.filter((i) => !i.permission && (i.always ? i.contentGrant && canAccessNav(i.href, role) : true)).map((i) => navSlug(i.href)));
  return Array.from(new Set(slugs));
}
