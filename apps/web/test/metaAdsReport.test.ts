import { beforeEach, describe, expect, it } from 'vitest';
import { adInsights, leads } from '../src/server/db/schema';
import { actingAsRole, as, db, resetDb } from './harness';

/**
 * Meta Ads report: spend and CRM outcomes meet on Meta's campaign id, so renaming a campaign in Meta
 * does not split it in two, and leads that only ever carried a campaign name still count.
 */
describe('Meta Ads report', () => {
  const FROM = '2026-12-01';
  const TO = '2026-12-22';
  const at = (day: string) => new Date(`${day}T05:30:00.000Z`); // 11:00 IST

  beforeEach(resetDb);

  it('keeps a renamed campaign as one row and still counts name-only leads', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    await db.insert(adInsights).values([
      { date: '2026-12-02', accountId: 'act_1', campaignId: '111', campaignName: 'Old Name', adId: 'a1', spend: 100, leads: 1, currency: 'INR' },
      { date: '2026-12-10', accountId: 'act_1', campaignId: '111', campaignName: 'New Name', adId: 'a1', spend: 150, leads: 2, currency: 'INR' },
    ]);
    await db.insert(leads).values([
      // Imported since leads carry the campaign id
      { companyName: 'with-id', campaign: 'New Name', metaCampaignId: '111', stage: 'WON', estimatedValue: 1000, createdAt: at('2026-12-11') },
      // Historic: only the name, under the campaign's old and new names
      { companyName: 'old-name', campaign: 'Old Name', stage: 'AWARENESS', createdAt: at('2026-12-03') },
      { companyName: 'new-name', campaign: 'New Name', stage: 'AWARENESS', createdAt: at('2026-12-12') },
      // Never attributable: the sheet wrote a Facebook error into the campaign column
      { companyName: 'junk', campaign: '(#200) Requires permission', stage: 'AWARENESS', createdAt: at('2026-12-13') },
    ]);

    const { body } = await as(admin).get(`/api/crm/reports/meta-ads?from=${FROM}&to=${TO}`).expect(200);

    expect(body.rows).toHaveLength(2);
    // One row for campaign 111, labelled with its most recent name, holding all three of its leads
    expect(body.rows[0]).toMatchObject({ campaign: 'New Name', campaignId: '111', spend: 250, leads: 3, won: 1, revenue: 1000 });
    // The unattributable lead is still reported, with no spend against it
    expect(body.rows[1]).toMatchObject({ campaign: '(#200) Requires permission', campaignId: null, spend: 0, leads: 1 });
  });

  it('reports spend and leads day by day, including days with only one of the two', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    await db.insert(adInsights).values([
      { date: '2026-12-02', accountId: 'act_1', campaignId: '111', campaignName: 'C', adId: 'a1', spend: 100, impressions: 500, clicks: 25 },
    ]);
    await db.insert(leads).values([
      { companyName: 'same-day', campaign: 'C', metaCampaignId: '111', stage: 'WON', createdAt: at('2026-12-02') },
      { companyName: 'later-day', campaign: 'C', metaCampaignId: '111', stage: 'AWARENESS', createdAt: at('2026-12-05') },
    ]);

    const { body } = await as(admin).get(`/api/crm/reports/meta-ads?from=${FROM}&to=${TO}`).expect(200);

    expect(body.daily).toEqual([
      { date: '2026-12-02', spend: 100, impressions: 500, clicks: 25, leads: 1, interested: 0, won: 1 },
      // A day with leads but no spend still appears, so a gap in the spend pull is visible
      { date: '2026-12-05', spend: 0, impressions: 0, clicks: 0, leads: 1, interested: 0, won: 0 },
    ]);
  });

  it('breaks a campaign down by ad, and says how many leads no ad can account for', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    await db.insert(adInsights).values([
      { date: '2026-12-02', accountId: 'act_1', campaignId: '111', campaignName: 'C', adsetId: 's1', adsetName: 'Adset One', adId: 'a1', adName: 'Ad One', spend: 100, impressions: 500, clicks: 25 },
      { date: '2026-12-03', accountId: 'act_1', campaignId: '111', campaignName: 'C', adsetId: 's1', adsetName: 'Adset One', adId: 'a2', adName: 'Ad Two', spend: 40, impressions: 100, clicks: 4 },
      // Another campaign's ad must not leak into this breakdown
      { date: '2026-12-03', accountId: 'act_1', campaignId: '222', campaignName: 'Other', adId: 'z9', adName: 'Other Ad', spend: 999 },
    ]);
    await db.insert(leads).values([
      { companyName: 'from-ad-one', campaign: 'C', metaCampaignId: '111', metaAdId: 'a1', stage: 'WON', estimatedValue: 500, createdAt: at('2026-12-02') },
      { companyName: 'also-ad-one', campaign: 'C', metaCampaignId: '111', metaAdId: 'a1', stage: 'AWARENESS', createdAt: at('2026-12-02') },
      // Imported before ad ids were stored: counted on the campaign, but attributable to no ad
      { companyName: 'no-ad-id', campaign: 'C', metaCampaignId: '111', stage: 'AWARENESS', createdAt: at('2026-12-04') },
    ]);

    const { body } = await as(admin)
      .get(`/api/crm/reports/meta-ads/breakdown?campaignId=111&from=${FROM}&to=${TO}`)
      .expect(200);

    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({ adId: 'a1', adName: 'Ad One', adsetName: 'Adset One', spend: 100, leads: 2, won: 1, revenue: 500 });
    expect(body.rows[1]).toMatchObject({ adId: 'a2', adName: 'Ad Two', spend: 40, leads: 0 });
    expect(body.unattributedLeads).toBe(1);
  });

  it('counts name-only leads as unattributed, so ad rows showing zero are explained', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    await db.insert(adInsights).values([
      { date: '2026-12-02', accountId: 'act_1', campaignId: '111', campaignName: 'C', adsetId: 's1', adsetName: 'Adset One', adId: 'a1', adName: 'Ad One', spend: 100 },
    ]);
    // Every lead predates the id columns: matched to the campaign by name only, and to no ad at all
    await db.insert(leads).values([
      { companyName: 'old-1', campaign: 'C', stage: 'AWARENESS', createdAt: at('2026-12-02') },
      { companyName: 'old-2', campaign: 'C', stage: 'AWARENESS', createdAt: at('2026-12-03') },
    ]);

    const { body } = await as(admin)
      .get(`/api/crm/reports/meta-ads/breakdown?campaignId=111&from=${FROM}&to=${TO}`)
      .expect(200);

    expect(body.rows[0]).toMatchObject({ adId: 'a1', leads: 0 });
    expect(body.unattributedLeads).toBe(2);
  });

  it('refuses a breakdown with no campaign', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    await as(admin).get(`/api/crm/reports/meta-ads/breakdown?from=${FROM}&to=${TO}`).expect(400);
  });
});
