import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { canManageTasks } from './menuAccess';
import { BDM_ROLE } from './crm';
import { inBdmProjects } from './scopes';

/**
 * Whose work someone may see, in one place for the task board, project details, search and dashboard counts.
 *
 *  - all:  admins, management, project managers and coordination (TASK_MANAGER_ROLES) see every project, every
 *          deliverable and every task.
 *  - bdm:  a BDM sees the projects of their own clients (as on the Projects page) and the tasks given to them.
 *  - own:  everybody else (developers, script writers, videographers, editors, designers, marketing, custom roles,
 *          and anyone holding several of them) sees only the work assigned to their account: the tasks given to
 *          them, the deliverables those tasks are on, and the projects they hold such a task in. Being in a
 *          department or on a project team never shows them anyone else's work.
 *
 * Enforced in the queries themselves, so changing an id in a URL or request reveals nothing.
 */
export type WorkScope = 'all' | 'bdm' | 'own';

export function workScopeOf(role: string): WorkScope {
  if (canManageTasks(role)) return 'all';
  if (role === BDM_ROLE) return 'bdm';
  return 'own';
}

/** `project column IN (projects where the user holds a task)`; archived tasks don't count */
export function inOwnWorkProjects(column: PgColumn | SQL, userId: string): SQL {
  return sql`${column} IN (SELECT t.project_id FROM tasks t WHERE t.assigned_to = ${userId} AND t.archived_at IS NULL AND t.project_id IS NOT NULL)`;
}

/** Projects the user may open (null: all of them) */
export function visibleProjects(column: PgColumn, actor: { id: string; role: string }): SQL | undefined {
  const scope = workScopeOf(actor.role);
  if (scope === 'all') return undefined;
  if (scope === 'bdm') return sql`(${inBdmProjects(column, actor.id)} OR ${inOwnWorkProjects(column, actor.id)})`;
  return inOwnWorkProjects(column, actor.id);
}

/** Tasks the user may see (null: all of them) */
export function visibleTasks(assignedTo: PgColumn, projectId: PgColumn, actor: { id: string; role: string }): SQL | undefined {
  const scope = workScopeOf(actor.role);
  if (scope === 'all') return undefined;
  if (scope === 'bdm') return sql`(${assignedTo} = ${actor.id} OR ${inBdmProjects(projectId, actor.id)})`;
  return sql`${assignedTo} = ${actor.id}`;
}
