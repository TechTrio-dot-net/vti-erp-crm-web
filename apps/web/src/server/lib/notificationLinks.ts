import { STEP_RULES } from '../../lib/production';

/**
 * Where a task notification takes its recipient: straight to that task, on a page the recipient can open.
 *  - a production stage → its workspace (/production/tasks/:id)
 *  - any other project step task → the Project Task Board, which opens the task (/tasks?task=:id)
 *  - a general (employee board) task → the assignee's own board, or for whoever gave it, the employee's board in
 *    Assign Task; both open the task's details
 */
export function taskNotificationLink(
  task: { id: string; workflowStep?: string | null; step?: string | null; assignedTo: string | null },
  recipientId: string | null
): string {
  const step = task.workflowStep ?? task.step ?? null;
  if (step && STEP_RULES[step]) return `/production/tasks/${task.id}`;
  if (step) return `/tasks?task=${task.id}`;
  if (!task.assignedTo || task.assignedTo === recipientId) return `/my-tasks?task=${task.id}`;
  return `/tasks/team?user=${task.assignedTo}&task=${task.id}`;
}

/** A lead notification: one lead opens that lead; several open the recipient's lead list */
export function leadNotificationLink(leadId?: string | null): string {
  return leadId ? `/crm/leads?lead=${leadId}` : '/crm/leads';
}
