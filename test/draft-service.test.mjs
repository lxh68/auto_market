import assert from 'node:assert/strict';
import test from 'node:test';
import { DraftService } from '../src/services/draft-service.mjs';

test('draft service selects an emailed contact and excludes email from model input', async () => {
  let modelRequest;
  const service = new DraftService({
    fumeng: {
      getCustomer: async () => ({
        id: 'cust-1',
        companyName: 'India Power Trade',
        mainContactId: 'c1',
        website: 'example.com',
      }),
      listContacts: async () => [
        { id: 'c1', name: 'Aarav', email: 'aarav@example.com', jobRole: 'Director' },
      ],
    },
    openai: {
      createOutboundDraft: async (request) => {
        modelRequest = request;
        return { emailSubject: 'Draft' };
      },
    },
    sales: {
      teamName: 'MEAN WELL KULON TEAM',
      email: 'Sales@kulon.com',
      companyName: 'Seller',
      website: 'https://meanwell-led.com/',
    },
  });

  const result = await service.generate({ customerId: 'cust-1' });
  assert.equal(result.contact.email, 'aarav@example.com');
  assert.match(modelRequest.input, /Aarav/);
  assert.doesNotMatch(modelRequest.input, /aarav@example\.com/);
  assert.match(modelRequest.instructions, /MEAN WELL KULON TEAM/);
  assert.match(modelRequest.instructions, /Do not add a sender name/);
  assert.doesNotMatch(modelRequest.instructions, /WhatsApp:/);
});
