import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MarketingStore } from '../src/lib/marketing-store.mjs';

// 待人工审核列表（2026-10-28 方案 C）：只读列出 needs_attention 任务 + 拦截原因展示推断。
function makeStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-review-queue-'));
  const store = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function input(overrides = {}) {
  return {
    customerId: 'customer-1', contactId: 'contact-1', companyName: 'Example',
    contactName: 'Asha', email: 'asha@example.com', country: 'India', timeZone: 'Asia/Kolkata',
    subject: 'Power supplies', htmlContent: '<p>Hello</p>', textContent: 'Hello',
    scheduledAt: new Date().toISOString(), status: 'needs_attention', score: 59,
    ...overrides,
  };
}

test('listReviewJobs 只列 needs_attention 且 total 与条目一致', (t) => {
  const store = makeStore(t);
  store.enqueue(input({ customerId: 'c1', email: 'a@x.com', companyName: 'Co1' }));
  store.enqueue(input({ customerId: 'c2', email: 'b@y.com', companyName: 'Co2' }));
  store.enqueue(input({ customerId: 'c3', email: 'c@z.com', companyName: 'Co3', status: 'queued' }));
  store.enqueue(input({ customerId: 'c4', email: 'd@w.com', companyName: 'Co4', status: 'sent' }));

  const result = store.listReviewJobs({});
  assert.equal(result.total, 2);
  assert.equal(result.items.length, 2);
  assert.ok(result.items.every((item) => item.status === 'needs_attention'));
  // 不把邮件正文带给列表页（详情走既有 email-preview 预览接口）
  assert.ok(result.items.every((item) => item.htmlContent === undefined));
});

test('拦截原因推断：未验证推断邮箱 / 低分 / 兜底三分支', (t) => {
  const store = makeStore(t);
  store.enqueue(input({ customerId: 'c1', email: 'a@x.com', companyName: 'Unverified',
    apollo: { emailVerified: false }, score: 59 }));
  store.enqueue(input({ customerId: 'c2', email: 'b@y.com', companyName: 'LowScore',
    apollo: { emailVerified: true }, score: 32 }));
  store.enqueue(input({ customerId: 'c3', email: 'c@z.com', companyName: 'Other',
    apollo: { emailVerified: true }, score: 88 }));

  const items = Object.fromEntries(store.listReviewJobs({}).items.map((item) => [item.companyName, item.reviewReason]));
  assert.match(items.Unverified, /推断邮箱/);
  assert.match(items.LowScore, /评分不足/);
  assert.match(items.Other, /人工复核|人工审核/);
});

test('failure_reason 有人工备注时优先展示备注', (t) => {
  const store = makeStore(t);
  const job = store.enqueue(input({ customerId: 'c1', email: 'a@x.com', companyName: 'Co1',
    apollo: { emailVerified: false } })).job;
  store.db.prepare('UPDATE marketing_jobs SET failure_reason = ? WHERE id = ?')
    .run('客户要求改用新邮箱', job.id);
  const [item] = store.listReviewJobs({}).items;
  assert.equal(item.reviewReason, '客户要求改用新邮箱');
});

test('放行后不再出现在待审核列表', (t) => {
  const store = makeStore(t);
  const job = store.enqueue(input({ customerId: 'c1', email: 'a@x.com', companyName: 'Co1' })).job;
  assert.equal(store.listReviewJobs({}).total, 1);
  const result = store.batchReviewJobs([job.id], 'release');
  assert.equal(result.updated, 1);
  assert.equal(store.listReviewJobs({}).total, 0);
});
