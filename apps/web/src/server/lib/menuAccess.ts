import type { NextFunction, Response } from 'express';
import { actAs, areaOf, type AuthRequest } from './auth';
import { hasPermission, type Action, type Resource } from './permissions';
import { permissionsForRoles } from '../erp/context';

/**
 * Pages ticked under "Menu" in Admin → Roles & Permissions (nav.* slugs) also open the API behind them,
 * but only for the user's own work: a role that reaches Projects, Tasks or Time Tracking through its
 * menu grant alone (production staff, custom roles) sees the tasks assigned to it, the projects it has
 * work on and its own time. Roles the built-in matrix (lib/permissions.ts) already allows keep their access.
 */

export type ScopedRequest = AuthRequest & { ownWorkOnly?: boolean };

/** Whether any of the roles holds the menu permission, e.g. nav.tasks */
export async function hasMenuGrant(roles: string[], slug: string): Promise<boolean> {
  const { permissions } = await permissionsForRoles(roles);
  return permissions.includes(slug);
}

/** The built-in permission, or else the menu grant, which limits the request to the user's own work */
export function requireAccessOrMenu(resource: Resource, action: Action, menuSlug: string) {
  return async (req: ScopedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }
    if (actAs(req, (role) => hasPermission(role, resource, action), areaOf(resource))) return next();
    try {
      if (await hasMenuGrant(req.user.roles, menuSlug)) {
        req.ownWorkOnly = true;
        return next();
      }
    } catch (err) {
      return next(err);
    }
    res.status(403).json({ message: 'Forbidden: insufficient permissions' });
  };
}

// ─── Tasks ───────────────────────────────────────────────────────────────────────────────────────────────

/** Who sees every task and creates, assigns and deletes them; everybody else works the tasks given to them */
export const TASK_MANAGER_ROLES = ['SUPER_ADMIN', 'MANAGEMENT', 'ADMIN', 'VTI_ADMIN', 'PROJECT_MANAGER', 'VTI_COORDINATION', 'COORDINATION'];
export const canManageTasks = (role: string | undefined): boolean => !!role && TASK_MANAGER_ROLES.includes(role);

/**
 * Task access: managers see and change every task; a client keeps the portal view of their projects (the
 * built-in matrix); anyone else whose role reaches tasks (the matrix or the Tasks menu grant) sees and
 * moves only the tasks assigned to them.
 */
export function requireTaskAccess(action: 'read' | 'update') {
  return async (req: ScopedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }
    const role = req.user.role;
    if (actAs(req, canManageTasks)) return next();
    if (role === 'CLIENT') {
      if (hasPermission(role, 'tasks', action)) return next();
      res.status(403).json({ message: 'Forbidden: insufficient permissions' });
      return;
    }
    try {
      if (actAs(req, (held) => hasPermission(held, 'tasks', 'read')) || (await hasMenuGrant(req.user.roles, 'nav.tasks'))) {
        req.ownWorkOnly = true;
        return next();
      }
    } catch (err) {
      return next(err);
    }
    res.status(403).json({ message: 'Forbidden: insufficient permissions' });
  };
}

/** Roles whose Projects page lists every project (the rest see only projects they have work on) */
const MEMBER_SCOPED_PROJECT_ROLES = ['DEVELOPER', 'DESIGNER', 'TEAM_MEMBER', 'MARKETING', 'SUPPORT', 'SALES', 'CLIENT'];
export const seesAllProjects = (role: string): boolean =>
  canManageTasks(role) || (hasPermission(role, 'projects', 'read') && !MEMBER_SCOPED_PROJECT_ROLES.includes(role));

/** Assigning and deleting tasks, and handing tasks to other people */
export function requireTaskManager(req: ScopedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ message: 'Not authenticated' });
    return;
  }
  if (!actAs(req, canManageTasks)) {
    res.status(403).json({ message: 'Only admins, project managers and coordination can create or assign tasks' });
    return;
  }
  next();
}
