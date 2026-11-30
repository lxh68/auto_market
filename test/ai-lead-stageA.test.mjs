import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { AiLeadStore } from '../src/lib/ai-lead-store.mjs';
import { EnrichmentService } from '../src/services/enrichment-service.mjs';
import { draftQuality } from '../src/services/marketing-service.mjs';

// AI 获客 A 阶段（2026-10-30 拍板）：
//   ① store：phone 契约对齐 + 转接状态机（pending/handed_off）+ 编辑幂等保护 + 折中删除；
//   ② 影子通道豁免①②：前置分门（freeScore<20 跳公司研究、total<40 置 unqualified）对 aiLead 不生效，
//      孚盟客户（aiLead=false）行为一个像素不变；
//   ③ draftQuality forceManualReview：AI 线索自评问题降为 warnings，内容硬伤照拦；
//   ④ 孚盟日额排除 ai:% 影子客户（AI 转接走独立 150/日额度）。

function lead(overrides = {}) {
  return {
    leadId: 'lead-a1',
    companyName: 'Apex Industrial Controls',
    domain: 'apex-controls.com',
    contactName: 'Raj Patel',
    contactEmail: 'raj@apex-controls.com',
    phone: '+91 98765 43210',
    country: 'India',
    jobTitle: 'Purchasing Manager',
    productInterest: 'LED drivers and DIN-rail power supplies',
    ...overrides,
  };
}

test('ai_leads 幂等迁移补 phone/handoff 列，phone 随 intake 落库', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-stageA-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // 模拟 2026-10-29 一期的旧表结构（无 phone/handoff 列）
  const db = new DatabaseSync(path.join(directory, 'old.sqlite'));
  db.exec(`CREATE TABLE ai_leads (
    lead_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL,
    domain TEXT NOT NULL UNIQUE, company_name TEXT NOT NULL, contact_name TEXT NOT NULL,
    contact_email TEXT NOT NULL, country TEXT NOT NULL DEFAULT '', job_title TEXT NOT NULL DEFAULT '',
    linkedin TEXT NOT NULL DEFAULT '', product_interest TEXT NOT NULL DEFAULT '',
    meta_json TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'ai_acquisition',
    status TEXT NOT NULL DEFAULT 'received', payload_hash TEXT NOT NULL, received_at TEXT NOT NULL
  );`);
  db.close();

  const store = new AiLeadStore({ db: new DatabaseSync(path.join(directory, 'old.sqlite')) });
  const received = store.receive(lead());
  assert.equal(received.ok, true);
  const record = store.getRecord('lead-a1');
  assert.equal(record.phone, '+91 98765 43210');
  const columns = new Set(store.db.prepare('PRAGMA table_info(ai_leads)').all().map((item) => item.name));
  for (const name of ['phone', 'handoff_at', 'handoff_error', 'handoff_result']) {
    assert.ok(columns.has(name), `迁移应补齐列 ${name}`);
  }
  // 幂等迁移：重开不报错
  assert.doesNotThrow(() => new AiLeadStore({ db: store.db }));
});

test('编辑不重算 payload_hash（对方重推原内容仍幂等），域名改动查重', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-edit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => marketing.close());
  const store = new AiLeadStore({ db: marketing.db });
  store.receive(lead());
  store.receive(lead({ leadId: 'lead-a2', domain: 'nordlicht-power.de', contactName: 'Anna Weber', contactEmail: 'anna@nordlicht-power.de' }));

  const before = store.getRecord('lead-a1');
  const updated = store.update('lead-a1', { contactName: 'Raj P.', phone: '+91 90000 00000' });
  assert.equal(updated.contactName, 'Raj P.');
  assert.equal(updated.payloadHash, before.payloadHash, '编辑不得重算 payload_hash（幂等协议保护）');
  // 对方重推原始内容仍幂等回原回执
  const again = store.receive(lead());
  assert.equal(again.receiptId, before.receiptId);

  // 非法邮箱打回；域名撞另一条记录打回
  assert.throws(() => store.update('lead-a1', { contactEmail: 'not-an-email' }), { code: 'INVALID_LEAD' });
  assert.throws(() => store.update('lead-a1', { domain: 'nordlicht-power.de' }), { code: 'DOMAIN_CONFLICT' });
});

test('转接状态机：pending 锁删除、日额计数、死行恢复、handed_off 可删', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-handoff-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => marketing.close());
  const store = new AiLeadStore({ db: marketing.db });
  store.receive(lead());
  store.receive(lead({ leadId: 'lead-a2', domain: 'nordlicht-power.de', contactName: 'Anna Weber', contactEmail: 'anna@nordlicht-power.de' }));

  assert.equal(store.countHandoffsToday(), 0);
  store.markHandoff('lead-a1', { status: 'pending' });
  assert.equal(store.countHandoffsToday(), 1);
  assert.throws(() => store.remove('lead-a1'), { code: 'HANDOFF_IN_PROGRESS' });

  store.markHandoff('lead-a1', { status: 'handed_off', result: { jobId: 'job-1' } });
  const done = store.getRecord('lead-a1');
  assert.equal(done.status, 'handed_off');
  assert.equal(done.handoffResult.jobId, 'job-1');
  assert.equal(store.countHandoffsToday(), 1);

  // 崩溃安全：pending 超 30 分钟的死行落 handed_off + 中断提示
  store.markHandoff('lead-a2', { status: 'pending' });
  marketing.db.prepare('UPDATE ai_leads SET handoff_at = ? WHERE lead_id = ?')
    .run(new Date(Date.now() - 31 * 60 * 1000).toISOString(), 'lead-a2');
  store.recoverStalePending();
  const recovered = store.getRecord('lead-a2');
  assert.equal(recovered.status, 'handed_off');
  assert.match(recovered.handoffError, /中断/);

  // handed_off 可删；manual 线索前缀与删除
  store.remove('lead-a1');
  assert.equal(store.getRecord('lead-a1'), null);
  const manual = store.createManual({ companyName: 'Manual Co', domain: 'manual-co.com', contactName: 'A', contactEmail: 'a@manual-co.com' });
  assert.match(manual.leadId, /^manual:/);
  store.remove(manual.leadId);
});

// 自动转接候选（2026-11-14）：只取 received、最旧优先，转接过/失败的不自动重试。
test('listReceived 只取 received 最旧优先，handed_off 不自动重试', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-list-received-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => marketing.close());
  const store = new AiLeadStore({ db: marketing.db });
  store.receive(lead());
  store.receive(lead({ leadId: 'lead-a2', domain: 'nordlicht-power.de', contactName: 'Anna Weber', contactEmail: 'anna@nordlicht-power.de' }));
  store.receive(lead({ leadId: 'lead-a3', domain: 'delta-elektro.com', contactName: 'Chen Wei', contactEmail: 'chen@delta-elektro.com' }));

  // 最旧优先（lead-a1 先入）
  assert.deepEqual(store.listReceived().map((item) => item.leadId), ['lead-a1', 'lead-a2', 'lead-a3']);
  assert.equal(store.listReceived({ limit: 2 }).length, 2);

  // 转接过（handed_off，含失败重试语义）的不再出现在自动候选里
  store.markHandoff('lead-a1', { status: 'handed_off', result: { queued: true } });
  store.markHandoff('lead-a2', { status: 'handed_off', error: '转接失败' });
  assert.deepEqual(store.listReceived().map((item) => item.leadId), ['lead-a3']);
});

test('影子通道豁免①：freeScore<20 时孚盟跳公司研究，AI 线索照常研究', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-exempt-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const weakCustomer = {
    id: 'customer-weak', companyName: 'Weak Signal Trading', website: '',
    country: '', industry: '', customerStateId: '',
  };
  const makeService = () => {
    let orgCalls = 0;
    const service = new EnrichmentService({
      apollo: {
        enrichOrganization: async () => { orgCalls += 1; return null; },
        // 无 website 时 findOrganization 走 searchOrganizations（按公司名搜），命中同名公司
        searchOrganizations: async () => {
          orgCalls += 1;
          return [{ id: 'org-1', name: 'Weak Signal Trading', domain: 'weak.example' }];
        },
        matchPerson: async () => null,
        searchPeople: async () => [],
      },
      fumeng: {},
      marketing: { recordEnrichment: () => ({ id: 'run-1' }) },
      config: { apollo: { minimumCompanyScore: 75, maxPeoplePerCompany: 5 }, fumeng: { writebackEnabled: false }, marketing: { researchAiLeadsEnabled: true } },
    });
    service.domainFallback = async () => null;
    service.websiteResearch = async () => null;
    service.fallbackEnabled = () => false;
    return { service, orgCalls: () => orgCalls };
  };

  // 孚盟口径（aiLead=false）：行为不变——freeScore<20 跳过公司研究（省 Apollo 积分）
  const fumen = makeService();
  const fumenResult = await fumen.service.enrich(weakCustomer, []);
  assert.equal(fumen.orgCalls(), 0, '孚盟弱信号不应调公司研究（省 Apollo 积分）');
  assert.equal(fumenResult.prescore.unqualified, true);
  assert.equal(fumenResult.prescore.total < 40, true);

  // AI 线索（aiLead=true）：豁免①——照常做公司确认
  const ai = makeService();
  await ai.service.enrich(weakCustomer, [], { aiLead: true });
  assert.ok(ai.orgCalls() >= 1, 'AI 线索即使 freeScore<20 也要做公司确认');
});

test('影子通道豁免②：total<40 时孚盟置 unqualified，AI 线索不置且照常 reveal', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-exempt2-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const weakCustomer = {
    id: 'customer-weak2', companyName: 'Weak Signal Trading', website: '',
    country: '', industry: '', customerStateId: '',
  };
  const makeService = () => {
    const service = new EnrichmentService({
      apollo: {
        enrichOrganization: async () => null,
        // 同名公司可匹上（scoreOrganization 名称精确匹配 = 80 ≥ 75 → B=30），但免费分 0 → total=30<40
        searchOrganizations: async () => [{ id: 'org-1', name: 'Weak Signal Trading', domain: 'weak.example' }],
        matchPerson: async () => null,
        searchPeople: async () => [],
      },
      fumeng: {},
      marketing: { recordEnrichment: () => ({ id: 'run-1' }) },
      config: { apollo: { minimumCompanyScore: 75, maxPeoplePerCompany: 5 }, fumeng: { writebackEnabled: false }, marketing: { researchAiLeadsEnabled: true } },
    });
    service.domainFallback = async () => null;
    service.websiteResearch = async () => null;
    service.fallbackEnabled = () => false;
    return service;
  };

  // 孚盟：freeScore=0 → 跳公司研究 B=0 → total=0<40 → unqualified（老行为一个像素不变）
  const fumenResult = await makeService().enrich(weakCustomer, []);
  assert.equal(fumenResult.prescore.total, 0);
  assert.equal(fumenResult.prescore.unqualified, true);

  // AI：公司可匹上 B=30 → total=30<40 → 不置 unqualified（豁免②），照常走 reveal 档位
  const aiResult = await makeService().enrich(weakCustomer, [], { aiLead: true });
  assert.equal(aiResult.prescore.total, 30);
  assert.equal(Boolean(aiResult.prescore.unqualified), false);
});

test('draftQuality forceManualReview：AI 自评问题降为 warnings，内容硬伤照拦', () => {
  const enrichment = {
    contact: { email: 'raj@apex-controls.com', jobRole: 'Purchasing Manager', linkedin: '' },
    emailVerified: true, changes: [], writebackApplied: true, writebackError: '', confidence: 80, source: 'apollo_match',
  };
  const cleanDraft = {
    qualified: false, // AI 自评非精准（豁免②已放行到这里）
    compliance: { approved: true, issues: [] },
    reviewRequired: true,
    emailSubject: 'Reliable industrial power supply support',
    emailBody: Array.from({ length: 100 }, (_, index) => `word${index}`).join(' '),
  };
  // 普通口径（孚盟）：qualified=false + reviewRequired → 拦
  const fumen = draftQuality({ enrichment, draft: cleanDraft, autoApproveScore: 85 });
  assert.equal(fumen.approved, false);
  assert.ok(fumen.issues.includes('客户被 AI 判定为不适合营销'));

  // forceManualReview（AI 线索）：自评问题降为 warnings，内容干净即可入队（needs_attention）
  const forced = draftQuality({ enrichment, draft: cleanDraft, autoApproveScore: 85, forceManualReview: true });
  assert.equal(forced.approved, true);
  assert.equal(forced.issues.length, 0);
  assert.ok(forced.warnings.some((item) => item.includes('人工复核')));

  // 内容硬伤（价格词）：forceManualReview 也拦
  const leaking = { ...cleanDraft, emailBody: `${cleanDraft.emailBody} at USD 12.50 each` };
  const blocked = draftQuality({ enrichment, draft: leaking, autoApproveScore: 85, forceManualReview: true });
  assert.equal(blocked.approved, false);
  assert.ok(blocked.issues.some((item) => item.includes('价格')));
});

test('孚盟日额排除 ai:% 影子客户，发信总额仍计入', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-stats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => marketing.close());
  const now = new Date().toISOString();
  const insertJob = (id, customerId) => marketing.db.prepare(`INSERT INTO marketing_jobs
    (id, campaign, dedupe_key, customer_id, company_name, email, subject, html_content, status, scheduled_at, created_at, updated_at, research_source)
    VALUES (?, 'always_on', ?, ?, 'Co', 'a@b.com', 's', 'h', 'queued', ?, ?, ?, 'new')`)
    .run(id, `dedupe-${id}`, customerId, now, now, now);
  insertJob('job-fumen', 'customer-1');
  insertJob('job-ai', 'ai:lead-a1');
  marketing.db.prepare(`INSERT INTO enrichment_runs (id, customer_id, company_name, status, created_at, research_source)
    VALUES ('run-ai', 'ai:lead-a1', 'Co', 'enriched', ?, 'new')`).run(now);

  const stats = marketing.getDailyMarketingStats(new Date());
  assert.equal(stats.companiesPreparedToday, 1, 'ai:% 不占孚盟研究日额（只剩 customer-1）');
  assert.equal(stats.companiesMarketedToday, 1, 'ai:% 不占孚盟公司日额');
  assert.equal(stats.emailsAllocatedToday, 2, '发信总额是全局安全上限，AI 线索照样计入');
});

test('ai 线索审计走 ai_lead_events，不受 marketing_events 的 job_id 强外键约束', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-lead-audit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // MarketingStore 构造即 PRAGMA foreign_keys=ON——与生产同约束
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  const store = new AiLeadStore({ db: marketing.db });
  store.receive(lead({ leadId: 'lead-audit', domain: 'audit-controls.com' }));

  // 复现历史 bug：leadId 当 job_id 写 marketing_events 必炸外键
  assert.throws(() => marketing.addEvent('lead-audit', 'ai_lead_deleted', '{}'), /FOREIGN KEY/);
  // 修复后：ai_lead_events 落审计，删除动作照常
  assert.doesNotThrow(() => store.addEvent('lead-audit', 'ai_lead_deleted', '{"reason":"smoke"}'));
  store.remove('lead-audit');
  assert.equal(store.getRecord('lead-audit'), null);
  const rows = marketing.db.prepare('SELECT lead_id, event, detail FROM ai_lead_events WHERE lead_id = ?').all('lead-audit');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'ai_lead_deleted');
  assert.equal(rows[0].detail, '{"reason":"smoke"}');
});
