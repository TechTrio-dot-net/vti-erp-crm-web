"use client";

import { useMemo } from "react";
import { useAuthStore } from "@/store/auth";
import { actingRole, rolesOf, type RoleArea } from "./roles";

/** Every role the signed-in user holds, main role first (empty before sign-in) */
export function useRoles(): string[] {
  const user = useAuthStore((s) => s.user);
  return useMemo(() => (user ? rolesOf(user.role, user.extraRoles) : []), [user]);
}

/** The role the user acts as in an area, matching what the API does for them there; "" before sign-in */
export function useActingRole(area: RoleArea): string {
  return actingRole(useRoles(), area);
}
