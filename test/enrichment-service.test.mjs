import assert from 'node:assert/strict';
import test from 'node:test';
import { EnrichmentService, scoreOrganization, scorePerson } from '../src/services/enrichment-service.mjs';

const customer = {
  id: 'customer-1', companyName: 'Apex Industrial Controls Pvt. Ltd.', website: 'https://apex.example',
  country: 'India', industry: 'Industrial Automation', customerStateId: '2',
  ownerContactId: 'owner-1', ownerDepartmentKey: 'dept-1',
};

test('enrichment scores exact domains and purchasing contacts above unrelated records', () => {
  assert.ok(scoreOrganization(customer, { name: 'Apex Industrial Controls', domain: 'apex.example', country: 'India' }) >= 90);
  assert.ok(scorePerson({ title: 'Procurement Manager', emailStatus: 'verified' }) > scorePerson({ title: 'Intern', emailStatus: '' }));
});

test('enrichment selects verified contact and plans safe Fumeng write-back', async () => {
  const runs = [];
  const service = new EnrichmentService({
    apollo: {
      enrichOrganization: async () => ({ id: 'org-1', name: 'Apex Industrial Controls', domain: 'apex.example', website: 'https://apex.example', country: 'India' }),
      searchPeople: async () => [{ id: 'person-1', firstName: 'Asha', lastName: 'Rao', name: 'Asha Rao', title: 'Procurement Manager' }],
      matchPerson: async () => ({ id: 'person-1', name: 'Asha Rao', title: 'Procurement Manager', email: 'asha@apex.example', emailStatus: 'verified', linkedinUrl: 'https://linkedin.example/asha' }),
    },
    fumeng: {},
    marketing: { recordEnrichment: (run) => runs.push(run) },
    config: { apollo: { minimumCompanyScore: 75, maxPeoplePerCompany: 3 }, fumeng: { writebackEnabled: false } },
  });
  const result = await service.enrich(customer, []);
  assert.equal(result.status, 'enriched');
  assert.equal(result.contact.email, 'asha@apex.example');
  assert.equal(result.emailVerified, true);
  assert.equal(result.writebackApplied, false);
  assert.deepEqual(result.changes.map((item) => item.field), ['create']);
  assert.equal(runs[0].status, 'enriched');
});
