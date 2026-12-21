"use client";

import { useMemo } from "react";
import { usePathname } from "next/navigation";
import { useAuthStore } from "@/store/auth";
import { useMe } from "@/lib/erp/me";
import { NAV_PAGES, navSlug } from "./navPages";
import { actingRole, rolesOf, type RoleArea } from "./roles";

/** Roles that reach pages by themselves: a ticked menu page never adds stand-ins for them */
const OWN_ACCESS_ROLES = ["SUPER_ADMIN", "MANAGEMENT", "PROJECT_MANAGER", "VTI_COORDINATION", "COORDINATION", "VTI_ADMIN", "ADMIN", "SALES", "HR", "CLIENT"];
/** The same stand-ins the API uses for a ticked menu page (server/lib/auth.ts), never Super Admin */
const MENU_STAND_INS = ["HR", "PROJECT_MANAGER", "VTI_COORDINATION", "COORDINATION", "VTI_ADMIN", "ADMIN", "MANAGEMENT"];
const MENU_HREFS = new Set(NAV_PAGES.map(([href]) => href));

/** The sidebar page (lib/navPages.ts) this path is, if the person's roles have it ticked under Menu */
export function useTickedMenuPage(): string | null {
  const pathname = usePathname();
  const me = useMe();
  return pathname && MENU_HREFS.has(pathname) && me.can(navSlug(pathname)) ? pathname : null;
}

/**
 * Every role the signed-in user holds, main role first (empty before sign-in). On a page ticked for them under
 * Menu in Roles & Permissions, someone whose roles do not reach it by themselves (Ads Team, Developer…) is also
 * treated as the stand-in roles the API lets that page's requests through as, so the page shows what they get.
 */
export function useRoles(): string[] {
  const user = useAuthStore((s) => s.user);
  const ticked = useTickedMenuPage();
  return useMemo(() => {
    if (!user) return [];
    const held = rolesOf(user.role, user.extraRoles);
    if (!ticked || held.some((r) => OWN_ACCESS_ROLES.includes(r))) return held;
    return [...held, ...MENU_STAND_INS];
  }, [user, ticked]);
}

/** The role the user acts as in an area, matching what the API does for them there; "" before sign-in */
export function useActingRole(area: RoleArea): string {
  return actingRole(useRoles(), area);
}
