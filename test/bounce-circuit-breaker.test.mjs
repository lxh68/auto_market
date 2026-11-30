import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SendCircuitBreaker } from '../src/lib/send-circuit-breaker.mjs';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';

function makeDelivery() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-circuit-'));
  return new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
}

function makeMarketing() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-circuit-m-'));
  return new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
}

/** 往 delivery 库里塞指定状态的消息，last_event_at 落在最近窗口内。 */
function seed(delivery, statuses) {
  const now = new Date();
  statuses.forEach((status, index) => {
    const at = new Date(now.getTime() - index * 60_000).toISOString();
    delivery.db.prepare(`
      INSERT OR REPLACE INTO delivery_messages (
        message_key, message_id, email, subject, status, record_id, customer_id, campaign,
        account_id, first_event_at, last_event_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `key-${index}`, `<msg-${index}>`, `buyer${index}@example.com`, 'subject', status,
      '', `c${index}`, 'initial_outreach_v1', 'legacy', at, at, at,
    );
  });
}

test('no verdict when the sample is too small', () => {
  const delivery = makeDelivery();
  seed(delivery, ['hard_bounce', 'hard_bounce']); // 2 封全退 = 100%，但样本不足
  const breaker = new SendCircuitBreaker({ delivery, store: makeMarketing(), config: { minSample: 20 } });
  const result = breaker.evaluate({ now: new Date() });
  assert.equal(result.open, false);
  assert.equal(result.sample, 2);
});

test('opens when the 24h hard bounce rate breaches the threshold', () => {
  const delivery = makeDelivery();
  const statuses = Array.from({ length: 20 }, () => 'delivered');
  statuses.push('hard_bounce', 'hard_bounce'); // 2/22 ≈ 9% > 3%
  seed(delivery, statuses);
  const store = makeMarketing();
  const breaker = new SendCircuitBreaker({ delivery, store, config: { minSample: 20, maxHardBounceRate: 0.03 } });
  const result = breaker.evaluate({ now: new Date() });
  assert.equal(result.open, true);
  assert.equal(result.sample, 22);
  assert.match(result.reasons.join(), /hard_bounce_rate/);
  assert.equal(store.getCircuitState().state, 'open', '开闸状态必须落库，重启后不会忘记');
});

test('stays closed while the rate is healthy', () => {
  const delivery = makeDelivery();
  seed(delivery, [...Array.from({ length: 100 }, () => 'delivered'), 'hard_bounce']);
  const breaker = new SendCircuitBreaker({ delivery, store: makeMarketing(), config: { minSample: 20 } });
  assert.equal(breaker.evaluate({ now: new Date() }).open, false);
});

test('opens on spam complaints even when bounces are fine', () => {
  const delivery = makeDelivery();
  seed(delivery, [...Array.from({ length: 100 }, () => 'delivered'), 'spam', 'spam']);
  const breaker = new SendCircuitBreaker({ delivery, store: makeMarketing(), config: { minSample: 20, minComplaints: 2 } });
  const result = breaker.evaluate({ now: new Date() });
  assert.equal(result.open, true);
  assert.match(result.reasons.join(), /complaint_rate/);
});

test('keeps the brake on during cooldown, then releases automatically', () => {
  const delivery = makeDelivery();
  seed(delivery, [...Array.from({ length: 20 }, () => 'delivered'), 'hard_bounce', 'hard_bounce']);
  const store = makeMarketing();
  const config = { minSample: 20, maxHardBounceRate: 0.03, cooldownMs: 12 * 60 * 60 * 1000 };
  const breaker = new SendCircuitBreaker({ delivery, store, config });

  const now = new Date('2026-10-22T10:00:00.000Z');
  assert.equal(breaker.evaluate({ now }).open, true);

  // 退信全部消失，但仍在 12 小时冷却期内 → 继续暂停
  delivery.db.prepare("UPDATE delivery_messages SET status = 'delivered'").run();
  const duringCooldown = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  const cooling = breaker.evaluate({ now: duringCooldown });
  assert.equal(cooling.open, true);
  assert.equal(cooling.reasons.join(), 'cooling_down');

  // 冷却期过后 → 自动放行
  const afterCooldown = new Date(now.getTime() + 13 * 60 * 60 * 1000);
  assert.equal(breaker.evaluate({ now: afterCooldown }).open, false);
  assert.equal(store.getCircuitState()?.state, 'closed');
});

test('disabled breaker never opens', () => {
  const delivery = makeDelivery();
  seed(delivery, Array.from({ length: 30 }, () => 'hard_bounce'));
  const breaker = new SendCircuitBreaker({ delivery, store: makeMarketing(), config: { enabled: false, minSample: 20 } });
  assert.equal(breaker.evaluate({ now: new Date() }).open, false);
});

test('sendDue stops before touching Brevo when the circuit is open', async () => {
  const delivery = makeDelivery();
  seed(delivery, [...Array.from({ length: 20 }, () => 'delivered'), 'hard_bounce', 'hard_bounce']);
  let brevoCalls = 0;
  const service = new MarketingService({
    marketing: makeMarketing(),
    delivery,
    brevo: {
      checkAccess: async () => { brevoCalls += 1; return { accountId: 'mock' }; },
      send: async () => { brevoCalls += 1; return { messageId: '<mock>' }; },
    },
    feishu: {},
    config: {
      sales: {},
      brevo: { sendingEnabled: true },
      marketing: {
        enabled: true,
        dailySendLimit: 300,
        bounceCircuit: { enabled: true, minSample: 20, maxHardBounceRate: 0.03 },
      },
    },
  });
  const result = await service.sendDue({ limit: 10, now: new Date() });
  assert.equal(result.skipped, 'bounce_circuit_open');
  assert.equal(result.reserved, 0);
  assert.equal(result.sent, 0);
  assert.equal(brevoCalls, 0, '熔断期间一次都不该打 Brevo');
  assert.ok(result.circuit.reasons.length > 0);
});

test('warmup ramps a brand new domain but leaves an established one at full speed', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-warmup-'));
  const db = new DatabaseSync(path.join(directory, 'marketing.sqlite'));
  db.exec(`
    CREATE TABLE marketing_jobs (id TEXT, email TEXT, status TEXT, sent_at TEXT, customer_id TEXT);
    INSERT INTO marketing_jobs VALUES ('1', 'a@x.com', 'sent', '2026-01-01T00:00:00.000Z', 'c1');
  `);
  db.close();

  const withHistory = new MarketingService({
    config: {
      marketing: {
        dailySendLimit: 300,
        warmup: { enabled: true, ramp: [20, 40, 80, 150, 300], daysPerStep: 3 },
      },
    },
    marketing: { firstSentAt: () => '2026-01-01T00:00:00.000Z' },
  });
  // 起点在 9 个月前 → 早已爬到顶档，不应被压量
  assert.equal(withHistory.warmupDailyLimit(new Date('2026-10-22T00:00:00.000Z')), 300);

  const brandNew = new MarketingService({
    config: {
      marketing: {
        dailySendLimit: 300,
        warmup: { enabled: true, ramp: [20, 40, 80, 150, 300], daysPerStep: 3 },
      },
    },
    marketing: { firstSentAt: () => '2026-10-22T00:00:00.000Z' },
  });
  assert.equal(brandNew.warmupDailyLimit(new Date('2026-10-22T00:00:00.000Z')), 20, '第 1 天 20 封');
  assert.equal(brandNew.warmupDailyLimit(new Date('2026-10-25T00:00:00.000Z')), 40, '第 4 天 40 封');
  assert.equal(brandNew.warmupDailyLimit(new Date('2026-10-28T00:00:00.000Z')), 80, '第 7 天 80 封');

  const disabled = new MarketingService({
    config: {
      marketing: {
        dailySendLimit: 300,
        warmup: { enabled: false, ramp: [20, 40, 80, 150, 300], daysPerStep: 3 },
      },
    },
    marketing: { firstSentAt: () => '2026-10-22T00:00:00.000Z' },
  });
  assert.equal(disabled.warmupDailyLimit(new Date('2026-10-22T00:00:00.000Z')), 300);
});
