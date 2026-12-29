/** Attendance shapes and labels shared by the dashboard card, My Attendance and HR's Manage Attendance */

export type AttendanceSource = "SELF" | "BIOMETRIC_HR" | "CORRECTION";
export type AttendanceFlag = "LATE" | "LATE_DEDUCTION" | "EARLY_DEPARTURE" | "MISSING_PUNCH_IN" | "MISSING_PUNCH_OUT" | "SHORT_DAY" | "OVERTIME" | "PUNCH_ON_LEAVE";
export type DayStatus =
  | "PRESENT" | "ABSENT" | "HALF_DAY" | "LEAVE" | "WEEKLY_OFF" | "HOLIDAY"
  | "NOT_PUNCHED_IN" | "WORKING" | "MISSING_PUNCH_IN" | "MISSING_PUNCH_OUT";

export interface DayFigures {
  dayStatus: DayStatus;
  flags: AttendanceFlag[];
  workedMinutes: number;
  breakMinutes: number;
  netMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  overtimeMinutes: number;
  open: boolean;
}

export interface MyDay extends DayFigures {
  id?: string;
  date: string;
  status: string | null;
  checkInAt: string | null;
  checkOutAt: string | null;
  checkInSource?: AttendanceSource | null;
  checkOutSource?: AttendanceSource | null;
  note?: string | null;
}

export interface AttendanceMe {
  canPunch: boolean;
  canManage: boolean;
  canViewTeam: boolean;
  serverNow: string;
  policy: { officeStart: string; officeEnd: string; timezone: string };
  current: MyDay;
  from: string;
  to: string;
  days: MyDay[];
  summary: {
    present: number; absent: number; halfDays: number; leave: number; late: number; earlyDepartures: number;
    missingPunches: number; workedMinutes: number; overtimeMinutes: number;
    /** Late arrivals in the months shown and the days deducted for them */
    lateInMonth: number; lateDeductionDays: number;
  };
  lateRule: { perHalfDay: number };
}

export interface TeamRow extends DayFigures {
  userId: string;
  name: string;
  role: string;
  roleLabel: string;
  date: string;
  department: string | null;
  designation: string | null;
  attendanceId: string | null;
  recordedStatus: string | null;
  status: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  checkInSource: AttendanceSource | null;
  checkOutSource: AttendanceSource | null;
  note: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
  corrected: boolean;
  leaveType?: string | null;
  leavePaid?: boolean | null;
  halfDaySession?: "FIRST_HALF" | "SECOND_HALF" | null;
  unpaidDays?: number;
  unpaidReason?: string | null;
  lateInMonth?: number;
  lateDeductionDays?: number;
  lateDeductionPending?: number;
}

export interface TeamData {
  from: string;
  to: string;
  rows: TeamRow[];
  canManage: boolean;
  /** Employees the viewer may assign Present or leave to */
  assignable: string[];
  statuses: string[];
  summary: { present: number; absent: number; leave: number; notCheckedIn: number; late: number; missingPunches: number; discrepancies: number; unpaidDays: number; lateDeductionDays: number; lateDeductionsPending: number };
}

export interface AttendanceSettings {
  officeStart: string;
  officeEnd: string;
  lateGraceMinutes: number;
  earlyGraceMinutes: number;
  fullDayMinutes: number;
  halfDayMinutes: number;
  defaultBreakMinutes: number;
  punchOutReminderMinutes: number;
  lateMarksPerHalfDay: number;
  timezone: string;
}

/** Statuses HR can record for a day */
export const RECORD_STATUSES: Array<[string, string]> = [
  ["PRESENT", "Present"], ["ABSENT", "Absent"], ["HALF_DAY", "Half Day"], ["LEAVE", "On Leave"], ["WEEKLY_OFF", "Weekly Off"], ["HOLIDAY", "Holiday"],
];

export const DAY_STATUS: Record<DayStatus, [label: string, badge: string]> = {
  PRESENT: ["Present", "badge-green"],
  WORKING: ["Punched In", "badge-green"],
  ABSENT: ["Absent", "badge-red"],
  HALF_DAY: ["Half Day", "badge-yellow"],
  LEAVE: ["On Leave", "badge-purple"],
  WEEKLY_OFF: ["Weekly Off", "badge-gray"],
  HOLIDAY: ["Holiday", "badge-blue"],
  NOT_PUNCHED_IN: ["Not Punched In", "badge-orange"],
  MISSING_PUNCH_IN: ["Missing Punch In", "badge-red"],
  MISSING_PUNCH_OUT: ["Missing Punch Out", "badge-red"],
};

export const FLAG_LABEL: Record<AttendanceFlag, [label: string, badge: string]> = {
  LATE: ["Late Arrival", "badge-orange"],
  LATE_DEDUCTION: ["½ Day Due", "badge-red"],
  EARLY_DEPARTURE: ["Early Departure", "badge-orange"],
  MISSING_PUNCH_IN: ["Missing Punch In", "badge-red"],
  MISSING_PUNCH_OUT: ["Missing Punch Out", "badge-red"],
  SHORT_DAY: ["Short Hours", "badge-yellow"],
  OVERTIME: ["Overtime", "badge-blue"],
  PUNCH_ON_LEAVE: ["Punched on Leave", "badge-red"],
};

export const SOURCE_LABEL: Record<AttendanceSource, string> = {
  SELF: "Employee Self Punch",
  BIOMETRIC_HR: "Biometric Machine — HR Entry",
  CORRECTION: "Manual Correction",
};

/** 4:46:00 style, for the live timer */
export const clockText = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** 8h 30m */
export const hoursText = (minutes: number) => (minutes > 0 ? `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m` : "—");

/** HH:MM of an instant in the company timezone */
export const timeIn = (iso: string | null | undefined, timeZone = "Asia/Kolkata") =>
  iso ? new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)) : "";

/** 10:00 AM, for display */
export const timeLabel = (iso: string | null | undefined, timeZone = "Asia/Kolkata") =>
  iso ? new Intl.DateTimeFormat("en-IN", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso)).toUpperCase() : "--:--";

export interface LateDeductionLine {
  userId: string;
  name: string;
  department: string | null;
  designation: string | null;
  lateCount: number;
  dueDays: number;
  approvedDays: number;
  waivedDays: number;
  pendingDays: number;
  decisions: Array<{ id: string; status: "APPROVED" | "WAIVED"; days: number; lateCount: number; leaveType: string | null; remarks: string | null; decidedBy: string | null; createdAt: string }>;
  balances: Array<{ leaveTypeId: string; name: string; isPaid: boolean; available: number | null }>;
}

export const daysText = (n: number) => (n === 0.5 ? "½ day" : `${n} day${n === 1 ? "" : "s"}`);
