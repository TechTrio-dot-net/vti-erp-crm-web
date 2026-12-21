import { beforeEach, describe, it } from 'vitest';
import { roles } from '../src/server/db/schema';
import { actingAsRole, as, db, resetDb, seedTestCatalog, type Actor } from './harness';

/**
 * A role outside the sales CRM (Ads Team) given CRM permissions in Roles & Permissions reaches exactly the CRM
 * pages those permissions cover, and nothing else of the CRM.
 */
describe('CRM pages granted by permission', () => {
  let ads: Actor;

  const grant = (permissions: string[]) =>
    db
      .insert(roles)
      .values({ name: 'Ads Team', slug: 'ADS_TEAM', permissions })
      .onConflictDoUpdate({ target: roles.slug, set: { permissions } });

  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
    ads = await actingAsRole('ADS_TEAM', { name: 'Adarsh' });
  });

  it('keeps Ads Team out of the CRM without the permissions', async () => {
    await grant([]);
    await as(ads).get('/api/crm/campaigns').expect(403);
    await as(ads).get('/api/crm/leaves').expect(403);
    await as(ads).get('/api/crm/bdms').expect(403);
  });

  it('opens campaign rules and lead transfer to Ads Team once granted, but not the rest of the CRM', async () => {
    await grant(['crm.campaigns.manage', 'crm.transfer', 'crm.leads.assign']);
    await as(ads).get('/api/crm/campaigns').expect(200);
    await as(ads).get('/api/crm/bdms').expect(200);
    await as(ads).get('/api/crm/leaves').expect(200);
    await as(ads).get('/api/crm/assignments').expect(200);
    await as(ads).get('/api/crm/leads').expect(403);
    await as(ads).delete('/api/crm/leads/00000000-0000-0000-0000-000000000000').expect(403);
  });

  it('grants only what is ticked', async () => {
    await grant(['crm.campaigns.manage']);
    await as(ads).get('/api/crm/campaigns').expect(200);
    await as(ads).get('/api/crm/leaves').expect(403);
    await as(ads).post('/api/crm/transfer').send({}).expect(403);
  });
});
