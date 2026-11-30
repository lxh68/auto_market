import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  EmailDeliverabilityGate,
  splitEmailDomain,
} from '../src/lib/email-deliverability-gate.mjs';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';

function mx(records) {
  return records.map((exchange) => ({ exchange, priority: 10 }));
}

function fakeStoreWithHistory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-gate-'));
  const databasePath = path.join(directory, 'delivery.sqlite');
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_messages (
      message_key TEXT PRIMARY KEY,
      message_id TEXT,
      email TEXT NOT NULL,
      subject TEXT,
      status TEXT,
      record_id TEXT,
      customer_id TEXT,
      campaign TEXT,
      account_id TEXT,
      first_event_at TEXT,
      last_event_at TEXT,
      details_json TEXT
    )
  `);
  const insert = db.prepare(
    'INSERT INTO delivery_messages (message_key, email, status, first_event_at, last_event_at) VALUES (?, ?, ?, ?, ?)',
  );
  const rows = [
    ['dead-dom-1', 'a@dead-domain.test', 'hard_bounce'],
    ['dead-dom-2', 'b@dead-domain.test', 'hard_bounce'],
    ['dead-dom-3', 'c@dead-domain.test', 'hard_bounce'],
    ['mixed-1', 'a@mixed-domain.test', 'hard_bounce'],
    ['mixed-2', 'b@mixed-domain.test', 'hard_bounce'],
    ['mixed-3', 'c@mixed-domain.test', 'hard_bounce'],
    ['mixed-4', 'd@mixed-domain.test', 'hard_bounce'],
    ['mixed-5', 'e@mixed-domain.test', 'delivered'],
    ['mixed-6', 'f@mixed-domain.test', 'opened'],
    ['good-dom-1', 'a@good-domain.test', 'delivered'],
    ['good-dom-2', 'b@good-domain.test', 'opened'],
    ['good-dom-3', 'c@good-domain.test', 'clicked'],
    ['good-dom-4', 'd@good-domain.test', 'hard_bounce'],
  ];
  for (const [key, email, status] of rows) {
    insert.run(key, email, status, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
  }
  db.close();
  return new DeliveryStore({ databasePath });
}

test('splitEmailDomain normalizes and extracts the domain', () => {
  assert.equal(splitEmailDomain(' Buyer@Example.COM '), 'example.com');
  assert.equal(splitEmailDomain('no-at-sign'), '');
  assert.equal(splitEmailDomain('user@'), '');
});

test('Apollo-verified emails pass without MX queries', async () => {
  let queried = 0;
  const gate = new EmailDeliverabilityGate({
    delivery: null,
    resolveMx: async () => {
      queried += 1;
      return mx(['mx1.test']);
    },
  });
  const result = await gate.assess('buyer@any-domain.test', { emailVerified: true });
  assert.equal(result.allowed, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(queried, 0);
});

test('emails on domains without MX records are rejected with mx_missing', async () => {
  const gate = new EmailDeliverabilityGate({
    delivery: null,
    resolveMx: async () => [],
  });
  const result = await gate.assess('buyer@no-mx.test', { emailVerified: false });
  assert.equal(result.allowed, false);
  assert.deepEqual(result.reasons, ['mx_missing']);
  assert.equal(result.checks.mx.ok, false);
});

test('DNS lookup errors other than missing records do not reject the email', async () => {
  const gate = new EmailDeliverabilityGate({
    delivery: null,
    resolveMx: async () => {
      const error = new Error('query timed out');
      error.code = 'ETIMEDOUT';
      throw error;
    },
  });
  const result = await gate.assess('buyer@flaky-dns.test', {});
  assert.equal(result.allowed, true);
  assert.equal(result.checks.mx.ok, true);
  assert.equal(result.checks.mx.error, 'query timed out');
});

test('domains with hard-bounce history and zero successes are rejected', async () => {
  const store = fakeStoreWithHistory();
  try {
    const gate = new EmailDeliverabilityGate({
      delivery: store,
      resolveMx: async () => mx(['mx1.test']),
    });
    const result = await gate.assess('new@dead-domain.test', {});
    assert.equal(result.allowed, false);
    assert.deepEqual(result.reasons, ['domain_bounce_history']);
    assert.equal(result.checks.domainHistory.hardBounces, 3);
    assert.equal(result.checks.domainHistory.successes, 0);
  } finally {
    store.close();
  }
});

test('domains with a healthy mix keep delivering even with some bounces', async () => {
  const store = fakeStoreWithHistory();
  try {
    const gate = new EmailDeliverabilityGate({
      delivery: store,
      resolveMx: async () => mx(['mx1.test']),
    });
    const result = await gate.assess('new@good-domain.test', {});
    assert.equal(result.allowed, true);
    assert.deepEqual(result.reasons, []);
  } finally {
    store.close();
  }
});

test('high bounce ratio above the sample threshold is rejected', async () => {
  const store = fakeStoreWithHistory();
  try {
    const gate = new EmailDeliverabilityGate({
      delivery: store,
      resolveMx: async () => mx(['mx1.test']),
      config: { domainBounceRatio: 0.5 },
    });
    // mixed-domain: 4 hard bounces / 6 samples = 0.67 >= 0.5 → rejected by ratio rule.
    const result = await gate.assess('new@mixed-domain.test', {});
    assert.equal(result.allowed, false);
    assert.deepEqual(result.reasons, ['domain_bounce_rate']);
  } finally {
    store.close();
  }
});

test('MX results are cached per domain', async () => {
  let queried = 0;
  const gate = new EmailDeliverabilityGate({
    delivery: null,
    resolveMx: async () => {
      queried += 1;
      return mx(['mx1.test']);
    },
  });
  await gate.assess('a@cached-domain.test', {});
  await gate.assess('b@cached-domain.test', {});
  assert.equal(queried, 1);
  assert.equal(gate.stats.mxCacheHits, 1);
});

test('invalid emails are rejected immediately', async () => {
  const gate = new EmailDeliverabilityGate({ delivery: null, resolveMx: async () => mx(['mx1.test']) });
  const invalid = await gate.assess('not-an-email', {});
  assert.equal(invalid.allowed, false);
  assert.deepEqual(invalid.reasons, ['invalid_email']);
  assert.equal((await gate.assess('', {})).allowed, false);
});
