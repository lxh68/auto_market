import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfig, getCapabilityStatus } from '../src/config.mjs';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';

function isolatedStores(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-pilot-'));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  const delivery = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  t.after(() => { marketing.close(); delivery.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { marketing, delivery };
}

function pilotService({ marketing, delivery, approvedId, send, recipients = ['test@example.com'],
  pilotSendEnabled = true, sendingEnabled = true, pilotDailySendLimit = 1 }) {
  return new MarketingService({
    fumeng: {
      getCustomer: async () => { throw new Error('internal test must not query Fumeng'); },
      listContacts: async () => { throw new Error('internal test must not query Fumeng'); },
    },
    enrichment: {}, drafts: {}, marketing, delivery,
    brevo: { checkAccess: async () => ({ accountId: 'mock-account' }), send },
    config: {
      brevo: { sendingEnabled }, fumeng: { writebackEnabled: false },
      marketing: {
        enabled: false, pilotSendEnabled, pilotApprovedJobIds: [approvedId],
        pilotTestRecipients: recipients, pilotStartAt: new Date(Date.now() - 86_400_000).toISOString(),
        dailySendLimit: 300, pilotDailySendLimit, secondTouchEnabled: false,
      },
    },
  });
}

function testJob(marketing, { customerId = 'internal-1', email = 'test@example.com' } = {}) {
  return marketing.enqueue({
    campaign: 'pilot_internal_test', customerId, companyName: 'Internal test',
    contactId: customerId, email, subject: 'Isolated pilot', htmlContent: '<p>Mock only</p>',
    scheduledAt: new Date(Date.now() - 60_000).toISOString(), maxAttempts: 1,
  }).job;
}

test('n8n pilot readiness is exposed only with one approved job and safe switches', () => {
  const base = {
    BREVO_API_KEY: 'mock', EMAIL_SENDING_ENABLED: 'true', MARKETING_AUTOMATION_ENABLED: 'false',
    PILOT_SEND_ENABLED: 'true', PILOT_APPROVED_JOB_IDS: 'approved-job', AUTOMATION_TOKEN: 'mock-token',
    PILOT_TEST_RECIPIENTS: 'test@example.com', PILOT_DAILY_SEND_LIMIT: '1',
    PILOT_START_AT: '2026-10-12T00:00:00.000Z',
    FUMENG_WRITEBACK_ENABLED: 'false',
  };
  const config = createConfig({ envFile: '/nonexistent-kulon-env', processEnv: base });
  assert.equal(getCapabilityStatus(config).pilotSending, true);
  assert.equal(getCapabilityStatus(config).sending, false);
  for (const override of [
    { PILOT_APPROVED_JOB_IDS: '' }, { MARKETING_AUTOMATION_ENABLED: 'true' },
    { FUMENG_WRITEBACK_ENABLED: 'true' }, { EMAIL_SENDING_ENABLED: 'false' },
    { PILOT_START_AT: '' }, { PILOT_TEST_RECIPIENTS: '' },
    { PILOT_TEST_RECIPIENTS: 'test@example.com,other@example.com' },
    { PILOT_DAILY_SEND_LIMIT: '2' },
  ]) {
    const unsafe = createConfig({ envFile: '/nonexistent-kulon-env', processEnv: { ...base, ...override } });
    assert.equal(getCapabilityStatus(unsafe).pilotSending, false);
  }
});

test('pilot dispatch sends only one approved internal test job, tracks delivery and never reuses the job', async (t) => {
  const { marketing, delivery } = isolatedStores(t);
  const approved = testJob(marketing);
  const other = testJob(marketing, { customerId: 'internal-2', email: 'other@example.com' });
  let sends = 0;
  const service = pilotService({ marketing, delivery, approvedId: approved.id,
    send: async () => { sends += 1; return { messageId: '<mock-pilot>' }; } });
  const first = await service.sendDue({ limit: 300 });
  assert.equal(first.sent, 1);
  assert.equal(first.reserved, 1);
  assert.equal(first.secondTouch.created, 0);
  assert.equal(marketing.getJob(approved.id).status, 'sent');
  assert.equal(marketing.getJob(other.id).status, 'queued');
  assert.equal(marketing.getDailyMarketingStats().companiesMarketedTotal, 0);
  assert.equal(marketing.getDailyMarketingStats().emailsSentToday, 0);
  const second = await service.sendDue({ limit: 300 });
  assert.equal(second.sent, 0);
  assert.equal(sends, 1);
  delivery.ingest([{ event: 'delivered', email: 'test@example.com',
    'message-id': '<mock-pilot>', timestamp: new Date().toISOString() }], { accountId: 'mock-account' });
  assert.equal(delivery.getDashboard().items[0].status, 'delivered');
});

test('pilot dispatch respects suppression and disabled sending', async (t) => {
  const { marketing, delivery } = isolatedStores(t);
  const job = testJob(marketing);
  marketing.suppress(job.email, 'unsubscribed', 'isolated-test');
  let sends = 0;
  const service = pilotService({ marketing, delivery, approvedId: job.id,
    send: async () => { sends += 1; return { messageId: '<unexpected>' }; } });
  assert.equal((await service.sendDue()).reserved, 0);
  assert.equal(sends, 0);
  const disabled = pilotService({ marketing, delivery, approvedId: job.id, sendingEnabled: false,
    send: async () => { sends += 1; return { messageId: '<unexpected>' }; } });
  assert.equal((await disabled.sendDue()).skipped, 'sending_disabled');
  assert.equal(sends, 0);
});

test('pilot API failure is terminal and cannot auto retry the approved job', async (t) => {
  const { marketing, delivery } = isolatedStores(t);
  const job = testJob(marketing);
  let sends = 0;
  const service = pilotService({ marketing, delivery, approvedId: job.id,
    send: async () => { sends += 1; throw new Error('ambiguous provider timeout'); } });
  const first = await service.sendDue();
  assert.equal(first.failed, 1);
  assert.equal(marketing.getJob(job.id).status, 'failed');
  assert.equal((await service.sendDue()).reserved, 0);
  assert.equal(sends, 1);
});

test('pilot dispatch refuses a mixed automatic-marketing mode or missing approval', async (t) => {
  const { marketing, delivery } = isolatedStores(t);
  const job = testJob(marketing);
  let sends = 0;
  const service = pilotService({ marketing, delivery, approvedId: job.id,
    send: async () => { sends += 1; return { messageId: '<unexpected>' }; } });
  service.config.marketing.enabled = true;
  assert.equal((await service.sendDue()).skipped, 'pilot_safety_blocked');
  service.config.marketing.enabled = false;
  service.config.marketing.pilotApprovedJobIds = [];
  assert.equal((await service.sendDue()).skipped, 'pilot_safety_blocked');
  assert.equal(sends, 0);
  assert.equal(marketing.getJob(job.id).status, 'queued');
});

test('daily pilot cap and multiple recipient allowlist cannot be raised during internal trial', async (t) => {
  const { marketing, delivery } = isolatedStores(t);
  const first = testJob(marketing);
  const second = testJob(marketing, { customerId: 'internal-2', email: 'test@example.com' });
  let sends = 0;
  const send = async () => ({ messageId: `<mock-${++sends}>` });
  const recipients = ['test@example.com'];
  assert.equal((await pilotService({ marketing, delivery, approvedId: first.id, send, recipients }).sendDue()).sent, 1);
  assert.equal((await pilotService({ marketing, delivery, approvedId: second.id, send, recipients }).sendDue()).sent, 0);
  assert.equal(marketing.getJob(second.id).status, 'queued');
  assert.equal((await pilotService({ marketing, delivery, approvedId: second.id, send, recipients,
    pilotDailySendLimit: 2 }).sendDue()).skipped, 'pilot_safety_blocked');
  assert.equal(sends, 1);
});

test('pilot refuses an approved job with a customer campaign or external recipient', async (t) => {
  const { marketing, delivery } = isolatedStores(t);
  const customerJob = marketing.enqueue({
    campaign: 'initial_outreach_v1', customerId: 'customer-1', email: 'test@example.com',
    subject: 'Customer draft', htmlContent: '<p>Draft</p>',
    scheduledAt: new Date(Date.now() - 60_000).toISOString(),
  }).job;
  const externalJob = testJob(marketing, { customerId: 'internal-2', email: 'other@example.com' });
  let sends = 0;
  const send = async () => { sends += 1; return { messageId: '<unexpected>' }; };
  assert.equal((await pilotService({ marketing, delivery, approvedId: customerJob.id, send }).sendDue()).sent, 0);
  assert.equal((await pilotService({ marketing, delivery, approvedId: externalJob.id, send }).sendDue()).sent, 0);
  assert.equal(sends, 0);
});
