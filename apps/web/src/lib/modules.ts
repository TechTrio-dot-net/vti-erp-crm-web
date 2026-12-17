/**
 * Module switches: one place to turn whole screens off and back on.
 *
 * A module that is switched off disappears from the sidebar (desktop and mobile) for every role, Super Admin
 * included, and its pages show a "turned off" notice instead of loading, even when the URL is typed in.
 * Nothing else changes: the page code, the API, the data, integrations and role permissions all stay as they are,
 * and other screens that use the same data (task boards, production workflow, reports) keep working.
 *
 * To bring a module back, set `enabled: true` below and deploy. No migration or other change is needed.
 */
export type ModuleKey = "productionControl" | "productionOverview" | "teamWorkload" | "marketing" | "dashboard" | "timeTracking" | "categoryMasters";

export interface ModuleSwitch {
  label: string;
  enabled: boolean;
  /** Page paths the module owns; each covers its sub-pages too (/team covers /team/123) */
  paths: string[];
}

export const MODULES: Record<ModuleKey, ModuleSwitch> = {
  productionControl: { label: "Production Control", enabled: false, paths: ["/production/manage"] },
  productionOverview: { label: "Production Overview", enabled: false, paths: ["/production/admin"] },
  teamWorkload: { label: "Team Workload", enabled: false, paths: ["/team"] },
  // Content Calendar, Ads Tracking and Marketing. The client portal's calendar is not part of this switch.
  marketing: { label: "Marketing", enabled: false, paths: ["/content-calendar", "/ads", "/marketing"] },
  // The main Overview dashboard; Super Admin now starts on the AI Assistant. Coordination's own dashboard is separate.
  dashboard: { label: "Dashboard", enabled: false, paths: ["/dashboard"] },
  // Product → Time Tracking page. Task timers and their data stay as they are.
  timeTracking: { label: "Time Tracking", enabled: false, paths: ["/time-tracking"] },
  // Configuration → Main / Sub Category Master. The categories table and /masters/categories API stay: services and
  // CRM leads still carry a category, so existing values keep working; only the screens to edit them are hidden.
  categoryMasters: { label: "Category Masters", enabled: false, paths: ["/config/categories", "/config/sub-categories"] },
};

const owns = (path: string, pathname: string) => pathname === path || pathname.startsWith(`${path}/`);

/** The switched-off module a page belongs to, or null when the page is available */
export function disabledModuleFor(pathname: string): ModuleSwitch | null {
  const path = pathname.split(/[?#]/)[0];
  return Object.values(MODULES).find((m) => !m.enabled && m.paths.some((p) => owns(p, path))) ?? null;
}

export const isPathEnabled = (pathname: string) => !disabledModuleFor(pathname);
