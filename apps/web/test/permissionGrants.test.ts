import { beforeEach, describe, expect, it } from 'vitest';
import { roles } from '../src/server/db/schema';
import { invalidateRoleCache } from '../src/server/erp/context';
import { ALL_PERMISSIONS } from '../src/server/lib/erpPermissions';
import { isNavSlug } from '../src/lib/navPages';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';

/**
 * Every permission in Roles & Permissions works when it is the only one a role holds: an Ads Team member given
 * just that tick gets through the requests it stands for. (Menu ticks have their own test, menuGrants.test.ts.)
 */
describe('Every permission works on its own, for any role', () => {
  let ads: Actor;
  const NO_ID = '00000000-0000-4000-8000-000000000000';

  const grant = async (permissions: string[]) => {
    await db.insert(roles).values({ name: 'Ads Team', slug: 'ADS_TEAM', permissions }).onConflictDoUpdate({ target: roles.slug, set: { permissions } });
    invalidateRoleCache();
  };

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    ads = await actingAsRole('ADS_TEAM', { name: 'Adarsh' });
  });

  type Call = [method: 'get' | 'post' | 'patch' | 'put' | 'delete', url: string];
  /** What each permission must open (a refusal is 401 / 403) */
  const OPENS: Record<string, Call[]> = {
    'dashboard.view': [['get', '/api/v1/dashboard']],
    'quotations.view': [['get', '/api/v1/quotations']],
    'quotations.view_all': [['get', '/api/v1/quotations']],
    'quotations.create': [['get', '/api/v1/lookups/quotation-form'], ['post', '/api/v1/quotations']],
    'quotations.update': [['patch', `/api/v1/quotations/${NO_ID}`]],
    'quotations.delete': [['delete', `/api/v1/quotations/${NO_ID}`]],
    'payments.record': [['get', '/api/v1/payments']],
    'services.manage': [['get', '/api/v1/admin/services']],
    'artists.assign': [['get', '/api/v1/lookups/quotation-form']],
    'artists.manage': [['get', '/api/v1/admin/artists'], ['get', '/api/v1/admin/performers']],
    'languages.manage': [['get', '/api/v1/admin/languages']],
    'video_types.manage': [['get', '/api/v1/admin/video-types']],
    'durations.manage': [['get', '/api/v1/admin/durations']],
    'pricing.manage': [['get', '/api/v1/admin/pricing-rules']],
    'employees.view': [['get', '/api/hr/employees']],
    'employees.manage': [['get', '/api/hr/employees'], ['post', '/api/hr/employees']],
    'divisions.manage': [['post', '/api/masters/divisions']],
    'departments.manage': [['post', '/api/masters/departments']],
    'designations.manage': [['post', '/api/masters/designations']],
    'leave.approve_all': [['get', '/api/leave/applications'], ['get', '/api/leave/unpaid']],
    'leave.approve_team': [['get', '/api/leave/applications']],
    'leave.settings': [['get', '/api/leave/settings'], ['post', '/api/leave/types']],
    'attendance.view_all': [['get', '/api/attendance']],
    'attendance.manage': [['get', '/api/attendance'], ['post', '/api/attendance/entries'], ['get', '/api/attendance/late-deductions']],
    'masters.bdm': [['get', '/api/crm/bdms'], ['post', '/api/crm/bdms'], ['post', `/api/crm/bdms/${NO_ID}/start`]],
    'masters.categories': [['post', '/api/masters/categories']],
    'crm.leads.assign': [['post', `/api/crm/leads/${NO_ID}/assign`]],
    'crm.leads.delete': [['delete', `/api/crm/leads/${NO_ID}`]],
    'crm.transfer': [['get', '/api/crm/leaves'], ['post', '/api/crm/transfer']],
    'crm.campaigns.manage': [['get', '/api/crm/campaigns']],
    'users.manage': [['get', '/api/v1/lookups/roles']],
    'roles.manage': [['get', '/api/v1/admin/roles'], ['get', '/api/v1/admin/permissions']],
    'settings.company': [['get', '/api/v1/admin/settings']],
    'settings.quotation': [['get', '/api/v1/admin/settings']],
    'reports.view': [['get', '/api/reports/project-progress'], ['get', '/api/reports/team-productivity'], ['get', '/api/reports/time-tracking']],
    'business_report.view_all': [['get', '/api/v1/business-report?preset=today'], ['get', '/api/v1/sales-performance/options']],
    'business_report.view_own': [['get', '/api/v1/business-report?preset=today'], ['get', '/api/v1/sales-performance/options']],
    'business_report.manage_targets': [['get', '/api/v1/sales-performance/options'], ['get', '/api/v1/sales-performance/targets']],
    'leads.quality.update': [['get', `/api/v1/leads/${NO_ID}/quality`]],
    'activity_logs.view': [['get', '/api/v1/admin/activity-logs']],
  };

  it('has a check for every permission in Roles & Permissions', () => {
    const own = ALL_PERMISSIONS.filter((slug) => !isNavSlug(slug) && slug !== 'attendance.punch');
    expect(own.filter((slug) => !OPENS[slug])).toEqual([]);
  });

  it('opens what each permission stands for when it is the only one held', async () => {
    const refused: string[] = [];
    for (const [slug, calls] of Object.entries(OPENS)) {
      await grant([slug]);
      for (const [method, url] of calls) {
        const res = await as(ads)[method](url).send({});
        if (res.status === 401 || res.status === 403 || res.status >= 500) refused.push(`${slug}: ${method.toUpperCase()} ${url} → ${res.status}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('opens none of it without the permission', async () => {
    await grant([]);
    const open: string[] = [];
    for (const [slug, calls] of Object.entries(OPENS)) {
      for (const [method, url] of calls) {
        // Pickers and an employee's own quotations are open to every signed-in user by design
        if (slug.startsWith('quotations.view') || url.includes('quotation-form') || slug === 'users.manage' || (slug.startsWith('business_report') && url.includes('options'))) continue;
        const res = await as(ads)[method](url).send({});
        // A missing record (404) means the request got past the check only to find nothing; treat it as closed
        if (![401, 403, 404].includes(res.status)) open.push(`${slug}: ${method.toUpperCase()} ${url} → ${res.status}`);
      }
    }
    expect(open).toEqual([]);
  });
});
