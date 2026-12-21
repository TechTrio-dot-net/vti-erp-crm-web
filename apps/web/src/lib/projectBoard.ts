/**
 * The main Project Task Board and the employee task boards, shared by the API and the website.
 *
 * The project board works at deliverable level: every item of a project (video 3 of a 20-video order) is its own
 * card with a permanent number. Items nobody has moved out of To-Do are grouped into one project card ("16 videos
 * remaining"); manual tasks (no production step) are cards of their own. A card moves only when an authorized user
 * moves it; finishing tasks updates progress but never moves a card. Employee task boards are kept apart.
 */

export const PROJECT_BOARD_STAGES = [
  { key: "TO_DO",           label: "To-Do",           bar: "bg-slate-400" },
  { key: "SCRIPT",          label: "Script",          bar: "bg-violet-500" },
  { key: "SHOOT",           label: "Shoot",           bar: "bg-blue-500" },
  { key: "EDIT",            label: "Edit",            bar: "bg-amber-500" },
  { key: "CLIENT_APPROVAL", label: "Client Approval", bar: "bg-cyan-500" },
  { key: "CHANGES",         label: "Changes",         bar: "bg-orange-500" },
  { key: "COMPLETED",       label: "Completed",       bar: "bg-emerald-500" },
] as const;

export type ProjectBoardStageKey = (typeof PROJECT_BOARD_STAGES)[number]["key"];

export const PROJECT_BOARD_STAGE_LABELS: Record<string, string> = Object.fromEntries(PROJECT_BOARD_STAGES.map((s) => [s.key, s.label]));

export const isProjectBoardStage = (value: unknown): value is ProjectBoardStageKey =>
  typeof value === "string" && PROJECT_BOARD_STAGES.some((s) => s.key === value);

/** Production steps whose work happens in each production column; a project without them skips that column */
export const STAGE_STEPS: Record<string, string[]> = {
  SCRIPT: ["script", "translation"],
  SHOOT: ["shoot", "recording", "dubbing"],
  EDIT: ["video_edit", "audio_edit", "mixing"],
};

/** Columns every card can use: website, design, marketing and manual work skip Script, Shoot and Edit */
export const GENERAL_STAGES: ProjectBoardStageKey[] = ["TO_DO", "CLIENT_APPROVAL", "CHANGES", "COMPLETED"];

/** Columns a manual task (one assigned by hand, not a project deliverable) can be in: all of them */
export const MANUAL_TASK_STAGES: ProjectBoardStageKey[] = PROJECT_BOARD_STAGES.map((s) => s.key);

/** The status a manual task has in each column: dragging its card sets it */
export const STAGE_TASK_STATUS: Record<ProjectBoardStageKey, "TO_DO" | "IN_PROGRESS" | "REVIEW" | "REVISION" | "COMPLETED"> = {
  TO_DO: "TO_DO", SCRIPT: "IN_PROGRESS", SHOOT: "IN_PROGRESS", EDIT: "IN_PROGRESS", CLIENT_APPROVAL: "REVIEW", CHANGES: "REVISION", COMPLETED: "COMPLETED",
};

/** The columns a deliverable of a project with these workflow steps may be in, in board order */
export function stagesForSteps(stepKeys: string[]): ProjectBoardStageKey[] {
  return PROJECT_BOARD_STAGES.map((s) => s.key).filter(
    (key) => GENERAL_STAGES.includes(key) || (STAGE_STEPS[key] ?? []).some((step) => stepKeys.includes(step))
  );
}

/** "Video 03 / 20" in a bulk order, "Video 01" on its own */
export function deliverableLabel(itemLabel: string, itemNo: number, itemCount: number): string {
  const n = String(itemNo).padStart(2, "0");
  return itemCount > 1 ? `${itemLabel} ${n} / ${String(itemCount).padStart(2, "0")}` : `${itemLabel} ${n}`;
}

/** Who moves project cards and gives tasks to other people (the server's TASK_MANAGER_ROLES) */
export const TASK_MANAGER_ROLES = ["SUPER_ADMIN", "MANAGEMENT", "ADMIN", "VTI_ADMIN", "PROJECT_MANAGER", "VTI_COORDINATION", "COORDINATION"];
/** Roles whose boards only they and these roles manage: an Admin's authorized scope stops below them */
export const TOP_ROLES = ["SUPER_ADMIN", "MANAGEMENT"];

export const canManageTaskBoards = (role?: string | null): boolean => !!role && TASK_MANAGER_ROLES.includes(role);

/** Super Admin and Admin assign tasks to others but are never given any: no My Task Board, not offered in Assign Task */
export const NO_TASK_BOARD_ROLES = ["SUPER_ADMIN", "ADMIN", "VTI_ADMIN"];
export const hasOwnTaskBoard = (role?: string | null): boolean => !!role && !NO_TASK_BOARD_ROLES.includes(role);

/** Whether `actorRole` may view and manage the task board of someone holding `targetRole` */
export const canManageRole = (actorRole: string | null | undefined, targetRole: string | null | undefined): boolean => {
  if (!actorRole || !canManageTaskBoards(actorRole)) return false;
  if (targetRole === "CLIENT") return false;
  if (TOP_ROLES.includes(actorRole)) return true;
  return !TOP_ROLES.includes(targetRole ?? "");
};

// ─── The four-column Task Board ──────────────────────────────────────────────

/** Columns of the Task Board of everyone who doesn't work on project production; they are the task's own status */
export const STATUS_COLUMNS = [
  { key: "TO_DO",       label: "To-Do",       bar: "bg-slate-400" },
  { key: "IN_PROGRESS", label: "In Progress", bar: "bg-amber-500" },
  { key: "REVIEW",      label: "Review",      bar: "bg-purple-500" },
  { key: "COMPLETED",   label: "Completed",   bar: "bg-emerald-500" },
] as const;
export type StatusColumnKey = (typeof STATUS_COLUMNS)[number]["key"];

/** The column of a status: waiting tasks and ones sent back with changes are work to pick up, so they sit in To-Do */
export const columnOfStatus = (status: string): StatusColumnKey =>
  STATUS_COLUMNS.find((c) => c.key === status)?.key ?? "TO_DO";

/**
 * Roles whose finished tasks show In progress and In review as completed, with the time each took. Social media work
 * is the Marketing role; a role named for social media counts too.
 */
export const showsStageTimes = (role?: string | null): boolean =>
  !!role && (["DEVELOPER", "ADS_TEAM", "MARKETING"].includes(role) || /SOCIAL_?MEDIA/i.test(role));

// ─── Employee tasks ──────────────────────────────────────────────────────────

export const EMPLOYEE_TASK_FILTERS = [
  { key: "all",          label: "All Tasks" },
  { key: "pending",      label: "Pending" },
  { key: "due_today",    label: "Due Today" },
  { key: "upcoming",     label: "Upcoming" },
  { key: "overdue",      label: "Overdue" },
  { key: "completed",    label: "Completed" },
  { key: "no_deadline",  label: "Without Deadline" },
  { key: "reason_required",  label: "Reason Required" },
  { key: "reason_submitted", label: "Reason Submitted" },
] as const;

export type EmployeeTaskFilter = (typeof EMPLOYEE_TASK_FILTERS)[number]["key"];

export const isEmployeeTaskFilter = (value: unknown): value is EmployeeTaskFilter =>
  typeof value === "string" && EMPLOYEE_TASK_FILTERS.some((f) => f.key === value);

export const TASK_PRIORITIES = ["LOW", "MEDIUM", "HIGH"] as const;

/** A task due within this many hours is "due soon" */
export const DUE_SOON_HOURS = 24;

/** "VIDEO_EDITOR" → "Video Editor", for roles without a name in the roles table */
export function roleSlugLabel(role: string): string {
  const named: Record<string, string> = { SALES: "Sales (BDM)", VTI_COORDINATION: "Coordination", VTI_ADMIN: "Admin", ADS_TEAM: "Ads Team", HR: "HR" };
  return named[role] ?? role.toLowerCase().split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}
