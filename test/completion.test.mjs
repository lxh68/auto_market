import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { CompletionStore } from '../src/lib/completion-store.mjs';
import { CompletionService } from '../src/services/completion-service.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';
import { EnrichmentService } from '../src/services/enrichment-service.mjs';
import { researchWebsite } from '../src/lib/website-research.mjs';
import { getMarketingSettings, updateMarketingSettings } from '../src/lib/marketing-settings.mjs';
import { createConfig } from '../src/config.mjs';
import { businessDayKey } from '../src/lib/business-day.mjs';
import { FeishuClient } from '../src/lib/feishu-client.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-completion-'));
  const store = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  const completion = new CompletionStore({ db: store.db });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, completion, dir };
}
function pending(store, id, reasonCode = 'analysis_failed', now = new Date()) {
  store.recordExclusion({ customerId: id, companyName: id, reasonCode, reason: 'Missing evidence', createdAt: now.toISOString() });
}

test('independent quota charges failures, serializes separate connections, survives reopen and resets in Shanghai', (t) => {
  const { store, completion, dir } = fixture(t);
  const now = new Date('2026-10-13T15:59:00Z');
  for (let i = 0; i < 75; i++) store.recordEnrichment({ customerId: `new-${i}`, status: 'enriched' });
  pending(store, 'retry-a', 'analysis_failed', now); pending(store, 'retry-b', 'company_mismatch', now);
  completion.syncPending(now);
  const second = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  const peer = new CompletionStore({ db: second.db });
  const first = completion.reserve({ dailyLimit: 1, now });
  assert.ok(first);
  assert.equal(peer.reserve({ dailyLimit: 1, now }), null);
  completion.finish(first, { reason: 'External error', failed: true }, now);
  assert.equal(peer.reserve({ dailyLimit: 1, now }), null);
  assert.equal(peer.stats(now).completionUsedToday, 1);
  second.close();
  const tomorrow = new Date('2026-10-13T16:01:00Z');
  assert.equal(businessDayKey(tomorrow), '2026-10-14');
  assert.equal(completion.stats(tomorrow).completionUsedToday, 0);
  assert.ok(completion.reserve({ dailyLimit: 1, customerId: 'retry-a', now: tomorrow }));
  store.recordEnrichment({ customerId: 'old-completion-only', status: 'enriched', researchSource: 'completion' });
  store.enqueue({ customerId: 'old-completion-only', companyName: 'Retry', email: 'contact@example.com',
    subject: 'Hello', htmlContent: 'Hello', researchSource: 'completion' });
  assert.equal(store.getDailyMarketingStats().companiesPreparedToday, 75);
});

test('a company can attempt only once a day, pause works, and third unresolved round becomes terminal', (t) => {
  const { store, completion } = fixture(t);
  let now = new Date('2026-10-13T08:00:00Z');
  pending(store, 'retry', 'company_mismatch', now); completion.syncPending(now);
  completion.setPaused('retry', true);
  assert.equal(completion.reserve({ dailyLimit: 15, now }), null);
  completion.setPaused('retry', false);
  for (let round = 1; round <= 3; round++) {
    const attempt = completion.reserve({ dailyLimit: 15, now });
    assert.equal(attempt.rounds, round);
    completion.finish(attempt, { reason: 'No authoritative match' }, now);
    assert.equal(completion.reserve({ dailyLimit: 15, customerId: 'retry', now }), null);
    now = new Date(now.getTime() + 86_400_000);
  }
  completion.syncPending(now);
  assert.equal(completion.get('retry').status, 'not_found');
  assert.equal(completion.reserve({ dailyLimit: 15, now }), null);
});

test('completion results show each round with verification details and stable pagination', (t) => {
  const { store, completion } = fixture(t);
  const firstDay = new Date('2026-10-13T08:00:00Z');
  pending(store, 'result-a', 'analysis_failed', firstDay);
  pending(store, 'result-b', 'contact_not_found', firstDay);
  completion.syncPending(firstDay);
  const first = completion.reserve({ dailyLimit: 100, customerId: 'result-a', now: firstDay });
  completion.finish(first, { status: 'queued', reason: 'Completed', queuedCount: 2,
    writebackVerified: true, feishuReadbackVerified: true }, firstDay);
  const second = completion.reserve({ dailyLimit: 100, customerId: 'result-b', now: firstDay });
  completion.finish(second, { status: 'waiting', reason: 'External fetch failed', failed: true }, firstDay);
  const page = completion.listAttempts({ scope: 'all', limit: 1, now: firstDay });
  assert.equal(page.total, 2);
  assert.equal(page.items[0].customerId, 'result-b');
  assert.equal(page.items[0].result.reason, 'External fetch failed');
  const nextDay = new Date('2026-10-14T08:00:00Z');
  const third = completion.reserve({ dailyLimit: 100, customerId: 'result-b', now: nextDay });
  completion.finish(third, { status: 'queued', queuedCount: 1 }, nextDay);
  const older = completion.listAttempts({ scope: 'all', limit: 1, offset: 1, snapshot: page.snapshot, now: nextDay });
  assert.equal(older.total, 2);
  assert.equal(older.items[0].customerId, 'result-a');
  assert.equal(older.items[0].result.feishuReadbackVerified, true);
  const today = completion.listAttempts({ scope: 'today', now: nextDay });
  assert.equal(today.total, 1);
  assert.equal(today.items[0].round, 2);
});

test('interrupted work retains its charged quota and cannot silently repeat after restart', (t) => {
  const { store, completion } = fixture(t);
  const now = new Date('2026-10-13T08:00:00Z');
  pending(store, 'retry', 'contact_not_found', now); completion.syncPending(now);
  completion.reserve({ dailyLimit: 15, now });
  assert.equal(completion.recoverInterrupted(new Date(now.getTime() + 3 * 60 * 60_000)), 1);
  assert.equal(completion.stats(now).completionUsedToday, 1);
  assert.equal(completion.reserve({ dailyLimit: 15, customerId: 'retry', now }), null);
});

test('completion settings persist independently and reload through config without changing send switches', async (t) => {
  const { dir } = fixture(t);
  const envPath = path.join(dir, '.env');
  const config = createConfig({ envFile: envPath, processEnv: { DAILY_CANDIDATE_LIMIT: '75', EMAIL_SENDING_ENABLED: 'false' } });
  await updateMarketingSettings(config, { completionEnabled: true, dailyCompletionLimit: 15 }, { envPath });
  const restarted = createConfig({ envFile: envPath, processEnv: {} });
  assert.equal(restarted.marketing.dailyCandidateLimit, 75);
  assert.equal(restarted.marketing.dailyCompletionLimit, 15);
  assert.equal(restarted.marketing.completionEnabled, true);
  assert.equal(restarted.brevo.sendingEnabled, false);
  const before = fs.readFileSync(envPath, 'utf8');
  for (const invalid of [0, 301, 1.5]) await assert.rejects(updateMarketingSettings(config, { dailyCompletionLimit: invalid }, { envPath }));
  assert.equal(fs.readFileSync(envPath, 'utf8'), before);
  assert.equal(getMarketingSettings(restarted, { companiesPreparedToday: 75, completionUsedToday: 5 }).completionRemainingToday, 10);
});

function serviceFixture(t) {
  const { store, completion } = fixture(t);
  const config = {
    marketing: { enabled: true, researchEnabled: true, completionEnabled: true, dailyCompletionLimit: 15,
      dailyCandidateLimit: 75, dailyCompanyLimit: 100, dailyResearchLimit: 1000, companyCooldownDays: 7,
      autoApproveScore: 85, sendWindowStartHour: 9, sendWindowEndHour: 16 },
    fumeng: { writebackEnabled: true }, apollo: { apiKey: 'mock', minimumCompanyScore: 75 },
    feishu: { appToken: 'mock', tableId: 'mock' }, openai: { apiKey: 'mock' },
    sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
  };
  const customer = { id: 'retry', companyName: 'Example Power', website: 'example.com', country: 'India', customerStateId: '1' };
  const contact = { id: 'contact', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' };
  let apolloCalls = 0;
  const enriched = { status: 'enriched', customer, confidence: 100, organization: { id: 'org', domain: 'example.com' },
    contact, contactCandidates: [{ contact, person: { id: 'person', email: contact.email },
      source: 'apollo_search', emailVerified: true, writebackApplied: true, changes: [] }], changes: [], writebackApplied: true };
  const prior = store.recordEnrichment({ customerId: 'retry', companyName: customer.companyName, status: 'enriched',
    confidence: 100, contactEmail: contact.email, details: { enrichment: enriched, organization: enriched.organization } });
  store.db.prepare('UPDATE enrichment_runs SET created_at=?,feishu_record_id=? WHERE id=?')
    .run(new Date(Date.now() - 86_400_000).toISOString(), 'existing-audit', prior.id);
  for (let i = 0; i < 75; i++) store.recordEnrichment({ customerId: `new-${i}`, status: 'enriched' });
  pending(store, 'retry');
  const marketing = new MarketingService({ config, marketing: store, brevo: {},
    fumeng: { getCustomer: async () => customer, listContacts: async () => [contact] },
    enrichment: { enrich: async () => { apolloCalls++; return enriched; } },
    drafts: { researchCompany: async () => ({ status: 'fetched', text: 'Power supply distributor',
      signals: { directFit: true }, pages: [{ url: 'https://example.com/products' }] }),
      analyzeCompanyFromData: async () => ({ draft: { qualified: true, compliance: { approved: true, issues: [] },
        reviewRequired: false, emailSubject: 'Industrial power supply support', qualificationReason: 'Relevant distributor',
        emailBody: Array.from({ length: 100 }, (_, i) => `word${i}`).join(' ') } }) },
    feishu: { createResearchRecord: async () => { throw new Error('Must reuse existing audit'); }, updateResearchRecord: async () => ({}) },
  });
  return { store, completion, config, marketing, customer, contact, apolloCalls: () => apolloCalls };
}

test('AI-only completion works with new quota exhausted, reuses saved Apollo, and queues once without sending', async (t) => {
  const f = serviceFixture(t);
  const service = new CompletionService({ store: f.completion, marketing: f.marketing, config: f.config });
  const result = await service.run({ limit: 1 });
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, 'queued');
  assert.equal(f.apolloCalls(), 0);
  assert.equal(f.store.getDailyMarketingStats().companiesPreparedToday, 75);
  assert.equal(f.completion.stats().completionUsedToday, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM marketing_jobs').get().n, 1);
  assert.equal((await service.run({ limit: 1 })).processed, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM marketing_jobs').get().n, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM marketing_jobs WHERE status=?').get('sent').n, 0);
});

test('readback mismatch prevents completion contacts from entering the send queue', async (t) => {
  const f = serviceFixture(t);
  f.marketing.enrichment.enrich = async () => ({ status: 'enriched', customer: f.customer, confidence: 100,
    contactCandidates: [{ contact: f.contact, source: 'apollo_search', emailVerified: true,
      writebackApplied: true, changes: [{ entity: 'contact', field: 'create', value: 'different@example.com' }] }],
    changes: [{ entity: 'contact', field: 'create', value: 'different@example.com' }] });
  f.marketing.feishu.createResearchRecord = async () => ({ record_id: 'audit' });
  const result = await f.marketing.prepareCustomer({ customerId: 'retry', completion: { attemptId: 'verified-reservation' } });
  assert.equal(result.enrichment.writebackVerified, false);
  assert.equal(result.queued, false);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM marketing_jobs').get().n, 0);
});

test('cached completion respects a newly blocked customer and does not consume Apollo when research is paused', async (t) => {
  const f = serviceFixture(t);
  f.customer.customerStateId = '3';
  f.config.marketing.researchEnabled = false;
  const service = new CompletionService({ store: f.completion, marketing: f.marketing, config: f.config });
  const result = await service.run({ limit: 1 });
  assert.equal(result.results[0].status, 'excluded');
  assert.equal(f.apolloCalls(), 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM marketing_jobs').get().n, 0);
});

test('Feishu readback mismatch no longer blocks the email (plan B: degrade, keep auditing locally)', async (t) => {
  const f = serviceFixture(t);
  f.marketing.feishu.getDraftRecord = async () => ({ customerId: 'another-company', notes: 'Wrong audit' });
  const service = new CompletionService({ store: f.completion, marketing: f.marketing, config: f.config });
  const result = await service.run({ limit: 1 });
  // 方案 B（2026-11-03）：读回核对失败只影响审计档案，不再把邮件挡在 waiting。
  assert.equal(result.results[0].status, 'queued');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM marketing_jobs').get().n, 1);
});

test('deep website evidence follows same-site product/contact pages and rejects private redirects and foreign emails', async () => {
  const calls = [];
  const result = await researchWebsite('example.com', { deep: true,
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async (url) => {
      calls.push(String(url)); const p = new URL(url).pathname;
      if (p === '/') return new Response('<title>Example</title><a href="/products">Products</a><a href="/contact">Contact</a><a href="/about">About</a><a href="https://foreign.com/contact">Contact</a>');
      if (p === '/products') return new Response('<p>MEAN WELL industrial power supplies</p>');
      if (p === '/contact') return new Response('<a href="mailto:sales@example.com">sales@example.com</a> other@foreign.com');
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/private' } });
    },
  });
  assert.equal(result.signals.directFit, true);
  assert.deepEqual(result.publicContacts.map((c) => c.email), ['sales@example.com']);
  assert.equal(result.pages.length, 3);
  assert.ok(result.pageFailures.length);
  assert.ok(calls.every((url) => new URL(url).hostname === 'example.com'));
});

test('expanded contact strategy tries broader roles, uses published same-company emails and records provenance', async () => {
  const queries = []; const added = []; const runs = [];
  const service = new EnrichmentService({
    config: { apollo: { minimumCompanyScore: 75, maxPeoplePerCompany: 5 }, fumeng: { writebackEnabled: true } },
    apollo: { enrichOrganization: async () => ({ name: 'Example', domain: 'example.com', website: 'example.com' }),
      searchPeople: async (query) => { queries.push(query); return []; } },
    fumeng: { addContact: async (_customer, c) => { added.push(c); return { id: 'new', ...c }; } },
    marketing: { recordEnrichment: (r) => { runs.push(r); return { id: 'run' }; } },
    websiteResearch: async () => ({ status: 'fetched', finalUrl: 'https://example.com', title: 'Example',
      publicContacts: [{ email: 'sales@example.com', sourceUrl: 'https://example.com/contact' }, { email: 'bad@foreign.com' }] }),
  });
  const result = await service.enrich({ id: 'example', companyName: 'Example', website: 'example.com', customerStateId: '1' }, [], { expanded: true, researchSource: 'completion' });
  assert.equal(queries.length, 2);
  assert.equal(queries[1].titles.length, 0);
  assert.deepEqual(added.map((c) => c.email), ['sales@example.com']);
  assert.equal(result.contactCandidates[0].source, 'official_website');
  assert.equal(result.contactCandidates[0].emailVerified, false);
  assert.equal(runs[0].researchSource, 'completion');
  assert.equal(runs[0].details.enrichment.contactCandidates[0].person.sourceUrl, 'https://example.com/contact');
  assert.match(added[0].remarks, /Official website https:\/\/example.com\/contact/);
});

test('expanded company matching tries normalized names but rejects foreign and ambiguous companies', async () => {
  const queries = [];
  const service = new EnrichmentService({ config: { apollo: { minimumCompanyScore: 75 } },
    apollo: { searchOrganizations: async ({ name }) => {
      queries.push(name);
      return name === 'example power' ? [{ name: 'Example Power', domain: 'example.com', country: 'India' }]
        : [{ name: 'Different Company', domain: 'wrong.com', country: 'USA' }];
    } }, fumeng: {}, marketing: {} });
  const customer = { companyName: 'Example Power Ltd', country: 'India' };
  const found = await service.findOrganization(customer, { expanded: true });
  assert.equal(found.organization.domain, 'example.com');
  assert.ok(queries.includes('example power'));
  service.apollo.searchOrganizations = async () => [{ name: 'Example Power Ltd', domain: 'foreign.com', country: 'USA' }];
  assert.equal((await service.findOrganization(customer, { expanded: true })).confidence, 0);
  service.apollo.searchOrganizations = async () => [
    { name: 'Example Power Ltd', domain: 'one.com', country: 'India' },
    { name: 'Example Power Ltd', domain: 'two.com', country: 'India' },
  ];
  assert.equal((await service.findOrganization(customer, { expanded: true })).organization, null);
});

test('Feishu completion audit includes attempt, round, cached source, readback outcome and website sources', async () => {
  const client = new FeishuClient({});
  let written;
  client.ensureResearchAuditFields = async () => ({ fields: ['备注', '筛选结果'].map((field_name) => ({ field_name })) });
  client.updateDraftRecord = async (_id, fields) => { written = fields; };
  await client.updateResearchRecord('audit', { customer: { id: 'example', companyName: 'Example' },
    enrichment: { status: 'enriched', completionContext: { attemptId: 'attempt', round: 2,
      reusedApolloData: true, writebackVerified: true, changedFields: 0 } },
    websiteEvidence: { status: 'fetched', signals: {}, pages: [{ url: 'https://example.com/products' }] },
    screeningResult: '已进入营销队列' });
  assert.match(written['备注'], /处理来源: 自动补全/);
  assert.match(written['备注'], /补全轮次: 2\/3/);
  assert.match(written['备注'], /未重复调用Apollo/);
  assert.match(written['备注'], /本轮新增回填字段: 0/);
  assert.match(written['备注'], /https:\/\/example.com\/products/);
  assert.equal(written['筛选结果'], '已进入营销队列');
});
