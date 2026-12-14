import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  callLogs,
  campaignBdmRules,
  clients,
  leadAssignments,
  leadSourceBdms,
  leadSources,
  leads,
  notifications,
  projects,
  tasks,
} from '../src/server/db/schema';
import { syncWonLeadClients } from '../src/server/routes/clients';
import { applyCallsToLeads, linkCallsToLead, recordDeviceCalls } from '../src/server/services/calls';
import { runDeadlineReminders } from '../src/server/jobs/deadlineReminder';
import { actingAsRole, as, db, resetDb } from './harness';

/**
 * Regression specs for code paths that used to run one query per row (N+1) and now write in bulk.
 * Each checks the result is what the row-by-row version produced, plus the edge cases batching could break:
 * duplicates within one batch, re-runs, chunk boundaries, LIKE wildcards and permissions.
 */

const leadsByName = async () => new Map((await db.select().from(leads)).map((l) => [l.companyName, l]));
const clientCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(clients))[0].n;

describe('Won leads become clients (batched sync)', () => {
  beforeEach(resetDb);

  it('matches existing clients by email (any case) or phone (any format) and shares a new client within the batch', async () => {
    const [byEmail] = await db.insert(clients).values({ companyName: 'Email Co', contactName: 'E', contactEmail: 'a@x.com', portalLogin: 'a' }).returning();
    const [byPhone] = await db.insert(clients).values({ companyName: 'Phone Co', contactName: 'P', phone: '098765 43210', portalLogin: 'p' }).returning();
    await db.insert(clients).values([
      { companyName: 'B1', contactName: 'B', portalLogin: 'b' },
      { companyName: 'B2', contactName: 'B', portalLogin: 'b-2' },
    ]);
    await db.insert(leads).values([
      { companyName: 'L1', email: ' A@X.com ', stage: 'WON' },
      { companyName: 'L2', phone: '+91 98765 43210', stage: 'WON' },
      { companyName: 'L3', email: 'b@y.com', stage: 'WON' },
      { companyName: 'L4', email: 'B@y.com', stage: 'WON' },
      { companyName: 'L5', email: 'other@y.com', phone: '9123456789', stage: 'WON' },
      { companyName: 'L6', phone: '+91 91234 56789', stage: 'WON' },
      { companyName: 'Acme', stage: 'WON' },
      { companyName: 'Open', email: 'a@x.com', stage: 'AWARENESS' },
      { companyName: 'Lost', email: 'a@x.com', stage: 'LOST' },
    ]);

    await syncWonLeadClients();
    const after = await leadsByName();
    expect(after.get('L1')!.clientId).toBe(byEmail.id);
    expect(after.get('L2')!.clientId).toBe(byPhone.id);
    // Same email in two leads → one new client
    expect(after.get('L3')!.clientId).toBeTruthy();
    expect(after.get('L4')!.clientId).toBe(after.get('L3')!.clientId);
    // L6 shares only a phone number with L5's new client
    expect(after.get('L6')!.clientId).toBe(after.get('L5')!.clientId);
    // Only won leads are linked
    expect(after.get('Open')!.clientId).toBeNull();
    expect(after.get('Lost')!.clientId).toBeNull();

    const [shared] = await db.select().from(clients).where(eq(clients.id, after.get('L3')!.clientId!));
    expect(shared).toMatchObject({ contactEmail: 'b@y.com', portalLogin: 'b-3', companyName: 'L3' });
    const [acme] = await db.select().from(clients).where(eq(clients.id, after.get('Acme')!.clientId!));
    expect(acme.portalLogin).toBe('acme');
    // 4 existing + b@y.com + other@y.com + Acme
    expect(await clientCount()).toBe(7);

    // A second run over the same mix (matched + newly created) has nothing left to do
    await syncWonLeadClients();
    expect(await clientCount()).toBe(7);
    const again = await leadsByName();
    for (const name of ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'Acme']) expect(again.get(name)!.clientId).toBe(after.get(name)!.clientId);
  });

  it('never creates duplicates on a re-run, and links a later lead to the client an earlier run created', async () => {
    await db.insert(leads).values({ companyName: 'First', email: 'repeat@x.com', stage: 'WON' });
    await syncWonLeadClients();
    await syncWonLeadClients();
    expect(await clientCount()).toBe(1);

    await db.insert(leads).values({ companyName: 'Second', email: 'REPEAT@x.com', stage: 'WON' });
    await syncWonLeadClients();
    const after = await leadsByName();
    expect(await clientCount()).toBe(1);
    expect(after.get('Second')!.clientId).toBe(after.get('First')!.clientId);
  });

  it('treats _ in a portal login as a literal character, not a LIKE wildcard', async () => {
    await db.insert(clients).values({ companyName: 'Wildcard', contactName: 'W', portalLogin: 'bxc' });
    await db.insert(leads).values({ companyName: 'Underscore', email: 'b_c@x.com', stage: 'WON' });
    await syncWonLeadClients();
    const [created] = await db.select().from(clients).where(eq(clients.contactEmail, 'b_c@x.com'));
    expect(created.portalLogin).toBe('b_c');
  });

  it('keeps leads with no email or phone apart (null keys never merge) and gives each a free login', async () => {
    await db.insert(clients).values({ companyName: 'Taken', contactName: 'T', portalLogin: 'client' });
    await db.insert(leads).values([
      { companyName: 'Studio One', stage: 'WON' },
      { companyName: 'Studio One', stage: 'WON' },
      { companyName: '  ', contactName: '', stage: 'WON' },
    ]);
    await syncWonLeadClients();
    const linked = await db.select({ clientId: leads.clientId }).from(leads);
    expect(new Set(linked.map((l) => l.clientId)).size).toBe(3);
    const logins = (await db.select({ login: clients.portalLogin }).from(clients)).map((c) => c.login).sort();
    // A blank lead is named "Client" and its login avoids the taken "client"
    expect(logins).toEqual(['client', 'client-2', 'studioone', 'studioone-2']);
  });

  it('handles 500 leads per run and picks up the rest on the next run', async () => {
    await db.insert(leads).values(Array.from({ length: 520 }, (_, i) => ({ companyName: `Bulk ${i}`, email: `bulk${i}@x.com`, stage: 'WON' })));
    await syncWonLeadClients();
    const linked = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(leads).where(sql`${leads.clientId} IS NOT NULL`))[0].n;
    expect(await linked()).toBe(500);
    await syncWonLeadClients();
    expect(await linked()).toBe(520);
    expect(await clientCount()).toBe(520);
  });

  it('runs from the client list only for roles that may read clients', async () => {
    await db.insert(leads).values({ companyName: 'Via API', email: 'api@x.com', stage: 'WON' });

    const developer = await actingAsRole('DEVELOPER');
    await as(developer).get('/api/clients').expect(403);
    expect(await clientCount()).toBe(0);

    const admin = await actingAsRole('SUPER_ADMIN');
    const res = await as(admin).get('/api/clients').expect(200);
    expect(await clientCount()).toBe(1);
    expect(JSON.stringify(res.body)).toContain('api@x.com');
  });
});

describe('Calls update their leads in bulk', () => {
  beforeEach(resetDb);

  const t0 = new Date('2026-12-01T10:00:00Z');
  const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);

  it('gives the same result as applying calls one by one in time order', async () => {
    const owner = await actingAsRole('SALES');
    const other = await actingAsRole('SALES');
    const [lead] = await db.insert(leads).values({ companyName: 'Called', assignedTo: owner.userId, assignedAt: t0 }).returning();
    const [untouched] = await db.insert(leads).values({ companyName: 'Missed', assignedTo: owner.userId, assignedAt: t0 }).returning();
    await applyCallsToLeads([
      { leadId: lead.id, userId: owner.userId, direction: 'outgoing', durationSec: 30, startedAt: at(3) },
      { leadId: lead.id, userId: owner.userId, direction: 'outgoing', durationSec: 30, startedAt: at(-1) }, // before assignment
      { leadId: lead.id, userId: owner.userId, direction: 'incoming', durationSec: 20, startedAt: at(1) },
      { leadId: lead.id, userId: other.userId, direction: 'outgoing', durationSec: 20, startedAt: at(5) }, // not the owner
      { leadId: lead.id, userId: owner.userId, direction: 'missed', durationSec: 0, startedAt: at(6) }, // not connected
      { leadId: untouched.id, userId: owner.userId, direction: 'missed', durationSec: 0, startedAt: at(1) },
    ]);
    const after = await leadsByName();
    expect(after.get('Called')!.firstContactAt?.toISOString()).toBe(at(1).toISOString());
    expect(after.get('Called')!.lastContactAt?.toISOString()).toBe(at(3).toISOString());
    expect(after.get('Called')!.stage).toBe('CONTACTED');
    expect(after.get('Missed')).toMatchObject({ firstContactAt: null, lastContactAt: null, stage: 'AWARENESS' });
  });

  it('never moves an existing first contact, never moves last contact backwards, and keeps later stages', async () => {
    const owner = await actingAsRole('SALES');
    const [lead] = await db
      .insert(leads)
      .values({ companyName: 'Known', assignedTo: owner.userId, assignedAt: t0, firstContactAt: at(2), lastContactAt: at(10), stage: 'QUALIFIED' })
      .returning();
    await applyCallsToLeads([{ leadId: lead.id, userId: owner.userId, direction: 'outgoing', durationSec: 30, startedAt: at(1) }]);
    const [row] = await db.select().from(leads).where(eq(leads.id, lead.id));
    expect(row.firstContactAt?.toISOString()).toBe(at(2).toISOString());
    expect(row.lastContactAt?.toISOString()).toBe(at(10).toISOString());
    expect(row.stage).toBe('QUALIFIED');
  });

  it('counts calls on an unowned lead, and every call when no caller is recorded', async () => {
    const someone = await actingAsRole('SALES');
    const [unowned] = await db.insert(leads).values({ companyName: 'Unowned' }).returning();
    const owner = await actingAsRole('SALES');
    const [owned] = await db.insert(leads).values({ companyName: 'Owned', assignedTo: owner.userId, assignedAt: t0 }).returning();
    await applyCallsToLeads([
      { leadId: unowned.id, userId: someone.userId, direction: 'outgoing', durationSec: 10, startedAt: at(1) },
      { leadId: owned.id, userId: null, direction: 'incoming', durationSec: 10, startedAt: at(2) },
    ]);
    const after = await leadsByName();
    expect(after.get('Unowned')!.lastContactAt?.toISOString()).toBe(at(1).toISOString());
    expect(after.get('Owned')!.firstContactAt?.toISOString()).toBe(at(2).toISOString());
  });

  it('works across the 1,000-call chunk boundary and ignores an empty list', async () => {
    const owner = await actingAsRole('SALES');
    const made = await db
      .insert(leads)
      .values(['A', 'B', 'C'].map((name) => ({ companyName: name, assignedTo: owner.userId, assignedAt: t0 })))
      .returning();
    await applyCallsToLeads([]);
    const calls = Array.from({ length: 1205 }, (_, i) => ({
      leadId: made[i % 3].id,
      userId: owner.userId,
      direction: 'outgoing',
      durationSec: 5,
      startedAt: new Date(t0.getTime() + (i + 1) * 60_000),
    }));
    await applyCallsToLeads(calls);
    const after = await leadsByName();
    // Lead A gets calls 0, 3, … 1203 → first at minute 1, last at minute 1204
    expect(after.get('A')!.firstContactAt?.toISOString()).toBe(new Date(t0.getTime() + 60_000).toISOString());
    expect(after.get('A')!.lastContactAt?.toISOString()).toBe(new Date(t0.getTime() + 1204 * 60_000).toISOString());
    expect(after.get('C')!.lastContactAt?.toISOString()).toBe(new Date(t0.getTime() + 1203 * 60_000).toISOString());
  });

  it('skips calls already synced from a phone, and keeps personal numbers out when asked', async () => {
    const owner = await actingAsRole('SALES');
    await db.insert(leads).values({ companyName: 'Phone lead', phone: '9876543210', phoneNormalized: '9876543210', assignedTo: owner.userId, assignedAt: t0 });
    const incoming = [
      { phone: '+91 98765 43210', direction: 'outgoing' as const, startedAt: at(1), durationSec: 40 },
      { phone: '+91 90000 00000', direction: 'outgoing' as const, startedAt: at(2), durationSec: 40 },
    ];
    const first = await recordDeviceCalls(owner.userId, 'device-1', incoming, { leadsOnly: true });
    expect(first).toMatchObject({ received: 2, skippedPersonal: 1, inserted: 1, matched: 1, connected: 1 });
    const again = await recordDeviceCalls(owner.userId, 'device-1', incoming, { leadsOnly: true });
    expect(again).toMatchObject({ inserted: 0, matched: 0 });
    expect((await db.select().from(callLogs)).length).toBe(1);
    const lead = (await leadsByName()).get('Phone lead')!;
    expect(lead.firstContactAt?.toISOString()).toBe(at(1).toISOString());
    expect(lead.stage).toBe('CONTACTED');
  });

  it('links earlier unknown calls to a new lead and uses the earliest one as first contact', async () => {
    const owner = await actingAsRole('SALES');
    const stranger = await actingAsRole('SALES');
    await db.insert(callLogs).values([
      { source: 'device', externalId: 'c1', userId: owner.userId, phone: '9811111111', phoneNormalized: '9811111111', direction: 'outgoing', status: 'completed', startedAt: at(5), durationSec: 30 },
      { source: 'device', externalId: 'c2', userId: owner.userId, phone: '9811111111', phoneNormalized: '9811111111', direction: 'outgoing', status: 'completed', startedAt: at(2), durationSec: 30 },
      { source: 'device', externalId: 'c3', userId: stranger.userId, phone: '9811111111', phoneNormalized: '9811111111', direction: 'outgoing', status: 'completed', startedAt: at(9), durationSec: 30 },
    ]);
    const [lead] = await db.insert(leads).values({ companyName: 'New number', assignedTo: owner.userId, assignedAt: t0 }).returning();
    expect(await linkCallsToLead(lead.id, '9811111111')).toBe(3);
    expect(await linkCallsToLead(lead.id, null)).toBe(0);
    const [row] = await db.select().from(leads).where(eq(leads.id, lead.id));
    expect(row.firstContactAt?.toISOString()).toBe(at(2).toISOString());
    // The other BDM's call is linked but does not count as this owner's contact
    expect(row.lastContactAt?.toISOString()).toBe(at(5).toISOString());
  });
});

describe('Campaign reassignment (batched)', () => {
  beforeEach(resetDb);

  it('moves every open lead of the campaign from several owners in one request', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const a = await actingAsRole('SALES');
    const b = await actingAsRole('SALES');
    const target = await actingAsRole('SALES');
    await db.insert(leads).values([
      { companyName: 'a1', campaign: 'C', assignedTo: a.userId },
      { companyName: 'a2', campaign: 'C', assignedTo: a.userId },
      { companyName: 'b1', campaign: 'C', assignedTo: b.userId },
      { companyName: 'mine', campaign: 'C', assignedTo: target.userId },
      { companyName: 'won', campaign: 'C', assignedTo: a.userId, stage: 'WON' },
      { companyName: 'other', campaign: 'Other', assignedTo: b.userId },
    ]);
    const res = await as(admin).post('/api/crm/campaigns/reassign').send({ campaign: 'C', toUserId: target.userId }).expect(200);
    expect(res.body.moved).toBe(3);

    const after = await leadsByName();
    for (const name of ['a1', 'a2', 'b1']) {
      expect(after.get(name)!.assignedTo).toBe(target.userId);
      expect(after.get(name)!.assignedAt).toBeInstanceOf(Date);
    }
    expect(after.get('won')!.assignedTo).toBe(a.userId);
    expect(after.get('other')!.assignedTo).toBe(b.userId);
    const log = await db.select().from(leadAssignments);
    expect(log.length).toBe(3);
    expect(log.every((l) => l.toUserId === target.userId && l.reason === 'campaign' && l.byUserId === admin.userId)).toBe(true);
    expect(new Set(log.map((l) => l.fromUserId))).toEqual(new Set([a.userId, b.userId]));
    // The receiver hears once, with the count
    const notes = await db.select().from(notifications).where(eq(notifications.userId, target.userId));
    expect(notes.length).toBe(2);
  });

  it('honours fromUserId and onlyPending', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const a = await actingAsRole('SALES');
    const b = await actingAsRole('SALES');
    const target = await actingAsRole('SALES');
    await db.insert(leads).values([
      { companyName: 'a-new', campaign: 'C', assignedTo: a.userId },
      { companyName: 'a-called', campaign: 'C', assignedTo: a.userId, firstContactAt: new Date() },
      { companyName: 'b-new', campaign: 'C', assignedTo: b.userId },
    ]);
    const res = await as(admin)
      .post('/api/crm/campaigns/reassign')
      .send({ campaign: 'C', toUserId: target.userId, fromUserId: a.userId, onlyPending: true })
      .expect(200);
    expect(res.body.moved).toBe(1);
    const after = await leadsByName();
    expect(after.get('a-new')!.assignedTo).toBe(target.userId);
    expect(after.get('a-called')!.assignedTo).toBe(a.userId);
    expect(after.get('b-new')!.assignedTo).toBe(b.userId);
  });

  it('sends leads through the rotation using the campaign rule, never back to their owner', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const owner = await actingAsRole('SALES', { inRotation: true });
    const ruled = await actingAsRole('SALES', { inRotation: true });
    await actingAsRole('SALES', { inRotation: true }); // online but not on the campaign
    await db.insert(campaignBdmRules).values([
      { campaign: 'C', userId: ruled.userId },
      { campaign: 'C', userId: owner.userId },
    ]);
    await db.insert(leads).values(Array.from({ length: 3 }, (_, i) => ({ companyName: `r${i}`, campaign: 'C', assignedTo: owner.userId })));
    const res = await as(admin).post('/api/crm/campaigns/reassign').send({ campaign: 'C', toUserId: 'rotation' }).expect(200);
    expect(res.body.moved).toBe(3);
    const owners = (await db.select({ to: leads.assignedTo }).from(leads)).map((l) => l.to);
    expect(owners).toEqual([ruled.userId, ruled.userId, ruled.userId]);
  });

  it('uses the source team when the campaign has no rule', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const owner = await actingAsRole('SALES');
    const team = await actingAsRole('SALES', { inRotation: true });
    await actingAsRole('SALES', { inRotation: true }); // online, not in the team
    const [source] = await db.insert(leadSources).values({ name: 'Sheet', type: 'google_sheet', config: {} }).returning();
    await db.insert(leadSourceBdms).values({ sourceId: source.id, userId: team.userId });
    await db.insert(leads).values([
      { companyName: 's1', campaign: 'C', sourceId: source.id, assignedTo: owner.userId },
      { companyName: 's2', campaign: 'C', sourceId: source.id, assignedTo: owner.userId },
    ]);
    const res = await as(admin).post('/api/crm/campaigns/reassign').send({ campaign: 'C', toUserId: 'rotation' }).expect(200);
    expect(res.body.moved).toBe(2);
    expect((await db.select({ to: leads.assignedTo }).from(leads)).every((l) => l.to === team.userId)).toBe(true);
  });

  it('leaves everything in place when nobody else is online', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const owner = await actingAsRole('SALES', { inRotation: true });
    await db.insert(leads).values({ companyName: 'stuck', campaign: 'C', assignedTo: owner.userId });
    const res = await as(admin).post('/api/crm/campaigns/reassign').send({ campaign: 'C', toUserId: 'rotation' }).expect(200);
    expect(res.body.moved).toBe(0);
    expect((await leadsByName()).get('stuck')!.assignedTo).toBe(owner.userId);
    expect((await db.select().from(leadAssignments)).length).toBe(0);
  });

  it('rejects bad input and users without CRM admin rights, changing nothing', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const bdm = await actingAsRole('SALES');
    const target = await actingAsRole('SALES');
    await db.insert(leads).values({ companyName: 'keep', campaign: 'C', assignedTo: bdm.userId });

    await as(bdm).post('/api/crm/campaigns/reassign').send({ campaign: 'C', toUserId: target.userId }).expect(403);
    await api_post(admin, { toUserId: target.userId }, 400);
    await api_post(admin, { campaign: '   ', toUserId: target.userId }, 400);
    await api_post(admin, { campaign: 'C' }, 400);
    await api_post(admin, { campaign: 'C', toUserId: 'not-a-uuid' }, 400);

    expect((await leadsByName()).get('keep')!.assignedTo).toBe(bdm.userId);
    expect((await db.select().from(leadAssignments)).length).toBe(0);
  });

  const api_post = (actor: Awaited<ReturnType<typeof actingAsRole>>, body: object, status: number) =>
    as(actor).post('/api/crm/campaigns/reassign').send(body).expect(status);
});

describe('Deadline reminders (batched)', () => {
  beforeEach(resetDb);

  const hours = (h: number) => new Date(Date.now() + h * 3_600_000);
  const project = async () => {
    const [client] = await db.insert(clients).values({ companyName: 'C', contactName: 'C', portalLogin: 'c' }).returning();
    const [row] = await db.insert(projects).values({ projectName: 'P', clientId: client.id, clientName: 'C' }).returning();
    return row;
  };
  const count = async (where = sql`true`) =>
    Object.fromEntries(
      (await db.select({ type: notifications.type, n: sql<number>`count(*)::int` }).from(notifications).where(where).groupBy(notifications.type)).map((r) => [
        r.type,
        r.n,
      ])
    );

  it('notifies once per task and deadline, however often the job runs (a missed plain task asks its assignee for a reason)', async () => {
    const worker = await actingAsRole('SALES');
    const p = await project();
    await db.insert(tasks).values([
      { projectId: p.id, title: 'soon', assignedTo: worker.userId, deadline: hours(2) },
      { projectId: p.id, title: 'late1', assignedTo: worker.userId, deadline: hours(-5) },
      { projectId: p.id, title: 'late2', assignedTo: worker.userId, deadline: hours(-30) },
    ]);
    await runDeadlineReminders();
    await runDeadlineReminders();
    expect(await count()).toEqual({ 'task-deadline': 1, 'task-reason-required': 2 });

    // A new deadline is a new reminder
    await db.update(tasks).set({ deadline: hours(3) }).where(eq(tasks.title, 'soon'));
    await runDeadlineReminders();
    expect(await count()).toEqual({ 'task-deadline': 2, 'task-reason-required': 2 });
  });

  it('skips completed, unassigned, far-off and month-old tasks', async () => {
    const worker = await actingAsRole('SALES');
    const p = await project();
    await db.insert(tasks).values([
      { projectId: p.id, title: 'done', assignedTo: worker.userId, deadline: hours(-2), status: 'COMPLETED' },
      { projectId: p.id, title: 'nobody', deadline: hours(-2) },
      { projectId: p.id, title: 'next week', assignedTo: worker.userId, deadline: hours(24 * 7) },
      { projectId: p.id, title: 'ancient', assignedTo: worker.userId, deadline: hours(-24 * 40) },
    ]);
    await runDeadlineReminders();
    expect(await count()).toEqual({});
  });

  it('also tells active coordinators about overdue production stages, but not about other tasks (a missed plain task asks for a reason)', async () => {
    const worker = await actingAsRole('SALES');
    const coordinator = await actingAsRole('COORDINATION');
    const away = await actingAsRole('COORDINATION', { isActive: false });
    const p = await project();
    await db.insert(tasks).values([
      { projectId: p.id, title: 'script late', workflowStep: 'script', assignedTo: worker.userId, deadline: hours(-3) },
      { projectId: p.id, title: 'plain late', assignedTo: worker.userId, deadline: hours(-3) },
    ]);
    await runDeadlineReminders();
    expect(await count(eq(notifications.userId, worker.userId))).toEqual({ 'task-overdue': 1, 'task-reason-required': 1 });
    expect(await count(eq(notifications.userId, coordinator.userId))).toEqual({ 'task-overdue': 1 });
    expect(await count(eq(notifications.userId, away.userId))).toEqual({});
  });
});
