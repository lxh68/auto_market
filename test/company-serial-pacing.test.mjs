import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';
import { nextSendTime } from '../src/lib/scheduling.mjs';

function makeStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-pacing-'));
  return new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
}

function serviceWith(config) {
  return new MarketingService({
    marketing: {}, brevo: {}, delivery: {}, feishu: {},
    config: { sales: {}, ...config },
  });
}

function hourInZone(iso, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour: '2-digit', hour12: false,
  }).formatToParts(new Date(iso));
  return Number(parts.find((part) => part.type === 'hour').value) % 24;
}

test('same-company contacts are spaced by the serial gap, not by minutes', () => {
  const service = serviceWith({
    marketing: {
      sendWindowStartHour: 9,
      sendWindowEndHour: 16,
      companySerialGapHours: 48,
    },
  });
  const timeZone = 'America/Sao_Paulo';
  const first = service.scheduleCompanyContact({ timeZone, jitterMinutes: 0, serialIndex: 0 });
  const second = service.scheduleCompanyContact({ timeZone, jitterMinutes: 0, serialIndex: 1 });
  const third = service.scheduleCompanyContact({ timeZone, jitterMinutes: 0, serialIndex: 2 });

  assert.ok(first && second && third, '三个时间都必须排得出来');
  const gap1 = (Date.parse(second) - Date.parse(first)) / 3_600_000;
  const gap2 = (Date.parse(third) - Date.parse(second)) / 3_600_000;
  assert.ok(gap1 >= 47, `第 2 封应比第 1 封晚约 48 小时，实际 ${gap1}`);
  assert.ok(gap2 >= 47, `第 3 封应比第 2 封晚约 48 小时，实际 ${gap2}`);
});

test('serial spacing never pushes a mail outside the recipient send window', () => {
  const service = serviceWith({
    marketing: { sendWindowStartHour: 9, sendWindowEndHour: 16, companySerialGapHours: 48 },
  });
  for (const timeZone of ['America/Sao_Paulo', 'Asia/Manila', 'Europe/Berlin']) {
    for (let index = 0; index < 5; index += 1) {
      const iso = service.scheduleCompanyContact({ timeZone, jitterMinutes: 17, serialIndex: index });
      const hour = hourInZone(iso, timeZone);
      assert.ok(hour >= 9 && hour < 16, `${timeZone} 第 ${index} 封落在 ${hour} 点，超出 9-16 点窗口`);
    }
  }
});

test('gap disabled falls back to the shared send window', () => {
  const service = serviceWith({
    marketing: { sendWindowStartHour: 9, sendWindowEndHour: 16, companySerialGapHours: 0 },
  });
  const base = nextSendTime({
    timeZone: 'America/Sao_Paulo', startHour: 9, endHour: 16, jitterMinutes: 5,
  });
  assert.equal(service.scheduleCompanyContact({
    timeZone: 'America/Sao_Paulo', jitterMinutes: 5, serialIndex: 3,
  }), base);
});

test('queued count per company seeds the serial index across batches', () => {
  const store = makeStore();
  const enqueue = (email) => store.enqueue({
    customerId: 'c1', companyName: 'Acme', contactName: email, email,
    subject: 's', htmlContent: '<p></p>', textContent: 't',
    status: 'queued', scheduledAt: new Date().toISOString(),
  });
  enqueue('a@acme-power.com');
  enqueue('b@acme-power.com');
  assert.equal(store.countQueuedForCustomer('c1'), 2);
  assert.equal(store.countQueuedForCustomer('c2'), 0);
});

test('send-time gate allows at most one mail per domain inside the cooldown', () => {
  const store = makeStore();
  const now = new Date('2026-10-22T10:00:00.000Z');
  const soon = new Date(now.getTime() - 60 * 60_000).toISOString();

  // 同一个域名 3 封 + 另一个域名 1 封，都已到期
  for (const email of ['a@burst.example', 'b@burst.example', 'c@burst.example', 'd@other.example']) {
    store.enqueue({
      customerId: 'c1', companyName: 'Burst', contactName: email, email,
      subject: 's', htmlContent: '<p></p>', textContent: 't',
      status: 'queued', scheduledAt: soon,
    });
  }
  // burst.example 在 2 小时前刚发过一封 → 整个域名进入冷却
  const sent = store.enqueue({
    customerId: 'c9', companyName: 'Burst', contactName: 'sent', email: 'sent@burst.example',
    subject: 's', htmlContent: '<p></p>', textContent: 't',
    status: 'queued', scheduledAt: soon,
  });
  store.markSent(sent.job.id, '<mock>', new Date(now.getTime() - 2 * 60 * 60_000).toISOString(), 'legacy');

  const domains = store.recentSentDomains(new Date(now.getTime() - 24 * 60 * 60_000).toISOString());
  assert.equal(domains.has('burst.example'), true);

  const withoutGate = store.reserveDue({ limit: 10, dailyLimit: 10, now });
  assert.equal(withoutGate.length, 4, '不启用闸门时 4 封全部放行');
  // 把预取的 4 封放回队列（只是改状态，不删），再验证闸门行为
  for (const job of withoutGate) {
    store.db.prepare("UPDATE marketing_jobs SET status = 'queued', attempts = 0 WHERE id = ?").run(job.id);
  }

  const withGate = store.reserveDue({ limit: 10, dailyLimit: 10, now, domainCooldownMs: 24 * 60 * 60_000 });
  const picked = withGate.map((job) => job.email);
  assert.equal(picked.filter((email) => email.endsWith('@burst.example')).length, 0,
    'burst.example 处于冷却期，一封都不该放行');
  assert.equal(picked.length, 1);
  assert.equal(picked[0], 'd@other.example');
});

test('cooldown gate also de-duplicates a second mail for the same domain in one batch', () => {
  const store = makeStore();
  const now = new Date('2026-10-22T10:00:00.000Z');
  const soon = new Date(now.getTime() - 60 * 60_000).toISOString();
  for (const email of ['a@fresh.example', 'b@fresh.example']) {
    store.enqueue({
      customerId: 'c1', companyName: 'Fresh', contactName: email, email,
      subject: 's', htmlContent: '<p></p>', textContent: 't',
      status: 'queued', scheduledAt: soon,
    });
  }
  const picked = store.reserveDue({ limit: 10, dailyLimit: 10, now, domainCooldownMs: 24 * 60 * 60_000 });
  assert.equal(picked.length, 1, '同域名同一批内也只应放行 1 封');
});
