import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  INDUSTRIES, classifyIndustry, industryLabel, industryKeys, isAutoSendingBlocked, INDUSTRY_KEY_OTHER,
} from '../src/lib/industry-map.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'industry-'));
}

function tempStore() {
  const dir = tempDir();
  return new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
}

/** 投递回执用桩：本测试只验证报表聚合逻辑，不验证投递库的写入细节。 */
function deliveryStub(map) {
  return { getMessageOutcomeMap: () => new Map(Object.entries(map).map(([k, v]) => [k, { status: v, email: '' }])) };
}

test('17 个标准行业且对外名称一律为英文', () => {
  assert.equal(INDUSTRIES.length, 17);
  for (const item of INDUSTRIES) {
    assert.match(item.key, /^[a-z-]+$/, `${item.key} 不是规范 key`);
    // 邮件是发给海外客户的，行业名不能含中文字符
    assert.doesNotMatch(item.label, /[一-龥]/, `${item.label} 含中文`);
    assert.equal(industryLabel(item.key), item.label);
  }
  assert.equal(industryKeys().length, 17);
});

test('CRM 自带的标准英文行业写法能被精确归类', () => {
  assert.equal(classifyIndustry({ industry: 'Road and public lighting' }).key, 'road-public-lighting');
  assert.equal(classifyIndustry({ industry: 'Indoor and commercial lighting' }).key, 'indoor-commercial-lighting');
  assert.equal(classifyIndustry({ industry: 'Medical instruments and equipment' }).key, 'medical-equipment');
  assert.equal(classifyIndustry({ industry: 'Signage and display equipment' }).key, 'signage-display');
  assert.equal(classifyIndustry({ industry: 'Other LED applications' }).key, 'other-led');
  assert.equal(classifyIndustry({ industry: 'Industrial automation' }).key, 'industrial-automation');
  assert.equal(classifyIndustry({ industry: 'System integration' }).key, 'system-integrator');
});

test('标准短语 + 后缀的复合写法仍能归到主行业', () => {
  // 真实数据里大量形如 "Indoor and commercial lighting; electrical/electronic manufacturing"
  const result = classifyIndustry({ industry: 'Indoor and commercial lighting; electrical/electronic manufacturing' });
  assert.equal(result.key, 'indoor-commercial-lighting');
  assert.equal(result.confident, true);
});

test('命中标准短语才算高置信，仅靠泛化词命中不算', () => {
  const strong = classifyIndustry({ industry: 'Medical instruments and equipment' });
  assert.equal(strong.confident, true);
  const weak = classifyIndustry({ industry: 'Some healthcare related trading company' });
  assert.equal(weak.confident, false);
});

test('没有任何线索时落到「其他行业」而不是瞎猜', () => {
  assert.equal(classifyIndustry({}).key, INDUSTRY_KEY_OTHER);
  assert.equal(classifyIndustry({ industry: '' }).key, INDUSTRY_KEY_OTHER);
  assert.equal(classifyIndustry({ industry: 'Venture capital and private equity' }).key, INDUSTRY_KEY_OTHER);
});

test('军用类优先于其他所有行业（避免同时命中时被降级）', () => {
  const result = classifyIndustry({ industry: 'Military equipment; industrial automation' });
  assert.equal(result.key, 'military-defense');
});

test('客户概况与关键词可作为补充证据', () => {
  const byProfile = classifyIndustry({ customerProfile: 'They build LED road lighting systems.' });
  assert.equal(byProfile.key, 'road-public-lighting');
  const byKeyword = classifyIndustry({ keywords: ['cctv installer', 'surveillance'] });
  assert.equal(byKeyword.key, 'security-surveillance');
});

test('军用类默认排除自动发送，关掉开关后立即恢复', () => {
  assert.equal(isAutoSendingBlocked('military-defense'), true);
  assert.equal(isAutoSendingBlocked('military-defense', { enabled: false }), false);
  assert.equal(isAutoSendingBlocked('industrial-automation'), false);
  assert.equal(isAutoSendingBlocked(''), false);
});

test('入队时把行业与类型写进任务记录', () => {
  const store = tempStore();
  const draft = {
    industry: 'Road and public lighting',
    customerType: 'contractor',
    emailSubject: 'Sub', emailBody: 'Body',
  };
  const created = store.enqueue({
    customerId: 'c1', contactId: 'k1', companyName: 'Road Co', contactName: 'Ann',
    email: 'ann@road.test', country: 'Peru', subject: 'Sub', htmlContent: '<p>Hi</p>',
    textContent: 'Hi', draft, subjectVariant: 'control',
    industryKey: 'road-public-lighting', customerType: 'contractor',
  });
  assert.equal(created.created, true);
  assert.equal(created.job.industryKey, 'road-public-lighting');
  assert.equal(created.job.customerType, 'contractor');
  assert.equal(draft.emailBody, 'Body'); // 记账过程不得改写草稿内容
  store.close();
});

test('历史任务回填行业标签，且重复执行幂等', () => {
  const store = tempStore();
  const created = store.enqueue({
    customerId: 'c2', contactId: 'k2', companyName: 'Med Co', contactName: 'Bo',
    email: 'bo@med.test', country: 'Peru', subject: 'Sub', htmlContent: '<p>Hi</p>', textContent: 'Hi',
    draft: { industry: 'Medical devices', customerType: 'factory' },
  });
  const classify = (draft) => classifyIndustry({ industry: draft?.industry, customerProfile: draft?.customerProfile });
  assert.equal(store.backfillIndustryKeys({ classify }).updated, 1);
  const job = store.getJob(created.job.id);
  assert.equal(job.industryKey, 'medical-equipment');
  assert.equal(job.customerType, 'factory');
  // 已填过的行不再被命中，重复回填是幂等的
  assert.equal(store.backfillIndustryKeys({ classify }).updated, 0);
  store.close();
});

test('报表按行业分组，打开率以「已送达」为分母', () => {
  const store = tempStore();
  const first = store.enqueue({
    customerId: 'c3', contactId: 'k3', companyName: 'Road Co', contactName: 'A',
    email: 'a@road.test', country: 'Peru', subject: 'S', htmlContent: '<p>1</p>', textContent: '1',
    industryKey: 'road-public-lighting', customerType: 'contractor',
  });
  const second = store.enqueue({
    customerId: 'c4', contactId: 'k4', companyName: 'Bounce Co', contactName: 'B',
    email: 'b@road.test', country: 'Peru', subject: 'S', htmlContent: '<p>2</p>', textContent: '2',
    industryKey: 'road-public-lighting', customerType: 'factory',
  });
  store.markSent(first.job.id, 'msg-0');
  store.markSent(second.job.id, 'msg-1');

  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: store,
    delivery: deliveryStub({ 'msg-0': 'opened', 'msg-1': 'hard_bounce' }),
    config: { marketing: { industry: { enabled: true, excludeMilitary: true } }, sales: {} },
  });
  const report = service.getIndustryReport({ days: 14 });
  assert.equal(report.groupBy, 'industry');
  assert.equal(report.rows.length, 1);
  const row = report.rows[0];
  assert.equal(row.key, 'road-public-lighting');
  assert.equal(row.label, 'Road & public lighting');
  assert.equal(row.sent, 2);
  assert.equal(row.delivered, 1); // 另一封硬退，不算送达
  assert.equal(row.opened, 1);
  // 1 打开 / 1 送达 = 100%，而不是 1/2（按已发出算是错的）
  assert.equal(row.openRate, 1);
  assert.equal(row.deliveredRate, 0.5);
  store.close();
});

test('报表支持按客户类型分组', () => {
  const store = tempStore();
  const factory = store.enqueue({
    customerId: 'c5', contactId: 'k5', companyName: 'Co A', contactName: 'A',
    email: 'a@x.test', country: 'Peru', subject: 'S', htmlContent: '<p>1</p>', textContent: '1',
    industryKey: 'industrial-automation', customerType: 'factory',
  });
  const distributor = store.enqueue({
    customerId: 'c6', contactId: 'k6', companyName: 'Co B', contactName: 'B',
    email: 'b@x.test', country: 'Peru', subject: 'S', htmlContent: '<p>2</p>', textContent: '2',
    industryKey: 'industrial-automation', customerType: 'distributor',
  });
  // 报表统计的是已发出的邮件，未发出的数据不进表
  store.markSent(factory.job.id, 'typed-factory');
  store.markSent(distributor.job.id, 'typed-distributor');
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: store, delivery: deliveryStub({}),
    config: { marketing: { industry: { enabled: true } }, sales: {} },
  });
  const report = service.getIndustryReport({ days: 14, groupBy: 'type' });
  assert.equal(report.groupBy, 'type');
  assert.deepEqual(report.rows.map((row) => row.key).sort(), ['distributor', 'factory']);
  store.close();
});

test('行业归类是纯记账，不触碰邮件正文与主题', () => {
  const store = tempStore();
  const body = 'We reviewed your road lighting projects and can support the rollout.';
  const subject = 'Power supply options for your lighting projects';
  const created = store.enqueue({
    customerId: 'c7', contactId: 'k7', companyName: 'Light Co', contactName: 'C',
    email: 'c@x.test', country: 'Peru', subject, htmlContent: `<p>${body}</p>`, textContent: body,
    draft: { industry: 'Road and public lighting', emailSubject: subject, emailBody: body },
    industryKey: classifyIndustry({ industry: 'Road and public lighting' }).key,
  });
  assert.equal(created.job.subject, subject);
  assert.equal(created.job.textContent, body);
  assert.equal(created.job.industryKey, 'road-public-lighting');
  store.close();
});

test('敏感行业闸门：军用被拦截，其余正常放行', () => {
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {}, marketing: null, delivery: null,
    config: { marketing: { industry: { enabled: true, excludeMilitary: true } }, sales: {} },
  });
  assert.equal(service.autoSendingBlockedFor('military-defense'), true);
  assert.equal(service.autoSendingBlockedFor('road-public-lighting'), false);
  assert.equal(service.autoSendingBlockedFor(''), false);

  const opened = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {}, marketing: null, delivery: null,
    config: { marketing: { industry: { enabled: true, excludeMilitary: false } }, sales: {} },
  });
  // 关掉开关后军用也放行，保证随时可以回退
  assert.equal(opened.autoSendingBlockedFor('military-defense'), false);
});
