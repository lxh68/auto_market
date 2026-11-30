import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/lib/errors.mjs';
import {
  MarketingService,
  secondTouchEligibleAt,
  thirdTouchEligibleAt,
  draftQuality,
  selectEmailProducts,
  screeningOutcome,
  websiteDecision,
} from '../src/services/marketing-service.mjs';

function goodDraft() {
  return {
    qualified: true,
    compliance: { approved: true, issues: [] },
    reviewRequired: false,
    emailSubject: 'Reliable industrial power supply support',
    emailBody: Array.from({ length: 100 }, (_, index) => `word${index}`).join(' '),
  };
}

test('priced product selection replaces missing model images with relevant image-ready models', () => {
  const entries = Array.from({ length: 7 }, (_, index) => ({
    model: `AD-${index + 1}A`,
    marketingPrice: 10 + index,
    currency: 'USD',
    quoteDate: `2026-07-0${index + 1}`,
  }));
  const availableImages = Object.fromEntries(entries.slice(0, 6).map((entry) => [
    entry.model,
    `https://assets.example/${entry.model}.png`,
  ]));

  const products = selectEmailProducts({
    recommendedProducts: [{ name: 'AD series', reason: 'Backup power application' }],
    catalog: { entries },
    limit: 6,
    emailAssets: { availableImages },
  });

  assert.equal(products.length, 6);
  assert.ok(products.every((product) => product.imageAvailable));
  assert.ok(products.every((product) => product.imageSource === 'exact_model_asset'));
});

test('industry quota keeps at least half of the card slots on the industry catalog (medical)', () => {
  const medical = ['MPM-20-12', 'MFM-15-24', 'RPS-50-24'];
  const general = ['APC-16-700', 'LRS-100-24', 'RSP-75-24', 'HDR-60-24', 'EDR-120-24'];
  const models = [...medical, ...general];
  const entries = models.map((model, index) => ({
    model,
    marketingPrice: 10 + index,
    currency: 'USD',
    quoteDate: `2026-07-0${(index % 7) + 1}`,
  }));
  const availableImages = Object.fromEntries(models.map((model) => [model, `https://assets.example/${model}.png`]));

  const products = selectEmailProducts({
    recommendedProducts: [
      { name: 'APC series', reason: 'compact module' },
      { name: 'LRS series', reason: 'enclosed supply' },
    ],
    catalog: { entries },
    limit: 4,
    emailAssets: { availableImages },
    industrySeries: ['RPS', 'MPM', 'MFM', 'MSP', 'EPP', 'LOP', 'IRM', 'NGE'],
  });

  assert.equal(products.length, 4);
  const medicalPicks = products.filter((product) => medical.includes(product.model));
  assert.ok(medicalPicks.length >= 2, `行业配额未生效：${products.map((product) => product.model).join(', ')}`);
  // 配额型号排最前，二/三轮 slice(0,4) 才能继承行业命中；自由位仍保留 AI 推荐。
  assert.ok(medical.includes(products[0].model) && medical.includes(products[1].model));
  assert.ok(products.some((product) => product.model === 'APC-16-700'));
  assert.ok(products.some((product) => product.model === 'LRS-100-24'));
});

test('industry quota degrades to plain selection when the industry catalog has no priced models', () => {
  const general = ['APC-16-700', 'LRS-100-24', 'RSP-75-24', 'HDR-60-24'];
  const entries = general.map((model, index) => ({
    model,
    marketingPrice: 10 + index,
    currency: 'USD',
    quoteDate: `2026-07-0${index + 1}`,
  }));
  const availableImages = Object.fromEntries(general.map((model) => [model, `https://assets.example/${model}.png`]));

  const products = selectEmailProducts({
    recommendedProducts: [
      { name: 'APC series', reason: 'compact module' },
      { name: 'LRS series', reason: 'enclosed supply' },
      { name: 'RSP series', reason: 'enclosed supply' },
    ],
    catalog: { entries },
    limit: 4,
    emailAssets: { availableImages },
    industrySeries: ['KNX', 'MFM'],
  });

  // 行业清单在报价库无货 → 降级为纯 AI 推荐选型，不硬造、不塞无关型号。
  assert.deepEqual(
    products.map((product) => product.model).sort(),
    ['APC-16-700', 'LRS-100-24', 'RSP-75-24'],
  );
});

test('fallback chain fills the first-touch six cards when AI recommendations are empty', () => {
  const models = ['LRS-100-24', 'RSP-75-24', 'HDR-60-24', 'MDR-100-24', 'NDR-120-24', 'XDR-240-24', 'ELG-100-24'];
  const entries = models.map((model, index) => ({
    model,
    marketingPrice: 10 + index,
    currency: 'USD',
    quoteDate: `2026-07-0${(index % 7) + 1}`,
  }));
  const availableImages = Object.fromEntries(models.map((model) => [model, `https://assets.example/${model}.png`]));

  // 2026-11-14 型号匹配四步第 2 步：AI 推荐空数组时用通用六族合成推荐补到 6 卡，
  // 不再让「AI 没给弹药」卡死发送（此前 62 家/天卡 price_models_insufficient 的主因）。
  const products = selectEmailProducts({
    recommendedProducts: [],
    catalog: { entries },
    limit: 8,
    emailAssets: { availableImages },
  });

  assert.equal(products.length, 6);
  assert.ok(products.every((product) => product.imageAvailable));
});

test('fallback chain prefers industry series before the generic six families', () => {
  const models = ['ELG-100-24', 'HLG-150-24', 'LRS-100-24', 'RSP-75-24', 'HDR-60-24', 'MDR-100-24'];
  const entries = models.map((model, index) => ({
    model,
    marketingPrice: 10 + index,
    currency: 'USD',
    quoteDate: `2026-07-0${(index % 7) + 1}`,
  }));
  const availableImages = Object.fromEntries(models.map((model) => [model, `https://assets.example/${model}.png`]));

  const products = selectEmailProducts({
    recommendedProducts: [{ name: 'ELG series', reason: 'street lighting fit' }],
    catalog: { entries },
    limit: 8,
    emailAssets: { availableImages },
    industrySeries: ['ELG', 'HLG', 'XLG'],
  });

  assert.equal(products.length, 6);
  // 行业清单（ELG/HLG）优先占位，通用六族只补缺口。
  assert.ok(['ELG-100-24', 'HLG-150-24'].includes(products[0].model));
  assert.ok(products.some((product) => product.model === 'ELG-100-24'));
  assert.ok(products.some((product) => product.model === 'HLG-150-24'));
});

test('fallback chain does not touch follow-up card selections below six slots', () => {
  const general = ['APC-16-700', 'LRS-100-24', 'RSP-75-24', 'HDR-60-24'];
  const entries = general.map((model, index) => ({
    model,
    marketingPrice: 10 + index,
    currency: 'USD',
    quoteDate: `2026-07-0${index + 1}`,
  }));
  const availableImages = Object.fromEntries(general.map((model) => [model, `https://assets.example/${model}.png`]));

  // 二/三轮跟进用 4 卡（limit 4 < MIN_EMAIL_MODELS）：AI 只推荐 2 个就只出 2 个，
  // 兜底链只服务首封 6 卡闸门，不改跟进选型语义。
  const products = selectEmailProducts({
    recommendedProducts: [{ name: 'APC series', reason: 'compact module' }],
    catalog: { entries },
    limit: 4,
    emailAssets: { availableImages },
  });

  assert.deepEqual(products.map((product) => product.model), ['APC-16-700']);
});

test('fallback chain never invents models the priced catalog does not carry', () => {
  const entries = [
    { model: 'KNX-20-24', marketingPrice: 10, currency: 'USD', quoteDate: '2026-07-01' },
    { model: 'KNX-40-24', marketingPrice: 20, currency: 'USD', quoteDate: '2026-07-02' },
  ];
  const availableImages = Object.fromEntries(entries.map((entry) => [entry.model, `https://assets.example/${entry.model}.png`]));

  const products = selectEmailProducts({
    recommendedProducts: [],
    catalog: { entries },
    limit: 8,
    emailAssets: { availableImages },
    industrySeries: [],
  });

  // 通用六族在报价库没货就是没货——宁缺毋滥，不硬造。
  assert.equal(products.length, 0);
});

test('automatic draft quality requires a valid recipient, applied write-back, and clean content', () => {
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
    enrichment: { ...base.enrichment, writebackApplied: false, writebackError: 'nickname is required' },
    draft: { ...base.draft, emailBody: `${base.draft.emailBody} {{company}}` },
  });
  assert.equal(approved.approved, true);
  assert.equal(blocked.approved, false);
  assert.ok(blocked.issues.some((issue) => issue.includes('占位符')));
  assert.ok(blocked.issues.some((issue) => issue.includes('回填孚盟')));
  assert.ok(blocked.issues.some((issue) => issue.includes('nickname is required')));
  const cjkBlocked = draftQuality({
    ...base,
    draft: { ...base.draft, emailBody: `${base.draft.emailBody} 这里仍有中文。` },
  });
  assert.equal(cjkBlocked.approved, false);
  assert.ok(cjkBlocked.issues.some((issue) => issue.includes('中文字符')));
});

test('automatic draft quality can queue a valid Apollo contact before provider verification', () => {
  const result = draftQuality({
    enrichment: {
      confidence: 100,
      emailVerified: false,
      source: 'apollo_search',
      contact: { email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
      changes: [],
      writebackApplied: false,
    },
    draft: goodDraft(),
    autoApproveScore: 85,
  });
  assert.equal(result.approved, true);
  assert.ok(result.warnings.some((warning) => warning.includes('未标记为已验证')));
});

test('outbox content guard blocks price leaks and country mentions for manual review', () => {
  const base = {
    enrichment: {
      confidence: 100,
      emailVerified: true,
      contact: { email: 'buyer@example.com', name: 'Maria Lopez', jobRole: 'Purchasing Manager' },
      changes: [],
      writebackApplied: true,
    },
    draft: goodDraft(),
    autoApproveScore: 85,
  };
  // P4：价格隐藏时，正文漏出价格金额 → 拦自动发送转人工；showPrices=true 时是刻意展示，不拦。
  const priceDraft = { ...base.draft, emailBody: `${base.draft.emailBody} Price is USD 12.50 per piece.` };
  const priceBlocked = draftQuality({ ...base, draft: priceDraft });
  assert.equal(priceBlocked.approved, false);
  assert.ok(priceBlocked.issues.some((issue) => issue.includes('价格')));
  assert.equal(draftQuality({ ...base, draft: priceDraft, showPrices: true }).approved, true);

  // P2：正文出现国家词（含形容词变体）→ 拦自动发送转人工。
  const countryDraft = { ...base.draft, emailBody: `${base.draft.emailBody} We support clients in Egypt with fast shipping.` };
  const countryBlocked = draftQuality({ ...base, draft: countryDraft, customer: { country: 'Egypt' } });
  assert.equal(countryBlocked.approved, false);
  assert.ok(countryBlocked.issues.some((issue) => issue.includes('国家')));

  // 公司名里带国家词不算泄漏（先掩码再扫）。
  const maskedDraft = { ...base.draft, emailBody: `${base.draft.emailBody} Egyptian Trading Co remains our long-term partner.` };
  assert.equal(
    draftQuality({ ...base, draft: maskedDraft, customer: { companyName: 'Egyptian Trading Co' } }).approved,
    true,
  );

  // 出箱兜底开关可关（OUTBOX_CONTENT_GUARD_ENABLED=false）。
  assert.equal(
    draftQuality({ ...base, draft: countryDraft, customer: { country: 'Egypt' }, contentGuardEnabled: false }).approved,
    true,
  );
});

test('screening outcomes separate explicit exclusion from records needing enrichment', () => {
  assert.deepEqual(
    screeningOutcome({ enrichment: { status: 'failed', error: 'quota exceeded' } }),
    { result: '待补全·背调失败', code: 'research_failed', reason: '未排除：Apollo 背调失败，等待重试。quota exceeded' },
  );
  assert.match(
    screeningOutcome({ enrichment: { status: 'enriched' }, decision: { qualified: false, reason: 'SaaS only' } }).reason,
    /非精准客户.*SaaS only/,
  );
  assert.match(
    screeningOutcome({ enrichment: { status: 'enriched' }, decision: { qualified: null, reason: '缺少官网' } }).reason,
    /证据不足.*缺少官网/,
  );
  assert.match(
    screeningOutcome({ enrichment: { status: 'company_mismatch' }, decision: { qualified: true, reason: '业务精准' } }).reason,
    /Apollo 尚未匹配.*业务精准/,
  );
  assert.equal(
    screeningOutcome({ enrichment: { status: 'company_mismatch' }, decision: { qualified: true, reason: '业务精准' } }).result,
    '营销目标·待补全',
  );
});

test('website decision only rejects when evidence supports a confident model rejection', () => {
  const uncertain = websiteDecision(
    { status: 'failed', text: '', signals: { directFit: false } },
    { qualified: false, reviewRequired: true, qualificationReason: 'Website could not be reviewed.' },
  );
  const targetWithoutWebsite = websiteDecision(
    { status: 'failed', text: '', signals: { directFit: false } },
    { qualified: true, reviewRequired: false, qualificationReason: 'Apollo organization data confirms an industrial controls company.' },
  );
  const uncertainWithText = websiteDecision(
    {
      status: 'fetched',
      text: 'Generic company description without enough product or industry detail. '.repeat(5),
      signals: { directFit: false },
    },
    { qualified: false, reviewRequired: true, qualificationReason: 'Business fit remains uncertain.' },
  );
  const rejected = websiteDecision(
    {
      status: 'fetched',
      text: '2GIS provides digital city maps, local business listings, navigation, advertising, and consumer discovery tools. '.repeat(3),
      signals: { directFit: false },
    },
    { qualified: false, reviewRequired: false, qualificationReason: 'Unrelated mapping and advertising platform.' },
  );
  assert.equal(uncertain.qualified, null);
  assert.equal(targetWithoutWebsite.qualified, true);
  assert.equal(uncertainWithText.qualified, null);
  assert.equal(rejected.qualified, false);
});

test('startup recovery completes interrupted Feishu audit without creating a duplicate record', async () => {
  const attached = [];
  const updates = [];
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({
        id: 'customer-1', companyName: 'Recovered Power', country: 'Sweden', website: 'recovered.example',
      }),
      listContacts: async () => [{
        id: 'contact-1', name: 'Buyer', email: 'buyer@recovered.example', jobRole: 'Purchasing Manager',
      }],
    },
    enrichment: {},
    drafts: {},
    marketing: {
      listIncompleteEnrichmentAudits: () => [{
        id: 'run-1', customerId: 'customer-1', companyName: 'Recovered Power', status: 'enriched',
        confidence: 98, apolloOrgId: 'org-1', apolloPersonId: 'person-1', changes: [],
        details: { organization: { id: 'org-1', name: 'Recovered Power' }, emailVerified: true },
        feishuRecordId: 'rec-existing', feishuSyncStatus: 'created',
      }],
      attachEnrichmentFeishuRecord: (id, value) => attached.push({ id, ...value }),
    },
    feishu: {
      updateResearchRecord: async (recordId, value) => updates.push({ recordId, ...value }),
    },
    brevo: {},
    config: {},
  });

  const result = await service.recoverIncompleteFeishuResearchAudits();
  assert.deepEqual(result, { found: 1, recovered: 1, failed: 0, failures: [] });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].recordId, 'rec-existing');
  assert.equal(updates[0].enrichment.contactCandidates[0].person.id, 'person-1');
  assert.match(updates[0].exclusionReason, /未排除.*自动补写/);
  assert.deepEqual(attached, [{
    id: 'run-1', recordId: 'rec-existing', status: 'synced',
  }]);
});

test('send dispatcher rechecks Fumeng state, sends once, then records follow-up', async () => {
  const calls = [];
  const job = {
    id: 'job-1', customerId: 'customer-1', contactId: 'contact-1', email: 'buyer@example.com',
    campaign: 'second_touch_v1', contactName: 'Buyer', subject: 'Power supplies',
    htmlContent: '<p>Hello</p>', textContent: 'Hello',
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
    brevo: { checkAccess: async () => ({ accountId: 'org-test' }), send: async () => ({ messageId: '<message-1>' }) },
    delivery: { recordSent: (input) => calls.push(['delivery', input.messageId, input.email, input.campaign]) },
    config: {
      brevo: { sendingEnabled: true },
      fumeng: { writebackEnabled: true },
      marketing: { enabled: true, dailySendLimit: 10 },
    },
  });
  const result = await service.sendDue({ limit: 10 });
  assert.equal(result.sent, 1);
  assert.deepEqual(calls[0], ['sent', 'job-1', '<message-1>']);
  assert.deepEqual(calls[1], ['delivery', '<message-1>', 'buyer@example.com', 'second_touch_v1']);
  assert.deepEqual(calls[2], ['event', 'job-1', 'delivery_status_recorded']);
  assert.deepEqual(calls[3], ['event', 'job-1', 'fumeng_followup_created']);
});

test('formal dispatcher stops the batch and never retries an uncertain provider result', async () => {
  const attempts = [];
  const statuses = [];
  const jobs = ['one', 'two'].map((id) => ({
    id, customerId: id, contactId: id, email: `${id}@example.com`,
    subject: 'Power supplies', htmlContent: '<p>Hello</p>', textContent: 'Hello',
  }));
  const service = new MarketingService({
    fumeng: {
      getCustomer: async (id) => ({ id, customerStateId: '2' }),
      listContacts: async (id) => [{ id, email: `${id}@example.com` }],
    },
    enrichment: {}, drafts: {}, feishu: {},
    marketing: {
      reserveDue: () => jobs,
      isSuppressed: () => false,
      markFailed: (id, error, options) => {
        statuses.push([id, options.allowRetry]);
        return { status: 'failed' };
      },
      deferJob: (id, reason, at, options) => statuses.push([id, options.restoreAttempt]),
    },
    brevo: {
      checkAccess: async () => ({ accountId: 'org-test' }),
      send: async ({ to }) => { attempts.push(to); throw new Error('Provider result unknown'); },
    },
    config: {
      brevo: { sendingEnabled: true },
      fumeng: { writebackEnabled: false },
      marketing: { enabled: true, dailySendLimit: 300, secondTouchEnabled: false },
    },
  });
  const result = await service.sendDue({ limit: 2 });
  assert.deepEqual(attempts, ['one@example.com']);
  assert.deepEqual(statuses, [['one', false], ['two', true]]);
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
});

test('send dispatcher keeps sending queued emails while Apollo research is paused', async () => {
  let sent = 0;
  const job = {
    id: 'job-queued', customerId: 'customer-1', contactId: 'contact-1', email: 'buyer@example.com',
    contactName: 'Buyer', subject: 'Power supplies', htmlContent: '<p>Hello</p>', textContent: 'Hello',
  };
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example', customerStateId: '2' }),
      listContacts: async () => [{ id: 'contact-1', name: 'Buyer', email: 'buyer@example.com' }],
    },
    enrichment: {}, drafts: {},
    marketing: {
      reserveDue: () => [job],
      isSuppressed: () => false,
      markSent: () => { sent += 1; },
      markFailed: () => {},
      markCancelled: () => {},
      addEvent: () => {},
    },
    brevo: { checkAccess: async () => ({ accountId: 'org-test' }), send: async () => ({ messageId: '<message-queued>' }) },
    config: {
      brevo: { sendingEnabled: true },
      fumeng: { writebackEnabled: false },
      marketing: { enabled: true, researchEnabled: false, dailySendLimit: 300 },
    },
  });

  const result = await service.sendDue({ limit: 1 });

  assert.equal(result.sent, 1);
  assert.equal(sent, 1);
});

test('second-touch eligibility uses two or five business days', () => {
  assert.equal(
    secondTouchEligibleAt('2026-08-28T08:00:00.000Z', 2).toISOString(),
    '2026-09-01T08:00:00.000Z',
  );
  assert.equal(
    secondTouchEligibleAt('2026-08-28T08:00:00.000Z', 1).toISOString(),
    '2026-09-04T08:00:00.000Z',
  );
});

test('second-touch queue reuses stored research and limits each company to two openers', () => {
  const products = Array.from({ length: 6 }, (_, index) => ({
    model: `MODEL-${index + 1}`,
    price: 70 + index,
    currency: 'CNY',
    availability: 'In Stock',
    imageUrl: `https://assets.example.test/model-${index + 1}.png`,
    imageAvailable: true,
    imageSource: 'exact_model_asset',
  }));
  const firstJobs = new Map(['one', 'two', 'three'].map((messageId, index) => [messageId, {
    id: `first-${messageId}`,
    campaign: 'initial_outreach_v1',
    customerId: 'company-1',
    contactId: `contact-${index + 1}`,
    companyName: 'Apex Controls',
    contactName: `Buyer ${index + 1}`,
    email: `buyer${index + 1}@example.com`,
    country: 'India',
    timeZone: 'UTC',
    status: 'sent',
    score: 95,
    sentAt: '2026-09-01T08:00:00.000Z',
    apollo: { organizationId: 'apollo-company' },
    writeback: { applied: true },
    feishuRecordId: 'rec-company-1',
    draft: { industry: 'Industrial automation', country: 'India', pricing: { priceListDate: '2026-08-29', products } },
  }]));
  const enqueued = [];
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    delivery: {
      listOpenedRecipients: () => ['one', 'two', 'three'].map((messageId, index) => ({
        messageId, email: `buyer${index + 1}@example.com`, openCount: 4 - index,
        lastOpenAt: `2026-09-0${index + 1}T10:00:00.000Z`,
      })),
    },
    marketing: {
      findJobByMessageId: (messageId) => firstJobs.get(messageId),
      findCampaignJob: () => null,
      getCampaignSummary: () => ({ total: 0, queued: 0, sent: 0, failed: 0, byStatus: {} }),
      isSuppressed: () => false,
      enqueue: (job) => { enqueued.push(job); return { created: true, job }; },
    },
    priceCatalog: {
      generatedDate: '2026-08-29',
      entries: products.map((product, index) => ({
        model: product.model,
        quoteDate: '2026-08-29',
        marketingPrice: product.price,
        currency: 'CNY',
        emailPrice: 10 + index,
        emailCurrency: 'USD',
      })),
    },
    config: {
      sales: {
        teamName: 'MEAN WELL KULON TEAM',
        email: 'marketing@kulon.com',
        website: 'https://meanwell-led.com/',
        logoUrl: 'https://assets.example.test/logo.png',
      },
      marketing: {
        secondTouchEnabled: true,
        secondTouchPilotLimit: 50,
        secondTouchMaxContactsPerCompany: 2,
        secondTouchMultiOpenDelayDays: 2,
        secondTouchSingleOpenDelayDays: 5,
        sendWindowStartHour: 9,
        sendWindowEndHour: 16,
      },
    },
  });

  const result = service.queueSecondTouch({ now: new Date('2026-09-04T10:00:00.000Z') });
  assert.equal(result.created, 2);
  assert.equal(enqueued.length, 2);
  assert.ok(enqueued.every((job) => job.campaign === 'second_touch_v1'));
  assert.ok(enqueued.every((job) => job.draft.pricing.products.length === 4));
  assert.ok(enqueued.every((job) => job.draft.pricing.products.every((product) => product.currency === 'USD')));
  assert.ok(enqueued.every((job) => job.apollo.organizationId === 'apollo-company'));
  assert.doesNotMatch(enqueued[0].htmlContent, /FOLLOW-UP|SECOND TOUCH|Focused model selection/i);
});

test('third-touch eligibility uses seven business days by default', () => {
  assert.equal(
    thirdTouchEligibleAt('2026-08-28T08:00:00.000Z').toISOString(),
    '2026-09-08T08:00:00.000Z',
  );
  assert.equal(
    thirdTouchEligibleAt('2026-08-28T08:00:00.000Z', { thirdTouchDelayDays: 3 }).toISOString(),
    '2026-09-02T08:00:00.000Z',
  );
});

test('third-touch queue derives from sent second touches and reuses their shortlist', () => {
  const products = Array.from({ length: 6 }, (_, index) => ({
    model: `MODEL-${index + 1}`,
    price: 70 + index,
    currency: 'USD',
    availability: 'In Stock',
    imageUrl: `https://assets.example.test/model-${index + 1}.png`,
    imageAvailable: true,
    imageSource: 'exact_model_asset',
  }));
  const secondJobs = new Map(['one', 'two', 'three'].map((messageId, index) => [messageId, {
    id: `second-${messageId}`,
    campaign: 'second_touch_v1',
    customerId: 'company-1',
    contactId: `contact-${index + 1}`,
    companyName: 'Apex Controls',
    contactName: `Buyer ${index + 1}`,
    email: `buyer${index + 1}@example.com`,
    country: 'India',
    timeZone: 'UTC',
    status: 'sent',
    score: 95,
    sentAt: '2026-09-01T08:00:00.000Z',
    apollo: { organizationId: 'apollo-company' },
    writeback: { applied: true },
    feishuRecordId: 'rec-company-1',
    draft: { industry: 'Industrial automation', country: 'India', touchNumber: 2, pricing: { priceListDate: '2026-08-29', products } },
  }]));
  const enqueued = [];
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: {
      listCampaignJobs: (campaign, options) => {
        assert.equal(campaign, 'second_touch_v1');
        assert.equal(options.status, 'sent');
        return [...secondJobs.values()];
      },
      findCampaignJob: () => null,
      getCampaignSummary: () => ({ total: 0, queued: 0, sent: 0, failed: 0, byStatus: {} }),
      isSuppressed: () => false,
      enqueue: (job) => { enqueued.push(job); return { created: true, job }; },
    },
    config: {
      sales: {
        teamName: 'MEAN WELL KULON TEAM',
        email: 'marketing@kulon.com',
        website: 'https://meanwell-led.com/',
        logoUrl: 'https://assets.example.test/logo.png',
      },
      marketing: {
        thirdTouchEnabled: true,
        thirdTouchPilotLimit: 50,
        thirdTouchMaxContactsPerCompany: 2,
        thirdTouchDelayDays: 7,
        sendWindowStartHour: 9,
        sendWindowEndHour: 16,
      },
    },
  });

  const result = service.queueThirdTouch({ now: new Date('2026-09-10T10:00:00.000Z') });
  assert.equal(result.created, 2);
  assert.equal(enqueued.length, 2);
  assert.ok(enqueued.every((job) => job.campaign === 'third_touch_v1'));
  assert.ok(enqueued.every((job) => job.draft.touchNumber === 3));
  assert.ok(enqueued.every((job) => job.draft.pricing.products.length === 4));
  assert.ok(enqueued.every((job) => job.subject.startsWith('Following up:')));
  assert.match(enqueued[0].htmlContent, /ONE LAST SHORTLIST/i);
});

test('send dispatcher does not reserve jobs while sending is disabled', async () => {
  let reserved = false;
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: { reserveDue: () => { reserved = true; return []; } },
    config: { brevo: { sendingEnabled: false }, marketing: { enabled: true, dailySendLimit: 10 } },
  });
  const result = await service.sendDue({ limit: 10 });
  assert.equal(result.skipped, 'sending_disabled');
  assert.equal(reserved, false);
});

test('send dispatcher only reserves recipients currently inside their local business window', async () => {
  let eligibility;
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {},
    marketing: {
      recoverBrevoAuthFailures: () => 0,
      reserveDue: (options) => { eligibility = options.isEligible; return []; },
    },
    brevo: { checkAccess: async () => ({ ok: true, accountId: 'org-test' }) },
    config: {
      brevo: { sendingEnabled: true },
      marketing: { enabled: true, dailySendLimit: 300, sendWindowStartHour: 9, sendWindowEndHour: 16 },
    },
  });
  const now = new Date('2026-09-01T13:00:00.000Z');
  await service.sendDue({ limit: 10, now });
  assert.equal(eligibility({ timeZone: 'America/New_York' }), true);
  assert.equal(eligibility({ timeZone: 'Asia/Kolkata' }), false);
  assert.equal(eligibility({ timeZone: '' }), false);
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

test('candidate selection uses the remaining daily candidate cap across pages', async () => {
  let calls = 0;
  const service = new MarketingService({
    fumeng: {
      listCustomers: async ({ from, size }) => {
        calls += 1;
        const items = Array.from({ length: Math.min(size, 120 - from) }, (_, index) => ({
          id: `customer-${from + index}`, customerStateId: '1',
        }));
        return { total: 120, items };
      },
    },
    enrichment: {}, drafts: {}, brevo: {},
    marketing: {
      getDailyMarketingStats: () => ({ companiesPreparedToday: 10, apolloResearchToday: 10 }),
      hasRecentCustomerActivity: () => false,
    },
    config: { marketing: { dailyCandidateLimit: 100, dailyResearchLimit: 1000, companyCooldownDays: 7 } },
  });
  const result = await service.listCandidates({ limit: 100 });
  assert.equal(result.items.length, 90);
  assert.equal(calls, 2);
  service.marketing.getDailyMarketingStats = () => ({ companiesPreparedToday: 100, apolloResearchToday: 100 });
  assert.equal((await service.listCandidates({ limit: 100 })).items.length, 0);
  assert.equal(calls, 2);
});

test('candidate preparation stops before external calls when the daily company queue cap is reached', async () => {
  let externalCalls = 0;
  const service = new MarketingService({
    fumeng: { getCustomer: async () => { externalCalls += 1; return {}; } },
    enrichment: {}, drafts: {}, brevo: {},
    marketing: { getDailyMarketingStats: () => ({ companiesMarketedToday: 100 }) },
    config: { marketing: { enabled: true, researchEnabled: true, dailyCompanyLimit: 100 } },
  });
  const result = await service.prepareCustomer({ customerId: 'candidate-1' });
  assert.equal(result.reason, 'daily_company_limit_reached');
  assert.equal(externalCalls, 0);
});

test('daily marketing can queue beyond the send quota and stops at the company target', async () => {
  let allocated = 0;
  let marketed = 0;
  let recordedBatch;
  const prepared = [];
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: {
      getDailyMarketingStats: () => ({ emailsAllocatedToday: allocated, emailsSentToday: 0, companiesMarketedToday: marketed }),
      recordScreeningBatch: (batch) => { recordedBatch = batch; return { id: 'batch-1', ...batch }; },
    },
    config: { marketing: { enabled: true, dailyCompanyLimit: 2, dailyResearchLimit: 10, dailySendLimit: 1 } },
  });
  service.listCandidates = async ({ limit }) => ({
    total: limit,
    scanned: limit,
    sourceTotal: limit,
    items: Array.from({ length: limit }, (_, index) => ({ id: `customer-${index}` })),
  });
  service.prepareCustomer = async ({ customerId }) => {
    allocated += 2;
    marketed += 1;
    prepared.push(customerId);
    return {
      queued: true,
      customerId,
      decision: { qualified: true },
      enrichment: {
        status: 'enriched',
        contactCandidates: [{ contact: { email: `${customerId}@example.com` } }],
        changes: [{ entity: 'contact', field: 'create', value: `${customerId}@example.com` }],
      },
      jobs: [{ created: true }, { created: true }],
    };
  };

  const result = await service.runDailyMarketing();

  assert.equal(result.targetCompanies, 2);
  assert.equal(result.researchLimit, 10);
  assert.equal(result.dailySendLimit, 1);
  assert.equal(result.researched, 2);
  assert.deepEqual(prepared, ['customer-0', 'customer-1']);
  assert.equal(allocated, 4);
  assert.equal(recordedBatch.researched, 2);
  assert.equal(recordedBatch.qualified, 2);
  assert.equal(recordedBatch.queuedEmails, 4);
  assert.equal(recordedBatch.contactsFound, 2);
  assert.equal(recordedBatch.contactsCreated, 2);
  assert.equal(result.screeningBatch.id, 'batch-1');
});

test('daily marketing respects the remaining cumulative Apollo research limit', async () => {
  const prepared = [];
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: {
      getDailyMarketingStats: () => ({
        apolloResearchToday: 9,
        companiesMarketedToday: 0,
      }),
    },
    config: { marketing: { enabled: true, dailyCompanyLimit: 10, dailyResearchLimit: 10, dailySendLimit: 300 } },
  });
  service.listCandidates = async ({ limit }) => ({
    scanned: limit,
    sourceTotal: 10,
    items: Array.from({ length: limit }, (_, index) => ({ id: `customer-${index}` })),
  });
  service.prepareCustomer = async ({ customerId }) => {
    prepared.push(customerId);
    return { queued: false, reason: 'qualification_uncertain' };
  };

  const result = await service.runDailyMarketing({ researchLimit: 10 });

  assert.equal(result.researchLimit, 1);
  assert.equal(result.researched, 1);
  assert.deepEqual(prepared, ['customer-0']);
});

test('daily marketing stops immediately and persists the pause when Apollo credits are exhausted', async () => {
  const prepared = [];
  const pauses = [];
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: {
      getDailyMarketingStats: () => ({ apolloResearchToday: prepared.length, companiesMarketedToday: 0 }),
      recordScreeningBatch: (batch) => batch,
    },
    config: {
      marketing: {
        enabled: true,
        researchEnabled: true,
        researchPauseReason: '',
        dailyCompanyLimit: 10,
        dailyResearchLimit: 100,
        dailySendLimit: 300,
      },
    },
    onResearchPaused: async (value) => { pauses.push(value); },
  });
  service.listCandidates = async () => ({
    scanned: 3,
    sourceTotal: 3,
    items: [{ id: 'customer-1' }, { id: 'customer-2' }, { id: 'customer-3' }],
  });
  service.prepareCustomer = async ({ customerId }) => {
    prepared.push(customerId);
    throw new AppError('Apollo credits exhausted', {
      status: 429,
      code: 'APOLLO_CREDITS_EXHAUSTED',
    });
  };

  const result = await service.runDailyMarketing();

  assert.deepEqual(prepared, ['customer-1']);
  assert.equal(result.researchPaused, true);
  assert.equal(result.researchPauseReason, 'apollo_credits_exhausted');
  assert.equal(service.config.marketing.researchEnabled, false);
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0].reason, 'apollo_credits_exhausted');
});

test('candidate preparation creates a Feishu review record before queueing', async () => {
  const calls = [];
  let readbackChecked = false;
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example Power', country: '印度', countryEnglish: 'INDIA', website: 'example.com' }),
      listContacts: async () => [{ id: 'contact-1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' }],
    },
    enrichment: {
      enrich: async () => ({
        status: 'enriched', customer: { id: 'customer-1', companyName: 'Example Power', country: '印度', website: 'example.com' },
        contact: { id: 'contact-1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
        confidence: 100, emailVerified: true, changes: [], writebackApplied: true, runId: 'run-1',
      }),
    },
    drafts: {
      researchCompany: async () => ({
        status: 'fetched', finalUrl: 'https://example.com/', title: 'Example Power',
        description: 'Industrial power supply distributor', text: 'Industrial power supply distributor',
        signals: { meanWellMentioned: false, matchedTerms: ['power supply'], directFit: false },
      }),
      analyzeCompanyFromData: async () => ({ draft: {
        qualified: true, compliance: { approved: true, issues: [] }, reviewRequired: false,
        emailSubject: 'Reliable industrial power supply support',
        emailBody: Array.from({ length: 100 }, (_, index) => `word${index}`).join(' '),
        customerType: 'distributor', customerProfile: 'Industrial distributor', country: 'India',
        industry: 'Industrial', qualificationReason: 'Relevant buyer', painPoints: [], recommendedProducts: [],
        personalizationNotes: [], riskFlags: [], debug: { model: 'relay-model' },
      } }),
    },
    marketing: {
      canContact: () => true,
      enqueue: (input) => { calls.push(input); return { created: true, job: { id: 'job-1', ...input } }; },
      attachEnrichmentFeishuRecord: () => {},
      resolveCompanyExclusions: () => {},
    },
    feishu: {
      createResearchRecord: async ({ customer }) => { calls.push(['research-create', customer.id]); return { record_id: 'research-1' }; },
      updateResearchRecord: async (recordId) => { calls.push(['research-update', recordId]); return { record_id: recordId }; },
      getDraftRecord: async (recordId) => {
        readbackChecked = true;
        return { recordId, customerId: 'customer-1', customerSummary: '已生成客户概要', notes: '' };
      },
    },
    brevo: {},
    config: {
      fumeng: { writebackEnabled: true },
      marketing: { companyCooldownDays: 7, autoApproveScore: 85, sendWindowStartHour: 9, sendWindowEndHour: 16 },
      sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
    },
  });

  const result = await service.prepareCustomer({ customerId: 'customer-1' });
  assert.equal(result.feishuRecordId, 'research-1');
  assert.equal(result.researchRecordId, 'research-1');
  assert.equal('waitingForFeishuReview' in result, false);
  assert.equal(calls.find((item) => !Array.isArray(item)).feishuRecordId, 'research-1');
  assert.equal(calls.some((item) => Array.isArray(item) && item[0] === 'draft-create'), false);
  assert.equal(readbackChecked, true);
  assert.equal(result.enrichment.feishuReadbackVerified, true);
});

test('candidate preparation records missing exact model images and does not queue an email', async () => {
  const updates = [];
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-images', companyName: 'Example Power', country: '印度', website: 'example.com' }),
      listContacts: async () => [{ id: 'contact-images', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' }],
    },
    enrichment: {
      enrich: async () => ({
        status: 'enriched', customer: { id: 'customer-images', companyName: 'Example Power', country: '印度', website: 'example.com' },
        contact: { id: 'contact-images', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' },
        confidence: 100, emailVerified: true, changes: [], writebackApplied: true, runId: 'run-images',
      }),
    },
    drafts: {
      analyzeCompanyFromData: async () => ({ draft: {
        ...goodDraft(), customerType: 'distributor', customerProfile: 'Industrial distributor', country: 'India',
        industry: 'Industrial', qualificationReason: 'Relevant buyer', recommendedProducts: [{ name: 'LRS series', reason: 'Enclosed models' }],
      } }),
    },
    marketing: {
      canContact: () => true,
      enqueue: () => { throw new Error('must not queue without exact images'); },
      recordExclusion: (input) => { updates.push({ type: 'exclusion', ...input }); },
      attachEnrichmentFeishuRecord: () => {},
      resolveCompanyExclusions: () => {},
    },
    feishu: {
      createResearchRecord: async () => ({ record_id: 'research-images' }),
      updateResearchRecord: async (recordId, input) => { updates.push({ type: 'research', recordId, ...input }); return { record_id: recordId }; },
    },
    brevo: {},
    config: {
      fumeng: { writebackEnabled: true },
      marketing: { companyCooldownDays: 7, autoApproveScore: 85, sendWindowStartHour: 9, sendWindowEndHour: 16 },
      pricing: { maxEmailModels: 6 },
      sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
    },
    priceCatalog: {
      generatedDate: '2026-08-29',
      entries: Array.from({ length: 6 }, (_, index) => ({
        model: `LRS-${index + 1}-24`, marketingPrice: 100 + index, currency: 'CNY', quoteDate: '2026-08-29',
      })),
    },
  });

  const result = await service.prepareCustomer({ customerId: 'customer-images' });

  assert.equal(result.queued, false);
  assert.equal(result.reason, 'product_images_missing');
  assert.equal(result.missingModels.length, 6);
  assert.match(updates.filter((item) => item.type === 'research').at(-1).exclusionReason, /具体产品图/);
});

test('company mismatch with existing contacts still qualifies and queues to human review (Plan A)', async () => {
  const updates = [];
  const enqueued = [];
  let analyzed = false;
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-2', companyName: 'Industrial Controls', website: 'industrial.example', country: 'Argentina' }),
      listContacts: async () => [{ id: 'contact-2', name: 'Sales', email: 'sales@industrial.example' }],
    },
    enrichment: { enrich: async () => ({
      runId: 'run-2', status: 'company_mismatch', confidence: 30,
      customer: { id: 'customer-2', companyName: 'Industrial Controls', website: 'industrial.example', country: 'Argentina' },
      organization: { id: 'wrong-org', website: 'wrong.example' }, changes: [],
    }) },
    drafts: {
      researchCompany: async (customer) => {
        assert.equal(customer.website, 'industrial.example');
        return {
          status: 'fetched', finalUrl: 'https://industrial.example/', text: 'MEAN WELL industrial automation',
          signals: { directFit: true, meanWellMentioned: true, matchedTerms: ['mean well'] },
        };
      },
      analyzeCompanyFromData: async () => {
        analyzed = true;
        return { draft: { ...goodDraft(), qualificationReason: 'Relevant industrial controls company.' } };
      },
    },
    marketing: {
      canContact: () => true,
      countQueuedForCustomer: () => 0,
      enqueue: (input) => {
        enqueued.push(input);
        return { created: true, job: { id: 'job-2', status: input.status } };
      },
      attachEnrichmentFeishuRecord: () => {},
      resolveCompanyExclusions: () => {},
    },
    feishu: {
      createResearchRecord: async () => ({ record_id: 'research-2' }),
      updateResearchRecord: async (id, input) => { updates.push(input); return { record_id: id }; },
    },
    brevo: {},
    config: {
      apollo: { minimumCompanyScore: 75 },
      marketing: {
        enabled: true, autoApproveScore: 85, companyCooldownDays: 7,
        sendWindowStartHour: 9, sendWindowEndHour: 16,
        deliverabilityGate: { enabled: false },
      },
      sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
    },
  });

  const result = await service.prepareCustomer({ customerId: 'customer-2' });

  // 公司判断照常跑（directFit → decision.qualified）
  assert.equal(analyzed, true);
  assert.equal(result.decision.qualified, true);
  assert.equal(updates[0].decision.qualified, true);
  // 决定 1 方案 A：company_mismatch + 孚盟现成联系人 → 照常起草入队，但进人工审核
  assert.equal(result.queued, true);
  assert.equal(result.queuedCount, 1);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].status, 'needs_attention');
  assert.equal(enqueued[0].email, 'sales@industrial.example');
  // 人工审核页标注"公司匹配存疑/待补全"（riskFlags 黄色提示）
  assert.match(enqueued[0].draft.riskFlags.join(' '), /公司匹配存疑/);
});

test('company mismatch without contacts stays in待补全 (Plan A second branch)', async () => {
  const exclusions = [];
  const enqueued = [];
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-3', companyName: 'Industrial Controls', website: 'industrial.example', country: 'Argentina' }),
      listContacts: async () => [],
    },
    enrichment: { enrich: async () => ({
      runId: 'run-3', status: 'company_mismatch', confidence: 30,
      customer: { id: 'customer-3', companyName: 'Industrial Controls', website: 'industrial.example', country: 'Argentina' },
      organization: { id: 'wrong-org', website: 'wrong.example' }, changes: [],
    }) },
    drafts: {
      researchCompany: async () => ({
        status: 'fetched', finalUrl: 'https://industrial.example/', text: 'MEAN WELL industrial automation',
        signals: { directFit: true, meanWellMentioned: true, matchedTerms: ['mean well'] },
      }),
      analyzeCompanyFromData: async () => ({
        draft: { ...goodDraft(), qualificationReason: 'Relevant industrial controls company.' },
      }),
    },
    marketing: {
      recordExclusion: (input) => { exclusions.push(input); },
      enqueue: (input) => { enqueued.push(input); return { created: true, job: { id: 'job-3' } }; },
      attachEnrichmentFeishuRecord: () => {},
      resolveCompanyExclusions: () => {},
    },
    feishu: {
      createResearchRecord: async () => ({ record_id: 'research-3' }),
      updateResearchRecord: async (id, input) => ({ record_id: id }),
    },
    brevo: {},
    config: {
      apollo: { minimumCompanyScore: 75 },
      marketing: {
        enabled: true, autoApproveScore: 85, companyCooldownDays: 7,
        deliverabilityGate: { enabled: false },
      },
      sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
    },
  });

  const result = await service.prepareCustomer({ customerId: 'customer-3' });

  // 没有联系人邮箱没法起草 → 仍落"待补全"，公司判断照常跑
  assert.equal(result.queued, false);
  assert.equal(result.reason, 'company_mismatch');
  assert.equal(result.decision.qualified, true);
  assert.equal(enqueued.length, 0);
  assert.equal(exclusions[0].reasonCode, 'company_mismatch');
  assert.match(exclusions[0].reason, /继续补全/);
});

test('validation mode can research while marketing and sending remain paused', async () => {
  const prepared = [];
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, brevo: {},
    marketing: { getDailyMarketingStats: () => ({ companiesMarketedToday: 0 }) },
    config: { marketing: { enabled: false, dailyCompanyLimit: 10, dailyResearchLimit: 10, dailySendLimit: 300 } },
  });
  service.listCandidates = async ({ limit }) => ({
    scanned: limit, sourceTotal: limit,
    items: Array.from({ length: limit }, (_, index) => ({ id: `validation-${index}` })),
  });
  service.prepareCustomer = async (input) => {
    prepared.push(input);
    return { queued: false, reason: 'qualification_uncertain' };
  };

  const result = await service.runDailyMarketing({ researchLimit: 10, allowWhenPaused: true });

  assert.equal(result.researched, 10);
  assert.equal(prepared.length, 10);
  assert.ok(prepared.every((item) => item.allowWhenPaused === true));
});

test('Feishu audit create failure degrades instead of blocking Apollo (plan B)', async () => {
  let apolloCalled = false;
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example' }),
      listContacts: async () => [],
    },
    enrichment: { enrich: async () => { apolloCalled = true; throw new Error('stub enrich error'); } },
    drafts: {}, marketing: {}, brevo: {},
    feishu: {
      createResearchRecord: async () => { throw new Error('permission denied'); },
      updateResearchRecord: async () => {},
    },
    config: { marketing: { enabled: true } },
  });

  // 方案 B（2026-11-03）：建档失败不再抛"未调用 Apollo"，背调照常执行（这里用 stub 错误证明 Apollo 已被调用）。
  await assert.rejects(() => service.prepareCustomer({ customerId: 'customer-1' }), /stub enrich error/);
  assert.equal(apolloCalled, true);
});

test('isTransientSendError only retries transport-level failures', async () => {
  const { isTransientSendError } = await import('../src/services/marketing-service.mjs');
  assert.equal(isTransientSendError(new Error('fetch failed')), true);
  assert.equal(isTransientSendError(Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' })), true);
  assert.equal(isTransientSendError(Object.assign(new Error('upstream down'), { status: 503 })), true);
  assert.equal(isTransientSendError(new Error('孚盟 API 返回错误：系统异常')), false);
  assert.equal(isTransientSendError(new Error('邮件正文包含价格')), false);
});

test('send dispatcher sends a qualified queued email without Feishu approval', async () => {
  let sent = false;
  let getDraftRecordCalled = false;
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example', customerStateId: '2' }),
      listContacts: async () => [{ id: 'contact-1', name: 'Buyer', email: 'buyer@example.com' }],
    },
    enrichment: {}, drafts: {},
    marketing: {
      reserveDue: () => [{ id: 'job-1', customerId: 'customer-1', email: 'buyer@example.com', feishuRecordId: 'rec-1' }],
      isSuppressed: () => false,
      markSent: () => {},
      markCancelled: () => { throw new Error('not expected'); },
      markFailed: () => { throw new Error('not expected'); },
      addEvent: () => {},
    },
    feishu: { getDraftRecord: async () => { getDraftRecordCalled = true; throw new Error('approval must not be read'); } },
    brevo: { checkAccess: async () => ({ accountId: 'org-test' }), send: async () => { sent = true; return { messageId: 'message' }; } },
    config: { brevo: { sendingEnabled: true }, fumeng: { writebackEnabled: false }, marketing: { enabled: true, dailySendLimit: 10 } },
  });
  const result = await service.sendDue({ limit: 1 });
  assert.equal(result.sent, 1);
  assert.equal(result.results[0].status, 'sent');
  assert.equal(sent, true);
  assert.equal(getDraftRecordCalled, false);
});

test('send dispatcher skips Fumeng entirely for AI shadow customers (ai: ids)', async () => {
  let fumengTouched = false;
  let sent = false;
  const failIfTouched = async () => { fumengTouched = true; throw new Error('Fumeng must not be called for ai leads'); };
  const service = new MarketingService({
    fumeng: { getCustomer: failIfTouched, listContacts: failIfTouched, addEmailFollowup: failIfTouched },
    enrichment: {}, drafts: {},
    marketing: {
      reserveDue: () => [{
        id: 'job-ai-1', customerId: 'ai:lead-1', companyName: 'AI Lead Co', email: 'buyer@ailead.com',
        contactId: 'c-1', contactName: 'Buyer', subject: 'Hi', htmlContent: '<p>Hi</p>', textContent: 'Hi',
        campaign: 'first_touch_v1', feishuRecordId: '',
      }],
      isSuppressed: () => false,
      markSent: () => { sent = true; },
      markCancelled: () => { throw new Error('not expected'); },
      markFailed: () => { throw new Error('not expected'); },
      addEvent: () => {},
    },
    brevo: { checkAccess: async () => ({ accountId: 'org-test' }), send: async () => ({ messageId: 'message-ai' }) },
    config: { brevo: { sendingEnabled: true }, fumeng: { writebackEnabled: true }, marketing: { enabled: true, dailySendLimit: 10 } },
  });
  const result = await service.sendDue({ limit: 1 });
  assert.equal(result.sent, 1);
  assert.equal(result.results[0].status, 'sent');
  assert.equal(fumengTouched, false);
  assert.equal(sent, true);
});

test('send dispatcher does not reserve jobs while Brevo account access is blocked', async () => {
  let reserved = false;
  const service = new MarketingService({
    fumeng: {}, enrichment: {}, drafts: {}, feishu: {},
    marketing: {
      reserveDue: () => { reserved = true; return []; },
    },
    brevo: {
      checkAccess: async () => {
        throw new AppError('Brevo 暂停发信：Unrecognised IP address', {
          status: 503,
          code: 'BREVO_ACCESS_BLOCKED',
        });
      },
    },
    config: { brevo: { sendingEnabled: true }, marketing: { enabled: true, dailySendLimit: 10 } },
  });
  const result = await service.sendDue({ limit: 10 });
  assert.equal(result.skipped, 'brevo_access_blocked');
  assert.equal(result.reserved, 0);
  assert.equal(reserved, false);
});

test('send dispatcher does not replay previously failed Brevo jobs after access succeeds', async () => {
  let recovered = 0;
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => ({ id: 'customer-1', companyName: 'Example', customerStateId: '2' }),
      listContacts: async () => [{ id: 'contact-1', name: 'Buyer', email: 'buyer@example.com' }],
    },
    enrichment: {}, drafts: {}, feishu: {},
    marketing: {
      recoverBrevoAuthFailures: () => { recovered += 1; return 933; },
      reserveDue: () => [{ id: 'job-1', customerId: 'customer-1', contactId: 'contact-1', email: 'buyer@example.com' }],
      isSuppressed: () => false,
      markSent: () => {},
      addEvent: () => {},
    },
    brevo: {
      checkAccess: async () => ({ ok: true, accountId: 'org-test' }),
      send: async () => ({ messageId: 'message' }),
    },
    config: {
      brevo: { sendingEnabled: true },
      fumeng: { writebackEnabled: false },
      marketing: { enabled: true, dailySendLimit: 10 },
    },
  });
  const result = await service.sendDue({ limit: 1 });
  assert.equal(result.sent, 1);
  assert.equal(result.recovered, 0);
  assert.equal(recovered, 0);
});

// ── 自动审核路由（2026-11-14 拍板："全部自动审核发送，通过的发送，没通过的我来人工审核"）──
// 开=质检未过/风险标记的进人工队列，全过自动排队；关=现状（质检未过排除、AI 线索 100% 强制人工）。
function routingHarness({ reviewAutoApprove, draft = {}, enrichment = {}, aiLead = false } = {}) {
  const enqueued = [];
  const events = [];
  const exclusions = [];
  const customer = {
    id: aiLead ? 'ai:lead-r1' : 'customer-r1',
    companyName: 'Example Power', country: '印度', website: 'example.com',
  };
  const contact = { id: 'contact-r1', name: 'Buyer', email: 'buyer@example.com', jobRole: 'Purchasing Manager' };
  const service = new MarketingService({
    fumeng: {
      getCustomer: async () => {
        if (aiLead) assert.fail('AI 线索影子客户不应读孚盟');
        return customer;
      },
      listContacts: async () => [contact],
    },
    enrichment: {
      enrich: async () => ({
        status: 'enriched', customer, contact,
        confidence: 100, emailVerified: true, changes: [], writebackApplied: true, runId: 'run-r1',
        ...enrichment,
      }),
    },
    drafts: {
      researchCompany: async () => ({
        status: 'fetched', finalUrl: 'https://example.com/', title: 'Example Power',
        description: 'Industrial power supply distributor', text: 'Industrial power supply distributor',
        signals: { meanWellMentioned: false, matchedTerms: ['power supply'], directFit: false },
      }),
      analyzeCompanyFromData: async () => ({ draft: { ...goodDraft(), ...draft } }),
    },
    marketing: {
      canContact: () => true,
      countQueuedForCustomer: () => 0,
      enqueue: (input) => { enqueued.push(input); return { created: true, job: { id: 'job-r1', ...input } }; },
      addEvent: (jobId, event, detail) => { events.push({ jobId, event, detail }); },
      recordExclusion: (input) => { exclusions.push(input); },
      attachEnrichmentFeishuRecord: () => {},
      resolveCompanyExclusions: () => {},
    },
    feishu: {
      createResearchRecord: async () => ({ record_id: 'research-r1' }),
      updateResearchRecord: async (id) => ({ record_id: id }),
    },
    brevo: {},
    config: {
      fumeng: { writebackEnabled: true },
      apollo: { minimumCompanyScore: 75 },
      marketing: {
        enabled: true, autoApproveScore: 85, companyCooldownDays: 7,
        sendWindowStartHour: 9, sendWindowEndHour: 16,
        reviewAutoApprove, deliverabilityGate: { enabled: false },
      },
      sales: { teamName: 'KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/' },
    },
  });
  return { service, enqueued, events, exclusions, customer, contact };
}

test('自动审核开：AI 线索质检全过自动排队，不再 100% 强制人工', async () => {
  const { service, enqueued, events, customer, contact } = routingHarness({ reviewAutoApprove: true, aiLead: true });
  const result = await service.prepareCustomer({
    customerId: customer.id, customerOverride: { customer, contacts: [contact] },
  });
  assert.equal(result.queued, true);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].status, 'queued');
  assert.ok(events.some((item) => item.event === 'ai_lead_auto_review_passed'));
  assert.equal(events.some((item) => item.event === 'ai_lead_manual_review'), false);
});

test('自动审核开：AI 线索内容问题（价格泄露）落 needs_attention 转人工而非静默排除', async () => {
  const { service, enqueued, events, exclusions, customer, contact } = routingHarness({
    reviewAutoApprove: true, aiLead: true,
    draft: { emailBody: `${goodDraft().emailBody} Price is USD 12.50 per piece.` },
  });
  const result = await service.prepareCustomer({
    customerId: customer.id, customerOverride: { customer, contacts: [contact] },
  });
  assert.equal(result.queued, true);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].status, 'needs_attention');
  assert.equal(exclusions.length, 0);
  assert.ok(events.some((item) => item.event === 'quality_blocked_manual_review' && item.detail.includes('价格')));
  assert.ok(events.some((item) => item.event === 'ai_lead_manual_review'));
});

test('自动审核关：AI 线索维持 10-30 拍板 100% 强制人工审', async () => {
  const { service, enqueued, events, customer, contact } = routingHarness({ reviewAutoApprove: false, aiLead: true });
  await service.prepareCustomer({
    customerId: customer.id, customerOverride: { customer, contacts: [contact] },
  });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].status, 'needs_attention');
  assert.ok(events.some((item) => item.event === 'ai_lead_manual_review' && item.detail.includes('100%')));
});

test('自动审核开：孚盟客户仅分数不达标落 needs_attention（没通过的我来人工审核）', async () => {
  const { service, enqueued, events, exclusions } = routingHarness({
    reviewAutoApprove: true,
    enrichment: { confidence: 10, emailVerified: false },
  });
  const result = await service.prepareCustomer({ customerId: 'customer-r1' });
  assert.equal(result.queued, true);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].status, 'needs_attention');
  assert.equal(exclusions.length, 0);
  assert.ok(events.some((item) => item.event === 'quality_blocked_manual_review' && item.detail.includes('自动放行标准')));
});

test('自动审核关：孚盟客户质检未过维持现状直接排除（contact_quality_failed）', async () => {
  const { service, enqueued, exclusions } = routingHarness({
    reviewAutoApprove: false,
    enrichment: { confidence: 10, emailVerified: false },
  });
  const result = await service.prepareCustomer({ customerId: 'customer-r1' });
  assert.equal(result.queued, false);
  assert.equal(enqueued.length, 0);
  assert.equal(exclusions.length, 1);
  assert.equal(exclusions[0].reasonCode, 'contact_quality_failed');
});
