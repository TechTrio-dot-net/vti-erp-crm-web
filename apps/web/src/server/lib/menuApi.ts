import type { NextFunction, Request, Response } from 'express';
import { navSlug } from '../../lib/navPages';
import { isUuid } from './http';
import { loadAuthUser, verifyAccessToken, type AuthRequest } from './auth';
import { permissionsForRoles } from '../erp/context';

/**
 * A page ticked under "Menu" in Admin → Roles & Permissions opens the requests that page makes, whatever role the
 * person holds: tick "Lead Weekly Summary" for the Ads Team and the report loads for them.
 *
 * Each page lists its requests below (method, then a pattern on the path after /api). A request on that list from
 * someone whose role has the page ticked gets a menu grant (req.menuGrant, the pages): a role check that would refuse it lets
 * it through as the narrowest built-in role that passes (see actAs in lib/auth.ts), so the page shows what that
 * role sees. It never stands in for Super Admin, and never for a permission of its own (assigning or deleting
 * leads, lead transfer, campaign rules…), which stay with their own ticks.
 *
 * Pages that limit menu-only users to their own work (Projects, Task Board, Time Tracking) do that themselves
 * (lib/menuAccess.ts) and are not listed. A new sidebar page that checks roles needs a line here; so does a new
 * permission whose page reads data behind a role check (PERMISSION_API below).
 */
type Rule = [method: 'GET' | '*' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: RegExp];

const report = (name: string): Rule => ['GET', new RegExp(`^/crm/reports/${name}(/|$)`)];
const CLICK_TO_CALL: Rule = ['POST', /^\/calls\/click-to-call$/];
const BDM_LIST: Rule = ['GET', /^\/crm\/bdms$/];

export const MENU_API: Record<string, Rule[]> = {
  '/coordination': [['GET', /^\/coordination\//], ['*', /^\/coordination\/quotations\//], ['*', /^\/projects(\/|$)/], BDM_LIST],
  '/dashboard': [['GET', /^\/dashboard(\/|$)/]],
  '/assistant': [['*', /^\/assistant\//]],
  '/reports': [['GET', /^\/reports\//]],
  '/team': [['GET', /^\/dashboard\/team$/]],
  '/search': [['GET', /^\/search$/]],
  '/production': [['GET', /^\/production\/me\//], ['*', /^\/production\/files\//]],
  '/production/manage': [['*', /^\/production\//], ['*', /^\/projects(\/|$)/], BDM_LIST],
  '/production/admin': [['GET', /^\/production\/overview$/], ['*', /^\/production\/files\//]],

  '/crm': [report('dashboard'), report('status-overview'), BDM_LIST],
  '/crm/leads': [['GET', /^\/crm\/leads(\/[^/]+)?$/], ['GET', /^\/crm\/leads\/interested-days$/], ['POST', /^\/crm\/leads$/], ['PATCH', /^\/crm\/leads\/[^/]+$/], CLICK_TO_CALL, BDM_LIST],
  '/crm/retargeting': [['GET', /^\/crm\/retargeting(\/leads)?$/], BDM_LIST],
  '/crm/reorders': [['*', /^\/crm\/reminders(\/action)?$/], CLICK_TO_CALL, BDM_LIST],
  '/crm/calls': [['GET', /^\/calls$/], report('calls'), ['POST', /^\/calls\/[^/]+\/create-lead$/], ['*', /^\/calls\/[^/]+\/recording(\/transcribe)?$/], ['*', /^\/calls\/idle-reason$/], BDM_LIST],
  '/crm/leaderboard': [report('leaderboard'), BDM_LIST],
  '/crm/followups-datewise': [report('followups-datewise'), CLICK_TO_CALL, BDM_LIST],
  '/crm/followups': [report('followups'), CLICK_TO_CALL, BDM_LIST],
  '/crm/followup-pivot': [report('followup-pivot'), BDM_LIST],
  '/crm/closed': [report('closed'), BDM_LIST],
  '/crm/filter': [['GET', /^\/crm\/leads(\/[^/]+)?$/], BDM_LIST],
  '/crm/bdm-time': [report('bdm-time'), BDM_LIST],

  '/crm-admin/client-leisure': [report('client-leisure'), ['*', /^\/calls\/[^/]+\/recording(\/transcribe)?$/], BDM_LIST],
  '/crm-admin/lead-summary': [report('lead-summary'), ['GET', /^\/masters\/divisions$/], ['POST', /^\/crm\/bdms\/[^/]+\/(start|stop)$/], BDM_LIST],
  '/crm-admin/source-summary': [report('source-summary'), BDM_LIST],
  '/crm-admin/lost': [report('lost'), BDM_LIST],
  '/crm-admin/lost-analysis': [report('lost-analysis'), BDM_LIST],
  '/crm-admin/actual-vs-fb': [report('actual-vs-fb'), BDM_LIST],
  '/crm-admin/meta-ads': [report('meta-ads'), ['*', /^\/crm\/reports\/meta-ads(\/|$)/], BDM_LIST],
  '/crm-admin/integrations': [['*', /^\/integrations\/sources(\/|$)/], BDM_LIST],
  '/crm-admin/communication': [['GET', /^\/integrations\/health$/], ['*', /^\/calls\/devices(\/|$)/], BDM_LIST],
  '/crm-admin/imports': [['GET', /^\/integrations\/(sources|imports)$/], ['POST', /^\/integrations\/imports\/[^/]+\/(retry|ignore)$/], BDM_LIST],
  '/crm-admin/verify': [['GET', /^\/integrations\/(sources|imports)$/], ['POST', /^\/integrations\/imports\/[^/]+\/(retry|ignore)$/], BDM_LIST],
  '/crm-admin/bdm-status': [report('bdm-status'), BDM_LIST],
  '/crm-admin/targets': [report('weekly-targets'), BDM_LIST],
  '/crm-admin/whatsapp': [report('whatsapp-log'), BDM_LIST],
  '/crm-admin/old-crm': [['GET', /^\/crm\/archive(\/|$)/], BDM_LIST],

  '/clients': [['*', /^\/clients(\/|$)/], ['*', /^\/projects(\/|$)/]],
  '/content-calendar': [['*', /^\/content-calendar(\/|$)/], ['GET', /^\/projects$/]],
  '/ads': [['*', /^\/ad-campaigns(\/|$)/], ['GET', /^\/projects$/]],
  '/marketing': [['GET', /^\/ad-campaigns\/dashboard$/], ['GET', /^\/content-calendar\/summary$/]],

  '/hr/divisions': [['*', /^\/masters\/divisions(\/|$)/]],
  '/hr/salaries': [['*', /^\/hr\/salaries(\/|$)/], BDM_LIST],
  '/config/categories': [['*', /^\/masters\/categories(\/|$)/]],
  '/config/sub-categories': [['*', /^\/masters\/categories(\/|$)/]],
  '/config/download-db': [['GET', /^\/exports(\/|$)/]],
  '/users': [['*', /^\/users(\/|$)/]],
};

/** The menu pages (nav.* slugs) whose requests include this one */
/**
 * Other permissions in Roles & Permissions whose pages load data behind a role check: the permission opens these
 * requests the same way a menu tick does. (Most permissions are checked where they are used and need no line here.)
 */
export const PERMISSION_API: Record<string, Rule[]> = {
  'reports.view': [['GET', /^\/reports\//]],
  'masters.bdm': [BDM_LIST, ['POST', /^\/crm\/bdms\/[^/]+\/(start|stop)$/]],
};

const matches = (rules: Rule[], method: string, path: string) => rules.some(([m, re]) => (m === '*' || m === method) && re.test(path));

/** The ticks (menu pages as nav.* slugs, and permissions) that open this request */
export function menuPagesFor(method: string, path: string): string[] {
  const slugs: string[] = [];
  for (const [href, rules] of Object.entries(MENU_API)) if (matches(rules, method, path)) slugs.push(navSlug(href));
  for (const [slug, rules] of Object.entries(PERMISSION_API)) if (matches(rules, method, path)) slugs.push(slug);
  return slugs;
}

/** The ticked pages (nav.* slugs) the request belongs to; unset when none */
export type MenuRequest = AuthRequest & { menuGrant?: string[] };

/** Sets req.menuGrant when the request belongs to a page the person's roles have ticked (see the file comment) */
export async function menuGrant(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const slugs = menuPagesFor(req.method, req.path);
    if (!slugs.length) return next();
    const header = req.headers.authorization;
    const payload = header?.startsWith('Bearer ') ? verifyAccessToken(header.slice(7)) : null;
    if (!payload || !isUuid(payload.userId)) return next();
    const user = await loadAuthUser(payload.userId);
    if (!user?.isActive) return next();
    const { permissions } = await permissionsForRoles(user.roles);
    const granted = slugs.filter((slug) => permissions.includes(slug));
    if (granted.length) (req as MenuRequest).menuGrant = granted;
    next();
  } catch (err) {
    next(err);
  }
}
