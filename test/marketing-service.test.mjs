import assert from 'node:assert/strict';
import test from 'node:test';
import { MarketingService, draftQuality } from '../src/services/marketing-service.mjs';

function goodDraft() {
  return {
    qualified: true,
    compliance: { approved: true, issues: [] },
    reviewRequired: false,
    emailSubject: 'Reliable industrial power supply support',
    emailBody: Array.from({ length: 100 }, (_, index) => `word${index}`).join(' '),
  };
}

test('automatic draft quality requires verified recipient, applied write-back, and clean content', () => {
  const base = {
    enrichment: {
      confidence: 100,
      emailVerified: true,
      contact: { email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
      changes: [{ field: 'create' }],
      writebackApplied: true,
    },
    draft: goodDraft(),
    autoApproveScore: 85,
  };
  const approved = draftQuality(base);
  const blocked = draftQuality({
    ...base,
    enrichment: { ...base.enrichment, writebackApplied: false },
    draft: { ...base.draft, emailBody: `${base.draft.emailBody} {{company}}` },
  });
  assert.equal(approved.approved, true);
  assert.equal(blocked.approved, false);
  assert.ok(blocked.issues.some((issue) => issue.includes('占位符')));
  assert.ok(blocked.issues.some((issue) => issue.includes('回填孚盟')));
});

test('send dispatcher rechecks Fumeng state, sends once, then records follow-up', async () => {
  const calls = [];
  const job = {
    id: 'job-1', customerId: 'customer-1', contactId: 'contact-1', email: 'buyer@example.com',
    contactName: 'Buyer', subject: 'Power supplies', htmlContent: '<p>Hello</p>', textContent: 'Hello',
  };
  const marketing = {
    reserveDue: () => [job], isSuppressed: () => false,
    markSent: (id, messageId) => calls.push(['sent', id, messageId]),
    markFailed: () => { throw new Error('not expected'); },
    markCancelled: () => { throw new Error('not expected'); },
    addEvent: (id, event) => calls.push(['event', id, event]),
  };
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example', customerStateId: '2', ownerContactId: 'owner', ownerDepartmentKey: 'dept' }),
      listContacts: async () => [{ id: 'contact-1', name: 'Buyer', email: 'buyer@example.com' }],
      addEmailFollowup: async () => ({ id: 'followup-1' }),
    },
    enrichment: {}, drafts: {}, marketing,
    brevo: { send: async () => ({ messageId: '<message-1>' }) },
    config: {
      brevo: { sendingEnabled: true },
      fumeng: { writebackEnabled: true },
      marketing: { dailySendLimit: 10 },
    },
  });
  const result = await service.sendDue({ limit: 10 });
  assert.equal(result.sent, 1);
  assert.deepEqual(calls[0], ['sent', 'job-1', '<message-1>']);
  assert.deepEqual(calls[1], ['event', 'job-1', 'fumeng_followup_created']);
});

test('send dispatcher does not reserve jobs while sending is disabled', async () => {
  let reserved = false;
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: { reserveDue: () => { reserved = true; return []; } },
    config: { brevo: { sendingEnabled: false }, marketing: { dailySendLimit: 10 } },
  });
  const result = await service.sendDue({ limit: 10 });
  assert.equal(result.skipped, 'sending_disabled');
  assert.equal(reserved, false);
});

test('candidate selection scans beyond the first 1000 records and skips recent enrichment attempts', async () => {
  let calls = 0;
  const service = new MarketingService({
    fumeng: {
      listCustomers: async ({ from, size }) => {
        calls += 1;
        const items = Array.from({ length: Math.min(size, 1051 - from) }, (_, index) => {
          const position = from + index;
          return {
            id: `customer-${position}`,
            customerStateId: position >= 1000 ? '1' : '3',
          };
        });
        return { total: 1051, items };
      },
    },
    enrichment: {}, drafts: {}, brevo: {},
    marketing: {
      hasRecentCustomerActivity: (customerId) => customerId === 'customer-1000',
    },
    config: { marketing: { companyCooldownDays: 7 } },
  });

  const result = await service.listCandidates({ limit: 2 });
  assert.deepEqual(result.items.map((item) => item.id), ['customer-1001', 'customer-1002']);
  assert.equal(result.scanned, 1050);
  assert.equal(result.sourceTotal, 1051);
  assert.equal(calls, 21);
});
