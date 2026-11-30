import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InboxStore } from '../src/lib/inbox-store.mjs';

test('inbox store deduplicates messages and summarizes reply classifications', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-store-'));
  const store = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const base = {
    mailbox: 'marketing@kulon.com', uidValidity: '1', fromEmail: 'buyer@example.com',
    receivedAt: '2026-09-05T01:00:00.000Z', subject: 'Re: Power supplies', preview: 'Please quote.',
  };
  const first = store.ingest({
    ...base, uid: 10, messageId: '<reply-1>', classification: 'inquiry',
    marketingJobId: 'job-1', customerId: 'customer-1', companyName: 'Example',
  });
  const duplicate = store.ingest({ ...base, uid: 10, messageId: '<reply-1>', classification: 'inquiry' });
  store.ingest({ ...base, uid: 11, messageId: '<auto-1>', classification: 'auto_reply' });
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);
  assert.equal(store.listMissingHtml({ mailbox: 'marketing@kulon.com', uidValidity: '1' }).length, 2);
  const updated = store.ingest({
    ...base, uid: 10, messageId: '<reply-1>', classification: 'inquiry',
    htmlBody: '<p>Please quote.</p>', htmlChecked: true,
  });
  assert.equal(updated.created, false);
  assert.equal(store.get(first.item.id).htmlBody, '<p>Please quote.</p>');
  assert.equal(store.listMissingHtml({ mailbox: 'marketing@kulon.com', uidValidity: '1' }).length, 1);
  const dashboard = store.getDashboard({ from: '2026-09-05T00:00:00.000Z' });
  assert.deepEqual(dashboard.summary, {
    total: 2, inquiries: 1, potentialInterests: 0, ordinaryReplies: 0, optOuts: 0,
    actionable: 1, aiClassified: 0, matched: 1, autoReplies: 1, bounces: 0, unmatched: 0,
    handling: { pending: 1, following: 0, done: 0, overdue: 0 },
    byClassification: { auto_reply: 1, inquiry: 1 },
  });
  assert.equal(dashboard.items[0].classification, 'inquiry');
});

test('inbox handling workflow tracks ownership, notes, completion, and reopening', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-handling-'));
  const store = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const { item } = store.ingest({
    mailbox: 'marketing@kulon.com', uidValidity: 'handling', uid: 1, messageId: '<handling>',
    fromEmail: 'buyer@example.com', receivedAt: '2026-09-05T01:00:00.000Z',
    subject: 'Please quote', classification: 'inquiry',
  });
  assert.equal(item.handlingStatus, 'pending');
  assert.deepEqual(store.getDashboard().summary.handling, { pending: 1, following: 0, done: 0, overdue: 0 });

  const following = store.updateHandling(item.id, {
    status: 'following', assignee: 'Allen', note: '已发送报价。',
    nextFollowUpAt: '2026-09-06T01:00:00.000Z',
  });
  assert.equal(following.handlingAssignee, 'Allen');
  assert.equal(following.handlingNote, '已发送报价。');
  assert.equal(following.handledAt, '');
  assert.equal(store.getDashboard().summary.actionable, 1);
  assert.equal(following.nextFollowUpAt, '2026-09-06T01:00:00.000Z');
  assert.equal(following.followUpOverdue, true);
  assert.deepEqual(store.getDashboard().summary.handling, { pending: 0, following: 1, done: 0, overdue: 1 });

  const done = store.updateHandling(item.id, { status: 'done', assignee: 'Allen', note: '客户确认收到。' });
  assert.ok(done.handledAt);
  assert.equal(store.getDashboard().summary.actionable, 0);
  assert.equal(done.nextFollowUpAt, '');
  assert.deepEqual(store.getDashboard().summary.handling, { pending: 0, following: 0, done: 1, overdue: 0 });

  const reopened = store.updateHandling(item.id, { status: 'pending', assignee: 'Allen', note: '等待补充数量。' });
  assert.equal(reopened.handledAt, '');
  assert.equal(store.getDashboard().summary.actionable, 1);
  assert.deepEqual(store.getHandlingHistory(item.id).map((entry) => entry.status), ['pending', 'done', 'following']);
  assert.equal(store.getHandlingHistory(item.id)[2].note, '已发送报价。');
});

test('inbox store persists AI classification evidence and can reclassify legacy messages', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-ai-'));
  const store = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const { item } = store.ingest({
    mailbox: 'marketing@kulon.com', uidValidity: '2', uid: 1, messageId: '<legacy>',
    fromEmail: 'buyer@example.com', receivedAt: '2026-09-05T01:00:00.000Z',
    subject: 'Re: product information', textBody: 'Thanks', classification: 'inquiry',
    marketingJobId: 'job-1', feishuRecordId: 'rec-1', feishuSyncStatus: 'synced',
  });
  assert.equal(store.listPendingClassification().length, 1);
  const updated = store.updateClassification(item.id, {
    classification: 'ordinary_reply', classificationSource: 'mimo',
    classificationConfidence: 0.98, classificationReason: '只是礼貌致谢。',
    classificationSummary: '', classificationDetails: { language: 'English', purchaseSignals: [] },
    classifierModel: 'mimo-v2.5', syncToFeishu: true,
  });
  assert.equal(updated.classification, 'ordinary_reply');
  assert.equal(updated.classificationSource, 'mimo');
  assert.equal(updated.classificationConfidence, 0.98);
  assert.equal(updated.feishuSyncStatus, 'pending');
  assert.equal(store.listPendingClassification().length, 0);
});

test('inbox store retries fallback classifications only after the cooldown', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-retry-'));
  const store = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const oldFallback = store.ingest({
    mailbox: 'marketing@kulon.com', uidValidity: '3', uid: 1, messageId: '<old-fallback>',
    fromEmail: 'old@example.com', receivedAt: '2026-09-05T00:00:00.000Z',
    subject: 'Re: products', textBody: 'Thanks', classification: 'ordinary_reply',
    classificationSource: 'fallback', classifiedAt: '2026-09-05T00:00:00.000Z',
  }).item;
  store.ingest({
    mailbox: 'marketing@kulon.com', uidValidity: '3', uid: 2, messageId: '<new-fallback>',
    fromEmail: 'new@example.com', receivedAt: '2026-09-05T01:00:00.000Z',
    subject: 'Re: products', textBody: 'Thanks', classification: 'ordinary_reply',
    classificationSource: 'fallback', classifiedAt: '2026-09-05T01:00:00.000Z',
  });
  const pending = store.listPendingClassification({
    includeFallback: true,
    retryBefore: '2026-09-05T00:30:00.000Z',
  });
  assert.deepEqual(pending.map((item) => item.id), [oldFallback.id]);
});

test('inbox store persists mailbox cursor and pending Feishu replies', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-state-'));
  const store = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  store.updateState('marketing@kulon.com', { uidValidity: '99', lastUid: 42, success: true });
  assert.equal(store.getState('marketing@kulon.com').lastUid, 42);
  const { item } = store.ingest({
    mailbox: 'marketing@kulon.com', uidValidity: '99', uid: 42, messageId: '<reply>',
    fromEmail: 'buyer@example.com', receivedAt: '2026-09-05T01:00:00.000Z',
    classification: 'inquiry', feishuRecordId: 'rec-1', feishuSyncStatus: 'pending',
  });
  assert.equal(store.listPendingFeishu().length, 1);
  store.markFeishuSync(item.id, { status: 'synced' });
  assert.equal(store.listPendingFeishu().length, 0);
});
