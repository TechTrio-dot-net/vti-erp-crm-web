import { describe, expect, it } from 'vitest';
import { mapLeadFields } from '../src/server/services/leadSources';

describe('lead source field mapping', () => {
  it('finds a phone number in a custom form field and rejects mislabeled email/name values', () => {
    const lead = mapLeadFields({
      full_name: 'JAMSHEDPUR',
      contact: 'srindustrialisr@gmail.com',
      email: 'roshan kumar',
      company_name: '+91 79799 5950',
    });

    expect(lead).toMatchObject({
      name: 'JAMSHEDPUR',
      phone: '+91 79799 5950',
      email: '',
    });
    expect(lead.notes).not.toContain('company name: +91 79799 5950');
  });
});
