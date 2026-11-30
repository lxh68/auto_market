import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InboxStore } from '../src/lib/inbox-store.mjs';
import { MiMoClient } from '../src/lib/mimo-client.mjs';
import { MailboxMonitor } from '../src/services/mailbox-monitor.mjs';

function ruleMonitor() {
  return new MailboxMonitor({
    mimo: {
      configured: true,
      async classifyInboundEmail() { throw new Error('should not run'); },
    },
  });
}

function fallbackMonitor() {
  return new MailboxMonitor({});
}

test('service provider and system senders are ruled unrelated without AI', async () => {
  const monitor = ruleMonitor();
  const brevo = await monitor.classify(
    { subject: 'Welcome to Brevo', text: 'Get started with our pricing and credit offers.', headers: new Map() },
    'welcome@t.brevo.com',
    null,
  );
  const apollo = await monitor.classify(
    { subject: 'Double your credits', text: 'Switch to annual and get a discount.', headers: new Map() },
    'hello@mail.apollo.io',
    null,
  );
  const newsletter = await monitor.classify(
    { subject: 'Weekly deals', text: 'Big sale this week.', headers: new Map() },
    'newsletter@promo-tool.net',
    null,
  );
  const bounceAlias = await monitor.classify(
    { subject: 'Delivery notice', text: 'Your campaign report.', headers: new Map() },
    'bounce@reports.vendor.io',
    null,
  );
  for (const result of [brevo, apollo, newsletter, bounceAlias]) {
    assert.equal(result.classification, 'unrelated');
    assert.equal(result.source, 'rule');
    assert.match(result.reason, /服务商\/平台/);
  }
});

test('bounce notices stay bounce and are not stolen by the sender blacklist', async () => {
  const monitor = ruleMonitor();
  const result = await monitor.classify(
    { subject: 'Mail delivery failed', text: '', headers: new Map() },
    'mailer-daemon@example.com',
    null,
  );
  assert.equal(result.classification, 'bounce');
  assert.equal(result.source, 'rule');
});

test('a stranger hitting a single commercial word becomes a B-tier lead, not a plain inquiry', async () => {
  const monitor = fallbackMonitor();
  const result = await monitor.classify(
    { subject: 'Question', text: 'Our pricing research shows strong demand.', headers: new Map() },
    'buyer@acmemfg.com',
    null,
  );
  assert.equal(result.classification, 'inquiry');
  assert.equal(result.source, 'fallback');
  assert.equal(result.details.tier, 'B');
  assert.match(result.reason, /B级线索/);
});

test('a matched reply with a single purchase signal stays an inquiry', async () => {
  const monitor = fallbackMonitor();
  const result = await monitor.classify(
    { subject: 'Re: MEAN WELL power supplies', text: 'Please send a quotation for the listed models.', headers: new Map() },
    'buyer@acmemfg.com',
    { job: { companyName: 'Acme' } },
  );
  assert.equal(result.classification, 'inquiry');
  assert.equal(result.source, 'fallback');
});

test('two signal groups make an inquiry even for a stranger', async () => {
  const monitor = fallbackMonitor();
  const result = await monitor.classify(
    { subject: 'RFQ', text: 'Please quote 100 pcs HDR-60-24.', headers: new Map() },
    'buyer@acmemfg.com',
    null,
  );
  assert.equal(result.classification, 'inquiry');
  assert.equal(result.confidence, 0.85);
});

test('real Dial-Comp inquiry text is not killed by the hardened fallback', async () => {
  const monitor = fallbackMonitor();
  const result = await monitor.classify({
    subject: 'Re: Power supply support for Dial-Comp’s industrial electronics range',
    text: [
      'Dear Madam/Sir,',
      '',
      'Thank you for your email, we are interested in HDR-60-24 and HDR-30-24, 100-100 pieces.',
      'Could you send us offer including delivery cost to Hungary, please?',
      '',
      'Best regards,',
      'Peter Nagy',
    ].join('\n'),
  }, 'nagy.peter@dialcomp.hu', { job: { companyName: 'Dial-Comp' } });
  assert.equal(result.classification, 'inquiry');
  assert.equal(result.source, 'fallback');
});

test('keep-list domains and user decisions are honoured', async () => {
  const monitor = ruleMonitor();
  const gmail = await monitor.classify(
    { subject: 'Hello', text: 'We are interested in your catalog.', headers: new Map() },
    'buyer@gmail.com',
    null,
  );
  const mailCom = await monitor.classify(
    { subject: 'Hello', text: 'We are interested in your catalog.', headers: new Map() },
    'person@mail.com',
    null,
  );
  const alibaba = await monitor.classify(
    { subject: 'New inquiry', text: 'Send quotation for 10 pcs.', headers: new Map() },
    'notice@alibaba.com',
    null,
  );
  assert.equal(gmail.source, 'fallback');
  assert.equal(mailCom.source, 'fallback');
  assert.equal(alibaba.source, 'fallback');
  const ec21 = await monitor.classify(
    { subject: 'Buyer lead', text: 'Send quotation for 10 pcs.', headers: new Map() },
    'alert@ec21.com',
    null,
  );
  assert.equal(ec21.source, 'rule');
  assert.equal(ec21.classification, 'unrelated');
});

test('interest words from a stranger become a B-tier potential_interest lead', async () => {
  const monitor = fallbackMonitor();
  const stranger = await monitor.classify(
    { subject: 'Cooperation', text: 'We would like cooperation on a project.', headers: new Map() },
    'buyer@acmemfg.com',
    null,
  );
  const matched = await monitor.classify(
    { subject: 'Re: MEAN WELL', text: 'We would like cooperation on a project.', headers: new Map() },
    'buyer@acmemfg.com',
    { job: { companyName: 'Acme' } },
  );
  assert.equal(stranger.classification, 'potential_interest');
  assert.equal(stranger.details.tier, 'B');
  assert.match(stranger.reason, /B级线索/);
  assert.equal(matched.classification, 'potential_interest');
});

test('MiMo failures expose the upstream error body in the fallback record', async () => {
  const client = new MiMoClient({
    enabled: true, baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', apiKey: 'secret',
    model: 'mimo-v2.5-pro', timeoutMs: 5_000,
  }, {
    fetchImpl: async () => new Response(JSON.stringify({
      error: { code: '400', message: 'Unsupported model mimo-v2.5-pro' },
    }), { status: 400, headers: { 'content-type': 'application/json' } }),
  });
  const monitor = new MailboxMonitor({ mimo: client });
  const result = await monitor.classify(
    { subject: 'Hello', text: 'Nice to meet you.', headers: new Map() },
    'buyer@acmemfg.com',
    null,
  );
  assert.equal(result.source, 'fallback');
  assert.match(result.error, /Unsupported model mimo-v2\.5-pro/);
});

test('a poll with failing AI raises a warning', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-hardening-'));
  const inbox = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { inbox.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const source = (id, body) => Buffer.from([
    'From: Buyer <buyer@acmemfg.com>',
    'To: marketing@kulon.com',
    'Date: Mon, 26 Oct 2026 09:00:00 +0800',
    `Message-ID: <${id}>`,
    'Subject: Hello',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n'));
  const messages = [
    { uid: 10, source: source('m-1', 'Nice to meet you.') },
    { uid: 11, source: source('m-2', 'Nice to meet you too.') },
    { uid: 12, source: source('m-3', 'Looking forward.') },
  ];
  const imap = {
    mailbox: { exists: 12, uidNext: 13, uidValidity: 9n },
    async connect() {},
    async mailboxOpen() { return this.mailbox; },
    async search() { return [10, 11, 12]; },
    async *fetch() { for (const message of messages) yield message; },
    async logout() {},
  };
  const config = { mailbox: {
    enabled: true, host: 'imap.qiye.aliyun.com', port: 993, secure: true,
    username: 'marketing@kulon.com', password: 'secret', folder: 'INBOX',
    initialLookbackDays: 30, maxMessagesPerPoll: 200,
  } };
  const monitor = new MailboxMonitor({
    config,
    inbox,
    marketing: {
      findSentJobForInbound: () => null,
      suppress: () => {},
      addEvent: () => {},
    },
    imapFactory: () => imap,
    mimo: {
      configured: true,
      async classifyInboundEmail() { throw new Error('Unsupported model mimo-v2.5-pro'); },
    },
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  t.after(() => { console.warn = originalWarn; });
  await monitor.poll();
  assert.ok(
    warnings.some((line) => /mimo may be unavailable/.test(line)),
    `expected fallback warning, got: ${JSON.stringify(warnings)}`,
  );
});

function rawSource(id, body) {
  return Buffer.from([
    'From: Buyer <buyer@acmemfg.com>',
    'To: marketing@kulon.com',
    'Date: Mon, 26 Oct 2026 09:00:00 +0800',
    `Message-ID: <${id}>`,
    'Subject: Hello',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n'));
}

function failingMimo() {
  return {
    configured: true,
    async classifyInboundEmail() { throw new Error('Unsupported model mimo-v2.5-pro'); },
  };
}

function workingMimo() {
  return {
    configured: true,
    async classifyInboundEmail() {
      return {
        classification: 'inquiry', confidence: 0.9, reason: 'test', summary: 's',
        details: {}, source: 'mimo', model: 'mimo-v2.6-pro', error: '',
      };
    },
  };
}

function buildPoll(t, { messages, searchScript, mimo }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-inbox-streak-'));
  const inbox = new InboxStore({ databasePath: path.join(directory, 'inbox.sqlite') });
  t.after(() => { inbox.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const imap = {
    mailbox: { exists: 12, uidNext: 13, uidValidity: 9n },
    async connect() {},
    async mailboxOpen() { return this.mailbox; },
    async search() { return searchScript.length ? searchScript.shift() : []; },
    async *fetch(sequence) {
      const wanted = new Set(String(sequence).split(',').map(Number));
      for (const message of messages) if (wanted.has(message.uid)) yield message;
    },
    async logout() {},
  };
  const monitor = new MailboxMonitor({
    config: { mailbox: {
      enabled: true, host: 'imap.qiye.aliyun.com', port: 993, secure: true,
      username: 'marketing@kulon.com', password: 'secret', folder: 'INBOX',
      initialLookbackDays: 30, maxMessagesPerPoll: 200,
    } },
    inbox,
    marketing: {
      findSentJobForInbound: () => null,
      suppress: () => {},
      addEvent: () => {},
    },
    imapFactory: () => imap,
    mimo,
  });
  return { monitor, inbox };
}

function captureOutput(t) {
  const warnings = [];
  const logs = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  console.log = (...args) => { logs.push(args.join(' ')); };
  t.after(() => { console.warn = originalWarn; console.log = originalLog; });
  return { warnings, logs };
}

test('an empty poll still evaluates the AI fallback warning', async (t) => {
  const { monitor, inbox } = buildPoll(t, { messages: [], searchScript: [[]], mimo: failingMimo() });
  inbox.ingest({
    mailbox: 'marketing@kulon.com', uidValidity: '9', uid: 10, messageId: '<old-1>',
    fromEmail: 'buyer@acmemfg.com', subject: 'Hello', receivedAt: '2026-10-20T01:00:00.000Z',
    textBody: 'Nice to meet you.', htmlBody: '', htmlChecked: true, preview: 'Nice',
    classification: 'unrelated', classificationSource: 'fallback', classificationConfidence: 0.4,
    classificationReason: 'old', classificationDetails: {}, classificationError: 'boom',
    classifiedAt: '2026-10-20T01:00:05.000Z',
  });
  monitor.aiFailStreakPolls = 2;
  const { warnings } = captureOutput(t);
  const result = await monitor.poll();
  assert.equal(result.checked, 0);
  assert.ok(
    warnings.some((line) => /mimo may be unavailable/.test(line)),
    `expected fallback warning on empty poll, got: ${JSON.stringify(warnings)}`,
  );
});

test('three single-message failing polls in a row raise the streak warning', async (t) => {
  const messages = [
    { uid: 10, source: rawSource('m-1', 'Nice to meet you.') },
    { uid: 11, source: rawSource('m-2', 'Nice to meet you too.') },
    { uid: 12, source: rawSource('m-3', 'Looking forward.') },
  ];
  const { monitor } = buildPoll(t, { messages, searchScript: [[10], [11], [12]], mimo: failingMimo() });
  const { warnings } = captureOutput(t);
  await monitor.poll();
  await monitor.poll();
  assert.equal(
    warnings.filter((line) => /mimo may be unavailable/.test(line)).length, 0,
    `no warning before 3 failing polls, got: ${JSON.stringify(warnings)}`,
  );
  await monitor.poll();
  const fired = warnings.filter((line) => /mimo may be unavailable/.test(line));
  assert.equal(fired.length, 1, `expected exactly one streak warning, got: ${JSON.stringify(warnings)}`);
  assert.match(fired[0], /consecutive polls zero-success/);
});

test('a successful classification after a warned outage logs recovery once', async (t) => {
  const messages = [{ uid: 10, source: rawSource('m-1', 'Please send a quotation for 100 pieces.') }];
  const { monitor } = buildPoll(t, { messages, searchScript: [[10]], mimo: workingMimo() });
  monitor.aiWarned = true;
  monitor.aiFailStreakPolls = 3;
  const { warnings, logs } = captureOutput(t);
  await monitor.poll();
  assert.ok(
    logs.some((line) => /inbox classification recovered/.test(line)),
    `expected recovery log, got: ${JSON.stringify(logs)}`,
  );
  assert.equal(monitor.aiWarned, false);
  assert.equal(
    warnings.filter((line) => /mimo may be unavailable/.test(line)).length, 0,
    'recovery must not warn',
  );
});

test('repeated failures warn at most once per hour', async (t) => {
  const messages = [
    { uid: 10, source: rawSource('m-1', 'Nice to meet you.') },
    { uid: 11, source: rawSource('m-2', 'Nice to meet you too.') },
    { uid: 12, source: rawSource('m-3', 'Looking forward.') },
    { uid: 13, source: rawSource('m-4', 'Best regards.') },
  ];
  const { monitor } = buildPoll(t, { messages, searchScript: [[10, 11], [12, 13]], mimo: failingMimo() });
  const { warnings } = captureOutput(t);
  await monitor.poll();
  await monitor.poll();
  const fired = warnings.filter((line) => /mimo may be unavailable/.test(line));
  assert.equal(fired.length, 1, `expected one warning within the hour, got: ${JSON.stringify(warnings)}`);
});
