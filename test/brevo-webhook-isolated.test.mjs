import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

test('isolated Brevo callback requires the new token and handles delivery, stops and duplicates', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-webhook-'));
  const seeded = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  const localJob = seeded.enqueue({
    customerId: 'customer-1', companyName: 'Example', contactId: 'contact-1',
    email: 'matched@example.com', subject: 'Test', htmlContent: '<p>Test</p>',
    feishuRecordId: 'trusted-record',
  }).job;
  seeded.markSent(localJob.id, '<matched-id>', '2026-10-10T08:00:00.000Z', 'org-new');
  seeded.close();
  const preload = path.join(directory, 'mock-fetch.mjs');
  fs.writeFileSync(preload, `globalThis.fetch = async (url) => {
    if (String(url) === 'https://api.brevo.com/v3/account')
      return new Response(JSON.stringify({ organization_id: 'org-new' }), { status: 200 });
    throw new Error('External HTTP is disabled in the isolated webhook test');
  };\n`);
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', preload, 'src/server.mjs'], {
    cwd: project, stdio: 'ignore',
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port),
      MARKETING_DATABASE_PATH: path.join(directory, 'marketing.sqlite'),
      DELIVERY_DATABASE_PATH: path.join(directory, 'delivery.sqlite'),
      INBOX_DATABASE_PATH: path.join(directory, 'inbox.sqlite'),
      MAILBOX_SETTINGS_PATH: path.join(directory, 'mailbox.enc'),
      MAILBOX_SETTINGS_KEY_PATH: path.join(directory, 'mailbox.key'),
      PRICE_CATALOG_PATH: path.join(directory, 'absent-catalog.md'),
      MARKETING_AUTOMATION_ENABLED: 'false', EMAIL_SENDING_ENABLED: 'false',
      FUMENG_WRITEBACK_ENABLED: 'false', MAILBOX_MONITORING_ENABLED: 'false',
      APOLLO_RESEARCH_ENABLED: 'false', SECOND_TOUCH_ENABLED: 'false',
      MIMO_INBOX_CLASSIFICATION_ENABLED: 'false',
      FEISHU_APP_ID: '', FEISHU_APP_SECRET: '', FEISHU_APP_TOKEN: '', FEISHU_TABLE_ID: '',
      AUTOMATION_TOKEN: '', SETTINGS_ADMIN_TOKEN: '', MAILBOX_IMAP_PASSWORD: '',
      BREVO_API_KEY: 'mock-key', BREVO_WEBHOOK_TOKEN: 'old-account-token',
      BREVO_NEW_WEBHOOK_TOKEN: 'new-account-token',
    },
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  // 本机冷启动单跑 ~9s；node --test 全量并行时 CPU 争抢可超 30s（实测假失败）。
  // 放宽到 90s 上限：就绪或子进程崩溃都会提前跳出，不会白等。
  for (let attempt = 0; attempt < 900; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, 'isolated server did not start');
  const payload = {
    event: 'sent', email: 'buyer@example.com', 'message-id': '<test-id>',
    timestamp: '2026-10-10T08:00:00.000Z', accountId: 'legacy',
    'X-Mailin-custom': { recordId: 'untrusted-record' },
  };
  const post = (body, token = '') => fetch(`${base}/api/webhooks/brevo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post(payload)).status, 401);
  assert.equal((await post(payload, 'old-account-token')).status, 401);
  assert.equal((await post(payload, 'wrong-token')).status, 401);
  const alternateHeader = await fetch(`${base}/api/webhooks/brevo`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-brevo-webhook-token': 'new-account-token' },
    body: JSON.stringify(payload),
  });
  assert.equal(alternateHeader.status, 401);
  const first = await post(payload, 'new-account-token');
  assert.equal(first.status, 202);
  assert.equal((await first.json()).accepted, 1);
  const duplicate = await post(payload, 'new-account-token');
  assert.equal((await duplicate.json()).duplicates, 1);
  const mismatched = await post({ event: 'delivered', email: 'wrong@example.com',
    'message-id': '<matched-id>', timestamp: '2026-10-10T09:00:00.000Z' }, 'new-account-token');
  assert.equal(mismatched.status, 409);
  const matched = await post({ event: 'delivered', email: 'matched@example.com',
    'message-id': '<matched-id>', timestamp: '2026-10-10T09:00:00.000Z',
    'X-Mailin-custom': { recordId: 'untrusted-record' } }, 'new-account-token');
  assert.equal(matched.status, 202);
  for (const [event, email, messageId] of [
    ['delivered', 'buyer@example.com', '<test-id>'],
    ['hardBounce', 'bounce@example.com', '<bounce-id>'],
    ['spam', 'complaint@example.com', '<complaint-id>'],
    ['unsubscribed', 'optout@example.com', '<optout-id>'],
  ]) {
    const response = await post({ event, email, 'message-id': messageId,
      timestamp: '2026-10-10T09:00:00.000Z' }, 'new-account-token');
    assert.equal(response.status, 202);
  }
  child.kill('SIGTERM');
  await once(child, 'exit');
  const delivery = new DeliveryStore({ databasePath: path.join(directory, 'delivery.sqlite') });
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { delivery.close(); marketing.close(); });
  const dashboard = delivery.getDashboard();
  assert.equal(dashboard.summary.total, 5);
  assert.equal(dashboard.items.find((item) => item.messageId === '<test-id>').status, 'delivered');
  assert.equal(dashboard.items.find((item) => item.messageId === '<test-id>').recordId, '');
  assert.equal(dashboard.items.find((item) => item.messageId === '<matched-id>').recordId, 'trusted-record');
  assert.equal(dashboard.items.every((item) => item.accountId === 'org-new'), true);
  for (const recipient of ['bounce@example.com', 'complaint@example.com', 'optout@example.com']) {
    assert.equal(marketing.isSuppressed(recipient), true);
  }
});
