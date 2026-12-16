/**
 * Super Admin and Admin don't apply for personal leave: no My Leaves, Apply for Leave or own balance for them, and the
 * server refuses their applications. They keep Leave Management and Leave Settings; their past leave data stays.
 * Shared by the screens and the server (no client-only imports here).
 */
export const NO_PERSONAL_LEAVE_ROLES = ["SUPER_ADMIN", "VTI_ADMIN", "ADMIN"];
export const takesPersonalLeave = (role: string | null | undefined) => !!role && role !== "CLIENT" && !NO_PERSONAL_LEAVE_ROLES.includes(role);
