import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  UnsubscribeLink,
  isPublicMailDomain,
  splitEmailDomain,
} from '../src/lib/unsubscribe-link.mjs';
import {
  buildFirstTouchEmailHtml,
  buildFirstTouchEmailText,
  buildSecondTouchEmailHtml,
  buildSecondTouchEmailText,
} from '../src/lib/email-composer.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';

const SALES = {
  teamName: 'MEAN WELL KULON TEAM',
  email: 'marketing@kulon.com',
  website: 'https://meanwell-led.com/',
  logoUrl: '',
  signatureBackgroundUrl: '',
};

function link(overrides = {}) {
  return new UnsubscribeLink({
    secret: 'test-secret',
    publicBaseUrl: 'https://mail.kulon.example',
    salesEmail: 'marketing@kulon.com',
    ...overrides,
  });
}

function makeStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-unsub-'));
  return new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
}

test('token round-trips and never contains the email address', () => {
  const instance = link();
  const email = 'buyer@acme-power.com';
  const token = instance.encode(email);
  assert.ok(token);
  assert.equal(token.includes('acme-power.com'), false, 'token must not leak the address');
  assert.equal(instance.decode(token), email.toLowerCase());
});

test('token cannot be forged, truncated or reused across secrets', () => {
  const instance = link();
  const token = instance.encode('buyer@acme-power.com');
  assert.equal(instance.decode(`${token}x`), null);
  assert.equal(instance.decode(token.slice(0, 20)), null);
  assert.equal(instance.decode(''), null);
  assert.equal(link({ secret: 'other-secret' }).decode(token), null);
});

test('no secret or no public base url degrades to mailto only', () => {
  assert.equal(link().enabled, true);

  const noSecret = link({ secret: '' });
  assert.equal(noSecret.enabled, false);
  assert.equal(noSecret.urlFor('a@b.com'), '');
  assert.deepEqual(noSecret.headersFor('a@b.com'), {
    'List-Unsubscribe': '<mailto:marketing@kulon.com?subject=unsubscribe>',
  });

  const noBase = link({ publicBaseUrl: '' });
  assert.equal(noBase.enabled, false);
  assert.equal(noBase.urlFor('a@b.com'), '');
  assert.equal(noBase.headersFor('a@b.com')['List-Unsubscribe-Post'], undefined);
});

test('headers advertise one-click only when an https link exists', () => {
  const headers = link().headersFor('buyer@acme-power.com');
  assert.match(headers['List-Unsubscribe'], /^<https:\/\/mail\.kulon\.example\/api\/public\/unsubscribe\?t=/);
  assert.match(headers['List-Unsubscribe'], /<mailto:marketing@kulon\.com\?subject=unsubscribe>/);
  assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
});

test('public mailbox domains are never treated as a company', () => {
  assert.equal(splitEmailDomain('Buyer@Gmail.com'), 'gmail.com');
  assert.equal(isPublicMailDomain('gmail.com'), true);
  assert.equal(isPublicMailDomain('acme-power.com'), false);
  assert.equal(link().isPublicAddress('someone@gmail.com'), true);
});

test('first and second touch templates render the footer only when a link exists', () => {
  const base = {
    sales: SALES,
    customer: { companyName: 'Acme Power' },
    contact: { name: 'Buyer', email: 'buyer@acme-power.com' },
    pricedProducts: [],
    priceListDate: '2026-10-22',
  };
  const withLink = buildFirstTouchEmailHtml({ ...base, body: 'Hello there', unsubscribeUrl: 'https://mail.kulon.example/u?t=abc' });
  assert.match(withLink, /unsubscribe here/);
  assert.match(withLink, /https:\/\/mail\.kulon\.example\/u\?t=abc/);

  const without = buildFirstTouchEmailHtml({ ...base, body: 'Hello there' });
  assert.equal(without.includes('unsubscribe here'), false);

  const text = buildFirstTouchEmailText({ ...base, body: 'Hello there', unsubscribeUrl: 'https://mail.kulon.example/u?t=abc' });
  assert.match(text, /unsubscribe here: https:\/\/mail\.kulon\.example\/u\?t=abc/);
  assert.equal(buildFirstTouchEmailText({ ...base, body: 'Hello there' }).includes('unsubscribe'), false);

  const second = buildSecondTouchEmailHtml({ ...base, draft: {}, unsubscribeUrl: 'https://mail.kulon.example/u?t=abc' });
  assert.match(second, /unsubscribe here/);
  assert.match(buildSecondTouchEmailText({ ...base, draft: {}, unsubscribeUrl: 'https://mail.kulon.example/u?t=abc' }), /unsubscribe here/);
});

test('a non-http footer url is dropped instead of injected', () => {
  const html = buildFirstTouchEmailHtml({
    sales: SALES,
    body: 'Hello',
    customer: {},
    contact: {},
    unsubscribeUrl: 'javascript:alert(1)',
  });
  assert.equal(html.includes('javascript:'), false);
});

test('suppressing one colleague stops the company domain but not public mailboxes', () => {
  const store = makeStore();
  store.enqueue({
    customerId: 'c1', companyName: 'Acme Power', contactName: 'A',
    email: 'buyer@acme-power.com', subject: 's', htmlContent: '<p></p>', textContent: 't',
    status: 'queued', scheduledAt: new Date().toISOString(),
  });
  store.enqueue({
    customerId: 'c1', companyName: 'Acme Power', contactName: 'B',
    email: 'colleague@acme-power.com', subject: 's', htmlContent: '<p></p>', textContent: 't',
    status: 'queued', scheduledAt: new Date().toISOString(),
  });
  store.enqueue({
    customerId: 'c2', companyName: 'Other', contactName: 'C',
    email: 'someone@gmail.com', subject: 's', htmlContent: '<p></p>', textContent: 't',
    status: 'queued', scheduledAt: new Date().toISOString(),
  });

  store.suppress('buyer@acme-power.com', 'recipient_unsubscribed', 'unsubscribe_link');
  const peers = store.suppressDomainPeers('buyer@acme-power.com', 'company_colleague_unsubscribed', 'unsubscribe_link');
  assert.equal(peers.suppressed, 1);
  assert.equal(store.isSuppressed('colleague@acme-power.com'), true);
  assert.equal(store.isSuppressed('someone@gmail.com'), false);

  // 同域名连坐绝不能因为公共邮箱而扩大范围
  const gmailPeers = store.suppressDomainPeers('someone@gmail.com', 'company_colleague_unsubscribed', 'unsubscribe_link');
  assert.equal(gmailPeers.suppressed, 0);
});

test('queued jobs for a suppressed address are cancelled, and undo only restores the person', () => {
  const store = makeStore();
  const queued = store.enqueue({
    customerId: 'c1', companyName: 'Acme Power', contactName: 'A',
    email: 'buyer@acme-power.com', subject: 's', htmlContent: '<p></p>', textContent: 't',
    status: 'queued', scheduledAt: new Date().toISOString(),
  });
  store.suppress('buyer@acme-power.com', 'recipient_unsubscribed', 'unsubscribe_link');
  assert.equal(store.isSuppressed('buyer@acme-power.com'), true);
  const row = store.db.prepare('SELECT status FROM marketing_jobs WHERE id = ?').get(queued.job.id);
  assert.equal(row.status, 'cancelled');

  assert.equal(store.unsuppress('buyer@acme-power.com', { reason: 'recipient_unsubscribed', maxAgeMs: 72 * 3600_000 }), true);
  assert.equal(store.isSuppressed('buyer@acme-power.com'), false);

  // 过期或 reason 不匹配则不允许恢复
  store.suppress('buyer@acme-power.com', 'hard_bounce', 'brevo_webhook');
  assert.equal(store.unsuppress('buyer@acme-power.com', { reason: 'recipient_unsubscribed', maxAgeMs: 72 * 3600_000 }), false);
  assert.equal(store.unsuppress('nobody@example.com'), false);
});
