import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../db/index';
import { users } from '../db/schema';
import { isUuid } from './http';
import { hasPermission, Resource, Action, ReportPermission } from './permissions';
import { actingRole, rolesByArea, rolesOf, type RoleArea } from '../../lib/roles';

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
  | 'TEAM_MEMBER' // Legacy - treat as DEVELOPER for permissions
  | 'CLIENT';

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET!;
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET!;
const ACCESS_EXP = '15m';
const REFRESH_EXP = '7d';

export interface JwtPayload {
  userId: string;
  role: Role;
  clientId?: string;
}

/** A verified token: the payload plus its issue time */
export type VerifiedToken = JwtPayload & { iat: number; iatMs?: number };

// `iat` counts whole seconds, too coarse to tell a replacement token minted in the same second as a
// session cutoff from the tokens that cutoff ends, so tokens also carry a millisecond issue time.
const withIssueTime = (payload: JwtPayload) => ({ userId: payload.userId, role: payload.role, clientId: payload.clientId, iatMs: Date.now() });

export function signAccessToken(payload: JwtPayload): string {
  return jwt.sign(withIssueTime(payload), ACCESS_SECRET, { expiresIn: ACCESS_EXP });
}

export function signRefreshToken(payload: JwtPayload): string {
  return jwt.sign(withIssueTime(payload), REFRESH_SECRET, { expiresIn: REFRESH_EXP });
}

export function verifyAccessToken(token: string): VerifiedToken | null {
  try {
    return jwt.verify(token, ACCESS_SECRET) as VerifiedToken;
  } catch {
    return null;
  }
}

export function verifyRefreshToken(token: string): VerifiedToken | null {
  try {
    return jwt.verify(token, REFRESH_SECRET) as VerifiedToken;
  } catch {
    return null;
  }
}

/** Whether a token predates the user's session cutoff (set on password or role change and deactivation) */
export function isIssuedBeforeCutoff(token: Pick<VerifiedToken, 'iat' | 'iatMs'>, cutoff: Date | null | undefined): boolean {
  if (!cutoff) return false;
  return (token.iatMs ?? token.iat * 1000) < cutoff.getTime();
}

export interface AuthRequest extends Request {
  /**
   * `role` is the role this request acts as: the widest one held, until a guard below picks the one that lets the
   * request in. `mainRole` is who the person is (leave, attendance); `roles` is everything they hold.
   */
  user?: { id: string; role: Role; mainRole: Role; roles: string[]; clientId?: string };
}

// Every authenticated request needs the user's current role/active flag. Caching it briefly saves a
// database round-trip per request; writes to a user call invalidateAuthUser() so changes apply at once
// on this instance (other instances pick them up within the TTL).
type AuthUser = Omit<NonNullable<AuthRequest['user']>, 'role'> & { isActive: boolean; tokensValidFrom: Date | null };
const AUTH_CACHE_TTL_MS = 30_000;
const authCache = new Map<string, { user: AuthUser | null; expires: number }>();

export function invalidateAuthUser(userId?: string): void {
  if (userId) authCache.delete(userId);
  else authCache.clear();
}

export async function loadAuthUser(userId: string): Promise<AuthUser | null> {
  const cached = authCache.get(userId);
  if (cached && cached.expires > Date.now()) return cached.user;

  const [row] = await db
    .select({ id: users.id, role: users.role, extraRoles: users.extraRoles, clientId: users.clientId, isActive: users.isActive, tokensValidFrom: users.tokensValidFrom })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const user = row
    ? { id: row.id, mainRole: row.role, roles: rolesOf(row.role, row.extraRoles), clientId: row.clientId ?? undefined, isActive: row.isActive, tokensValidFrom: row.tokensValidFrom }
    : null;

  if (authCache.size > 5_000) authCache.clear();
  authCache.set(userId, { user, expires: Date.now() + AUTH_CACHE_TTL_MS });
  return user;
}

export async function authMiddleware(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    res.status(401).json({ message: 'Not authenticated' });
    return;
  }

  const payload = verifyAccessToken(token);
  // Tokens issued before the Postgres migration carry Mongo ObjectIds — force a fresh login
  if (!payload || !isUuid(payload.userId)) {
    res.status(401).json({ message: 'Invalid or expired token' });
    return;
  }

  let user: AuthUser | null;
  try {
    user = await loadAuthUser(payload.userId);
  } catch (err) {
    console.error('[Auth] User lookup failed:', (err as Error).message);
    res.status(503).json({ message: 'Service temporarily unavailable' });
    return;
  }
  if (!user || !user.isActive) {
    res.status(401).json({ message: 'User not found or inactive' });
    return;
  }
  if (isIssuedBeforeCutoff(payload, user.tokensValidFrom)) {
    res.status(401).json({ message: 'Your session has ended. Please sign in again.' });
    return;
  }

  req.user = { id: user.id, role: actingRole(user.roles, 'work') as Role, mainRole: user.mainRole, roles: user.roles, clientId: user.clientId };
  next();
}

/**
 * Finds a held role that passes `test`, widest for the area first, and handles the rest of the request as that
 * role, so its own limits (a BDM's own leads, say) apply. False, changing nothing, when no held role passes.
 */
export function actAs(req: AuthRequest, test: (role: string) => boolean, area: RoleArea = 'work', options: { menu?: boolean } = {}): boolean {
  if (!req.user) return false;
  const role = rolesByArea(req.user.roles, area).find(test) ?? (options.menu !== false ? menuRole(req, test) : undefined);
  if (!role) return false;
  req.user.role = role as Role;
  return true;
}

/**
 * Roles a ticked menu page may stand in as (lib/menuApi.ts), narrowest first. Never Super Admin, a BDM (whose
 * screens show only their own leads) or a client.
 */
const MENU_STAND_INS = ['HR', 'PROJECT_MANAGER', 'VTI_COORDINATION', 'COORDINATION', 'VTI_ADMIN', 'ADMIN', 'MANAGEMENT'];

/** For a request with a menu grant: the narrowest stand-in role that passes `test` */
function menuRole(req: AuthRequest, test: (role: string) => boolean): string | undefined {
  return (req as AuthRequest & { menuGrant?: string[] }).menuGrant?.length ? MENU_STAND_INS.find(test) : undefined;
}

/** The area whose role order a permission-matrix resource follows */
export const areaOf = (resource: Resource): RoleArea =>
  resource === 'projects' || resource === 'ads' || resource === 'marketing' ? resource : 'work';

export function requireRole(...roles: Role[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }
    if (!actAs(req, (role) => (roles as string[]).includes(role))) {
      res.status(403).json({ message: 'Forbidden' });
      return;
    }
    next();
  };
}

export function requireClientProfile(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ message: 'Not authenticated' });
    return;
  }
  if (req.user.role === 'CLIENT' && !req.user.clientId) {
    res.status(403).json({ message: 'Client profile required' });
    return;
  }
  next();
}

export function requirePermission(resource: Resource, action: Action, reportScope?: ReportPermission) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }
    if (!actAs(req, (role) => hasPermission(role, resource, action, reportScope), areaOf(resource))) {
      res.status(403).json({ message: 'Forbidden: insufficient permissions' });
      return;
    }
    next();
  };
}
