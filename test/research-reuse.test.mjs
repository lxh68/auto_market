import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';

// 方案 A（2026-10-28 拍板）：背调复用——RESEARCH_REUSE_MAX_AGE_DAYS（默认 45）天内的
// 成功背调记录直接复用（0 Apollo 积分），堵"冷却结束重返重复扣分"的口子。

function makeStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-research-reuse-'));
  const store = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function runInput(overrides = {}) {
  return {
    customerId: 'customer-1', companyName: 'Example Power', status: 'enriched', confidence: 100,
    contactEmail: 'buyer@example.com', contactName: 'Buyer', apolloOrgId: 'org-1', apolloPersonId: 'person-1',
    changes: [], details: { enrichment: { status: 'enriched' } }, error: '', researchSource: 'new',
    ...overrides,
  };
}

test('latestReusableEnrichment returns the newest non-failed run inside the reuse window', (t) => {
  const store = makeStore(t);
  store.recordEnrichment(runInput({ contactName: 'First' }));
  const second = store.recordEnrichment(runInput({ contactName: 'Second' }));
  const found = store.latestReusableEnrichment('customer-1', { maxAgeDays: 45 });
  assert.equal(found.id, second.id);
  assert.equal(found.contactName, 'Second');
  assert.equal(found.status, 'enriched');
  assert.deepEqual(found.details, { enrichment: { status: 'enriched' } });
});

test('latestReusableEnrichment skips failed runs and keeps older usable ones', (t) => {
  const store = makeStore(t);
  const good = store.recordEnrichment(runInput());
  store.recordEnrichment(runInput({ status: 'failed', error: 'boom' }));
  const found = store.latestReusableEnrichment('customer-1', { maxAgeDays: 45 });
  assert.equal(found.id, good.id);
});

test('latestReusableEnrichment returns null when every run failed or the customer is unknown', (t) => {
  const store = makeStore(t);
  store.recordEnrichment(runInput({ status: 'failed', error: 'boom' }));
  assert.equal(store.latestReusableEnrichment('customer-1', { maxAgeDays: 45 }), null);
  assert.equal(store.latestReusableEnrichment('never-seen', { maxAgeDays: 45 }), null);
});

test('latestReusableEnrichment enforces the age window and the disabled switch', (t) => {
  const store = makeStore(t);
  store.recordEnrichment(runInput());
  const inTenDays = new Date(Date.now() + 10 * 86_400_000);
  const inFortySixDays = new Date(Date.now() + 46 * 86_400_000);
  assert.ok(store.latestReusableEnrichment('customer-1', { maxAgeDays: 45, now: inTenDays }));
  assert.equal(store.latestReusableEnrichment('customer-1', { maxAgeDays: 45, now: inFortySixDays }), null);
  assert.equal(store.latestReusableEnrichment('customer-1', { maxAgeDays: 0 }), null);
});

function reusableRun() {
  return {
    id: 'run-old', customerId: 'customer-1', companyName: 'Example Power', status: 'enriched', confidence: 100,
    contactEmail: 'buyer@example.com', contactName: 'Buyer', apolloOrgId: 'org-1', apolloPersonId: 'person-1',
    changes: [], error: '', createdAt: new Date().toISOString(), feishuRecordId: 'research-old',
    details: {
      enrichment: {
        status: 'enriched', confidence: 100, emailVerified: true,
        organization: { id: 'org-1', website: 'example.com' },
        contactCandidates: [{
          source: 'apollo', emailVerified: true, changes: [], writebackApplied: true,
          contact: { id: 'contact-1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
          person: { id: 'person-1', name: 'Buyer', title: 'Purchasing Manager', email: 'buyer@example.com', emailStatus: 'verified' },
        }],
        contact: { id: 'contact-1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
      },
    },
  };
}

function makeService({ reusable, enrich, completionLookup } = {}) {
  let enrichCalls = 0;
  const queued = [];
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example Power', country: '印度', countryEnglish: 'INDIA', website: 'example.com' }),
      listContacts: async () => [{ id: 'contact-1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' }],
    },
    enrichment: {
      enrich: async (...args) => {
        enrichCalls += 1;
        return enrich ? enrich(...args) : {
          status: 'enriched', customer: { id: 'customer-1', companyName: 'Example Power', country: '印度', website: 'example.com' },
          contact: { id: 'contact-1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
          confidence: 100, emailVerified: true, changes: [], writebackApplied: true, runId: 'run-fresh',
        };
      },
    },
    drafts: {
      researchCompany: async () => ({
        status: 'fetched', finalUrl: 'https://example.com/', title: 'Example Power',
        description: 'Industrial power supply distributor', text: 'Industrial power supply distributor',
        signals: { meanWellMentioned: false, matchedTerms: ['power supply'], directFit: false },
      }),
      analyzeCompanyFromData: async () => ({ draft: {
        qualified: true, compliance: { approved: true, issues: [] }, reviewRequired: false,
        emailSubject: 'Reliable industrial power supply support',
        emailBody: Array.from({ length: 100 }, (_, index) => `word${index}`).join(' '),
        customerType: 'distributor', customerProfile: 'Industrial distributor', country: 'India',
        industry: 'Industrial', qualificationReason: 'Relevant buyer', painPoints: [], recommendedProducts: [],
        personalizationNotes: [], riskFlags: [], debug: { model: 'relay-model' },
      } }),
    },
    marketing: {
      canContact: () => true,
      enqueue: (input) => { queued.push(input); return { created: true, job: { id: 'job-1', ...input } }; },
      attachEnrichmentFeishuRecord: () => {},
      resolveCompanyExclusions: () => {},
      latestReusableEnrichment: completionLookup && !reusable
        ? () => { throw new Error('completion 链路不得查询复用窗口'); }
        : () => reusable || null,
    },
    feishu: {
      createResearchRecord: async () => ({ record_id: 'research-new' }),
      updateResearchRecord: async (recordId) => ({ record_id: recordId }),
      getDraftRecord: async (recordId) => ({ recordId, customerId: 'customer-1', customerSummary: '已生成客户概要', notes: 'attempt-1,attempt-2' }),
    },
    brevo: {},
    config: {
      fumeng: { writebackEnabled: true },
      marketing: {
        enabled: true, researchEnabled: true, researchReuseMaxAgeDays: 45,
        companyCooldownDays: 7, autoApproveScore: 85, sendWindowStartHour: 9, sendWindowEndHour: 16,
      },
      sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
    },
  });
  return { service, queued, enrichCalls: () => enrichCalls };
}

test('prepareCustomer reuses a recent enrichment run and never calls paid Apollo research', async () => {
  const { service, queued, enrichCalls } = makeService({ reusable: reusableRun() });
  const result = await service.prepareCustomer({ customerId: 'customer-1' });
  assert.equal(enrichCalls(), 0);
  assert.equal(result.enrichment.reusedApolloData, true);
  assert.equal(result.enrichment.runId, 'run-old');
  assert.equal(result.researchRecordId, 'research-old');
  assert.equal(queued.length > 0, true);
  assert.equal(queued[0].feishuRecordId, 'research-old');
});

test('prepareCustomer falls back to paid research when no reusable run exists', async () => {
  const { service, enrichCalls } = makeService({ reusable: null });
  const result = await service.prepareCustomer({ customerId: 'customer-1' });
  assert.equal(enrichCalls(), 1);
  assert.equal(result.enrichment.reusedApolloData, undefined);
  assert.equal(result.researchRecordId, 'research-new');
});

test('completion chain keeps its own reuseRun and never queries the reuse window', async () => {
  const { service, enrichCalls } = makeService({ reusable: null, completionLookup: true });
  service.verifyCompletionWriteback = async () => true;
  const result = await service.prepareCustomer({
    customerId: 'customer-1',
    completion: { attemptId: 'attempt-1', round: 1, reuseRun: reusableRun() },
  });
  assert.equal(enrichCalls(), 0);
  assert.equal(result.enrichment.reusedApolloData, true);
  assert.equal(result.enrichment.completionContext.reusedApolloData, true);
});

test('completion chain without a stored run still performs fresh research without the reuse lookup', async () => {
  const { service, enrichCalls } = makeService({ reusable: null, completionLookup: true });
  service.verifyCompletionWriteback = async () => true;
  const result = await service.prepareCustomer({
    customerId: 'customer-1',
    completion: { attemptId: 'attempt-2', round: 1 },
  });
  assert.equal(enrichCalls(), 1);
  assert.equal(result.enrichment.completionContext.reusedApolloData, false);
});
