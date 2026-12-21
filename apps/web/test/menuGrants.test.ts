import { beforeEach, describe, expect, it } from 'vitest';
import { roles } from '../src/server/db/schema';
import { invalidateRoleCache } from '../src/server/erp/context';
import { MENU_API, menuPagesFor } from '../src/server/lib/menuApi';
import { NAV_PAGES, navSlug } from '../src/lib/navPages';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';

/**
 * Ticking a page under "Menu" in Roles & Permissions makes it work for any role: the requests the page makes
 * load for an Ads Team member given only that tick, and nothing else opens with it.
 */
describe('Menu ticks open their pages for any role', () => {
  let ads: Actor;

  const tick = async (permissions: string[]) => {
    await db.insert(roles).values({ name: 'Ads Team', slug: 'ADS_TEAM', permissions }).onConflictDoUpdate({ target: roles.slug, set: { permissions } });
    invalidateRoleCache();
  };

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    ads = await actingAsRole('ADS_TEAM', { name: 'Adarsh' });
  });

  /** One request each page makes when it opens */
  const OPENS: Record<string, string> = {
    '/coordination': '/api/coordination/dashboard',
    '/reports': '/api/reports/project-progress',
    '/team': '/api/dashboard/team',
    '/search': '/api/search?q=asha',
    '/production': '/api/production/me/dashboard',
    '/production/manage': '/api/production/overview',
    '/production/admin': '/api/production/overview',
    '/crm': '/api/crm/reports/dashboard',
    '/crm/leads': '/api/crm/leads',
    '/crm/retargeting': '/api/crm/retargeting',
    '/crm/reorders': '/api/crm/reminders',
    '/crm/calls': '/api/crm/reports/calls',
    '/crm/leaderboard': '/api/crm/reports/leaderboard',
    '/crm/followups-datewise': '/api/crm/reports/followups-datewise',
    '/crm/followups': '/api/crm/reports/followups',
    '/crm/followup-pivot': '/api/crm/reports/followup-pivot',
    '/crm/closed': '/api/crm/reports/closed',
    '/crm/filter': '/api/crm/leads',
    '/crm/bdm-time': '/api/crm/reports/bdm-time',
    '/crm-admin/client-leisure': '/api/crm/reports/client-leisure',
    '/crm-admin/lead-summary': '/api/crm/reports/lead-summary',
    '/crm-admin/source-summary': '/api/crm/reports/source-summary',
    '/crm-admin/lost': '/api/crm/reports/lost',
    '/crm-admin/lost-analysis': '/api/crm/reports/lost-analysis',
    '/crm-admin/actual-vs-fb': '/api/crm/reports/actual-vs-fb',
    '/crm-admin/integrations': '/api/integrations/sources',
    '/crm-admin/communication': '/api/calls/devices',
    '/crm-admin/imports': '/api/integrations/imports',
    '/crm-admin/verify': '/api/integrations/imports',
    '/crm-admin/bdm-status': '/api/crm/reports/bdm-status',
    '/crm-admin/targets': '/api/crm/reports/weekly-targets',
    '/crm-admin/whatsapp': '/api/crm/reports/whatsapp-log',
    '/crm-admin/old-crm': '/api/crm/archive',
    '/clients': '/api/clients',
    '/content-calendar': '/api/content-calendar',
    '/ads': '/api/ad-campaigns',
    '/marketing': '/api/ad-campaigns/dashboard',
    '/hr/divisions': '/api/masters/divisions',
    '/hr/salaries': '/api/hr/salaries',
    '/config/categories': '/api/masters/categories?level=main',
    '/config/sub-categories': '/api/masters/categories?level=sub',
    '/users': '/api/users',
  };

  it('lists only real sidebar pages', () => {
    const pages = new Set(NAV_PAGES.map(([href]) => href));
    for (const href of Object.keys(MENU_API)) expect(pages.has(href), href).toBe(true);
    expect(menuPagesFor('GET', '/crm/reports/lead-summary')).toEqual(['nav.crm_admin.lead_summary']);
    expect(menuPagesFor('DELETE', '/crm/leads/abc')).toEqual([]);
  });

  it('opens each ticked page, and only that page', async () => {
    const failures: string[] = [];
    for (const [page, url] of Object.entries(OPENS)) {
      await tick([navSlug(page)]);
      const res = await as(ads).get(url);
      if ([401, 403].includes(res.status) || res.status >= 500) failures.push(`${page}: ${url} → ${res.status}`);
      // The tick alone opens the page's BDM list when it uses one
      if (MENU_API[page].some(([, re]) => re.test('/crm/bdms'))) {
        const bdms = await as(ads).get('/api/crm/bdms');
        if (bdms.status !== 200) failures.push(`${page}: BDM list → ${bdms.status}`);
      }
    }
    expect(failures).toEqual([]);

    // A tick for one report does not open another
    await tick([navSlug('/crm-admin/lead-summary')]);
    await as(ads).get('/api/crm/reports/lead-summary').expect(200);
    await as(ads).get('/api/crm/reports/lost-analysis').expect(403);
    await as(ads).get('/api/hr/salaries').expect(403);
  });

  it('keeps the CRM admin reports closed without the tick', async () => {
    await tick([]);
    for (const url of ['/api/crm/reports/lead-summary', '/api/crm/reports/whatsapp-log', '/api/integrations/sources', '/api/hr/salaries', '/api/crm/bdms']) {
      const res = await as(ads).get(url);
      expect(res.status, url).toBe(403);
    }
  });

  it('never stands in for a permission of its own', async () => {
    await tick([navSlug('/crm/leads')]);
    await as(ads).get('/api/crm/leads').expect(200);
    const id = '00000000-0000-4000-8000-000000000000';
    await as(ads).post(`/api/crm/leads/${id}/assign`).send({ userId: id }).expect(403);
    await as(ads).delete(`/api/crm/leads/${id}`).expect(403);
    await as(ads).post('/api/crm/transfer').send({}).expect(403);
    await as(ads).post('/api/crm/retargeting/allot').send({}).expect(403);
  });
});
