/**
 * Production workflow rules shared by the API and the website.
 *
 * Production runs on the existing project steps (src/lib/projectWorkflow.ts): every item of a project has one task
 * per step, and those tasks carry the employee, the status and the time tracking. This file says which role works
 * each step, what they hand in, which steps a coordinator may skip, and how task statuses read in production.
 */

/** The employee roles that do production work (custom roles created in Roles & Permissions) */
export const PRODUCTION_ROLES = ["SCRIPT_WRITER", "VIDEOGRAPHER", "ARTIST", "VIDEO_EDITOR"] as const;
export type ProductionRole = (typeof PRODUCTION_ROLES)[number];
export const isProductionRole = (role?: string | null): role is ProductionRole =>
  !!role && (PRODUCTION_ROLES as readonly string[]).includes(role);

export const PRODUCTION_ROLE_LABELS: Record<string, string> = {
  SCRIPT_WRITER: "Script Writer",
  VIDEOGRAPHER: "Videographer",
  ARTIST: "Artist",
  VIDEO_EDITOR: "Video Editor",
};

/** Coordination: assigns, reviews and approves production work */
export const COORDINATOR_ROLES = ["VTI_COORDINATION", "COORDINATION"];
/** Full control over production (approve, assign, skip) besides coordination */
export const PRODUCTION_SUPER_ROLES = ["SUPER_ADMIN", "MANAGEMENT", "PROJECT_MANAGER"];
/** Admins who monitor production without approving it (their role grants no project management) */
export const PRODUCTION_MONITOR_ROLES = ["VTI_ADMIN", "ADMIN"];
/** Sales (BDM): adds client raw data to their own projects */
export const BDM_ROLES = ["SALES"];

export const canManageProduction = (role?: string | null) =>
  !!role && (COORDINATOR_ROLES.includes(role) || PRODUCTION_SUPER_ROLES.includes(role));
export const canMonitorProduction = (role?: string | null) =>
  canManageProduction(role) || (!!role && PRODUCTION_MONITOR_ROLES.includes(role));

/** What an employee hands in for a step */
export type SubmissionKind = "script" | "shoot" | "audio" | "video";

export interface StepRule {
  /** Role whose employees take the step's main task */
  role: ProductionRole;
  /** Extra roles that can be added to the same step, each with their own task (artists on a shoot) */
  extraRoles?: ProductionRole[];
  submission: SubmissionKind;
  /** Hand-in needs a file or text; a shoot hands in a report (footage stays on external storage) */
  needsDeliverable: boolean;
}

/** Production steps and who works them. Steps not listed here (post, ads, design…) are not production steps. */
export const STEP_RULES: Record<string, StepRule> = {
  script:      { role: "SCRIPT_WRITER", submission: "script", needsDeliverable: true },
  translation: { role: "SCRIPT_WRITER", submission: "script", needsDeliverable: true },
  shoot:       { role: "VIDEOGRAPHER", extraRoles: ["ARTIST"], submission: "shoot", needsDeliverable: false },
  recording:   { role: "ARTIST", submission: "audio", needsDeliverable: true },
  dubbing:     { role: "ARTIST", submission: "audio", needsDeliverable: true },
  video_edit:  { role: "VIDEO_EDITOR", submission: "video", needsDeliverable: true },
  audio_edit:  { role: "VIDEO_EDITOR", submission: "audio", needsDeliverable: true },
  mixing:      { role: "VIDEO_EDITOR", submission: "audio", needsDeliverable: true },
};

export const isProductionStep = (key?: string | null) => !!key && key in STEP_RULES;

/** Roles allowed on a step's tasks */
export const rolesForStep = (key: string): ProductionRole[] => {
  const rule = STEP_RULES[key];
  return rule ? [rule.role, ...(rule.extraRoles ?? [])] : [];
};

/** Steps that produce the script later steps work from */
export const SCRIPT_STEPS = ["script", "translation"];

/**
 * Steps a coordinator may skip for a project, per service type: the script when the client supplies one, and the
 * editing after a voice over or dubbing that needs none ("Is editing required? No").
 */
export const OPTIONAL_STEPS: Record<string, string[]> = {
  video: ["script"],
  voiceover: ["script", "audio_edit"],
  dubbing: ["translation", "mixing"],
};
/** Without a project type every production step except the main deliverable may be skipped */
export const isOptionalStep = (projectType: string | null | undefined, key: string) =>
  projectType && OPTIONAL_STEPS[projectType] ? OPTIONAL_STEPS[projectType].includes(key) : true;

/** Editing steps that follow a recording: the "Is editing required?" question */
export const EDITING_STEPS = ["audio_edit", "mixing"];

/**
 * Task statuses as production reads them. BACKLOG is a task waiting for an earlier stage; TO_DO is ready to start.
 * REVISION is "Revision Required": back with the employee after review, not counted as production time.
 */
export const PRODUCTION_STATUS: Record<string, { label: string; badge: string }> = {
  BACKLOG:     { label: "Waiting",           badge: "badge-gray" },
  TO_DO:       { label: "Pending",           badge: "badge-blue" },
  IN_PROGRESS: { label: "In Production",     badge: "badge-yellow" },
  REVIEW:      { label: "In Review",         badge: "badge-purple" },
  REVISION:    { label: "Revision Required", badge: "badge-orange" },
  COMPLETED:   { label: "Completed",         badge: "badge-green" },
};

/** Dashboard groups: pending = waiting or ready to start */
export const PENDING_STATUSES = ["BACKLOG", "TO_DO"];

export const RAW_DATA_KINDS = [
  { key: "requirement", label: "Client requirements" },
  { key: "brief", label: "Project brief" },
  { key: "image", label: "Reference image" },
  { key: "document", label: "Document / PDF" },
  { key: "video", label: "Reference video" },
  { key: "audio", label: "Audio reference" },
  { key: "website", label: "Website link" },
  { key: "social", label: "Social media link" },
  { key: "drive", label: "Drive / external storage link" },
  { key: "brand", label: "Brand guidelines" },
  { key: "text", label: "Text content" },
  { key: "instructions", label: "Special instructions" },
  { key: "pronunciation", label: "Pronunciation guidelines" },
  { key: "other", label: "Other attachment" },
] as const;
export type RawDataKind = (typeof RAW_DATA_KINDS)[number]["key"];
export const RAW_DATA_LABELS: Record<string, string> = Object.fromEntries(RAW_DATA_KINDS.map((k) => [k.key, k.label]));

/** Upload rules for production files (raw data, scripts, audio, video). Footage never comes into the ERP. */
export const PRODUCTION_FILE_TYPES: Record<string, string[]> = {
  document: [".pdf", ".doc", ".docx", ".txt", ".rtf", ".odt", ".xls", ".xlsx", ".csv", ".ppt", ".pptx"],
  image: [".jpg", ".jpeg", ".png", ".gif", ".webp"],
  audio: [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"],
  video: [".mp4", ".mov", ".webm", ".m4v"],
};
export const PRODUCTION_EXTENSIONS = Object.values(PRODUCTION_FILE_TYPES).flat();

/** Fields a coordinator can give a task beyond its instructions (shoot details, voice requirements…) */
export const TASK_DETAIL_FIELDS = [
  "shootDate",
  "shootLocation",
  "language",
  "voiceRequirements",
  "pronunciation",
  "recordingInstructions",
  "editingInstructions",
  "referenceNotes",
] as const;
export type TaskDetails = Partial<Record<(typeof TASK_DETAIL_FIELDS)[number], string>>;
