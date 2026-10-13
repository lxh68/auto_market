import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfig, getCapabilityStatus } from '../src/config.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { MarketingService } from '../src/services/marketing-service.mjs';

function fixture(t, { allowedRecipients = ['buyer@example.com'], dailyLimit = 20 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-controlled-'));
  const store = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const startAt = new Date(Date.now() - 60_000).toISOString();
  let sends = 0;
  const config = {
    brevo: { sendingEnabled: true }, fumeng: { writebackEnabled: false }, mailbox: { enabled: false },
    marketing: {
      enabled: false, researchEnabled: false, pilotSendEnabled: false,
      controlledSendEnabled: true, controlledStartAt: startAt,
      controlledDailySendLimit: dailyLimit, controlledAllowedRecipients: allowedRecipients,
      sendWindowStartHour: 0, sendWindowEndHour: 24, secondTouchEnabled: false,
    },
  };
  const service = new MarketingService({
    marketing: store, config, enrichment: {}, drafts: {},
    fumeng: {
      listContacts: async () => [{ id: 'contact-1', email: 'buyer@example.com' }],
      getCustomer: async () => ({ customerStateId: '1' }),
    },
    brevo: {
      checkAccess: async () => ({ accountId: 'mock-account' }),
      send: async () => { sends++; return { messageId: `<mock-${sends}>` }; },
    },
  });
  return { store, config, service, startAt, sends: () => sends };
}

function job(store, { email = 'buyer@example.com', customerId = 'customer-1',
  campaign = 'initial_outreach_v1', feishuRecordId = 'review-1' } = {}) {
  return store.enqueue({
    customerId, contactId: 'contact-1', companyName: 'Test company', email,
    campaign, feishuRecordId, subject: 'Reviewed subject', htmlContent: '<p>Reviewed body</p>',
    scheduledAt: new Date(Date.now() - 10_000).toISOString(), maxAttempts: 3,
  }).job;
}

test('controlled mode only reports ready with safe switches and an automation token', () => {
  const env = {
    BREVO_API_KEY: 'mock', EMAIL_SENDING_ENABLED: 'true', CONTROLLED_SEND_ENABLED: 'true',
    CONTROLLED_START_AT: new Date().toISOString(), AUTOMATION_TOKEN: 'mock-token',
    MARKETING_AUTOMATION_ENABLED: 'false', APOLLO_RESEARCH_ENABLED: 'false',
    FUMENG_WRITEBACK_ENABLED: 'false', MAILBOX_MONITORING_ENABLED: 'false',
  };
  assert.equal(getCapabilityStatus(createConfig({ envFile: '/none', processEnv: env })).controlledSending, true);
  for (const override of [{ MARKETING_AUTOMATION_ENABLED: 'true' }, { APOLLO_RESEARCH_ENABLED: 'true' },
    { FUMENG_WRITEBACK_ENABLED: 'true' }, { MAILBOX_MONITORING_ENABLED: 'true' },
    { EMAIL_SENDING_ENABLED: 'false' }, { AUTOMATION_TOKEN: '' }]) {
    assert.equal(getCapabilityStatus(createConfig({ envFile: '/none', processEnv: { ...env, ...override } })).controlledSending, false);
  }
});

test('approved and allowlisted task sends once; old, unapproved and changed content stay queued', async (t) => {
  const { store, service, startAt, sends } = fixture(t);
  const approved = job(store, { feishuRecordId: '' });
  const unapproved = job(store, { customerId: 'customer-2' });
  const changed = job(store, { customerId: 'customer-3' });
  const old = job(store, { customerId: 'customer-4' });
  store.db.prepare('UPDATE marketing_jobs SET created_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', old.id);
  assert.equal(store.approveControlledJob(old.id, { startAt, allowedRecipients: ['buyer@example.com'] }), null);
  assert.ok(store.approveControlledJob(approved.id, { startAt, allowedRecipients: ['buyer@example.com'] }));
  assert.ok(store.approveControlledJob(changed.id, { startAt, allowedRecipients: ['buyer@example.com'] }));
  store.db.prepare('UPDATE marketing_jobs SET subject = ? WHERE id = ?').run('Changed after approval', changed.id);
  const result = await service.sendDue({ limit: 300 });
  assert.equal(result.sent, 1);
  assert.equal(sends(), 1);
  assert.equal(store.getJob(approved.id).status, 'sent');
  for (const item of [unapproved, changed, old]) assert.equal(store.getJob(item.id).status, 'queued');
  assert.equal((await service.sendDue()).sent, 0);
  assert.equal(sends(), 1);
});

test('recipient allowlist, suppression and wrong campaign fail closed', async (t) => {
  const { store, service, startAt, sends } = fixture(t);
  const external = job(store, { email: 'outside@example.com' });
  const wrongCampaign = job(store, { customerId: 'customer-2', campaign: 'second_touch_v1' });
  const suppressed = job(store, { customerId: 'customer-3' });
  store.suppress(suppressed.email, 'opt_out', 'test');
  for (const item of [external, wrongCampaign, suppressed]) {
    assert.equal(store.approveControlledJob(item.id, { startAt, allowedRecipients: ['buyer@example.com'] }), null);
  }
  assert.equal((await service.sendDue()).reserved, 0);
  assert.equal(sends(), 0);
});

test('ambiguous provider failure is terminal and unsafe configuration blocks dispatch', async (t) => {
  const { store, service, config, startAt } = fixture(t);
  const approved = job(store);
  store.approveControlledJob(approved.id, { startAt, allowedRecipients: ['buyer@example.com'] });
  service.brevo.send = async () => { throw new Error('provider timeout'); };
  const first = await service.sendDue();
  assert.equal(first.failed, 1);
  assert.equal(store.getJob(approved.id).status, 'failed');
  assert.equal((await service.sendDue()).reserved, 0);
  config.marketing.enabled = true;
  assert.equal((await service.sendDue()).skipped, 'controlled_safety_blocked');
});
