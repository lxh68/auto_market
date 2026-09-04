import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeliveryStore, normalizeBrevoEvent } from '../src/lib/delivery-store.mjs';

test('Brevo events normalize provider naming and tracking metadata', () => {
  const event = normalizeBrevoEvent({
    event: 'uniqueOpened',
    email: ' Buyer@Example.com ',
    'message-id': '<message@example>',
    subject: 'Product options',
    ts_event: 1_765_780_800,
    tags: ['record_rec123', 'customer_cus456'],
  });

  assert.equal(event.eventType, 'opened');
  assert.equal(event.email, 'buyer@example.com');
  assert.equal(event.messageId, '<message@example>');
  assert.equal(event.recordId, 'rec123');
  assert.equal(event.customerId, 'cus456');
});

test('delivery store deduplicates events and derives message outcomes', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-delivery-'));
  const store = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  t.after(() => {
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const now = Date.now();
  const event = (messageId, email, type, offset, extra = {}) => ({
    event: type,
    email,
    'message-id': messageId,
    subject: 'MEAN WELL introduction',
    ts_epoch: now + offset,
    ...extra,
  });

  const first = store.ingest([
    event('message-1', 'buyer@example.com', 'sent', 0),
    event('message-1', 'buyer@example.com', 'delivered', 1_000),
    event('message-1', 'buyer@example.com', 'opened', 2_000),
    event('message-2', 'invalid@example.com', 'sent', 0),
    event('message-2', 'invalid@example.com', 'hardBounce', 3_000, { reason: 'Mailbox does not exist' }),
  ]);
  const duplicate = store.ingest(event('message-1', 'buyer@example.com', 'opened', 2_000));
  const dashboard = store.getDashboard();

  assert.equal(first.accepted, 5);
  assert.equal(duplicate.duplicates, 1);
  assert.equal(dashboard.summary.total, 2);
  assert.equal(dashboard.summary.sentToday, 2);
  assert.equal(dashboard.summary.delivered, 1);
  assert.equal(dashboard.summary.opened, 1);
  assert.equal(dashboard.summary.failed, 1);
  assert.equal(dashboard.summary.stopped, 1);
  assert.equal(dashboard.items.find((item) => item.messageId === 'message-1').status, 'opened');
  assert.equal(dashboard.items.find((item) => item.messageId === 'message-2').status, 'hard_bounce');
  assert.equal(dashboard.items.find((item) => item.messageId === 'message-2').failureReason, 'Mailbox does not exist');
});

test('delivery dashboard filters messages by their first send event', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-delivery-period-'));
  const store = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  store.ingest([
    { event: 'sent', email: 'today@example.com', 'message-id': 'today', timestamp: '2026-09-02T02:00:00.000Z' },
    { event: 'sent', email: 'yesterday@example.com', 'message-id': 'yesterday', timestamp: '2026-09-01T02:00:00.000Z' },
  ]);
  const dashboard = store.getDashboard({
    from: '2026-09-02T00:00:00.000Z', to: '2026-09-03T00:00:00.000Z',
  });
  assert.equal(dashboard.items.length, 1);
  assert.equal(dashboard.items[0].messageId, 'today');
});

test('delivery store records sent marketing jobs idempotently before provider events arrive', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-delivery-sent-'));
  const store = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  const sent = {
    messageId: '<message-sent>', email: 'buyer@example.com', subject: 'Power supplies',
    occurredAt: '2026-09-01T08:00:00.000Z', recordId: 'rec-1', customerId: 'customer-1',
  };
  assert.equal(store.recordSent(sent).accepted, 1);
  assert.equal(store.recordSentJobs([sent]).duplicates, 1);

  const dashboard = store.getDashboard();
  assert.equal(dashboard.summary.total, 1);
  assert.equal(dashboard.items[0].status, 'sent');
  assert.equal(dashboard.items[0].recordId, 'rec-1');
});

test('opened recipient candidates count engagement and exclude stopped email addresses', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-delivery-opened-'));
  const store = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  store.ingest([
    { event: 'sent', email: 'buyer@example.com', 'message-id': 'healthy', timestamp: '2026-08-25T08:00:00.000Z' },
    { event: 'delivered', email: 'buyer@example.com', 'message-id': 'healthy', timestamp: '2026-08-25T08:01:00.000Z' },
    { event: 'opened', email: 'buyer@example.com', 'message-id': 'healthy', timestamp: '2026-08-25T09:00:00.000Z' },
    { event: 'opened', email: 'buyer@example.com', 'message-id': 'healthy', timestamp: '2026-08-26T09:00:00.000Z' },
    { event: 'sent', email: 'blocked@example.com', 'message-id': 'blocked-first', timestamp: '2026-08-25T08:00:00.000Z' },
    { event: 'opened', email: 'blocked@example.com', 'message-id': 'blocked-first', timestamp: '2026-08-25T09:00:00.000Z' },
    { event: 'hardBounce', email: 'blocked@example.com', 'message-id': 'blocked-later', timestamp: '2026-08-27T09:00:00.000Z' },
  ]);

  const candidates = store.listOpenedRecipients();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].messageId, 'healthy');
  assert.equal(candidates[0].email, 'buyer@example.com');
  assert.equal(candidates[0].openCount, 2);
  assert.equal(candidates[0].lastOpenAt, '2026-08-26T09:00:00.000Z');
});
