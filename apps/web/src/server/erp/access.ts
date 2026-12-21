import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { actAs, type AuthRequest } from '../lib/auth';
import { loadErpUser } from './context';

/**
 * For the role-based screens (HR, masters): allowed when a role of the user is one of `roles`, or their
 * roles grant `permission` in Roles & Permissions. Runs after authMiddleware.
 */
export function roleOrPermission(roles: string[], permission: string): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = (req as AuthRequest).user;
      if (!user) {
        res.status(401).json({ message: 'Not authenticated' });
        return;
      }
      // A permission of its own: a ticked menu page never stands in for it
      if (actAs(req as AuthRequest, (role) => roles.includes(role), 'work', { menu: false })) return next();
      const erp = await loadErpUser(user.id);
      if (erp?.can(permission)) return next();
      res.status(403).json({ message: 'Forbidden' });
    } catch (err) {
      next(err);
    }
  };
}
