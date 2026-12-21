/**
 * One person, several roles. `users.role` is the main role: it names the person, decides their start page, and is
 * the only one that counts for BDM lists, lead rotation, task and production assignment and reports.
 * `users.extraRoles` only widen what they may open: permissions and menu pages of every role add up.
 *
 * Several screens narrow what a role sees (a BDM only their own leads), so roles are never mixed within a request:
 * each one is handled as ONE role the person holds, the widest that applies to that area. Shared by API and website.
 */

/** Never extra roles: these are whole accounts of their own, so they can only be the main role */
export const MAIN_ONLY_ROLES = ["SUPER_ADMIN", "MANAGEMENT", "CLIENT"];
export const canHaveExtraRoles = (mainRole: string): boolean => !MAIN_ONLY_ROLES.includes(mainRole);

const WIDE = ["SUPER_ADMIN", "MANAGEMENT", "PROJECT_MANAGER", "VTI_COORDINATION", "COORDINATION", "VTI_ADMIN", "ADMIN"];

/** Widest role first, per area; roles not listed follow in the order held (main role first) */
const ORDER = {
  work: [...WIDE, "SALES"],
  // The Ads Team sees every project, a BDM only their own
  projects: [...WIDE, "ADS_TEAM", "SALES"],
  ads: [...WIDE, "ADS_TEAM"],
  marketing: [...WIDE, "MARKETING", "ADS_TEAM"],
  crm: ["SUPER_ADMIN", "MANAGEMENT", "PROJECT_MANAGER", "SALES", "VTI_COORDINATION", "COORDINATION"],
  // Re-order calls and retargeting: CRM admins and BDMs only
  calling: ["SUPER_ADMIN", "MANAGEMENT", "SALES"],
} satisfies Record<string, string[]>;
export type RoleArea = keyof typeof ORDER;

export const rolesOf = (mainRole: string, extraRoles?: readonly string[] | null): string[] => [...new Set([mainRole, ...(extraRoles ?? [])])];

/** The held roles, widest for the area first */
export function rolesByArea(roles: readonly string[], area: RoleArea): string[] {
  const order: string[] = ORDER[area];
  const rank = (r: string) => (order.includes(r) ? order.indexOf(r) : order.length);
  return [...roles].sort((a, b) => rank(a) - rank(b));
}

/** The role the person acts as in an area */
export const actingRole = (roles: readonly string[], area: RoleArea): string => rolesByArea(roles, area)[0] ?? "";
