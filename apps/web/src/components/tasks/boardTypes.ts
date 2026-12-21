/** Cards of the Project Task Board, as /api/project-board returns them (services/projectBoard.ts) */

type Person = { id: string; name: string };

/** A bulk order's items nobody has moved out of To-Do, as one card */
export type GroupCard = {
  kind: "group";
  key: string;
  projectId: string;
  projectName: string;
  clientName: string;
  stage: "TO_DO";
  itemLabel: string;
  itemCount: number;
  remaining: number;
  itemNos: number[];
  delivered: number;
  dueDate: string | null;
  allowedStages: string[];
};

/** One item of a project (video 3 of 20) */
export type DeliverableCard = {
  kind: "deliverable";
  key: string;
  id: string;
  projectId: string;
  projectName: string;
  clientName: string;
  itemNo: number;
  itemCount: number;
  itemLabel: string;
  label: string;
  stage: string;
  activity: string;
  stepsDone: number;
  stepsTotal: number;
  assignees: Person[];
  dueDate: string | null;
  needsReview: boolean;
  allowedStages: string[];
};

/** A manual task (no production step), with or without a project */
export type TaskCard = {
  kind: "task";
  key: string;
  id: string;
  title: string;
  stage: string;
  status: string;
  completed: boolean;
  priority: string;
  deadline: string | null;
  assignee: (Person & { role: string; roleLabel: string }) | null;
  projectId: string | null;
  projectName: string | null;
  serviceName: string | null;
  pendingReason: string | null;
  reasonRequired: boolean;
  allowedStages: string[];
};

export type BoardCard = GroupCard | DeliverableCard | TaskCard;

export type Board = { canMove: boolean; scope: "all" | "bdm" | "own"; cards: BoardCard[] };

export const plural = (n: number, word: string) => `${n} ${word.toLowerCase()}${n === 1 ? "" : "s"}`;
