import { generateKeyPairSync } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leadImports, leadSources, leads } from '../src/server/db/schema';
import { logFollowup } from '../src/server/services/followups';
import { leadStatusText, pushLeadStatusToSheet } from '../src/server/services/sheetStatusSync';
import { actingAsRole, db, eq, resetDb, type Actor } from './harness';

/**
 * A BDM's status change is written to the lead's row in its Google Sheet (lead_status column). Google is
 * faked: fetch is stubbed and the service account key is a throwaway one.
 */
describe('Lead status → Google Sheet', () => {
  const SHEET = 'https://docs.google.com/spreadsheets/d/abcdefghijklmnopqrstuvwxyz1234/edit#gid=0';
  let bdm: Actor;
  let leadId: string;
  let sheet: string[][];
  let writes: Array<{ range: string; values: string[][] }>;

  const seedSheetLead = async (externalId: string) => {
    const [source] = await db.insert(leadSources).values({ name: 'Meta sheet', type: 'google_sheet', config: { sheetUrl: SHEET } }).returning();
    const [lead] = await db
      .insert(leads)
      .values({ companyName: 'Asha Traders', phone: '+919876543210', phoneNormalized: '9876543210', assignedTo: bdm.userId })
      .returning();
    await db.insert(leadImports).values({ sourceId: source.id, externalId, status: 'imported', raw: {}, leadId: lead.id });
    return lead.id;
  };

  beforeEach(async () => {
    await resetDb();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    vi.stubEnv('GOOGLE_SERVICE_ACCOUNT_EMAIL', 'crm-sync@test.iam.gserviceaccount.com');
    vi.stubEnv('GOOGLE_PRIVATE_KEY', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writes = [];
    sheet = [
      ['id', 'created_time', 'full_name', 'phone_number', 'lead_status'],
      ['l:111', '2026-12-01', 'Someone Else', 'p:+919000000000', 'CREATED'],
      ['l:222', '2026-12-02', 'Asha', 'p:+919876543210', 'CREATED'],
    ];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'test-token', expires_in: 3600 });
      if (url.includes('values:batchUpdate')) {
        writes.push(...(JSON.parse(String(init!.body)) as { data: typeof writes }).data);
        return json({});
      }
      if (url.includes('/values/')) return json({ range: `'Leads'!A1:E${sheet.length}`, values: sheet });
      if (url.includes('fields=sheets.properties')) return json({ sheets: [{ properties: { sheetId: 0, title: 'Leads' } }] });
      throw new Error(`Unexpected request ${url}`);
    }));
    bdm = await actingAsRole('SALES', { username: 'bdm1' });
    leadId = await seedSheetLead('222');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const leadNow = async () => (await db.select().from(leads).where(eq(leads.id, leadId)))[0];

  it('writes the status the BDM set into the lead_status cell of its row', async () => {
    // Saving the follow-up pushes the new status on its own, right after
    await logFollowup(await leadNow(), bdm.userId, { outcome: 'INTERESTED', statusLabel: 'Interested · sample shared' });
    await vi.waitFor(() => expect(writes).toEqual([{ range: "'Leads'!E3", values: [['Interested · sample shared']] }]));

    writes = [];
    await logFollowup(await leadNow(), bdm.userId, { outcome: 'LOST', lostReason: 'Budget' });
    await vi.waitFor(() => expect(writes).toEqual([{ range: "'Leads'!E3", values: [['Lost - Budget']] }]));

    // Lost again with another reason: the cell shows only the latest one
    writes = [];
    await logFollowup(await leadNow(), bdm.userId, { outcome: 'LOST', lostReason: 'Chose competitor' });
    await vi.waitFor(() => expect(writes).toEqual([{ range: "'Leads'!E3", values: [['Lost - Chose competitor']] }]));
    writes = [];
    await logFollowup(await leadNow(), bdm.userId, { outcome: 'LOST', lostReason: 'Duplicate / invalid' });
    await vi.waitFor(() => expect(writes).toEqual([{ range: "'Leads'!E3", values: [['Lost - Duplicate / invalid']] }]));

    // Pushing again writes the same cell
    writes = [];
    expect(await pushLeadStatusToSheet(leadId)).toEqual({ written: 1 });
    expect(writes).toEqual([{ range: "'Leads'!E3", values: [['Lost - Duplicate / invalid']] }]);
  });

  it('adds a lead_status column when the sheet has none', async () => {
    sheet = sheet.map((r) => r.slice(0, 4));
    await pushLeadStatusToSheet(leadId);
    expect(writes).toEqual([
      { range: "'Leads'!E1", values: [['lead_status']] },
      { range: "'Leads'!E3", values: [['New']] },
    ]);
  });

  it('leaves rows without an id, and does nothing without a service account', async () => {
    const fingerprinted = await seedSheetLead('row:0123456789abcdef01234567');
    expect(await pushLeadStatusToSheet(fingerprinted)).toMatchObject({ written: 0 });
    vi.stubEnv('GOOGLE_SERVICE_ACCOUNT_EMAIL', '');
    expect(await pushLeadStatusToSheet(leadId)).toMatchObject({ written: 0, skipped: expect.stringContaining('service account') });
    expect(writes).toEqual([]);
  });

  it('shows the CRM status: the label, or else the stage', () => {
    expect(leadStatusText({ stage: 'PROPOSAL', statusLabel: null })).toBe('Interested');
    expect(leadStatusText({ stage: 'LOST', statusLabel: 'Not Interested', lostReason: 'Not interested' })).toBe('Not Interested');
    expect(leadStatusText({ stage: 'LOST', statusLabel: null, lostReason: 'Other' })).toBe('Lost - Other');
    // A reason left over from before the lead was reopened is not shown
    expect(leadStatusText({ stage: 'CONTACTED', statusLabel: null, lostReason: 'Budget' })).not.toContain('Budget');
  });
});
