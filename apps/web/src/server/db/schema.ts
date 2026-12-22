import { relations, sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  timestamp,
  boolean,
  integer,
  bigint,
  doublePrecision,
  jsonb,
  index,
  uniqueIndex,
  primaryKey,
  date,
  numeric,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

export type Role =
  | 'SUPER_ADMIN'
  | 'MANAGEMENT'
  | 'PROJECT_MANAGER'
  | 'DEVELOPER'
  | 'DESIGNER'
  | 'MARKETING'
  | 'ADS_TEAM'
  | 'SALES'
  | 'SUPPORT'
  | 'HR'
  | 'TEAM_MEMBER'
  | 'CLIENT';

export type TaskPriority = 'LOW' | 'MEDIUM' | 'HIGH';
/** REVISION: sent back after review ("Revision Required"); production work resumes from it */
export type TaskStatus = 'BACKLOG' | 'TO_DO' | 'IN_PROGRESS' | 'REVIEW' | 'REVISION' | 'COMPLETED';
export type ProjectStatus = 'ACTIVE' | 'ON_HOLD' | 'COMPLETED';
/** Columns of the main Project Task Board, in order */
export type ProjectBoardStage = 'TO_DO' | 'SCRIPT' | 'SHOOT' | 'EDIT' | 'CLIENT_APPROVAL' | 'CHANGES' | 'COMPLETED';
/** SUPERSEDED: a later reason proposed another date before this request was decided */
export type OverdueReasonStatus = 'NO_EXTENSION' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
export type ContentPlatform = 'INSTAGRAM' | 'FACEBOOK' | 'LINKEDIN' | 'YOUTUBE';
export type PostType = 'REEL' | 'CAROUSEL' | 'STATIC' | 'STORY' | 'VIDEO';
export type ContentStatus = 'PLANNED' | 'DESIGNING' | 'APPROVAL' | 'SCHEDULED' | 'POSTED' | 'CANCELLED';
export type AdPlatform = 'META_ADS' | 'GOOGLE_ADS';
export type AdStatus = 'ACTIVE' | 'PAUSED' | 'COMPLETED';
export type CommentEntityType = 'TASK' | 'FILE' | 'CONTENT_CALENDAR' | 'PROJECT';
export type BusinessType = 'B2B' | 'B2C';
export type LeadStage = 'AWARENESS' | 'CONTACTED' | 'PROPOSAL' | 'NEGOTIATION' | 'WON' | 'LOST';
export type FollowupOutcome =
  | 'CONNECTED'
  | 'CALL_BACK'
  | 'NOT_REACHABLE'
  | 'INTERESTED'
  | 'NOT_INTERESTED'
  | 'CONVERTED'
  | 'LOST';
export type AssignmentReason = 'auto' | 'manual' | 'transfer' | 'leave' | 'campaign';
/** 'reorder': they order every month and this month's order is not in yet. 'winback': they skipped a month. */
export type ReminderKind = 'reorder' | 'winback';
export type ReminderAction = 'called' | 'skipped';
export type LeadSourceType = 'google_sheet' | 'meta';
export const LEAD_QUALITIES = ['hot', 'medium', 'cold'] as const;
export type LeadQuality = (typeof LEAD_QUALITIES)[number];
export type LeadImportStatus = 'imported' | 'duplicate' | 'error' | 'ignored';

export interface LeadSourceConfig {
  /** google_sheet: a sheet URL (shared "anyone with the link") or spreadsheet id */
  sheetUrl?: string;
  sheetName?: string;
  /** google_sheet: the ticked tabs to read. None ticked: the first tab (or the tab of the link / sheetName) */
  sheetTabs?: Array<{ gid: string; title: string }>;
  /** google_sheet: tabs (by gid) whose rows from before the tab was ticked are already recorded */
  baselinedTabs?: string[];
  /** meta: lead form ids to poll (webhooks cover every form of the page) */
  formIds?: string[];
  pageId?: string;
  /** google_sheet: create leads for rows already present when connected (default: only new rows) */
  importExisting?: boolean;
  /** set after the first sync recorded the rows that were already in the sheet */
  baselineDone?: boolean;
}

export interface InvoiceItem {
  name: string;
  description?: string;
  quantity: number;
  rate: number;
  amount: number;
  gstRate?: number;
  hsnSac?: string;
}

export interface FileVersion {
  version: number;
  url: string;
  storageKey: string;
  uploadedAt: string;
  uploadedBy: string;
}

// Column names are camelCase in TS and snake_case in Postgres (see `casing` in db/index.ts).
const id = () => uuid().primaryKey().defaultRandom();
const ts = (name?: string) => (name ? timestamp(name, { withTimezone: true }) : timestamp({ withTimezone: true }));
const timestamps = {
  createdAt: ts().notNull().defaultNow(),
  updatedAt: ts().notNull().defaultNow().$onUpdate(() => new Date()),
};

// ─── Tables ───────────────────────────────────────────────────────────────────

export const clients = pgTable('clients', {
  id: id(),
  companyName: text().notNull(),
  contactName: text().notNull(),
  /** Null for clients created from a won CRM lead that had no email */
  contactEmail: text().unique(),
  phone: text(),
  address: text(),
  portalLogin: text().notNull().unique(),
  ...timestamps,
});

export const users = pgTable(
  'users',
  {
    id: id(),
    /** Null for staff who sign in with their username or employee ID only */
    email: text().unique(),
    username: text().notNull().unique(),
    passwordHash: text().notNull(),
    name: text().notNull(),
    /** One of the system roles above, or the slug of a custom role in `roles` */
    role: text().$type<Role>().notNull(),
    /** Further roles whose permissions and menu add to the main role's (lib/roles.ts); slugs, never including `role` */
    extraRoles: text().array().notNull().default(sql`'{}'::text[]`),
    roleIds: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    initials: text(),
    avatarUrl: text(),
    clientId: uuid().references(() => clients.id, { onDelete: 'set null' }),
    isActive: boolean().notNull().default(true),
    lastLoginAt: ts(),
    resetToken: text(),
    resetTokenExpiry: ts(),
    /** Tokens issued before this moment are rejected (password/role change, deactivation) */
    tokensValidFrom: ts(),
    phone: text(),
    // Sales (BDM) settings — see services/leadAssignment.ts
    inRotation: boolean().notNull().default(false),
    rotationPosition: integer().notNull().default(0),
    lastAssignedAt: ts(),
    weeklyLeadTarget: integer().notNull().default(0),
    weeklyRevenueTarget: doublePrecision().notNull().default(0),
    divisionId: uuid().references((): AnyPgColumn => divisions.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.role), index().on(t.clientId), index().on(t.resetToken), index().on(t.role, t.inRotation, t.lastAssignedAt)]
);

export const divisions = pgTable('divisions', {
  id: id(),
  name: text().notNull().unique(),
  description: text(),
  active: boolean().notNull().default(true),
  ...timestamps,
});

export const departments = pgTable(
  'departments',
  {
    id: id(),
    name: text().notNull(),
    /** Optional short code, unique among departments that have one */
    code: text().unique(),
    divisionId: uuid().references(() => divisions.id, { onDelete: 'set null' }),
    description: text(),
    /** Head of the department: may approve the leave of its employees when their role holds leave.approve_team */
    managerId: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    active: boolean().notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.divisionId, t.name)]
);

export const designations = pgTable('designations', {
  id: id(),
  name: text().notNull().unique(),
  description: text(),
  active: boolean().notNull().default(true),
  ...timestamps,
});

/** Main categories have no parent; sub categories point at their main category */
export const categories = pgTable(
  'categories',
  {
    id: id(),
    name: text().notNull(),
    parentId: uuid().references((): AnyPgColumn => categories.id, { onDelete: 'cascade' }),
    active: boolean().notNull().default(true),
    ...timestamps,
  },
  (t) => [index().on(t.parentId)]
);

/** Quotation form fields a service can ask for (besides duration and quantity), in form order */
export const SERVICE_FIELDS = ['artist_id', 'video_type_id', 'source_language_id', 'language_id'] as const;
export type ServiceField = (typeof SERVICE_FIELDS)[number];

/** One list of services for both the sales CRM (categories, price) and quotations (fields, artists, rates) */
export const services = pgTable('services', {
  id: id(),
  name: text().notNull().unique(),
  /** Stable key the quotation catalog uses (video-editing, voice-over, …) */
  slug: text().notNull().unique(),
  description: text(),
  categoryId: uuid().references(() => categories.id, { onDelete: 'set null' }),
  subCategoryId: uuid().references(() => categories.id, { onDelete: 'set null' }),
  price: doublePrecision(),
  active: boolean().notNull().default(true),
  /** Listed on the quotation form but not quotable yet */
  comingSoon: boolean().notNull().default(false),
  fields: text().array().$type<ServiceField[]>().notNull().default(sql`'{}'::text[]`),
  /** Only holders of artists.assign may choose this service's artist (video editing) */
  artistRestricted: boolean().notNull().default(false),
  sortOrder: integer().notNull().default(0),
  ...timestamps,
});

export type WorkflowStatus = 'PENDING' | 'IN_PROGRESS' | 'DONE';
/** done/total count the step's tasks (one per item), so cards can show "Shoot 3/10" */
export type ProjectWorkflowStep = {
  key: string;
  label: string;
  status: WorkflowStatus;
  updatedAt: string | null;
  updatedBy: string | null;
  done?: number;
  total?: number;
};

export const projects = pgTable(
  'projects',
  {
    id: id(),
    projectName: text().notNull(),
    clientId: uuid().notNull().references(() => clients.id, { onDelete: 'restrict' }),
    clientName: text().notNull(),
    clientEmail: text(),
    startDate: ts(),
    endDate: ts(),
    projectStatus: text().$type<ProjectStatus>().notNull().default('ACTIVE'),
    description: text(),
    /** Production follow-ups once the deal is finalised (shoot, video edit, post, ads) */
    workflow: jsonb().$type<ProjectWorkflowStep[]>().notNull().default([]),
    /** Service the project delivers (PROJECT_TYPES in src/lib/projectWorkflow.ts); null for older projects */
    projectType: text(),
    /** How many items (videos, voice overs, pages…) go through the steps; each item gets its own tasks */
    itemCount: integer().notNull().default(1),
    /** What one item is called: "Video", "Voice over"… */
    itemLabel: text().notNull().default('Video'),
    /**
     * Each item's own delivery deadline in a bulk order ({"3": ISO date}): video 3 can be due before video 1. An item
     * without one falls back to endDate. Its stage tasks take it as their default deadline.
     */
    itemDeadlines: jsonb().$type<Record<string, string>>().notNull().default({}),
    /**
     * Column of the main Project Task Board (PROJECT_BOARD_STAGES in src/lib/projectBoard.ts). Changed only when an
     * authorized user drags the card; production progress never moves it (see project_stage_transitions).
     */
    boardStage: text().$type<ProjectBoardStage>().notNull().default('TO_DO'),
    boardStageUpdatedAt: ts(),
    boardStageUpdatedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.clientId), index().on(t.projectStatus), index().on(t.createdBy), index().on(t.updatedAt), index().on(t.boardStage)]
);

/**
 * One deliverable of a project (video 3 of a 20-video order): its permanent identity on the Project Task Board. The
 * production tasks of the item are the tasks with the same (projectId, itemNo). `boardStage` is changed only by an
 * authorized user moving the card; finishing tasks never moves it.
 */
export const projectDeliverables = pgTable(
  'project_deliverables',
  {
    id: id(),
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    /** 1-based number within the project; never reused for another deliverable of it */
    itemNo: integer().notNull(),
    boardStage: text().$type<ProjectBoardStage>().notNull().default('TO_DO'),
    boardStageUpdatedAt: ts(),
    boardStageUpdatedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    /** First time it left To-Do */
    startedAt: ts(),
    /** When it entered Completed; cleared when moved out again */
    completedAt: ts(),
    /** Placed from incomplete legacy records: a coordinator should confirm its stage */
    needsReview: boolean().notNull().default(false),
    reviewNote: text(),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.projectId, t.itemNo), index().on(t.boardStage)]
);

/**
 * Every manual move on the Project Task Board, with the production progress at that moment. A row is about a
 * project (older moves), one of its deliverables, or a manual task without a project.
 */
export const projectStageTransitions = pgTable(
  'project_stage_transitions',
  {
    id: id(),
    /** Null for a manual task that belongs to no project */
    projectId: uuid().references(() => projects.id, { onDelete: 'cascade' }),
    deliverableId: uuid().references((): AnyPgColumn => projectDeliverables.id, { onDelete: 'cascade' }),
    taskId: uuid().references((): AnyPgColumn => tasks.id, { onDelete: 'cascade' }),
    /** Null for the first placement (when the board was introduced) */
    fromStage: text().$type<ProjectBoardStage>(),
    toStage: text().$type<ProjectBoardStage>().notNull(),
    movedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** { itemsTotal, itemsDone, openTasks, steps: [{ key, label, done, total }] } */
    progress: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    note: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.projectId, t.createdAt.desc()), index().on(t.deliverableId, t.createdAt), index().on(t.taskId, t.createdAt)]
);

/** Replaces Project.teamMembers (ObjectId[]) */
export const projectTeamMembers = pgTable(
  'project_team_members',
  {
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] }), index().on(t.userId)]
);

export const tasks = pgTable(
  'tasks',
  {
    id: id(),
    /** Null on a manual task that belongs to no project (a personal to-do, or one an admin hands out) */
    projectId: uuid().references(() => projects.id, { onDelete: 'cascade' }),
    title: text().notNull(),
    description: text(),
    assignedTo: uuid().references(() => users.id, { onDelete: 'set null' }),
    priority: text().$type<TaskPriority>().notNull().default('MEDIUM'),
    deadline: ts(),
    status: text().$type<TaskStatus>().notNull().default('BACKLOG'),
    tags: text().array().notNull().default(sql`'{}'::text[]`),
    position: doublePrecision().notNull().default(0),
    attachments: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    approvalStatus: text().$type<'PENDING' | 'APPROVED' | 'REJECTED'>(),
    approvedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    approvedAt: ts(),
    rejectionReason: text(),
    completedAt: ts(),
    /** The project follow-up step (shoot, video_edit, post, ads) this task tracks; kept in sync both ways */
    workflowStep: text(),
    /** Which item of the project (video 1, 2, …) this step task is for; null on older tasks means item 1 */
    itemNo: integer(),
    /** Production role the task is for (SCRIPT_WRITER, VIDEOGRAPHER, ARTIST, VIDEO_EDITOR); null outside production */
    productionRole: text(),
    /** When the current assignee was given the task, and by whom */
    assignedAt: ts(),
    assignedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    /** Times coordination sent the task back for changes */
    revisionCount: integer().notNull().default(0),
    /** Shoot date and location, language and voice requirements, recording / editing instructions (lib/production.ts) */
    details: jsonb().$type<Record<string, string>>().notNull().default({}),
    // ── Employee task board (general tasks, workflowStep null) ──
    /** False: only a date was chosen and `deadline` is the end of that day in APP_TIMEZONE */
    deadlineHasTime: boolean().notNull().default(false),
    /** The first deadline the task was given; extensions change `deadline` only */
    originalDeadline: ts(),
    completedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    /** The assignee's role when the task was given (users.role slug) */
    assigneeRole: text(),
    /** Optional business service the task is for (Catalog → Services: website, SEO, video…); any task, any role */
    serviceId: uuid().references(() => services.id, { onDelete: 'set null' }),
    /**
     * Column of a manual task (no production step) on the Project Task Board; null reads as To-Do. Moved only by an
     * authorized user: completing the task never moves it.
     */
    boardStage: text().$type<ProjectBoardStage>(),
    boardStageUpdatedAt: ts(),
    boardStageUpdatedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    /** Archived tasks leave the board but stay for reports and history */
    archivedAt: ts(),
    archivedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    // Employee task boards: one person's general tasks
    index('tasks_employee_board_idx').on(t.assignedTo, t.status, t.deadline).where(sql`${t.workflowStep} IS NULL AND ${t.archivedAt} IS NULL`),
    index().on(t.projectId, t.status),
    index().on(t.assignedTo, t.status),
    index().on(t.status, t.completedAt),
    index().on(t.deadline),
    index().on(t.position),
    index().on(t.projectId, t.workflowStep, t.itemNo),
    index().on(t.assignedTo, t.deadline),
    index().on(t.serviceId),
    // One task per person per step of an item: assigning the same employee twice can't create a duplicate
    uniqueIndex('tasks_step_item_assignee_unique')
      .on(t.projectId, t.workflowStep, sql`coalesce(${t.itemNo}, 1)`, t.assignedTo)
      .where(sql`${t.workflowStep} IS NOT NULL AND ${t.assignedTo} IS NOT NULL`),
  ]
);

/**
 * Why an employee task isn't done yet, written by the assignee: a blocker reported at any time, or the explanation
 * a missed deadline requires (missedDeadline set to that deadline). Every submission is kept; a later update never
 * overwrites an earlier one. An expected completion date after the deadline is a request: the task's deadline changes
 * only when an authorized user approves it.
 */
export const taskOverdueReasons = pgTable(
  'task_overdue_reasons',
  {
    id: id(),
    taskId: uuid().notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** The deadline that had been missed when this was written; null for a blocker reported before the deadline */
    missedDeadline: ts(),
    reason: text().notNull(),
    /** Expected completion date */
    proposedDeadline: ts(),
    notes: text(),
    /** NO_EXTENSION when no new deadline was proposed */
    status: text().$type<OverdueReasonStatus>().notNull().default('NO_EXTENSION'),
    reviewedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: ts(),
    reviewNote: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.taskId, t.missedDeadline), index().on(t.taskId, t.createdAt), index().on(t.status)]
);

/**
 * Client raw data & requirements of a project (brief, references, links, brand guidelines…), added by the BDM and
 * coordination and shown to every employee working on the project. Removing an item hides it (deletedAt) so the
 * record of what was shared stays.
 */
export const projectRawData = pgTable(
  'project_raw_data',
  {
    id: id(),
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    /** RAW_DATA_KINDS in src/lib/production.ts */
    kind: text().notNull(),
    title: text().notNull(),
    description: text(),
    /** Text content, for requirements and instructions typed in */
    content: text(),
    /** Website, social media or Drive link */
    url: text(),
    fileId: uuid().references(() => files.id, { onDelete: 'set null' }),
    uploadedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** Kept as written, so the record survives the user being renamed or changing role */
    uploaderName: text(),
    uploaderRole: text(),
    deletedAt: ts(),
    deletedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.projectId, t.createdAt)]
);

export type SubmissionReviewStatus = 'PENDING' | 'APPROVED' | 'REVISION_REQUESTED';

/**
 * Every hand-in of a production task, one row per version (script v1, v2…, edited video, recorded audio, shoot
 * report). Coordination's decision and feedback stay on the version they reviewed, so the whole revision history is
 * kept. Raw footage is never uploaded: shoots record where it was stored.
 */
export const taskSubmissions = pgTable(
  'task_submissions',
  {
    id: id(),
    taskId: uuid().notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    version: integer().notNull(),
    /** script | shoot | audio | video */
    kind: text().notNull(),
    content: text(),
    fileIds: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    externalLink: text(),
    /** Shoots: local storage reference or folder path of the footage */
    storagePath: text(),
    /** Shoots: the employee confirms the footage was handed over */
    handoverConfirmed: boolean().notNull().default(false),
    remarks: text(),
    submittedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    submittedAt: ts().notNull().defaultNow(),
    reviewStatus: text().$type<SubmissionReviewStatus>().notNull().default('PENDING'),
    reviewedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: ts(),
    feedback: text(),
  },
  (t) => [uniqueIndex().on(t.taskId, t.version), index().on(t.projectId, t.submittedAt), index().on(t.reviewStatus)]
);

/** The day's recorded status. Late arrival, early departure, missing punches and overtime are worked out from the times */
export type AttendanceStatus = 'PRESENT' | 'ABSENT' | 'LEAVE' | 'HALF_DAY' | 'WEEKLY_OFF' | 'HOLIDAY';
/** Where a punch time came from: the employee's own punch, HR typing it from the biometric machine, or a correction */
export type AttendanceSource = 'SELF' | 'BIOMETRIC_HR' | 'CORRECTION';

/**
 * Daily attendance of an employee: check-in / check-out by the employee, or a status marked by an admin (leave,
 * absent). Separate from task time tracking: starting a task never marks anyone present.
 */
export const attendance = pgTable(
  'attendance',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** The working day in APP_TIMEZONE */
    date: date({ mode: 'string' }).notNull(),
    checkInAt: ts(),
    checkOutAt: ts(),
    status: text().$type<AttendanceStatus>().notNull().default('PRESENT'),
    note: text(),
    markedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** The approved leave that set this day's status (LEAVE or HALF_DAY); cleared when HR marks the day by hand */
    leaveApplicationId: uuid().references((): AnyPgColumn => leaveApplications.id, { onDelete: 'set null' }),
    /** The status the day had before the leave set it; null when the leave created the row. Restored on cancellation */
    preLeaveStatus: text().$type<AttendanceStatus>(),
    /** Break time taken off the working hours */
    breakMinutes: integer().notNull().default(0),
    checkInSource: text().$type<AttendanceSource>(),
    checkOutSource: text().$type<AttendanceSource>(),
    /** Who last changed the record (the employee for their own punches) */
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.userId, t.date), index().on(t.date)]
);

export type AttendanceChangeAction = 'PUNCH_IN' | 'PUNCH_OUT' | 'HR_ENTRY' | 'HR_CORRECTION';
export type AttendanceSnapshot = { checkInAt: string | null; checkOutAt: string | null; breakMinutes: number; status: string | null; note: string | null };

/** Every change to a day's attendance: the employee's punches and each HR entry or correction, with before and after */
export const attendanceChanges = pgTable(
  'attendance_changes',
  {
    id: id(),
    attendanceId: uuid().references(() => attendance.id, { onDelete: 'set null' }),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    date: date({ mode: 'string' }).notNull(),
    changedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    action: text().$type<AttendanceChangeAction>().notNull(),
    source: text().$type<AttendanceSource>(),
    reason: text(),
    before: jsonb().$type<AttendanceSnapshot>(),
    after: jsonb().$type<AttendanceSnapshot>(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.date), index().on(t.createdAt)]
);

/**
 * A late-arrival deduction HR decided: approved (the days came off the leave balance of `leaveTypeId`) or waived.
 * What is still due for a month is the deduction the punches add up to, less these rows.
 */
export const attendanceLateDeductions = pgTable(
  'attendance_late_deductions',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** YYYY-MM */
    month: text().notNull(),
    /** Late arrivals in the month when HR decided */
    lateCount: integer().notNull(),
    days: numeric({ precision: 4, scale: 1, mode: 'number' }).notNull(),
    status: text().$type<'APPROVED' | 'WAIVED'>().notNull(),
    leaveTypeId: uuid().references(() => leaveTypes.id, { onDelete: 'set null' }),
    remarks: text(),
    decidedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.month), index().on(t.month)]
);

/**
 * One row per stretch of time a task spent in a status. Written by the `tasks_track_status` database trigger
 * (migration 0019) on every insert / status change, so every code path is covered. The open period has no endedAt.
 * Summing IN_PROGRESS periods gives total work time across rounds of changes; REVIEW periods give review + re-reviews.
 */
export const taskStatusPeriods = pgTable(
  'task_status_periods',
  {
    id: id(),
    taskId: uuid().notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    status: text().$type<TaskStatus>().notNull(),
    startedAt: ts().notNull().defaultNow(),
    endedAt: ts(),
  },
  (t) => [index().on(t.taskId, t.startedAt)]
);

export const timeEntries = pgTable(
  'time_entries',
  {
    id: id(),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    taskId: uuid().references(() => tasks.id, { onDelete: 'set null' }),
    projectId: uuid().references(() => projects.id, { onDelete: 'cascade' }), // null for a manual task with no project
    startTime: ts().notNull(),
    endTime: ts().notNull(),
    totalMinutes: integer().notNull(),
    notes: text(),
    ...timestamps,
  },
  (t) => [index().on(t.userId, t.startTime), index().on(t.taskId), index().on(t.projectId, t.startTime), index().on(t.startTime)]
);

export const activeTimers = pgTable('active_timers', {
  userId: uuid().primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  taskId: uuid().notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  projectId: uuid().references(() => projects.id, { onDelete: 'cascade' }), // null for a manual task with no project
  startTime: ts().notNull(),
});

export const files = pgTable(
  'files',
  {
    id: id(),
    filename: text().notNull(),
    mimeType: text().notNull(),
    size: bigint({ mode: 'number' }).notNull(),
    url: text().notNull(),
    storageKey: text().notNull(),
    projectId: uuid().references(() => projects.id, { onDelete: 'set null' }),
    taskId: uuid().references(() => tasks.id, { onDelete: 'set null' }),
    uploadedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    version: integer().notNull().default(1),
    versions: jsonb().$type<FileVersion[]>().notNull().default([]),
    ...timestamps,
  },
  (t) => [index().on(t.projectId), index().on(t.taskId), index().on(t.uploadedBy), index().on(t.createdAt)]
);

export const contentCalendar = pgTable(
  'content_calendar',
  {
    id: id(),
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    date: ts().notNull(),
    platform: text().$type<ContentPlatform>().notNull(),
    postType: text().$type<PostType>().notNull(),
    caption: text(),
    creativeFileId: uuid().references(() => files.id, { onDelete: 'set null' }),
    status: text().$type<ContentStatus>().notNull().default('PLANNED'),
    position: doublePrecision().notNull().default(0),
    approvedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    approvedAt: ts(),
    postedAt: ts(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.projectId, t.date), index().on(t.date, t.position), index().on(t.status), index().on(t.platform)]
);

export const adCampaigns = pgTable(
  'ad_campaigns',
  {
    id: id(),
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    campaignName: text().notNull(),
    platform: text().$type<AdPlatform>().notNull(),
    dailyBudget: doublePrecision().notNull().default(0),
    startDate: ts(),
    endDate: ts(),
    status: text().$type<AdStatus>().notNull().default('ACTIVE'),
    impressions: bigint({ mode: 'number' }).notNull().default(0),
    clicks: bigint({ mode: 'number' }).notNull().default(0),
    ctr: doublePrecision().notNull().default(0),
    cpc: doublePrecision().notNull().default(0),
    leads: integer().notNull().default(0),
    notes: text(),
    ...timestamps,
  },
  (t) => [index().on(t.projectId), index().on(t.platform), index().on(t.status), index().on(t.startDate)]
);

/**
 * What Meta Ads delivered and charged, one row per ad per day, pulled from the Insights API by the
 * 'meta-insights' job. Meta revises recent days as attribution settles, so the job re-pulls the last
 * week and overwrites by (date, adId) instead of appending.
 */
export const adInsights = pgTable(
  'ad_insights',
  {
    id: id(),
    /** Business-local day of the spend, as Meta reports it for the ad account */
    date: date().notNull(),
    accountId: text().notNull(),
    campaignId: text().notNull(),
    campaignName: text().notNull(),
    adsetId: text(),
    adsetName: text(),
    adId: text().notNull(),
    adName: text(),
    spend: doublePrecision().notNull().default(0),
    impressions: bigint({ mode: 'number' }).notNull().default(0),
    reach: bigint({ mode: 'number' }).notNull().default(0),
    clicks: bigint({ mode: 'number' }).notNull().default(0),
    /** Leads Meta itself counted for the ad (its own attribution, not the CRM's) */
    leads: integer().notNull().default(0),
    currency: text(),
    syncedAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.date, t.adId), index().on(t.campaignId), index().on(t.date)]
);

export const leads = pgTable(
  'leads',
  {
    id: id(),
    companyName: text().notNull(),
    contactName: text(),
    email: text(),
    phone: text(),
    source: text(),
    service: text(),
    stage: text().notNull().default('AWARENESS'),
    assignedTo: uuid().references(() => users.id, { onDelete: 'set null' }),
    estimatedValue: doublePrecision(),
    notes: text(),
    clientId: uuid().references(() => clients.id, { onDelete: 'set null' }),
    lastContactAt: ts(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    // Intake
    city: text(),
    campaign: text(),
    /** Meta's own campaign id, when the feed carried one — the stable key the Meta Ads report joins on */
    metaCampaignId: text(),
    /** Meta's own ad id, when the feed carried one — lets the report attribute a lead to one ad */
    metaAdId: text(),
    adName: text(),
    formName: text(),
    platform: text(),
    sourceId: uuid().references((): AnyPgColumn => leadSources.id, { onDelete: 'set null' }),
    externalId: text(),
    isManual: boolean().notNull().default(false),
    /** Last 10 digits of the phone number, for search and duplicate detection */
    phoneNormalized: text(),
    duplicateOfId: uuid().references((): AnyPgColumn => leads.id, { onDelete: 'set null' }),
    serviceId: uuid().references(() => services.id, { onDelete: 'set null' }),
    categoryId: uuid().references(() => categories.id, { onDelete: 'set null' }),
    // Lifecycle
    assignedAt: ts(),
    firstContactAt: ts(),
    nextFollowupAt: ts(),
    closedAt: ts(),
    lostReason: text(),
    /** The detailed status kept from the old CRM (Hot, Cold, Follow Up, …), alongside the stage */
    statusLabel: text(),
    /** Who the customer sells to, asked on every after-call form */
    businessType: text().$type<BusinessType>(),
    /** When a sample was first shared with this lead */
    sampleSharedAt: ts(),
    /**
     * Hot / Medium / Cold: how likely the lead is to buy, set by its BDM or an admin. Separate from the
     * lifecycle stage. Null = not classified yet (existing leads are never auto-classified).
     * Every change is recorded in lead_quality_history.
     */
    leadQuality: text().$type<LeadQuality>(),
    leadQualityUpdatedAt: ts(),
    leadQualityUpdatedBy: uuid().references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    /** The quality the lead had when it was won (set by a database trigger when the stage becomes WON) */
    leadQualityAtConversion: text().$type<LeadQuality>(),
    ...timestamps,
  },
  (t) => [
    index().on(t.leadQuality),
    index().on(t.stage, t.updatedAt),
    index().on(t.assignedTo),
    index().on(t.assignedTo, t.assignedAt),
    index().on(t.phoneNormalized),
    index().on(t.nextFollowupAt),
    index().on(t.campaign),
    index().on(t.metaCampaignId),
    index().on(t.metaAdId),
    index().on(t.createdAt),
    index().on(t.closedAt),
  ]
);

export const leadFollowups = pgTable(
  'lead_followups',
  {
    id: id(),
    leadId: uuid().notNull().references(() => leads.id, { onDelete: 'cascade' }),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    outcome: text().$type<FollowupOutcome>().notNull(),
    note: text(),
    nextFollowupAt: ts(),
    /** Where it was logged: the website or the phone app's after-call form */
    source: text().$type<'web' | 'phone'>().notNull().default('web'),
    /** The phone call this follow-up describes (after-call form) */
    callLogId: uuid().references((): AnyPgColumn => callLogs.id, { onDelete: 'set null' }),
    /** Id the phone app gives each form it sends, so a retried upload is saved only once */
    clientRef: text(),
    /** What happened on the call, as the BDM recorded it (e.g. "Call Conversation", "Not connected") */
    callActivity: text(),
    /** The lead's status after this follow-up in the BDM's own words (e.g. "Hot", "Follow Up") */
    statusLabel: text(),
    callDurationSec: integer(),
    /** Why the lead was lost or not interested */
    reason: text(),
    /** After-call form: whether the call connected, the customer is interested and a sample was shared */
    connected: boolean(),
    interested: boolean(),
    sampleShared: boolean(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.leadId, t.createdAt), index().on(t.userId, t.createdAt), index().on(t.createdAt), uniqueIndex().on(t.clientRef)]
);

/**
 * Every row of every table of the old PHP CRM (imported by pnpm import:legacy-crm), exactly as it was, so
 * nothing from it is lost — also the tables this CRM has no screen for (payments ledger, bookings, menus,
 * logs). Browsed in CRM Admin → Old CRM Archive and readable by the AI Assistant.
 */
export const legacyArchive = pgTable(
  'legacy_archive',
  {
    id: id(),
    tableName: text().notNull(),
    /** The row's id in the old table, or its position when the table has no id */
    rowKey: text().notNull(),
    data: jsonb().$type<Record<string, string | null>>().notNull(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.tableName, t.rowKey), index().on(t.tableName)]
);

/** Every change of lead owner: automatic rotation, manual assignment, transfers and leave hand-overs */
export const leadAssignments = pgTable(
  'lead_assignments',
  {
    id: id(),
    leadId: uuid().notNull().references(() => leads.id, { onDelete: 'cascade' }),
    fromUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    toUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    reason: text().$type<AssignmentReason>().notNull(),
    note: text(),
    byUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.leadId), index().on(t.toUserId, t.createdAt), index().on(t.createdAt)]
);

/**
 * Retargeting: the old leads handed back to the BDM who already owns them, in a daily batch they ask for
 * themselves. One row per lead for good - that unique index is what keeps every day's batch new, so the
 * team works forward through the history instead of ringing the same numbers again next week.
 */
export const leadRetargets = pgTable(
  'lead_retargets',
  {
    id: id(),
    leadId: uuid().notNull().references(() => leads.id, { onDelete: 'cascade' }),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** The business-local day the batch was handed out on, so the daily limit counts in local time */
    batchDate: date().notNull(),
    byUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.leadId), index().on(t.userId, t.batchDate), index().on(t.batchDate)]
);

/**
 * What a BDM did about a customer's monthly re-order reminder. The reminders themselves are worked out
 * from the order history every time they are asked for, so this table only records the answer - which is
 * also what takes the customer off the pop-up for the rest of the month.
 */
export const reorderReminders = pgTable(
  'reorder_reminders',
  {
    id: id(),
    /** The customer: their client id when they have one, otherwise their phone number */
    customerKey: text().notNull(),
    /** The lead the reminder was shown against, for the lead drawer the BDM opens from it */
    leadId: uuid().references(() => leads.id, { onDelete: 'set null' }),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** The month the reminder belongs to, as YYYY-MM */
    monthKey: text().notNull(),
    kind: text().$type<ReminderKind>().notNull(),
    action: text().$type<ReminderAction>().notNull(),
    note: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.customerKey, t.monthKey), index().on(t.userId, t.monthKey), index().on(t.monthKey)]
);

/** Start/Stop working sessions of a BDM (drives rotation and BDM time analysis) */
export const bdmSessions = pgTable(
  'bdm_sessions',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    startedAt: ts().notNull().defaultNow(),
    endedAt: ts(),
    startedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    endedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index().on(t.userId, t.startedAt), index().on(t.startedAt)]
);

/**
 * Why a salesperson stopped calling for a while (meeting, shoot, or whatever they type). It stands
 * until their next call: the Call Log shows the newest one made after that call.
 */
export const bdmIdleReasons = pgTable(
  'bdm_idle_reasons',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    reason: text().notNull(),
    note: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.createdAt)]
);

export const bdmLeaves = pgTable(
  'bdm_leaves',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    fromDate: date({ mode: 'string' }).notNull(),
    toDate: date({ mode: 'string' }).notNull(),
    reason: text(),
    transferredTo: uuid().references(() => users.id, { onDelete: 'set null' }),
    transferredCount: integer().notNull().default(0),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.userId, t.fromDate, t.toDate)]
);

/** Leads for a campaign go only to these BDMs (rotation among them) */
export const campaignBdmRules = pgTable(
  'campaign_bdm_rules',
  {
    campaign: text().notNull(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.campaign, t.userId] })]
);

/** A source's sales team: its leads rotate only among these BDMs (no rows = every online BDM) */
export const leadSourceBdms = pgTable(
  'lead_source_bdms',
  {
    sourceId: uuid().notNull().references((): AnyPgColumn => leadSources.id, { onDelete: 'cascade' }),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.userId] }), index().on(t.userId)]
);

export const leadSources = pgTable('lead_sources', {
  id: id(),
  name: text().notNull(),
  type: text().$type<LeadSourceType>().notNull(),
  config: jsonb().$type<LeadSourceConfig>().notNull().default({}),
  defaultServiceId: uuid().references(() => services.id, { onDelete: 'set null' }),
  active: boolean().notNull().default(true),
  lastSyncedAt: ts(),
  lastError: text(),
  ...timestamps,
});

/** Every row/lead received from Google Sheets or Meta — the raw feed behind "Real Time Data" and "Verify Data" */
export const leadImports = pgTable(
  'lead_imports',
  {
    id: id(),
    sourceId: uuid().notNull().references(() => leadSources.id, { onDelete: 'cascade' }),
    externalId: text().notNull(),
    status: text().$type<LeadImportStatus>().notNull(),
    error: text(),
    raw: jsonb().$type<Record<string, unknown>>().notNull(),
    leadId: uuid().references(() => leads.id, { onDelete: 'set null' }),
    campaign: text(),
    receivedAt: ts().notNull().defaultNow(),
    resolvedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.sourceId, t.externalId), index().on(t.status, t.createdAt), index().on(t.receivedAt)]
);

export type CallDirection = 'outgoing' | 'incoming' | 'missed' | 'rejected';
export type CallSource = 'device' | 'exotel';

/** Phone calls — synced from BDMs' Android phones or reported by the calling service (Exotel) */
export const callLogs = pgTable(
  'call_logs',
  {
    id: id(),
    source: text().$type<CallSource>().notNull(),
    /** device: hash of number+time+duration; exotel: CallSid */
    externalId: text().notNull(),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    leadId: uuid().references(() => leads.id, { onDelete: 'set null' }),
    phone: text().notNull(),
    phoneNormalized: text(),
    contactName: text(),
    direction: text().$type<CallDirection>().notNull(),
    /** telephony status: queued, in-progress, completed, busy, no-answer, failed, canceled */
    status: text(),
    startedAt: ts().notNull(),
    durationSec: integer().notNull().default(0),
    recordingUrl: text(),
    deviceId: text(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex().on(t.source, t.externalId),
    index().on(t.userId, t.startedAt),
    index().on(t.leadId, t.startedAt),
    index().on(t.phoneNormalized),
    index().on(t.startedAt),
  ]
);

export type RecordingStatus = 'uploading' | 'uploaded' | 'transcribing' | 'transcribed' | 'failed';

/**
 * Call audio and its transcript. Phone calls: the file the phone's own call recorder saved, uploaded by the
 * Android app. Company-line calls: Exotel's recording, fetched when it is transcribed.
 */
export const callRecordings = pgTable(
  'call_recordings',
  {
    id: id(),
    callLogId: uuid().notNull().references(() => callLogs.id, { onDelete: 'cascade' }),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** Where the audio is kept (recordings/<uuid>.m4a); null while an Exotel recording is still only at sourceUrl */
    storageKey: text(),
    sourceUrl: text(),
    fileName: text(),
    mimeType: text(),
    sizeBytes: integer(),
    status: text().$type<RecordingStatus>().notNull().default('uploading'),
    transcript: text(),
    /** Language the speech-to-text service detected (e.g. "hindi", "en") */
    language: text(),
    /** Short English summary of the conversation (when ANTHROPIC_API_KEY is set) */
    summary: text(),
    error: text(),
    attempts: integer().notNull().default(0),
    transcribedAt: ts(),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.callLogId), index().on(t.status, t.updatedAt), index().on(t.userId, t.createdAt)]
);

/** Phones running the call-sync app */
export const mobileDevices = pgTable(
  'mobile_devices',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    deviceId: text().notNull(),
    deviceName: text(),
    appVersion: text(),
    lastSyncAt: ts(),
    lastCallAt: ts(),
    permissionGranted: boolean().notNull().default(true),
    /** The app has the Phone permission, so the CRM's Call button can dial from this phone */
    canDial: boolean().notNull().default(false),
    /** Last time the app checked in for Call-button requests (every ~25 seconds while running) */
    lastSeenAt: ts(),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.userId, t.deviceId)]
);

export type DialRequestStatus = 'pending' | 'sent' | 'dialing' | 'failed' | 'expired';

/** Call button clicks on the website, waiting for the user's phone app to dial them */
export const dialRequests = pgTable(
  'dial_requests',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    leadId: uuid().references(() => leads.id, { onDelete: 'set null' }),
    phone: text().notNull(),
    contactName: text(),
    status: text().$type<DialRequestStatus>().notNull().default('pending'),
    deviceId: text(),
    error: text(),
    deliveredAt: ts(),
    ...timestamps,
  },
  (t) => [index().on(t.userId, t.status, t.createdAt)]
);

export const whatsappLogs = pgTable(
  'whatsapp_logs',
  {
    id: id(),
    leadId: uuid().references(() => leads.id, { onDelete: 'set null' }),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    phone: text().notNull(),
    message: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.createdAt), index().on(t.leadId)]
);

export const employees = pgTable(
  'employees',
  {
    id: id(),
    userId: uuid().unique().references(() => users.id, { onDelete: 'set null' }),
    employeeCode: text().unique(),
    name: text().notNull(),
    email: text(),
    phone: text(),
    divisionId: uuid().references(() => divisions.id, { onDelete: 'set null' }),
    departmentId: uuid().references(() => departments.id, { onDelete: 'set null' }),
    designationId: uuid().references(() => designations.id, { onDelete: 'set null' }),
    /** The manager this employee reports to: may approve their leave when the manager's role holds leave.approve_team */
    reportingManagerId: uuid().references(() => users.id, { onDelete: 'set null' }),
    joiningDate: date({ mode: 'string' }),
    monthlySalary: doublePrecision().notNull().default(0),
    bankAccount: text(),
    ifsc: text(),
    pan: text(),
    address: text(),
    status: text().$type<EmployeeStatus>().notNull().default('active'),
    ...timestamps,
  },
  (t) => [index().on(t.departmentId), index().on(t.status)]
);

export const EMPLOYEE_STATUSES = ['active', 'inactive', 'on_leave', 'terminated'] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number];

export const salaries = pgTable(
  'salaries',
  {
    id: id(),
    employeeId: uuid().notNull().references(() => employees.id, { onDelete: 'cascade' }),
    /** YYYY-MM */
    month: text().notNull(),
    baseSalary: doublePrecision().notNull(),
    workingDays: integer().notNull(),
    paidDays: doublePrecision().notNull(),
    bonus: doublePrecision().notNull().default(0),
    deductions: doublePrecision().notNull().default(0),
    netPay: doublePrecision().notNull(),
    status: text().$type<'draft' | 'paid'>().notNull().default('draft'),
    paidAt: ts(),
    note: text(),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.employeeId, t.month), index().on(t.month)]
);

export const invoices = pgTable(
  'invoices',
  {
    id: id(),
    invoiceNumber: text().notNull(),
    clientId: uuid().notNull().references(() => clients.id, { onDelete: 'restrict' }),
    projectId: uuid().references(() => projects.id, { onDelete: 'set null' }),
    amount: doublePrecision().notNull(),
    currency: text().notNull().default('INR'),
    status: text().$type<'draft' | 'sent' | 'paid' | 'overdue'>().notNull().default('draft'),
    issueDate: ts(),
    dueDate: ts(),
    /** Set when status becomes "paid"; drives revenue-by-month */
    paidAt: ts(),
    items: jsonb().$type<InvoiceItem[]>().notNull().default([]),
    notes: text(),
    placeOfSupply: text().default('Gujarat'),
    isIntraState: boolean().notNull().default(true),
    gstExempt: boolean().notNull().default(false),
    subTotal: doublePrecision(),
    totalTax: doublePrecision(),
    grandTotal: doublePrecision(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.invoiceNumber), index().on(t.clientId), index().on(t.status), index().on(t.createdAt), index().on(t.paidAt)]
);

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text().notNull(),
    body: text(),
    type: text(),
    link: text(),
    read: boolean().notNull().default(false),
    readAt: ts(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    /** Same key for the same event: a repeat of it for the same user is dropped instead of notifying twice */
    dedupeKey: text(),
    /** When the recipient closed the dashboard pop-up for this notification; the notification itself stays */
    popupDismissedAt: ts(),
    ...timestamps,
  },
  (t) => [
    index().on(t.userId, t.createdAt.desc()),
    uniqueIndex('notifications_user_dedupe_unique').on(t.userId, t.dedupeKey).where(sql`${t.dedupeKey} IS NOT NULL`),
  ]
);

export const comments = pgTable(
  'comments',
  {
    id: id(),
    entityType: text().$type<CommentEntityType>().notNull(),
    entityId: uuid().notNull(),
    projectId: uuid().notNull().references(() => projects.id, { onDelete: 'cascade' }),
    content: text().notNull(),
    authorId: uuid().references(() => users.id, { onDelete: 'set null' }),
    isInternal: boolean().notNull().default(false),
    mentions: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    attachments: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    parentId: uuid().references((): AnyPgColumn => comments.id, { onDelete: 'cascade' }),
    ...timestamps,
  },
  (t) => [index().on(t.entityType, t.entityId, t.createdAt), index().on(t.projectId), index().on(t.parentId)]
);

export const activities = pgTable(
  'activities',
  {
    id: id(),
    projectId: uuid().references(() => projects.id, { onDelete: 'cascade' }),
    action: text().notNull(),
    entityType: text(),
    entityId: uuid(),
    actorId: uuid().references(() => users.id, { onDelete: 'set null' }),
    metadata: jsonb().$type<Record<string, unknown>>(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.projectId, t.createdAt.desc()), index().on(t.actorId), index().on(t.entityId)]
);

export const emailLogs = pgTable(
  'email_logs',
  {
    id: id(),
    template: text().notNull(),
    to: text().array().notNull().default(sql`'{}'::text[]`),
    subject: text(),
    status: text().$type<'sent' | 'failed'>().notNull(),
    resendId: text(),
    error: text(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.template), index().on(t.createdAt)]
);

export const permissions = pgTable(
  'permissions',
  {
    id: id(),
    module: text().notNull(),
    resource: text().notNull(),
    actions: text().array().notNull().default(sql`'{}'::text[]`),
    scope: text().$type<'own' | 'department' | 'all'>(),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.module, t.resource)]
);

/**
 * Every role a user can hold: the system roles (slug = users.role, e.g. SALES) and custom roles.
 * `permissions` holds the permission slugs (quotations.create, …) listed in lib/erpPermissions.ts;
 * Super Admin and Management hold all of them implicitly.
 */
export const roles = pgTable('roles', {
  id: id(),
  name: text().notNull(),
  slug: text().notNull().unique(),
  description: text(),
  permissionIds: uuid().array().notNull().default(sql`'{}'::uuid[]`),
  permissions: text().array().notNull().default(sql`'{}'::text[]`),
  isSystem: boolean().notNull().default(false),
  createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
});

// ─── Quotations: catalog, pricing, quotations and payments ────────────────────

export const languages = pgTable('languages', {
  id: id(),
  name: text().notNull().unique(),
  /** ISO code, unique among languages that have one */
  code: text().unique(),
  active: boolean().notNull().default(true),
  sortOrder: integer().notNull().default(0),
  ...timestamps,
});

export const videoTypes = pgTable('video_types', {
  id: id(),
  name: text().notNull().unique(),
  description: text(),
  /** A quotation line must name the performer, and rates differ per performer */
  requiresPerformer: boolean().notNull().default(false),
  /** No fixed rate: whoever writes the quotation enters the price */
  customPrice: boolean().notNull().default(false),
  active: boolean().notNull().default(true),
  sortOrder: integer().notNull().default(0),
  ...timestamps,
});

/** Preset duration choices; a custom duration can still be typed on the form */
export const durations = pgTable('durations', {
  id: id(),
  label: text().notNull(),
  minutes: numeric({ precision: 10, scale: 2 }).notNull().unique(),
  active: boolean().notNull().default(true),
  sortOrder: integer().notNull().default(0),
  ...timestamps,
});

/** On-camera talent for video editing (green screen, UGC, raw shoots); quotations show the code only */
export const performers = pgTable('performers', {
  id: id(),
  code: text().notNull().unique(),
  name: text().notNull(),
  active: boolean().notNull().default(true),
  sortOrder: integer().notNull().default(0),
  ...timestamps,
});

export const ARTIST_GENDERS = ['male', 'female', 'other'] as const;

/** Video editors, voice artists and dubbing artists; quotations show the code only */
export const artists = pgTable(
  'artists',
  {
    id: id(),
    code: text().notNull().unique(),
    name: text().notNull(),
    gender: text().$type<(typeof ARTIST_GENDERS)[number]>(),
    email: text(),
    phone: text(),
    employeeId: uuid().references(() => employees.id, { onDelete: 'set null' }),
    notes: text(),
    active: boolean().notNull().default(true),
    /** Soft delete: past quotations keep the reference, pricing rules stop matching */
    deletedAt: ts(),
    ...timestamps,
  },
  (t) => [index().on(t.active), index().on(t.deletedAt)]
);

export const artistServices = pgTable(
  'artist_services',
  {
    artistId: uuid().notNull().references(() => artists.id, { onDelete: 'cascade' }),
    serviceId: uuid().notNull().references(() => services.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.artistId, t.serviceId] }), index().on(t.serviceId)]
);

/** Languages an artist performs in; none = offered for every language */
export const artistLanguages = pgTable(
  'artist_languages',
  {
    artistId: uuid().notNull().references(() => artists.id, { onDelete: 'cascade' }),
    languageId: uuid().notNull().references(() => languages.id, { onDelete: 'restrict' }),
  },
  (t) => [primaryKey({ columns: [t.artistId, t.languageId] }), index().on(t.languageId)]
);

export const PRICING_UNITS = ['per_minute', 'per_second', 'per_unit'] as const;
export type PricingUnit = (typeof PRICING_UNITS)[number];

/**
 * A rate for a service, optionally narrowed by artist, language, source language, video type, performer,
 * duration range, minimum quantity and date window (null = any). See erp/pricing.ts for rule selection.
 */
export const pricingRules = pgTable(
  'pricing_rules',
  {
    id: id(),
    name: text(),
    serviceId: uuid().notNull().references(() => services.id, { onDelete: 'restrict' }),
    artistId: uuid().references(() => artists.id, { onDelete: 'restrict' }),
    /** For dubbing, the target (dubbing) language */
    languageId: uuid().references(() => languages.id, { onDelete: 'restrict' }),
    sourceLanguageId: uuid().references(() => languages.id, { onDelete: 'restrict' }),
    videoTypeId: uuid().references(() => videoTypes.id, { onDelete: 'restrict' }),
    performerId: uuid().references(() => performers.id, { onDelete: 'restrict' }),
    unit: text().$type<PricingUnit>().notNull().default('per_minute'),
    basePrice: numeric({ precision: 14, scale: 2 }).notNull(),
    /** What VTI pays the artist; never shown on quotations */
    costPrice: numeric({ precision: 14, scale: 2 }),
    minQuantity: integer().notNull().default(1),
    minDurationMinutes: numeric({ precision: 10, scale: 2 }),
    maxDurationMinutes: numeric({ precision: 10, scale: 2 }),
    effectiveFrom: date({ mode: 'string' }),
    effectiveTo: date({ mode: 'string' }),
    priority: integer().notNull().default(0),
    active: boolean().notNull().default(true),
    notes: text(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.serviceId, t.artistId, t.active), index().on(t.effectiveFrom, t.effectiveTo)]
);

export const QUOTATION_STATUSES = ['draft', 'sent', 'accepted', 'rejected', 'cancelled'] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];
export const QUOTATION_VALIDITIES = ['15_days', '1_month', 'custom'] as const;
export type QuotationValidity = (typeof QUOTATION_VALIDITIES)[number];

export interface PaymentAttachment {
  /** Path inside the storage directory, e.g. "payments/4f1c….png" */
  file: string;
  name: string;
  mime: string;
  size: number;
}

/** Names and codes as they were when a line was priced, so later catalog edits never rewrite history */
export interface LineSnapshot {
  service: { id: string; name: string; slug: string };
  artist: { id: string; code: string; name: string } | null;
  /** id is null for a language typed in on the quotation rather than picked from the list */
  language: { id: string | null; name: string } | null;
  source_language: { id: string | null; name: string } | null;
  video_type: { id: string; name: string } | null;
  performer: { id: string; code: string; name: string } | null;
  duration_label: string;
  /** 'translation': a translation charge added with a dubbing line, priced by hand */
  kind?: 'translation';
}

export const quotations = pgTable(
  'quotations',
  {
    id: id(),
    quotationNumber: text().unique(),
    status: text().$type<QuotationStatus>().notNull().default('draft'),
    subject: text(),
    details: text(),
    clientName: text().notNull(),
    clientCompany: text(),
    clientEmail: text(),
    clientPhone: text(),
    clientGstin: text(),
    clientAddress: text(),
    scope: text(),
    includedServices: text(),
    terms: text(),
    preparedByName: text(),
    preparedByPhone: text(),
    externalReference: text(),
    /** The CRM lead this quotation was written for */
    leadId: uuid().references(() => leads.id, { onDelete: 'set null' }),
    currency: text().notNull().default('INR'),
    subtotal: numeric({ precision: 14, scale: 2 }).notNull().default('0'),
    includeGst: boolean().notNull().default(true),
    taxRate: numeric({ precision: 6, scale: 2 }).notNull().default('0'),
    taxAmount: numeric({ precision: 14, scale: 2 }).notNull().default('0'),
    grandTotal: numeric({ precision: 14, scale: 2 }).notNull().default('0'),
    notes: text(),
    validity: text().$type<QuotationValidity>().notNull().default('15_days'),
    validityDays: integer(),
    validUntil: date({ mode: 'string' }),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** Sum of the payments recorded against this quotation, kept in step by the payments routes */
    amountPaid: numeric({ precision: 14, scale: 2 }).notNull().default('0'),
    paymentCompletedAt: ts(),
    paymentCompletedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    // When the quotation last reached each status (set by changeStatus; older rows backfilled from the
    // activity log). The Daily Business Report counts activity by these, never by updated_at.
    sentAt: ts(),
    acceptedAt: ts(),
    rejectedAt: ts(),
    cancelledAt: ts(),
    /**
     * Who the deal is credited to, fixed when the quotation is accepted: the linked lead's BDM at that
     * moment, otherwise the quotation's creator. Later lead reassignments never move the credit.
     */
    dealOwnerId: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** The linked lead's Hot/Medium/Cold when the quotation was accepted */
    leadQualityAtClose: text().$type<LeadQuality>(),
    deletedAt: ts(),
    ...timestamps,
  },
  (t) => [
    index().on(t.status, t.createdAt),
    index().on(t.createdAt),
    index().on(t.createdBy),
    index().on(t.externalReference),
    index().on(t.leadId),
    index().on(t.acceptedAt),
    index().on(t.sentAt),
    index().on(t.rejectedAt),
    index().on(t.dealOwnerId),
  ]
);

export const quotationItems = pgTable(
  'quotation_items',
  {
    id: id(),
    quotationId: uuid().notNull().references(() => quotations.id, { onDelete: 'cascade' }),
    serviceId: uuid().notNull().references(() => services.id, { onDelete: 'restrict' }),
    artistId: uuid().references(() => artists.id, { onDelete: 'restrict' }),
    videoTypeId: uuid().references(() => videoTypes.id, { onDelete: 'restrict' }),
    performerId: uuid().references(() => performers.id, { onDelete: 'restrict' }),
    languageId: uuid().references(() => languages.id, { onDelete: 'restrict' }),
    sourceLanguageId: uuid().references(() => languages.id, { onDelete: 'restrict' }),
    durationId: uuid().references(() => durations.id, { onDelete: 'restrict' }),
    pricingRuleId: uuid().references(() => pricingRules.id, { onDelete: 'restrict' }),
    durationMinutes: numeric({ precision: 10, scale: 2 }).notNull(),
    quantity: integer().notNull(),
    unit: text().$type<PricingUnit>().notNull(),
    unitPrice: numeric({ precision: 14, scale: 2 }).notNull(),
    /** unit_price was entered on the quotation rather than taken from a pricing rule */
    isCustomPrice: boolean().notNull().default(false),
    /** The rule's price when the line was priced, even if a custom price replaced it. Internal only. */
    basePrice: numeric({ precision: 14, scale: 2 }),
    lineTotal: numeric({ precision: 14, scale: 2 }).notNull(),
    description: text().notNull(),
    snapshot: jsonb().$type<LineSnapshot>(),
    sortOrder: integer().notNull().default(0),
  },
  (t) => [index().on(t.quotationId, t.sortOrder), index().on(t.serviceId), index().on(t.artistId)]
);

/** Last quotation number issued per calendar day (business timezone) */
export const quotationSequences = pgTable('quotation_sequences', {
  date: text().primaryKey(),
  lastNumber: integer().notNull().default(0),
});

export const PAYMENT_RECEIVERS = { khushali: "Khushali Ma'am", alka: "Alka Ma'am", cash: 'Cash' } as const;
export type PaymentReceiver = keyof typeof PAYMENT_RECEIVERS;
export const PAYMENT_METHODS = {
  gpay: 'G-Pay',
  cash: 'Cash',
  cheque: 'Cheque',
  bank_deposit: 'Bank deposit',
  neft_imps: 'NEFT/IMPS',
  custom: 'Custom',
} as const;
export type PaymentMethod = keyof typeof PAYMENT_METHODS;

/** One amount received against a quotation */
export const quotationPayments = pgTable(
  'quotation_payments',
  {
    id: id(),
    quotationId: uuid().notNull().references(() => quotations.id, { onDelete: 'cascade' }),
    amount: numeric({ precision: 14, scale: 2 }).notNull(),
    receivedBy: text().$type<PaymentReceiver>().notNull(),
    method: text().$type<PaymentMethod>().notNull(),
    /** The method's name when `method` is custom */
    methodDetail: text(),
    /** The day the money was paid (YYYY-MM-DD) */
    paidOn: date({ mode: 'string' }).notNull(),
    reference: text(),
    notes: text(),
    attachment: jsonb().$type<PaymentAttachment>(),
    recordedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.quotationId, t.paidOn)]
);

export const SETTING_TYPES = ['string', 'text', 'number', 'boolean', 'list'] as const;
export type SettingType = (typeof SETTING_TYPES)[number];

/** Company, quotation and tax settings edited in Admin → Settings */
export const companySettings = pgTable(
  'company_settings',
  {
    id: id(),
    group: text().notNull(),
    key: text().notNull().unique(),
    value: jsonb().$type<unknown>(),
    type: text().$type<SettingType>().notNull().default('string'),
    label: text().notNull(),
    description: text(),
    sortOrder: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [index().on(t.group)]
);

/** Audit trail: sign-ins, quotation changes, catalog and settings edits */
export const activityLogs = pgTable(
  'activity_logs',
  {
    id: id(),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    event: text().notNull(),
    subjectType: text(),
    subjectId: text(),
    description: text().notNull(),
    properties: jsonb().$type<Record<string, unknown>>(),
    ipAddress: text(),
    userAgent: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.createdAt.desc()), index().on(t.userId), index().on(t.event)]
);

/**
 * Change counters the website polls instead of holding a socket open (serverless hosting has no
 * long-lived connections): e.g. `kanban` goes up whenever a task or project moves, `crm` whenever a
 * call or follow-up arrives from a phone.
 */
export const appSignals = pgTable('app_signals', {
  key: text().primaryKey(),
  version: bigint({ mode: 'number' }).notNull().default(0),
  updatedAt: ts().notNull().defaultNow(),
});

/** Every Hot/Medium/Cold change of a lead: who, when, old → new and why */
export const leadQualityHistory = pgTable(
  'lead_quality_history',
  {
    id: id(),
    leadId: uuid().notNull().references(() => leads.id, { onDelete: 'cascade' }),
    /** Null when the lead was not classified before */
    oldQuality: text().$type<LeadQuality>(),
    newQuality: text().$type<LeadQuality>(),
    changedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    remarks: text(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.leadId, t.createdAt), index().on(t.createdAt)]
);

export type BusinessReportTrigger = 'scheduled' | 'manual';

/**
 * Finalized end-of-day Daily Business Reports (company-wide, unfiltered). One version per generation:
 * the scheduler writes version 1 once per day; a manual regenerate adds the next version.
 */
export const businessReportSnapshots = pgTable(
  'business_report_snapshots',
  {
    id: id(),
    reportDate: date({ mode: 'string' }).notNull(),
    version: integer().notNull(),
    trigger: text().$type<BusinessReportTrigger>().notNull(),
    data: jsonb().$type<Record<string, unknown>>().notNull(),
    generatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    generatedAt: ts().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex().on(t.reportDate, t.version),
    // The scheduler may only ever finalize a day once, however many instances notice it is due
    uniqueIndex('business_report_snapshots_scheduled_unique').on(t.reportDate).where(sql`${t.trigger} = 'scheduled'`),
  ]
);

/** One row per snapshot generation attempt (scheduled or manual), successful or not */
export const businessReportRuns = pgTable(
  'business_report_runs',
  {
    id: id(),
    reportDate: date({ mode: 'string' }).notNull(),
    trigger: text().$type<BusinessReportTrigger>().notNull(),
    status: text().$type<'success' | 'failed' | 'skipped'>().notNull(),
    message: text(),
    snapshotId: uuid().references(() => businessReportSnapshots.id, { onDelete: 'set null' }),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    durationMs: integer(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.createdAt), index().on(t.reportDate)]
);

// ─── Business Reports: closings, targets, reasons (migration 0032) ───────────────────────────────────────────────

export const TARGET_PERIODS = ['daily', 'weekly', 'monthly'] as const;
export type TargetPeriod = (typeof TARGET_PERIODS)[number];
export type ClosingPaymentStatus = 'paid' | 'partial' | 'unpaid';

/**
 * A CRM deal won on a call, WhatsApp or other sales conversation: one ACTIVE row per lead, kept in step with the lead
 * by the `crm_closings_sync` trigger (so repeated "Converted" call logs never add a second one). `quotationId` links
 * it to the accepted quotation of the same deal, which then counts instead (deduplication). `ownerId` is the BDM
 * when it was won, never moved by a later reassignment.
 */
export const crmClosings = pgTable(
  'crm_closings',
  {
    id: id(),
    leadId: uuid().notNull().references(() => leads.id, { onDelete: 'cascade' }),
    ownerId: uuid().references(() => users.id, { onDelete: 'set null' }),
    amount: numeric({ precision: 14, scale: 2 }).notNull().default('0'),
    serviceId: uuid().references(() => services.id, { onDelete: 'set null' }),
    serviceLabel: text(),
    closedAt: ts().notNull(),
    status: text().$type<'active' | 'cancelled'>().notNull().default('active'),
    cancelledAt: ts(),
    quotationId: uuid().references(() => quotations.id, { onDelete: 'set null' }),
    followupId: uuid().references(() => leadFollowups.id, { onDelete: 'set null' }),
    callLogId: uuid().references(() => callLogs.id, { onDelete: 'set null' }),
    remarks: text(),
    paymentStatus: text().$type<ClosingPaymentStatus>(),
    /** An authorized user corrected the amount: later edits of the lead's value no longer change it */
    amountLocked: boolean().notNull().default(false),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('crm_closings_active_lead_unique').on(t.leadId).where(sql`${t.status} = 'active'`),
    index().on(t.closedAt),
    index().on(t.ownerId, t.closedAt),
    index().on(t.quotationId),
  ]
);

export const MANUAL_CLOSING_CHANNELS = ['whatsapp', 'meeting', 'other'] as const;
export type ManualClosingChannel = (typeof MANUAL_CLOSING_CHANNELS)[number];

/**
 * Business closed outside calls and quotations (a WhatsApp chat, an offline meeting), recorded for a BDM by Super
 * Admin, Admin or Coordination. Counts in the Business Report like any other closing; removing one only cancels it.
 */
export const manualClosings = pgTable(
  'manual_closings',
  {
    id: id(),
    ownerId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    amount: numeric({ precision: 14, scale: 2 }).notNull(),
    closedAt: ts().notNull(),
    channel: text().$type<ManualClosingChannel>().notNull().default('other'),
    clientName: text().notNull(),
    companyName: text(),
    contactNumber: text(),
    serviceId: uuid().references(() => services.id, { onDelete: 'set null' }),
    remarks: text(),
    paymentStatus: text().$type<ClosingPaymentStatus>(),
    status: text().$type<'active' | 'cancelled'>().notNull().default('active'),
    cancelledAt: ts(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.ownerId, t.closedAt), index().on(t.closedAt)]
);

/** A BDM's sales target for one day, one Monday–Sunday week or one month (INR, excluding GST) */
export const salesTargets = pgTable(
  'sales_targets',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    periodType: text().$type<TargetPeriod>().notNull(),
    periodStart: date({ mode: 'string' }).notNull(),
    periodEnd: date({ mode: 'string' }).notNull(),
    amount: numeric({ precision: 14, scale: 2 }).notNull(),
    remarks: text(),
    createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [uniqueIndex('sales_targets_user_period_unique').on(t.userId, t.periodType, t.periodStart), index('sales_targets_period_index').on(t.periodType, t.periodStart)]
);

/** Why a BDM missed a target for a period, as they submitted it (reviewable by management) */
export const salesTargetReasons = pgTable(
  'sales_target_reasons',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    periodType: text().$type<TargetPeriod>().notNull(),
    periodStart: date({ mode: 'string' }).notNull(),
    reasonCode: text().notNull(),
    details: text(),
    submittedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    reviewedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: ts(),
    reviewNote: text(),
    ...timestamps,
  },
  (t) => [uniqueIndex('sales_target_reasons_user_period_unique').on(t.userId, t.periodType, t.periodStart)]
);

/** Every change to a target, a reason or a closing: before / after, who and why */
export const salesReportAudit = pgTable(
  'sales_report_audit',
  {
    id: id(),
    entity: text().$type<'target' | 'reason' | 'closing'>().notNull(),
    entityId: uuid(),
    action: text().notNull(),
    subjectUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    periodType: text(),
    periodStart: date({ mode: 'string' }),
    previousAmount: numeric({ precision: 14, scale: 2 }),
    newAmount: numeric({ precision: 14, scale: 2 }),
    before: jsonb().$type<Record<string, unknown>>(),
    after: jsonb().$type<Record<string, unknown>>(),
    reason: text(),
    changedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index('sales_report_audit_entity_index').on(t.entity, t.entityId, t.createdAt), index('sales_report_audit_subject_index').on(t.subjectUserId, t.createdAt)]
);

/** Background jobs (lead sync, Exotel polling, reminders): when each last ran, so every instance agrees */
export const jobRuns = pgTable('job_runs', {
  key: text().primaryKey(),
  lastStartedAt: ts(),
  lastFinishedAt: ts(),
  lastDurationMs: integer(),
  lastError: text(),
});


// ─── Leave management ─────────────────────────────────────────────────────────

export const LEAVE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'CANCELLED'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];
export const LEAVE_DURATIONS = ['FULL_DAY', 'HALF_DAY', 'MULTI_DAY'] as const;
export type LeaveDuration = (typeof LEAVE_DURATIONS)[number];
export const HALF_DAY_SESSIONS = ['FIRST_HALF', 'SECOND_HALF'] as const;
export type HalfDaySession = (typeof HALF_DAY_SESSIONS)[number];
/** One counted day of a leave: weekly offs and holidays are left out when the application is made */
export type LeaveDay = { date: string; weight: number };

/**
 * Leave types and their yearly entitlement, edited by HR in Leave Settings. `annualQuota` null means the type
 * keeps no balance (unpaid leave, other): it can be applied for without limit.
 */
export const leaveTypes = pgTable(
  'leave_types',
  {
    id: id(),
    code: text().notNull().unique(),
    name: text().notNull(),
    isPaid: boolean().notNull().default(true),
    annualQuota: numeric({ precision: 5, scale: 1, mode: 'number' }),
    allowHalfDay: boolean().notNull().default(true),
    requiresDocument: boolean().notNull().default(false),
    active: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [index().on(t.active, t.sortOrder)]
);

/** Company holidays: never counted as leave days */
export const leaveHolidays = pgTable('leave_holidays', {
  id: id(),
  date: date({ mode: 'string' }).notNull().unique(),
  name: text().notNull(),
  createdBy: uuid().references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
});

/**
 * An employee's leave of one type in one calendar year. `allocated` null follows the type's annual quota; HR can
 * set it per employee. `used` changes only inside the transaction that approves or cancels a leave.
 */
export const leaveBalances = pgTable(
  'leave_balances',
  {
    id: id(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    leaveTypeId: uuid().notNull().references(() => leaveTypes.id, { onDelete: 'cascade' }),
    year: integer().notNull(),
    allocated: numeric({ precision: 5, scale: 1, mode: 'number' }),
    used: numeric({ precision: 5, scale: 1, mode: 'number' }).notNull().default(0),
    updatedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [uniqueIndex().on(t.userId, t.leaveTypeId, t.year)]
);

export const leaveApplications = pgTable(
  'leave_applications',
  {
    id: id(),
    /** Shown as LV-000123 */
    number: integer().generatedAlwaysAsIdentity().notNull().unique(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** Department and designation as they were when the employee applied */
    departmentId: uuid().references(() => departments.id, { onDelete: 'set null' }),
    departmentName: text(),
    designationName: text(),
    leaveTypeId: uuid().notNull().references(() => leaveTypes.id, { onDelete: 'restrict' }),
    isPaid: boolean().notNull(),
    durationType: text().$type<LeaveDuration>().notNull(),
    halfDaySession: text().$type<HalfDaySession>(),
    fromDate: date({ mode: 'string' }).notNull(),
    toDate: date({ mode: 'string' }).notNull(),
    totalDays: numeric({ precision: 5, scale: 1, mode: 'number' }).notNull(),
    /** The days counted, worked out from weekly offs and holidays when the employee applied */
    leaveDays: jsonb().$type<LeaveDay[]>().notNull().default([]),
    reason: text().notNull(),
    document: jsonb().$type<{ key: string; name: string; mime: string; size: number }>(),
    status: text().$type<LeaveStatus>().notNull().default('PENDING'),
    decidedBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    decidedAt: ts(),
    decisionRemarks: text(),
    /** The employee asked to cancel an approved leave; an approver cancels it or keeps it */
    cancelRequestedAt: ts(),
    cancelRequestReason: text(),
    cancelledBy: uuid().references(() => users.id, { onDelete: 'set null' }),
    cancelledAt: ts(),
    cancelReason: text(),
    withdrawnAt: ts(),
    /** Days of attendance the approval left alone because the employee had already checked in */
    attendanceSkipped: jsonb().$type<string[]>().notNull().default([]),
    ...timestamps,
  },
  (t) => [
    index().on(t.userId, t.fromDate, t.toDate),
    index().on(t.status, t.fromDate),
    index().on(t.departmentId),
    index().on(t.createdAt.desc()),
  ]
);

/** Audit trail of every leave application: applied, approved, rejected, withdrawn, cancellation requested, cancelled */
export const leaveEvents = pgTable(
  'leave_events',
  {
    id: id(),
    applicationId: uuid().notNull().references(() => leaveApplications.id, { onDelete: 'cascade' }),
    action: text().notNull(),
    fromStatus: text(),
    toStatus: text(),
    actorId: uuid().references(() => users.id, { onDelete: 'set null' }),
    remarks: text(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    createdAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.applicationId, t.createdAt)]
);

// ─── Relations (used by db.query.* `with` to populate references) ─────────────
// Relation names are mapped back to the legacy Mongo field names in lib/serialize.ts.

export const clientsRelations = relations(clients, ({ many }) => ({
  projects: many(projects),
}));

export const usersRelations = relations(users, ({ one }) => ({
  client: one(clients, { fields: [users.clientId], references: [clients.id] }),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  client: one(clients, { fields: [projects.clientId], references: [clients.id] }),
  creator: one(users, { fields: [projects.createdBy], references: [users.id] }),
  members: many(projectTeamMembers),
  tasks: many(tasks),
}));

export const projectTeamMembersRelations = relations(projectTeamMembers, ({ one }) => ({
  project: one(projects, { fields: [projectTeamMembers.projectId], references: [projects.id] }),
  user: one(users, { fields: [projectTeamMembers.userId], references: [users.id] }),
}));

export const tasksRelations = relations(tasks, ({ one }) => ({
  project: one(projects, { fields: [tasks.projectId], references: [projects.id] }),
  assignee: one(users, { fields: [tasks.assignedTo], references: [users.id], relationName: 'taskAssignee' }),
  creator: one(users, { fields: [tasks.createdBy], references: [users.id], relationName: 'taskCreator' }),
}));

export const taskStatusPeriodsRelations = relations(taskStatusPeriods, ({ one }) => ({
  task: one(tasks, { fields: [taskStatusPeriods.taskId], references: [tasks.id] }),
}));

export const projectRawDataRelations = relations(projectRawData, ({ one }) => ({
  project: one(projects, { fields: [projectRawData.projectId], references: [projects.id] }),
  file: one(files, { fields: [projectRawData.fileId], references: [files.id] }),
}));

export const taskSubmissionsRelations = relations(taskSubmissions, ({ one }) => ({
  task: one(tasks, { fields: [taskSubmissions.taskId], references: [tasks.id] }),
}));

export const attendanceRelations = relations(attendance, ({ one }) => ({
  user: one(users, { fields: [attendance.userId], references: [users.id] }),
}));

export const timeEntriesRelations = relations(timeEntries, ({ one }) => ({
  user: one(users, { fields: [timeEntries.userId], references: [users.id] }),
  task: one(tasks, { fields: [timeEntries.taskId], references: [tasks.id] }),
  project: one(projects, { fields: [timeEntries.projectId], references: [projects.id] }),
}));

export const filesRelations = relations(files, ({ one }) => ({
  project: one(projects, { fields: [files.projectId], references: [projects.id] }),
  task: one(tasks, { fields: [files.taskId], references: [tasks.id] }),
  uploader: one(users, { fields: [files.uploadedBy], references: [users.id] }),
}));

export const contentCalendarRelations = relations(contentCalendar, ({ one }) => ({
  project: one(projects, { fields: [contentCalendar.projectId], references: [projects.id] }),
  creativeFile: one(files, { fields: [contentCalendar.creativeFileId], references: [files.id] }),
  creator: one(users, { fields: [contentCalendar.createdBy], references: [users.id] }),
}));

export const adCampaignsRelations = relations(adCampaigns, ({ one }) => ({
  project: one(projects, { fields: [adCampaigns.projectId], references: [projects.id] }),
}));

export const leadsRelations = relations(leads, ({ one, many }) => ({
  assignee: one(users, { fields: [leads.assignedTo], references: [users.id] }),
  service: one(services, { fields: [leads.serviceId], references: [services.id] }),
  leadSource: one(leadSources, { fields: [leads.sourceId], references: [leadSources.id] }),
  followups: many(leadFollowups),
  assignments: many(leadAssignments),
}));

export const leadFollowupsRelations = relations(leadFollowups, ({ one }) => ({
  lead: one(leads, { fields: [leadFollowups.leadId], references: [leads.id] }),
  user: one(users, { fields: [leadFollowups.userId], references: [users.id] }),
}));

export const leadAssignmentsRelations = relations(leadAssignments, ({ one }) => ({
  lead: one(leads, { fields: [leadAssignments.leadId], references: [leads.id] }),
  fromUser: one(users, { fields: [leadAssignments.fromUserId], references: [users.id], relationName: 'assignmentFrom' }),
  toUser: one(users, { fields: [leadAssignments.toUserId], references: [users.id], relationName: 'assignmentTo' }),
  byUser: one(users, { fields: [leadAssignments.byUserId], references: [users.id], relationName: 'assignmentBy' }),
}));

export const departmentsRelations = relations(departments, ({ one }) => ({
  division: one(divisions, { fields: [departments.divisionId], references: [divisions.id] }),
}));

export const employeesRelations = relations(employees, ({ one }) => ({
  division: one(divisions, { fields: [employees.divisionId], references: [divisions.id] }),
  department: one(departments, { fields: [employees.departmentId], references: [departments.id] }),
  designation: one(designations, { fields: [employees.designationId], references: [designations.id] }),
  user: one(users, { fields: [employees.userId], references: [users.id] }),
}));

export const salariesRelations = relations(salaries, ({ one }) => ({
  employee: one(employees, { fields: [salaries.employeeId], references: [employees.id] }),
}));

export const invoicesRelations = relations(invoices, ({ one }) => ({
  client: one(clients, { fields: [invoices.clientId], references: [clients.id] }),
  project: one(projects, { fields: [invoices.projectId], references: [projects.id] }),
}));

export const commentsRelations = relations(comments, ({ one }) => ({
  author: one(users, { fields: [comments.authorId], references: [users.id] }),
  parent: one(comments, { fields: [comments.parentId], references: [comments.id] }),
}));

export const activitiesRelations = relations(activities, ({ one }) => ({
  actor: one(users, { fields: [activities.actorId], references: [users.id] }),
}));
