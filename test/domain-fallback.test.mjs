import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EnrichmentService } from '../src/services/enrichment-service.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';

// 场景原型来自 2026-10-25 实测：CRM 公司名 MA-PRINTING，联系人邮箱域名却是 astor.com.au，
// 按公司名搜必然 mismatch，但按域名搜得到 5 个人。
const customer = {
  id: 'customer-ma', companyName: 'MA-PRINTING PTY LTD', website: '',
  country: 'Australia', industry: 'Printing', customerStateId: '2',
};
const contacts = [{ id: 'contact-1', name: 'Sales', email: 'sales@astor.com.au', primary: true }];

function makePerson(overrides = {}) {
  const organization = { id: 'org-astor', name: 'Astor', domain: 'astor.com.au', country: 'Australia', ...overrides };
  return [{
    id: 'person-1', firstName: 'Jane', lastName: 'Doe', name: 'Jane Doe',
    title: 'Manager AUS & NZ', email: 'jane@astor.com.au', emailStatus: 'verified',
    linkedinUrl: '', organizationId: organization.id, organizationName: organization.name,
    raw: { organization },
  }];
}

function buildService({ people = makePerson(), domainFallbackEnabled = true, searchedDomains = [] } = {}) {
  const runs = [];
  const service = new EnrichmentService({
    apollo: {
      enrichOrganization: async () => null,
      searchOrganizations: async () => [],
      matchPerson: async () => null,
      searchPeople: async ({ domain }) => {
        searchedDomains.push(domain);
        return domain === 'astor.com.au' ? people : [];
      },
    },
    fumeng: {},
    marketing: { recordEnrichment: (run) => { runs.push(run); return { id: 'run-1' }; } },
    config: {
      apollo: { minimumCompanyScore: 75, maxPeoplePerCompany: 5, domainFallbackEnabled },
      fumeng: { writebackEnabled: false },
    },
  });
  return { service, runs };
}

test('开关关闭时完全不触发域名兜底，现有流程零影响', async () => {
  const searchedDomains = [];
  const { service, runs } = buildService({ domainFallbackEnabled: false, searchedDomains });
  const result = await service.enrich(customer, contacts);
  assert.equal(result.status, 'company_mismatch');
  // 措施一前置分 A 信号会免费搜人（searchPeople 不 reveal 不扣分），不属于 P13 域名兜底。
  // 兜底关闭的不变量：不产生 domain_fallback 来源/记录，状态与来源维持原样。
  assert.equal(result.domainFallback ?? null, null, '开关关闭时不应产出域名兜底结果');
  assert.equal(runs[0].details?.domainFallback, undefined, '开关关闭时不应记录域名兜底明细');
  assert.equal(runs[0].researchSource, 'new');
});

test('按公司名搜不到时，用联系人邮箱域名兜底并单独标记来源', async () => {
  const { service, runs } = buildService();
  const result = await service.enrich({ ...customer, website: '' }, contacts);
  assert.notEqual(result.status, 'company_mismatch', '兜底命中应继续走找人流程');
  assert.equal(runs[0].researchSource, 'domain_fallback_email');
  assert.equal(runs[0].details.domainFallback.domain, 'astor.com.au');
  assert.equal(runs[0].details.domainFallback.source, 'contact_email');
});

test('官网域名兜底标记为 domain_fallback（风险低于邮箱域名）', async () => {
  const { service, runs } = buildService();
  await service.enrich({ ...customer, website: 'https://astor.com.au' }, []);
  assert.equal(runs[0].researchSource, 'domain_fallback');
  assert.equal(runs[0].details.domainFallback.source, 'website');
});

test('公共免费邮箱域名不得被当成公司域名搜索', async () => {
  const searchedDomains = [];
  const { service, runs } = buildService({ searchedDomains });
  await service.enrich(customer, [{ id: 'c', email: 'sales@gmail.com', primary: true }]);
  assert.equal(searchedDomains.length, 0, 'gmail.com 必须被排除');
  assert.equal(runs[0].status, 'company_mismatch');
});

test('website 脏值只取第一段，不得把社交域名当公司域名', async () => {
  const searchedDomains = [];
  const { service } = buildService({ searchedDomains });
  // 实测出现过的脏值：官网字段里混入了 facebook 链接
  await service.enrich({ ...customer, website: 'astor.com.au,https://www.facebook.com/x' }, []);
  assert.ok(searchedDomains.includes('astor.com.au'), '应只用清洗后的官网域名');
  assert.ok(!searchedDomains.includes('facebook.com'), '社交域名不得被当成公司域名');
});

test('国家不一致时放弃兜底，不发给别国公司的人', async () => {
  const people = makePerson({ country: 'United States' });
  const { service, runs } = buildService({ people });
  const result = await service.enrich(customer, contacts);
  assert.equal(result.status, 'company_mismatch', '国家不一致应放弃兜底');
  assert.equal(runs[0].researchSource, 'new', '未命中兜底不应打标记');
});

test('research_source 白名单外的未知值仍归为 new', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'domain-fallback-'));
  const store = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  store.recordEnrichment({ customerId: 'c', companyName: 'X', status: 'enriched', researchSource: 'domain_fallback' });
  store.recordEnrichment({ customerId: 'c', companyName: 'X', status: 'enriched', researchSource: 'completion' });
  store.recordEnrichment({ customerId: 'c', companyName: 'X', status: 'enriched', researchSource: 'whatever' });
  const sources = store.db.prepare('SELECT research_source FROM enrichment_runs ORDER BY rowid').all();
  assert.deepEqual(sources.map((row) => row.research_source), ['domain_fallback', 'completion', 'new']);
});
