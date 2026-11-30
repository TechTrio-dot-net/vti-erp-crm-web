import { beforeEach, describe, expect, it } from 'vitest';
import { leads } from '../src/server/db/schema';
import { todayLocal } from '../src/server/lib/crm';
import { actingAsRole, as, db, resetDb } from './harness';

describe('Lead Summary legacy contacts', () => {
  beforeEach(resetDb);

  it('shows a number from notes for a previously mis-mapped lead', async () => {
    const admin = await actingAsRole('SUPER_ADMIN');
    const bdm = await actingAsRole('SALES');
    await db.insert(leads).values({
      companyName: 'JAMSHEDPUR',
      phone: 'srindustrialisr@gmail.com',
      email: 'roshan kumar',
      notes: 'company name: +91 79799 5950',
      assignedTo: bdm.userId,
    });

    const date = todayLocal();
    const { body } = await as(admin)
      .get(`/api/crm/reports/lead-summary/leads?from=${date}&to=${date}&pending=1`)
      .expect(200);

    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ name: 'JAMSHEDPUR', phone: '+91 79799 5950' });
    expect(body.rows[0]).not.toHaveProperty('notes');
  });
});
