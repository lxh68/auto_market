import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import {
  classifyCustomerSource, collectDevelopableCustomers, buildDevelopableFeed, developableRows, DEVELOPABLE_COLUMNS,
} from '../src/lib/developable-customers.mjs';

function makeDelivery(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-delivery-'));
  const store = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function makeMarketing(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-marketing-'));
  const store = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function seedMessage(store, { messageKey, email, customerId, recordId = 'record-1' }) {
  store.db.prepare(`
    INSERT INTO delivery_messages (
      message_key, message_id, account_id, email, subject, status, stopped, record_id, customer_id,
      campaign, first_event_at, last_event_at, failure_reason, updated_at
    ) VALUES (?, ?, 'acc-1', ?, 'Subject', 'clicked', 0, ?, ?, 'first_touch_v1', ?, ?, '', ?)
  `).run(messageKey, `msg-${messageKey}`, email, recordId, customerId,
    '2026-11-10T01:00:00.000Z', '2026-11-12T02:00:00.000Z', '2026-11-12T02:00:00.000Z');
}

function seedEvent(store, { eventKey, messageKey, email, type, occurredAt }) {
  store.db.prepare(`
    INSERT INTO delivery_events (
      event_key, message_key, message_id, account_id, event_type, raw_event, email, subject,
      occurred_at, received_at, reason, link, tags_json, record_id, customer_id, sender_email, payload_json
    ) VALUES (?, ?, 'msg-1', 'acc-1', ?, '{}', ?, 'Subject', ?, ?, '', '', '[]', 'record-1', 'customer-1', '', '{}')
  `).run(eventKey, messageKey, type, email, occurredAt, occurredAt);
}

test('getEngagedRecipients：打开/点击任一达阈值即入选，按最近互动倒序', (t) => {
  const delivery = makeDelivery(t);
  seedMessage(delivery, { messageKey: 'm1', email: 'a@example.com', customerId: 'customer-a' });
  seedMessage(delivery, { messageKey: 'm2', email: 'b@example.com', customerId: 'customer-b' });
  seedMessage(delivery, { messageKey: 'm3', email: 'c@example.com', customerId: 'customer-c' });
  // a：打开 2 次（无点击）；b：点击 1 次；c：只有送达事件（应落选）
  seedEvent(delivery, { eventKey: 'e1', messageKey: 'm1', email: 'a@example.com', type: 'opened', occurredAt: '2026-11-11T01:00:00.000Z' });
  seedEvent(delivery, { eventKey: 'e2', messageKey: 'm1', email: 'a@example.com', type: 'opened', occurredAt: '2026-11-12T01:00:00.000Z' });
  seedEvent(delivery, { eventKey: 'e3', messageKey: 'm2', email: 'b@example.com', type: 'clicked', occurredAt: '2026-11-13T01:00:00.000Z' });
  seedEvent(delivery, { eventKey: 'e4', messageKey: 'm3', email: 'c@example.com', type: 'delivered', occurredAt: '2026-11-13T05:00:00.000Z' });

  const threshold1 = delivery.getEngagedRecipients({ minOpens: 1, minClicks: 1 });
  assert.equal(threshold1.length, 2);
  assert.equal(threshold1[0].email, 'b@example.com'); // 最近互动 11-13 在前
  assert.equal(threshold1[0].clickCount, 1);
  assert.equal(threshold1[1].email, 'a@example.com');
  assert.equal(threshold1[1].openCount, 2);
  assert.equal(threshold1[1].lastInteractionAt, '2026-11-12T01:00:00.000Z');
  assert.equal(threshold1[1].customerId, 'customer-a');

  // 阈值 2：a（打开 2）留，b（点击 1）落
  const threshold2 = delivery.getEngagedRecipients({ minOpens: 2, minClicks: 2 });
  assert.equal(threshold2.length, 1);
  assert.equal(threshold2[0].email, 'a@example.com');
});

test('describeRecipientDirectory：公司档案取最近任务，联系方式取最近背调明细', (t) => {
  const marketing = makeMarketing(t);
  const now = new Date().toISOString();
  marketing.db.prepare(`
    INSERT INTO marketing_jobs (
      id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email, country,
      time_zone, subject, html_content, text_content, status, score, scheduled_at, created_at, updated_at, industry_key
    ) VALUES ('old-job', 'first_touch_v1', 'k1', 'customer-1', 'c1', '旧公司名', '旧联系人', 'buyer@example.com', '德国',
      'UTC', 's', '<p>x</p>', 'x', 'sent', 90, ?, ?, ?, 'road-public-lighting')
  `).run('2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', now);
  marketing.db.prepare(`
    INSERT INTO marketing_jobs (
      id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email, country,
      time_zone, subject, html_content, text_content, status, score, scheduled_at, created_at, updated_at, industry_key
    ) VALUES ('new-job', 'first_touch_v1', 'k2', 'customer-1', 'c1', '新公司名', '新联系人', 'buyer@example.com', '德国',
      'UTC', 's', '<p>x</p>', 'x', 'sent', 90, ?, ?, ?, 'industrial-automation')
  `).run('2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z', now);
  marketing.db.prepare(`
    INSERT INTO enrichment_runs (
      id, customer_id, company_name, status, confidence, details_json, created_at
    ) VALUES ('run-1', 'customer-1', '新公司名', 'enriched', 80, ?, ?)
  `).run(JSON.stringify({
    enrichment: {
      contact: { whatsapp: '+60 12-345 6789', linkedin: 'https://linkedin.com/in/buyer' },
      person: { linkedinUrl: 'https://linkedin.com/in/apollo-person' },
      organization: { website: 'https://buyer.example' },
    },
    raw: { organization: { phone: '+49 30 123456' } },
  }), '2026-11-06T00:00:00.000Z');

  const directory = marketing.describeRecipientDirectory(['buyer@example.com', 'missing@example.com']);
  assert.equal(directory.size, 1);
  const entry = directory.get('buyer@example.com');
  assert.equal(entry.companyName, '新公司名');
  assert.equal(entry.contactName, '新联系人');
  assert.equal(entry.country, '德国');
  assert.equal(entry.customerId, 'customer-1');
  assert.equal(entry.industryKey, 'industrial-automation'); // 取最近一条任务的行业
  assert.equal(entry.website, 'https://buyer.example');
  assert.equal(entry.phone, '+49 30 123456');
  assert.equal(entry.whatsapp, '+60 12-345 6789');
  assert.equal(entry.linkedin, 'https://linkedin.com/in/buyer');
});

test('describeRecipientDirectory：AI 获客官网/电话回 ai_leads 兜底补齐，且不覆盖背调结果', (t) => {
  const marketing = makeMarketing(t);
  // ai_leads 由 AiLeadStore 建表，MarketingStore 不自建；本用例按生产 DDL 建一份用于验证兜底逻辑。
  marketing.db.exec(`
    CREATE TABLE IF NOT EXISTS ai_leads (
      lead_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL,
      domain TEXT NOT NULL UNIQUE, company_name TEXT NOT NULL, contact_name TEXT NOT NULL,
      contact_email TEXT NOT NULL, country TEXT NOT NULL DEFAULT '', job_title TEXT NOT NULL DEFAULT '',
      linkedin TEXT NOT NULL DEFAULT '', product_interest TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'ai_acquisition',
      status TEXT NOT NULL DEFAULT 'received', payload_hash TEXT NOT NULL, received_at TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '', extra_emails TEXT NOT NULL DEFAULT ''
    );
  `);
  const now = new Date().toISOString();
  const seedJob = (id, customerId, email) => marketing.db.prepare(`
    INSERT INTO marketing_jobs (
      id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email, country,
      time_zone, subject, html_content, text_content, status, score, scheduled_at, created_at, updated_at, industry_key
    ) VALUES (?, 'first_touch_v1', ?, ?, 'c1', 'Aifil', 'Info', ?, 'Italy',
      'UTC', 's', '<p>x</p>', 'x', 'sent', 90, ?, ?, ?, 'other-industry')
  `).run(id, `dk-${id}`, customerId, email, '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z', now);
  const seedLead = (leadId, domain, website, phone) => marketing.db.prepare(`
    INSERT INTO ai_leads (lead_id, receipt_id, customer_id, domain, company_name, contact_name, contact_email,
      status, payload_hash, received_at, phone, website)
    VALUES (?, ?, ?, ?, 'Aifil', 'Info', ?, 'handed_off', ?, '2026-11-19T01:00:00.000Z', ?, ?)
  `).run(leadId, `r-${leadId}`, `ai:${leadId}`, domain, `${leadId}@${domain}`, `h-${leadId}`, phone, website);

  // ① 轻量路径：details 只有顶层 organization，没有 enrichment 层 → 官网/电话在第二段都取不到
  seedJob('ai-job-1', 'ai:lead-1', 'lead-1@aifil.it');
  seedLead('lead-1', 'aifil.it', 'https://aifil.it', '+39 02 123456');
  marketing.db.prepare(`
    INSERT INTO enrichment_runs (id, customer_id, company_name, status, confidence, details_json, created_at)
    VALUES ('run-ai-1', 'ai:lead-1', 'Aifil', 'enriched', 10, ?, '2026-11-19T02:00:00.000Z')
  `).run(JSON.stringify({
    organization: { website: 'https://aifil.it', domain: 'aifil.it' },
    skippedResearch: 'ai_lead_switch_off', prescore: {},
  }));

  // ② 背调已有官网（enrichment 层）→ 优先用背调结果，不能被 ai_leads 覆盖；电话仍可由线索补
  seedJob('ai-job-2', 'ai:lead-2', 'lead-2@lead2.example');
  seedLead('lead-2', 'lead2.example', 'https://lead-source.example', '+1 555 0100');
  marketing.db.prepare(`
    INSERT INTO enrichment_runs (id, customer_id, company_name, status, confidence, details_json, created_at)
    VALUES ('run-ai-2', 'ai:lead-2', 'Aifil', 'enriched', 80, ?, '2026-11-19T02:00:00.000Z')
  `).run(JSON.stringify({ enrichment: { organization: { website: 'https://backfill.example' } } }));

  // ③ ai_leads 里没有对应行 → 不抛错、字段留空
  seedJob('ai-job-3', 'ai:lead-3', 'lead-3@lead3.example');

  const directory = marketing.describeRecipientDirectory(['lead-1@aifil.it', 'lead-2@lead2.example', 'lead-3@lead3.example']);
  const one = directory.get('lead-1@aifil.it');
  assert.equal(one.website, 'https://aifil.it'); // 顶层取不到 → 由 ai_leads 补齐
  assert.equal(one.phone, '+39 02 123456');
  const two = directory.get('lead-2@lead2.example');
  assert.equal(two.website, 'https://backfill.example'); // 背调结果优先，不被线索覆盖
  assert.equal(two.phone, '+1 555 0100'); // 电话仍由线索补齐
  const three = directory.get('lead-3@lead3.example');
  assert.equal(three.website, '');
  assert.equal(three.phone, '');
});

test('describeRecipientDirectory：背调只写顶层 organization（fallback 路径）时官网也能取到，且嵌套层优先', (t) => {
  const marketing = makeMarketing(t);
  const now = new Date().toISOString();
  const seedJob = (id, customerId, email) => marketing.db.prepare(`
    INSERT INTO marketing_jobs (
      id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email, country,
      time_zone, subject, html_content, text_content, status, score, scheduled_at, created_at, updated_at, industry_key
    ) VALUES (?, 'first_touch_v1', ?, ?, 'c1', 'Top Only Ltd', 'Info', ?, '美国',
      'UTC', 's', '<p>x</p>', 'x', 'sent', 90, ?, ?, ?, 'other-industry')
  `).run(id, `dk2-${id}`, customerId, email, '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z', now);
  const seedRun = (id, customerId, details) => marketing.db.prepare(`
    INSERT INTO enrichment_runs (id, customer_id, company_name, status, confidence, details_json, created_at)
    VALUES (?, ?, 'Top Only Ltd', 'enriched', 70, ?, '2026-11-20T01:00:00.000Z')
  `).run(id, customerId, JSON.stringify(details));

  // ① fallback 路径：只有顶层 organization（无 enrichment 层）→ 官网应从顶层取到
  seedJob('top-job', '608000000000000001', 'top@example.com');
  seedRun('top-run', '608000000000000001', {
    sources: ['apollo_match'],
    organization: { name: 'Top Only Ltd', domain: 'toponly.example', website: 'http://toponly.example' },
  });

  // ② 双层都有时，嵌套层优先（不被顶层覆盖）
  seedJob('both-job', '608000000000000002', 'both@example.com');
  seedRun('both-run', '608000000000000002', {
    organization: { website: 'http://top-value.example' },
    enrichment: { organization: { website: 'http://nested-value.example' } },
  });

  const directory = marketing.describeRecipientDirectory(['top@example.com', 'both@example.com']);
  assert.equal(directory.get('top@example.com').website, 'http://toponly.example');
  assert.equal(directory.get('both@example.com').website, 'http://nested-value.example');
});

test('collectDevelopableCustomers：阈值传递、字段拼装与导出行列一致', (t) => {
  const delivery = makeDelivery(t);
  const marketing = makeMarketing(t);
  seedMessage(delivery, { messageKey: 'm1', email: 'buyer@example.com', customerId: 'customer-1' });
  seedEvent(delivery, { eventKey: 'e1', messageKey: 'm1', email: 'buyer@example.com', type: 'opened', occurredAt: '2026-11-12T01:00:00.000Z' });
  seedEvent(delivery, { eventKey: 'e2', messageKey: 'm1', email: 'buyer@example.com', type: 'clicked', occurredAt: '2026-11-12T02:00:00.000Z' });
  marketing.db.prepare(`
    INSERT INTO marketing_jobs (
      id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email, country,
      time_zone, subject, html_content, text_content, status, score, scheduled_at, created_at, updated_at, industry_key
    ) VALUES ('job-1', 'first_touch_v1', 'k1', 'customer-1', 'c1', 'Example Power', 'Buyer', 'buyer@example.com', '印度',
      'UTC', 's', '<p>x</p>', 'x', 'sent', 90, ?, ?, ?, 'solar-power')
  `).run('2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');

  const result = collectDevelopableCustomers({ delivery, marketing, threshold: 1 });
  assert.equal(result.threshold, 1);
  assert.equal(result.total, 1);
  const item = result.items[0];
  assert.equal(item.companyName, 'Example Power');
  assert.equal(item.openCount, 1);
  assert.equal(item.clickCount, 1);
  assert.equal(item.lastInteractionAt, '2026-11-12T02:00:00.000Z');

  const rows = developableRows(result.items);
  assert.equal(DEVELOPABLE_COLUMNS.length, 17);
  assert.ok(!DEVELOPABLE_COLUMNS.includes('WhatsApp')); // 2026-11-19 按用户要求去掉
  assert.equal(DEVELOPABLE_COLUMNS[6], '行业'); // 2026-11-23：行业列插在官网后
  assert.equal(DEVELOPABLE_COLUMNS[12], '客户来源');
  assert.equal(DEVELOPABLE_COLUMNS[13], '业务员');
  assert.equal(DEVELOPABLE_COLUMNS[14], '部门');
  assert.equal(DEVELOPABLE_COLUMNS[15], '大区');
  assert.equal(DEVELOPABLE_COLUMNS[16], '孚盟客户ID');
  assert.equal(item.industryKey, 'solar-power');
  assert.equal(item.industryLabel, 'Solar power engineering');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].length, 17);
  assert.equal(rows[0][0], 1);
  assert.equal(rows[0][1], 'Example Power');
  assert.equal(rows[0][3], 'buyer@example.com');
  assert.equal(rows[0][6], 'Solar power engineering'); // 行业列（官网后）
  assert.equal(rows[0][12], '未知'); // customer-1 非纯数字非 ai: 前缀
  assert.equal(rows[0][16], 'customer-1');

  // 阈值提高到 2：1 次打开 + 1 次点击都不到，落选
  assert.equal(collectDevelopableCustomers({ delivery, marketing, threshold: 2 }).total, 0);
});

test('classifyCustomerSource：ai: 前缀=ai获客、纯数字=孚盟、空/其他=未知', () => {
  assert.equal(classifyCustomerSource('ai:4f2a'), 'ai获客');
  assert.equal(classifyCustomerSource('602242423712546816'), '孚盟');
  assert.equal(classifyCustomerSource(' 594674343276871680 '), '孚盟'); // 带空白也认
  assert.equal(classifyCustomerSource(''), '未知');
  assert.equal(classifyCustomerSource(null), '未知');
  assert.equal(classifyCustomerSource('KULON-P0-20261012-a5'), '未知'); // 历史测试客户
});

test('业务员/部门/大区：孚盟客户按目录回填，AI获客用 region 映射、业务员部门标—', (t) => {
  const delivery = makeDelivery(t);
  const marketing = makeMarketing(t);
  // 孚盟客户（纯数字 ID）
  seedMessage(delivery, { messageKey: 'f1', email: 'fumeng@example.com', customerId: '594674343276871680' });
  seedEvent(delivery, { eventKey: 'fe1', messageKey: 'f1', email: 'fumeng@example.com', type: 'opened', occurredAt: '2026-11-12T01:00:00.000Z' });
  // AI 获客客户（ai: 前缀），草稿带 region=Europe
  seedMessage(delivery, { messageKey: 'a1', email: 'ai@example.com', customerId: 'ai:lead-1' });
  seedEvent(delivery, { eventKey: 'ae1', messageKey: 'a1', email: 'ai@example.com', type: 'clicked', occurredAt: '2026-11-13T01:00:00.000Z' });
  const ins = (id, email, draftRegion) => marketing.db.prepare(`
    INSERT INTO marketing_jobs (
      id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email, country,
      time_zone, subject, html_content, text_content, status, score, scheduled_at, created_at, updated_at, draft_json
    ) VALUES (?, 'first_touch_v1', ?, ?, 'c1', ?, 'Buyer', ?, '德国',
      'UTC', 's', '<p>x</p>', 'x', 'sent', 90, ?, ?, ?, ?)
  `).run(`job-${id}`, `k-${id}`, id, `Company ${id}`, email,
    '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
    JSON.stringify({ region: draftRegion }));
  ins('594674343276871680', 'fumeng@example.com', 'Europe');
  ins('ai:lead-1', 'ai@example.com', 'Europe');

  const fumengDirectory = new Map([
    ['594674343276871680', { ownerName: '杨辰颢', deptName: '客户开发部', area: '欧洲区' }],
  ]);
  const result = collectDevelopableCustomers({ delivery, marketing, threshold: 1, fumengDirectory });
  assert.equal(result.total, 2);
  const byEmail = Object.fromEntries(result.items.map((i) => [i.email, i]));

  const fumeng = byEmail['fumeng@example.com'];
  assert.equal(fumeng.customerSource, '孚盟');
  assert.equal(fumeng.ownerName, '杨辰颢');
  assert.equal(fumeng.deptName, '客户开发部');
  assert.equal(fumeng.area, '欧洲区');

  const ai = byEmail['ai@example.com'];
  assert.equal(ai.customerSource, 'ai获客');
  assert.equal(ai.ownerName, '—');
  assert.equal(ai.deptName, '—');
  assert.equal(ai.area, '欧洲区'); // draft.region=Europe → 孚盟大区「欧洲区」

  const rows = developableRows(result.items);
  assert.ok(rows.every((r) => r.length === 17));
});

test('buildDevelopableFeed：不带 since = 全量基线，分页钳制正确', () => {
  const items = [
    { email: 'a@example.com', lastInteractionAt: '2026-11-20T02:00:00.000Z' },
    { email: 'b@example.com', lastInteractionAt: '2026-11-21T02:00:00.000Z' },
    { email: 'c@example.com', lastInteractionAt: '2026-11-22T02:00:00.000Z' },
  ];
  const full = buildDevelopableFeed({ items });
  assert.equal(full.mode, 'full');
  assert.equal(full.since, null);
  assert.equal(full.total, 3);
  assert.equal(full.customers.length, 3);
  assert.equal(full.page, 1);
  assert.equal(full.pageSize, 200);
  assert.equal(full.pageCount, 1);
  assert.deepEqual(full.customers.map((c) => c.email), ['a@example.com', 'b@example.com', 'c@example.com']);

  // 分页：pageSize=2 → 2 页；第 2 页只剩 1 条
  const p2 = buildDevelopableFeed({ items, page: 2, pageSize: 2 });
  assert.equal(p2.total, 3);
  assert.equal(p2.pageCount, 2);
  assert.equal(p2.customers.length, 1);
  assert.equal(p2.customers[0].email, 'c@example.com');

  // pageSize 上限 2000、下限 1；page 下限 1
  assert.equal(buildDevelopableFeed({ items, pageSize: 99999 }).pageSize, 2000);
  assert.equal(buildDevelopableFeed({ items, pageSize: -5 }).pageSize, 1);
  assert.equal(buildDevelopableFeed({ items, page: -3 }).page, 1);
});

test('buildDevelopableFeed：带 since 只返回最近互动时间严格大于水位的客户', () => {
  const items = [
    { email: 'old@example.com', lastInteractionAt: '2026-11-20T02:00:00.000Z' },
    { email: 'edge@example.com', lastInteractionAt: '2026-11-21T00:00:00.000Z' },
    { email: 'new@example.com', lastInteractionAt: '2026-11-22T02:00:00.000Z' },
    { email: 'empty@example.com', lastInteractionAt: '' },
  ];
  const feed = buildDevelopableFeed({ items, since: '2026-11-21T00:00:00.000Z' });
  assert.equal(feed.mode, 'incremental');
  assert.equal(feed.since, '2026-11-21T00:00:00.000Z');
  assert.equal(feed.total, 1);
  assert.equal(feed.customers[0].email, 'new@example.com'); // 边界相等不含、空值不含

  // 全量水位（很早）→ 除空值外全返回
  const all = buildDevelopableFeed({ items, since: '2020-01-01T00:00:00Z' });
  assert.equal(all.total, 3);

  // 未来水位 → 0 条
  const none = buildDevelopableFeed({ items, since: '2099-01-01T00:00:00Z' });
  assert.equal(none.mode, 'incremental');
  assert.equal(none.total, 0);
  assert.equal(none.pageCount, 1);
});

test('buildDevelopableFeed：非法 since 抛 TypeError，空 items 不报错', () => {
  assert.throws(() => buildDevelopableFeed({ items: [], since: 'not-a-date' }), TypeError);
  const empty = buildDevelopableFeed({ items: [], since: '2026-11-21T00:00:00Z' });
  assert.equal(empty.mode, 'incremental');
  assert.equal(empty.total, 0);
  assert.equal(empty.customers.length, 0);
  assert.equal(buildDevelopableFeed().mode, 'full'); // 无参调用也不炸
});
