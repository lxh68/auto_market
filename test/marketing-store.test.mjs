import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MarketingStore } from '../src/lib/marketing-store.mjs';

function makeStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-marketing-'));
  const store = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function input(overrides = {}) {
  return {
    customerId: 'customer-1', contactId: 'contact-1', companyName: 'Example',
    contactName: 'Asha', email: 'asha@example.com', country: 'India', timeZone: 'Asia/Kolkata',
    subject: 'Power supplies', htmlContent: '<p>Hello</p>', textContent: 'Hello',
    scheduledAt: new Date(Date.now() - 60_000).toISOString(), status: 'queued', score: 95,
    ...overrides,
  };
}

test('marketing queue is idempotent, enforces daily capacity, and suppresses stopped recipients', (t) => {
  const store = makeStore(t);
  const first = store.enqueue(input());
  const duplicate = store.enqueue(input());
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);

  const due = store.reserveDue({ limit: 10, dailyLimit: 1 });
  assert.equal(due.length, 1);
  store.markSent(due[0].id, '<message-1>');
  assert.equal(store.reserveDue({ limit: 10, dailyLimit: 1 }).length, 0);

  store.enqueue(input({ customerId: 'customer-2', email: 'blocked@example.com' }));
  store.suppress('blocked@example.com', 'hard_bounce', 'brevo_webhook');
  assert.equal(store.isSuppressed('blocked@example.com'), true);
  assert.equal(store.getDashboard().summary.suppressed, 1);
  assert.equal(store.getDashboard().items.find((item) => item.email === 'blocked@example.com').status, 'cancelled');
});

test('recent enrichment attempts apply customer cooldown even when no job was queued', (t) => {
  const store = makeStore(t);
  assert.equal(store.hasRecentCustomerActivity('customer-1', 7), false);
  store.recordEnrichment({
    customerId: 'customer-1',
    companyName: 'Example',
    status: 'contact_not_found',
  });
  assert.equal(store.hasRecentCustomerActivity('customer-1', 7), true);
  assert.equal(store.hasRecentCustomerActivity('customer-2', 7), false);
});
