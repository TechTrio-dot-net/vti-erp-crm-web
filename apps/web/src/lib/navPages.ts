/**
 * Sidebar pages that have no permission of their own. Each gets a "menu" permission (nav.*) so it shows
 * up as a checkbox in Admin → Roles & Permissions. Sidebar items that already carry a permission
 * (Quotations, Catalog, Roles & Permissions…) are governed by that permission and are not listed here.
 *
 * Plain data, shared by the sidebar (app/(dashboard)/layout.tsx) and the API's permission catalog
 * (server/lib/erpPermissions.ts). Keep it in step with NAV in the layout.
 */

/** [href, label shown on the checkbox, sidebar section] */
export const NAV_PAGES: [string, string, string][] = [
  ["/coordination", "Coordination dashboard", "Overview"],
  ["/dashboard", "Dashboard", "Overview"],
  ["/assistant", "AI Assistant", "Overview"],
  ["/reports", "Reports", "Overview"],
  ["/team", "Team Workload", "Overview"],
  ["/search", "Search", "Overview"],
  ["/notifications", "Notifications", "Overview"],

  ["/production", "My Tasks", "Production"],
  ["/production/manage", "Production Control", "Production"],
  ["/production/admin", "Production Overview", "Production"],
  ["/production/attendance", "Attendance", "Production"],

  ["/crm", "CRM Dashboard", "CRM"],
  ["/crm/leads", "My Leads", "CRM"],
  ["/crm/retargeting", "Lead Retargeting", "CRM"],
  ["/crm/reorders", "Re-order Calls", "CRM"],
  ["/crm/calls", "Call Log", "CRM"],
  ["/crm/leaderboard", "Leader Dashboard", "CRM"],
  ["/crm/followups-datewise", "Followup Date Wise Report", "CRM"],
  ["/crm/followups", "Followup Report", "CRM"],
  ["/crm/followup-pivot", "Followup Pivot Report", "CRM"],
  ["/crm/closed", "Closed Lead Report", "CRM"],
  ["/crm/filter", "Lead Filter", "CRM"],
  ["/crm/bdm-time", "BDM Time Analysis", "CRM"],

  ["/crm-admin/client-leisure", "Client Leisure", "CRM Admin"],
  ["/crm-admin/lead-summary", "Lead Weekly Summary", "CRM Admin"],
  ["/crm-admin/source-summary", "Source Weekly Summary", "CRM Admin"],
  ["/crm-admin/lost", "Lost Leads Report", "CRM Admin"],
  ["/crm-admin/lost-analysis", "Lost Leads Analysis", "CRM Admin"],
  ["/crm-admin/actual-vs-fb", "Actual Leads Vs FB Leads", "CRM Admin"],
  ["/crm-admin/integrations", "Google Sheet & Meta", "CRM Admin"],
  ["/crm-admin/communication", "Communication & Calls", "CRM Admin"],
  ["/crm-admin/imports", "Real Time Lead Data", "CRM Admin"],
  ["/crm-admin/verify", "Verify Data (Lead)", "CRM Admin"],
  ["/crm-admin/bdm-status", "BDM & Status Data", "CRM Admin"],
  ["/crm-admin/targets", "Weekly Target Summary", "CRM Admin"],
  ["/crm-admin/whatsapp", "WhatsApp Message Log", "CRM Admin"],
  ["/crm-admin/old-crm", "Old CRM Archive", "CRM Admin"],

  ["/clients", "Clients", "Sales"],

  ["/projects", "Projects", "Product"],
  ["/tasks", "Project Task Board", "Product"],
  ["/time-tracking", "Time Tracking", "Product"],

  ["/content-calendar", "Content Calendar", "Marketing"],
  ["/ads", "Ads Tracking", "Marketing"],
  ["/marketing", "Marketing", "Marketing"],

  ["/hr/divisions", "Division", "HR Department"],
  ["/hr/salaries", "Monthly Salary", "HR Department"],

  ["/config/categories", "Main Category Master", "Configuration"],
  ["/config/sub-categories", "Sub Category Master", "Configuration"],
  ["/config/download-db", "Download DB", "Configuration"],
  ["/users", "User Master", "Configuration"],
];

/** "/crm-admin/lost" → "nav.crm_admin.lost" */
export const navSlug = (href: string): string => "nav." + href.replace(/^\//, "").replace(/-/g, "_").replace(/\//g, ".");

export const isNavSlug = (slug: string): boolean => slug.startsWith("nav.");
