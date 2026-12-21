"use client";

import { useActingRole } from "@/lib/useRoles";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useMe } from "@/lib/erp/me";
import { useAuthStore } from "@/store/auth";
import { canManageTaskBoards } from "@/lib/projectBoard";

// ─── Types (match /api/leave) ─────────────────────────────────────────────────────────────────────────────────────

export { NO_PERSONAL_LEAVE_ROLES, takesPersonalLeave } from "./leaveRoles";

export type LeaveStatus = "PENDING" | "APPROVED" | "REJECTED" | "WITHDRAWN" | "CANCELLED";
export type LeaveDuration = "FULL_DAY" | "HALF_DAY" | "MULTI_DAY";
export type HalfDaySession = "FIRST_HALF" | "SECOND_HALF";

export type LeaveApplication = {
  id: string; number: number; code: string; userId: string; employeeName: string; employeeRole: string;
  departmentId: string | null; departmentName: string | null; designationName: string | null;
  leaveTypeId: string; leaveTypeName: string; leaveTypeCode: string; isPaid: boolean;
  durationType: LeaveDuration; halfDaySession: HalfDaySession | null; fromDate: string; toDate: string; totalDays: number;
  reason: string; document: { name: string; mime: string; size: number } | null; status: LeaveStatus;
  decidedById: string | null; decidedByName: string | null; decidedAt: string | null; decisionRemarks: string | null;
  cancelRequestedAt: string | null; cancelRequestReason: string | null; cancelledByName: string | null; cancelledAt: string | null;
  cancelReason: string | null; withdrawnAt: string | null; attendanceSkipped: string[]; createdAt: string;
  actions: { approve: boolean; reject: boolean; cancel: boolean; keep: boolean; withdraw: boolean; requestCancel: boolean };
};

export type LeaveEvent = { id: string; action: string; fromStatus: string | null; toStatus: string | null; remarks: string | null; createdAt: string; actorName: string | null };
export type LeaveBalance = { leaveTypeId: string; code: string; name: string; isPaid: boolean; tracked: boolean; allocated: number | null; used: number; pending: number; available: number | null };
export type LeaveTypeOption = { id: string; code: string; name: string; isPaid: boolean; allowHalfDay: boolean; requiresDocument: boolean };

export type LeaveMe = {
  year: number;
  profile: { userId: string; name: string; employeeCode: string | null; department: string | null; designation: string; reportingManager: string | null };
  balances: LeaveBalance[];
  types: LeaveTypeOption[];
  policy: { weeklyOffs: number[]; maxBackdateDays: number; maxAdvanceDays: number; unpaidFrom: string | null };
  holidays: Array<{ id: string; date: string; name: string }>;
  stats: { total: number; available: number; taken: number; pending: number; approved: number; rejected: number; upcoming: number; unpaid: number };
  /** Days this year away without approved leave */
  unpaid: UnpaidDay[];
  access: { approve: boolean; all: boolean; settings: boolean };
};

export type UnpaidReason = "PENDING" | "REJECTED" | "WITHDRAWN" | "CANCELLED" | "ABSENT" | "HALF_DAY" | "NO_CHECK_IN";
export type UnpaidDay = { date: string; days: number; reason: UnpaidReason; applicationId: string | null };
export type UnpaidPerson = { userId: string; name: string; department: string | null; designation: string | null; days: number; items: UnpaidDay[] };

/** Why a day counts as unpaid leave */
export const UNPAID_REASON: Record<UnpaidReason, string> = {
  PENDING: "Leave not approved yet",
  REJECTED: "Leave rejected",
  WITHDRAWN: "Leave withdrawn",
  CANCELLED: "Leave cancelled",
  ABSENT: "Marked absent",
  HALF_DAY: "Half day, no approved leave",
  NO_CHECK_IN: "No check-in, no approved leave",
};

/** The rule, worded once for every screen */
export const UNPAID_RULE = "Days you are away without approved leave — no application, or one that was rejected, withdrawn or still pending — count as unpaid leave.";

export type StaffLeave = {
  userId: string; name: string; fromDate: string; toDate: string; durationType: LeaveDuration; halfDaySession: HalfDaySession | null;
  totalDays: number; leaveDays: string[]; onLeaveToday: boolean;
};

// ─── Labels and colours: Pending yellow, Approved green, Rejected red, Withdrawn / Cancelled grey ────────────────

export const LEAVE_STATUS: Record<LeaveStatus, { label: string; badge: string }> = {
  PENDING: { label: "Pending", badge: "badge-yellow" },
  APPROVED: { label: "Approved", badge: "badge-green" },
  REJECTED: { label: "Rejected", badge: "badge-red" },
  WITHDRAWN: { label: "Withdrawn", badge: "badge-gray" },
  CANCELLED: { label: "Cancelled", badge: "badge-gray" },
};

export const DURATION_LABEL: Record<LeaveDuration, string> = { FULL_DAY: "Full Day", HALF_DAY: "Half Day", MULTI_DAY: "Multiple Days" };
export const SESSION_LABEL: Record<HalfDaySession, string> = { FIRST_HALF: "First Half", SECOND_HALF: "Second Half" };
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const EVENT_LABEL: Record<string, string> = {
  APPLIED: "Applied",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  WITHDRAWN: "Withdrawn",
  CANCELLATION_REQUESTED: "Cancellation requested",
  CANCELLATION_DECLINED: "Cancellation declined",
  CANCELLED: "Cancelled",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-18" → "18 Dec" */
export const shortDay = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
/** "18 Dec – 19 Dec", or one date */
export const leaveDates = (from: string, to: string) => (from === to ? shortDay(from) : `${shortDay(from)} – ${shortDay(to)}`);
export const daysLabel = (n: number) => `${n} ${n === 1 ? "Day" : "Days"}`;
export const durationText = (a: Pick<LeaveApplication, "durationType" | "halfDaySession" | "totalDays">) =>
  a.durationType === "HALF_DAY" ? `Half Day (${SESSION_LABEL[a.halfDaySession ?? "FIRST_HALF"]})` : daysLabel(a.totalDays);

/** Who made the latest decision on an application, for the "Approved/Rejected By" column */
export const decidedBy = (a: LeaveApplication) =>
  a.status === "CANCELLED" ? a.cancelledByName : a.status === "WITHDRAWN" ? "Withdrawn by employee" : a.decidedByName;
export const approverRemarks = (a: LeaveApplication) => (a.status === "CANCELLED" ? a.cancelReason : a.decisionRemarks);

// ─── Hooks ────────────────────────────────────────────────────────────────────────────────────────────────────────

export function useLeaveMe(enabled = true) {
  const token = useAuthStore((s) => s.token);
  return useQuery({ queryKey: ["leave", "me"], queryFn: () => api<LeaveMe>("/leave/me"), enabled: enabled && !!token, staleTime: 30_000 });
}

/** Whether the signed-in user may approve leave (any scope), from their role's permissions */
export function useCanApproveLeave() {
  const me = useMe();
  return me.can(["leave.approve_all", "leave.approve_team"]);
}

/**
 * Approved leave of everyone, for people who assign work (dates only, no reasons). Empty for anyone else, who has
 * no use for it and is not allowed to see it.
 */
export function useStaffLeave(range?: { from?: string; to?: string }) {
  const role = useActingRole("work");
  const canApprove = useCanApproveLeave();
  const enabled = !!role && (canManageTaskBoards(role) || canApprove);
  const params = new URLSearchParams(Object.entries(range ?? {}).filter(([, v]) => v) as [string, string][]).toString();
  return useQuery({
    queryKey: ["leave", "staff", params],
    queryFn: () => api<{ today: string; from: string; to: string; leaves: StaffLeave[] }>(`/leave/staff${params ? `?${params}` : ""}`),
    enabled,
    staleTime: 60_000,
  });
}

/** One person's approved leave out of the staff list */
export const leaveOf = (leaves: StaffLeave[] | undefined, userId: string | null | undefined) => (userId ? (leaves ?? []).filter((l) => l.userId === userId) : []);

/** Approved leave of the person that falls between today and a task's deadline (or on the given day when no deadline) */
export function leaveClashes(leaves: StaffLeave[] | undefined, userId: string | null | undefined, today: string, deadlineDay?: string | null): StaffLeave[] {
  const end = deadlineDay && deadlineDay >= today ? deadlineDay : today;
  return leaveOf(leaves, userId).filter((l) => l.leaveDays.some((d) => d >= today && d <= end));
}
