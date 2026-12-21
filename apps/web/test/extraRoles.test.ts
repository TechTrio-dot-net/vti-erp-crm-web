import { beforeEach, describe, expect, it } from 'vitest';
import { leads, roles, users } from '../src/server/db/schema';
import { actingRole } from '../src/lib/roles';
import { visibleGroupsForRoles } from '../src/lib/nav';
import { navSlug } from '../src/lib/navPages';
import { actingAsRole, as, db, eq, resetDb, roleId, seedTestCatalog } from './harness';

/** Extra roles add access and menu pages; the main role alone decides BDM lists and assignment */
describe('Extra roles', () => {
  beforeEach(async () => {
    await resetDb();
    await seedTestCatalog();
  });

  const lead = async (name: string, assignedTo: string) =>
    (await db.insert(leads).values({ companyName: name, contactName: name, assignedTo }).returning())[0];
  const names = (body: unknown) => JSON.stringify(body);

  it('adds up permissions, and gives nothing without the extra role', async () => {
    const plain = await actingAsRole('DEVELOPER');
    expect((await as(plain).get('/api/v1/auth/me')).body.data.permissions).not.toContain('dashboard.view');
    expect((await as(plain).get('/api/hr/employees')).status).toBe(403);

    const both = await actingAsRole('DEVELOPER', { extraRoles: ['HR'] });
    const me = (await as(both).get('/api/v1/auth/me')).body.data;
    expect(me.role.slug).toBe('DEVELOPER');
    expect(me.roles.map((r: { slug: string }) => r.slug)).toEqual(['DEVELOPER', 'HR']);
    expect(me.permissions).toEqual(expect.arrayContaining(['attendance.punch', 'dashboard.view', 'employees.manage']));
    expect((await as(both).get('/api/hr/employees')).status).toBe(200);
  });

  it('lets a Sales extra role into the CRM with their own leads only', async () => {
    const bdm = await actingAsRole('SALES');
    const extra = await actingAsRole('DEVELOPER', { extraRoles: ['SALES'] });
    const other = await lead('Other BDM Lead', bdm.userId);
    const own = await lead('My Own Lead', extra.userId);

    expect((await as(await actingAsRole('DEVELOPER')).get('/api/crm/leads')).status).toBe(403);
    for (const url of ['/api/crm/leads', '/api/leads']) {
      const res = await as(extra).get(url);
      expect(res.status, url).toBe(200);
      expect(names(res.body), url).toContain('My Own Lead');
      expect(names(res.body), url).not.toContain('Other BDM Lead');
    }
    expect((await as(extra).get(`/api/crm/leads/${own.id}`)).status).toBe(200);
    expect((await as(extra).get(`/api/crm/leads/${other.id}`)).status).toBe(403);
    expect((await as(extra).post(`/api/crm/leads/${other.id}/assign`).send({ userId: extra.userId })).status).toBe(403);
    expect((await as(extra).get('/api/crm/retargeting')).status).toBe(200);
    expect((await as(extra).get('/api/crm/reminders')).status).toBe(200);
    // Not a BDM: only the main role counts there
    const admin = await actingAsRole('SUPER_ADMIN');
    const bdms = (await as(admin).get('/api/crm/bdms')).body as { id: string }[];
    expect(bdms.map((b) => b.id)).toEqual([bdm.userId]);
  });

  it('gives a BDM the wider view of a Project Manager extra role', async () => {
    const bdm = await actingAsRole('SALES');
    await lead('Other BDM Lead', bdm.userId);
    const both = await actingAsRole('SALES', { extraRoles: ['PROJECT_MANAGER'] });
    expect(names((await as(both).get('/api/crm/leads')).body)).toContain('Other BDM Lead');
    // Their own retargeting board still opens
    expect((await as(both).get('/api/crm/retargeting')).status).toBe(200);
  });

  it('keeps leave and attendance tied to the main role', async () => {
    const dev = await actingAsRole('DEVELOPER', { extraRoles: ['ADMIN'] });
    expect((await as(dev).post('/api/leave/applications').send({})).status).toBe(400); // may apply; the form is just empty
    const admin = await actingAsRole('ADMIN', { extraRoles: ['DEVELOPER'] });
    expect((await as(admin).post('/api/leave/applications').send({})).status).toBe(403);
    expect((await as(dev).post('/api/attendance/punch-in').send({})).status).toBe(201);
  });

  it('saves extra roles from User Master, refuses unsafe ones and ends the session', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const hr = await actingAsRole('HR');
    const dev = await actingAsRole('DEVELOPER');
    const url = `/api/users/${dev.userId}`;
    for (const bad of [['SUPER_ADMIN'], ['MANAGEMENT'], ['CLIENT'], ['NO_SUCH_ROLE'], 'HR']) {
      expect((await as(admin).patch(url).send({ extraRoles: bad })).status, String(bad)).toBe(400);
    }
    expect((await as(hr).patch(`/api/users/${hr.userId}`).send({ extraRoles: ['PROJECT_MANAGER'] })).status).toBe(400);
    expect((await as(dev).patch(url).send({ extraRoles: ['HR'] })).status).toBe(403);

    const saved = await as(admin).patch(url).send({ extraRoles: ['HR', 'HR', 'DEVELOPER'] });
    expect(saved.body.extraRoles).toEqual(['HR']);
    expect((await as(dev).get('/api/v1/auth/me')).status).toBe(401);
    // An edit that doesn't mention them keeps them; becoming Management drops them
    expect((await as(admin).patch(url).send({ name: 'Renamed' })).body.extraRoles).toEqual(['HR']);
    expect((await as(admin).patch(url).send({ role: 'MANAGEMENT' })).body.extraRoles).toEqual([]);
  });

  it('counts holders of an extra role, so it cannot be deleted under them', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    await db.insert(roles).values({ slug: 'EVENTS', name: 'Events', permissions: [] });
    const dev = await actingAsRole('DEVELOPER', { extraRoles: ['EVENTS'] });
    const id = await roleId('EVENTS');
    expect((await as(admin).get(`/api/v1/admin/roles/${id}`)).body.data.users_count).toBe(1);
    expect((await as(admin).delete(`/api/v1/admin/roles/${id}`)).status).toBe(409);
    await db.update(users).set({ extraRoles: [] }).where(eq(users.id, dev.userId));
    expect((await as(admin).delete(`/api/v1/admin/roles/${id}`)).status).toBe(204);
  });

  it('adds up the menu, each role by its own settings', () => {
    const hrefs = (held: { slug: string; permissions: string[] }[]) => visibleGroupsForRoles(held).flatMap((g) => g.items.map((i) => i.href));
    // HR has a saved menu; Sales still follows the built-in rules, and keeps its pages
    const both = hrefs([{ slug: 'HR', permissions: ['employees.view', navSlug('/tasks')] }, { slug: 'SALES', permissions: ['quotations.view'] }]);
    expect(both).toEqual(expect.arrayContaining(['/hr/employees', '/tasks', '/crm/leads', '/quotations']));
    expect(new Set(both).size).toBe(both.length);
    // A page the main role never has stays hidden, whatever the extra roles show
    expect(hrefs([{ slug: 'DEVELOPER', permissions: [] }])).toContain('/leave');
    expect(hrefs([{ slug: 'SUPER_ADMIN', permissions: [] }, { slug: 'DEVELOPER', permissions: [] }])).not.toContain('/leave');
  });

  it('acts as the widest role for the area', () => {
    expect(actingRole(['DEVELOPER', 'SALES'], 'work')).toBe('SALES');
    expect(actingRole(['SALES', 'ADS_TEAM'], 'projects')).toBe('ADS_TEAM');
    expect(actingRole(['SALES', 'PROJECT_MANAGER'], 'crm')).toBe('PROJECT_MANAGER');
    expect(actingRole(['SALES', 'PROJECT_MANAGER'], 'calling')).toBe('SALES');
    expect(actingRole(['VIDEO_EDITOR', 'DEVELOPER'], 'work')).toBe('VIDEO_EDITOR');
  });
});
