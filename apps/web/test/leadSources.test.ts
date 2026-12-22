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

  it("takes Meta's campaign id off the sheet row, prefix stripped, and keeps it out of the notes", () => {
    const lead = mapLeadFields({ full_name: 'Asha', phone: '+91 79799 5950', campaign_name: 'Tour and Travels', campaign_id: 'c:120252488299450122' });

    expect(lead).toMatchObject({ campaign: 'Tour and Travels', metaCampaignId: '120252488299450122' });
    expect(lead.notes).not.toContain('campaign id');
  });

  it('leaves the campaign id empty when the sheet cell is not an id', () => {
    expect(mapLeadFields({ full_name: 'Asha', phone: '+91 79799 5950', campaign_id: '(#200) Requires permission' })).toMatchObject({ metaCampaignId: '' });
  });
});
