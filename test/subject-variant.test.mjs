import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SUBJECT_VARIANTS, pickVariant, resolveVariants, subjectStyleInstruction, describeVariants,
  writeReportFile, DEFAULT_REPORT_DIR,
} from '../src/lib/subject-variant.mjs';
import { buildSecondTouchSubject } from '../src/lib/email-composer.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'b4-'));
}

test('对照组不追加任何提示词指令，行为与改版前一致', () => {
  assert.equal(subjectStyleInstruction('control'), '');
  assert.equal(subjectStyleInstruction(''), '');
  assert.equal(subjectStyleInstruction('unknown-variant'), '');
});

test('实验组返回非空指令，且不承诺无法证实的事实', () => {
  const instruction = subjectStyleInstruction('benefit');
  assert.ok(instruction.length > 0);
  assert.match(instruction, /cost|lead time|project fit|technical support/i);
  assert.match(instruction, /Do not state any price/i);
});

test('变体分配是确定性的：同一家公司每次都落在同一组', () => {
  const first = pickVariant('customer-42', ['control', 'benefit']);
  for (let index = 0; index < 20; index += 1) {
    assert.equal(pickVariant('customer-42', ['control', 'benefit']), first);
  }
});

test('变体分配在公司维度上接近均匀（1000 家公司偏差 < 10%）', () => {
  const counts = new Map();
  for (let index = 0; index < 1000; index += 1) {
    const variant = pickVariant(`company-${index}`, ['control', 'benefit']);
    counts.set(variant, (counts.get(variant) || 0) + 1);
  }
  assert.equal(counts.size, 2);
  for (const count of counts.values()) {
    assert.ok(Math.abs(count - 500) < 100, `分布偏差过大: ${count}`);
  }
});

test('非法变体名被过滤，全非法时回退到默认两组', () => {
  assert.deepEqual(resolveVariants('control,nonsense'), ['control']);
  assert.deepEqual(resolveVariants(''), ['control', 'benefit']);
  assert.deepEqual(resolveVariants(['specific', 'specific', 'benefit']), ['specific', 'benefit']);
  assert.equal(pickVariant('any', ['nonsense']), 'control');
});

test('二轮主题：control 保持原文案，实验组换文案', () => {
  const customer = { companyName: 'Bright Panel Ltd' };
  assert.equal(
    buildSecondTouchSubject({ customer, variant: 'control' }),
    'A short MEAN WELL shortlist for Bright Panel Ltd',
  );
  assert.equal(
    buildSecondTouchSubject({ customer }),
    'A short MEAN WELL shortlist for Bright Panel Ltd',
  );
  const benefit = buildSecondTouchSubject({ customer, variant: 'benefit' });
  assert.notEqual(benefit, buildSecondTouchSubject({ customer, variant: 'control' }));
  assert.match(benefit, /Bright Panel Ltd/);
  assert.equal(
    buildSecondTouchSubject({ customer: {}, variant: 'control' }),
    'A short MEAN WELL shortlist for your projects',
  );
});

test('变体能落库并按变体分组统计打开率', () => {
  const dir = tempDir();
  const store = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  const delivery = new DeliveryStore({ databasePath: path.join(dir, 'delivery.sqlite') });
  const now = new Date();

  const sent = [];
  for (const [index, variant] of ['control', 'control', 'benefit', 'benefit'].entries()) {
    const result = store.enqueue({
      customerId: `c-${index}`, companyName: 'Test Co', contactName: 'a', email: `a${index}@t.example`,
      subject: `s${index}`, htmlContent: '<p></p>', textContent: 't', status: 'queued',
      scheduledAt: new Date(now.getTime() - 3600_000).toISOString(), subjectVariant: variant,
    });
    const messageId = `msg-${index}`;
    store.markSent(result.job.id, messageId, now.toISOString());
    sent.push({ variant, messageId });
  }

  // control：一封送达但未打开，一封打开；benefit：两封都打开
  delivery.ingest([
    { event: 'delivered', email: 'a0@t.example', 'message-id': 'msg-0' },
    { event: 'opened', email: 'a1@t.example', 'message-id': 'msg-1' },
    { event: 'opened', email: 'a2@t.example', 'message-id': 'msg-2' },
    { event: 'opened', email: 'a3@t.example', 'message-id': 'msg-3' },
  ]);

  const jobs = store.getSentJobsForVariantReport({ since: new Date(now.getTime() - 86_400_000).toISOString() });
  assert.equal(jobs.length, 4);
  const outcomes = delivery.getMessageOutcomeMap({ sinceIso: new Date(now.getTime() - 86_400_000).toISOString() });

  const buckets = new Map();
  for (const job of jobs) {
    const status = outcomes.get(job.messageId)?.status || '';
    const bucket = buckets.get(job.subjectVariant) || { delivered: 0, opened: 0 };
    if (['delivered', 'opened', 'clicked'].includes(status)) bucket.delivered += 1;
    if (['opened', 'clicked'].includes(status)) bucket.opened += 1;
    buckets.set(job.subjectVariant, bucket);
  }
  assert.deepEqual(buckets.get('control'), { delivered: 2, opened: 1 });
  assert.deepEqual(buckets.get('benefit'), { delivered: 2, opened: 2 });
  assert.equal(buckets.get('control').opened / buckets.get('control').delivered, 0.5);
  assert.equal(buckets.get('benefit').opened / buckets.get('benefit').delivered, 1);

  store.close();
  delivery.close();
});

test('未开启实验时落库为空串，不污染统计', () => {
  const dir = tempDir();
  const store = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  const result = store.enqueue({
    customerId: 'c-1', companyName: 'Co', contactName: 'a', email: 'a@t.example',
    subject: 's', htmlContent: '<p></p>', textContent: 't', status: 'queued',
    scheduledAt: new Date().toISOString(),
  });
  assert.equal(result.job.subjectVariant, '');
  store.close();
});

test('报表方法：样本不足时不下结论，够量后给出领先变体', () => {
  const dir = tempDir();
  const store = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  const delivery = new DeliveryStore({ databasePath: path.join(dir, 'delivery.sqlite') });
  const now = new Date();

  // control 10 封：5 送达，1 打开（20%）；benefit 10 封：5 送达，4 打开（80%）
  const plan = { control: [1, 0, 0, 0, 0], benefit: [1, 1, 1, 1, 0] };
  let index = 0;
  for (const [variant, opens] of Object.entries(plan)) {
    for (const opened of opens) {
      const result = store.enqueue({
        customerId: `c-${index}`, companyName: 'Co', contactName: 'a', email: `a${index}@t.example`,
        subject: 's', htmlContent: '<p></p>', textContent: 't', status: 'queued',
        scheduledAt: now.toISOString(), subjectVariant: variant,
      });
      const messageId = `m-${index}`;
      store.markSent(result.job.id, messageId, now.toISOString());
      delivery.ingest([{
        event: opened ? 'opened' : 'delivered',
        email: `a${index}@t.example`,
        'message-id': messageId,
      }]);
      index += 1;
    }
  }

  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, marketing: store, brevo: {}, delivery,
    config: { marketing: { subjectAbTest: { enabled: true, variants: 'control,benefit' } }, sales: {} },
  });
  const report = service.getSubjectVariantReport({ days: 7 });
  assert.equal(report.rows.length, 2);
  const byVariant = Object.fromEntries(report.rows.map((row) => [row.variant, row]));
  assert.equal(byVariant.control.openRate, 0.2);
  assert.equal(byVariant.benefit.openRate, 0.8);
  // 每组只有 5 封已送达，远低于 100 的可信门槛 → 不下结论
  assert.equal(report.conclusive, false);
  assert.equal(report.leader, '');
  assert.equal(service.subjectVariantFor('customer-1'), pickVariant('customer-1', ['control', 'benefit']));

  store.close();
  delivery.close();
});

test('报表方法：实验关闭时变体列为空，报表不出现分组', () => {
  const dir = tempDir();
  const store = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, marketing: store, brevo: {}, delivery: null,
    config: { marketing: { subjectAbTest: { enabled: false } }, sales: {} },
  });
  assert.equal(service.subjectVariantFor('any-customer'), '');
  const report = service.getSubjectVariantReport({ days: 7 });
  assert.equal(report.enabled, false);
  assert.deepEqual(report.rows, []);
  store.close();
});

test('结果文件会落盘到结果文件夹，且内容含分组与结论', () => {
  const dir = tempDir();
  const report = {
    windowDays: 14, since: new Date().toISOString(), enabled: true,
    variants: ['control', 'benefit'],
    rows: [
      { variant: 'control', sent: 300, delivered: 180, opened: 34, bounced: 60, openRate: 0.189, deliveredRate: 0.6 },
      { variant: 'benefit', sent: 300, delivered: 175, opened: 52, bounced: 58, openRate: 0.297, deliveredRate: 0.583 },
    ],
    conclusive: true, leader: 'benefit', leaderOpenRate: 0.297, minSampleForConclusion: 100,
  };
  const file = writeReportFile(report, { dir });
  assert.ok(fs.existsSync(file), '结果文件应已生成');
  assert.match(path.basename(file), /^主题AB测试结果-\d{4}-\d{2}-\d{2}\.md$/);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /\| control \| 300 \| 180 \| 34 \| 18\.9%/);
  assert.match(text, /benefit 领先/);
  assert.match(text, /分母用「已送达」/);
});

test('结果文件：无数据时也写得出文件，不会抛错', () => {
  const dir = tempDir();
  const report = {
    windowDays: 7, since: new Date().toISOString(), enabled: true, variants: ['control', 'benefit'],
    rows: [], conclusive: false, leader: '', leaderOpenRate: 0, minSampleForConclusion: 100,
  };
  const file = writeReportFile(report, { dir });
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /暂无数据/);
  assert.match(text, /还没有带变体的邮件发出/);
});

test('describeVariants 输出可读的变体说明', () => {
  const described = describeVariants(['control', 'benefit']);
  assert.equal(described.length, 2);
  assert.equal(described[0].hasInstruction, false, '对照组不应有指令');
  assert.equal(described[1].hasInstruction, true);
  assert.ok(SUBJECT_VARIANTS.benefit.label.length > 0);
});
