import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FeishuClient,
  FOLLOWUP_FIELDS,
  normalizeDraftRecord,
  summarizeDraftRecords,
} from '../src/lib/feishu-client.mjs';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function makeFields() {
  return FOLLOWUP_FIELDS.map((fieldName) => ({
    field_name: fieldName,
    type: fieldName === '官网' ? 15 : 1,
    is_primary: fieldName === '公司名',
  }));
}

test('Feishu schema check is read-only and accepts the existing review table', async () => {
  const calls = [];
  const client = new FeishuClient(
    {
      baseUrl: 'https://feishu.example',
      appId: 'app',
      appSecret: 'secret',
      appToken: 'base',
      tableId: 'table',
    },
    {
      fetchImpl: async (url, options) => {
        calls.push({ url, method: options.method });
        if (url.includes('/auth/v3/')) {
          return jsonResponse({ code: 0, tenant_access_token: 'token', expire: 7200 });
        }
        return jsonResponse({ code: 0, data: { items: makeFields() } });
      },
    },
  );

  const result = await client.checkDraftFields();
  assert.equal(result.ok, true);
  assert.equal(result.requiredFieldCount, FOLLOWUP_FIELDS.length);
  assert.deepEqual(calls.map((call) => call.method), ['POST', 'GET']);
});

test('Feishu draft record maps to the existing field names and keeps sending disabled', async () => {
  let recordBody;
  const client = new FeishuClient(
    {
      baseUrl: 'https://feishu.example',
      appId: 'app',
      appSecret: 'secret',
      appToken: 'base',
      tableId: 'table',
    },
    {
      fetchImpl: async (url, options) => {
        if (url.includes('/auth/v3/')) {
          return jsonResponse({ code: 0, tenant_access_token: 'token', expire: 7200 });
        }
        if (options.method === 'GET') {
          return jsonResponse({ code: 0, data: { items: makeFields() } });
        }
        recordBody = JSON.parse(options.body);
        return jsonResponse({ code: 0, data: { record: { record_id: 'rec1' } } });
      },
    },
  );

  const record = await client.createDraftRecord({
    customer: {
      id: 'cust1',
      billCode: 'IN001',
      companyName: 'Example Power',
      website: 'example.com',
      country: 'India',
      industry: 'Industrial automation',
    },
    contact: { id: 'contact1', name: 'Anika', email: 'anika@example.com', jobRole: 'Director' },
    draft: {
      qualified: true,
      qualificationReason: 'Relevant distributor',
      country: 'India',
      industry: 'Industrial automation',
      customerType: 'distributor',
      customerProfile: 'Industrial distributor',
      painPoints: ['lead time'],
      recommendedProducts: [{ name: 'DIN rail', reason: 'Control cabinet use' }],
      emailSubject: 'Power supply support',
      emailBody: 'Dear Example Power Team,',
      personalizationNotes: ['CRM industry'],
      riskFlags: [],
      compliance: { approved: true, issues: [] },
      debug: { model: 'relay-model' },
    },
  });

  assert.equal(record.record_id, 'rec1');
  assert.equal(recordBody.fields['公司名'], 'Example Power');
  assert.equal(recordBody.fields['是否允许发送'], '否');
  assert.equal(recordBody.fields['人工审核状态'], '待审核');
  assert.deepEqual(recordBody.fields['官网'], { link: 'https://example.com', text: 'example.com' });
  assert.equal(recordBody.fields['AI邮件主题'], 'Power supply support');
});

test('Feishu draft record normalization handles rich field values', () => {
  const item = normalizeDraftRecord({
    record_id: 'rec1',
    created_time: '1755187200000',
    last_modified_time: '1755273600000',
    fields: {
      公司名: [{ text: 'Example Power' }],
      孚盟客户ID: 1201,
      联系人姓名: 'Anika',
      联系人邮箱: [{ text: 'anika@example.com' }],
      官网: { link: 'https://example.com', text: 'Example' },
      AI邮件正文: [{ text: 'First line.\n' }, { text: 'Second line.' }],
      人工审核状态: { text: '已批准' },
      是否允许发送: [{ text: '是' }],
    },
  });

  assert.equal(item.recordId, 'rec1');
  assert.equal(item.companyName, 'Example Power');
  assert.equal(item.customerId, '1201');
  assert.equal(item.contactEmail, 'anika@example.com');
  assert.equal(item.website, 'https://example.com');
  assert.equal(item.emailBody, 'First line.\nSecond line.');
  assert.equal(item.reviewStatus, '已批准');
  assert.equal(item.allowedToSend, true);
  assert.equal(item.createdAt, '2025-08-14T16:00:00.000Z');
  assert.equal(item.updatedAt, '2025-08-15T16:00:00.000Z');
});

test('Feishu draft summary groups review status and send permission', () => {
  const summary = summarizeDraftRecords([
    { reviewStatus: '待审核', allowedToSend: false },
    { reviewStatus: '已批准', allowedToSend: true },
    { reviewStatus: '已批准', allowedToSend: false },
  ]);

  assert.deepEqual(summary, {
    total: 3,
    byReviewStatus: { 待审核: 1, 已批准: 2 },
    bySendPermission: { allowed: 1, blocked: 2 },
  });
});

test('Feishu draft listing is read-only, paginated, sorted by recency, and limited', async () => {
  const calls = [];
  const client = new FeishuClient(
    {
      baseUrl: 'https://feishu.example',
      appId: 'app',
      appSecret: 'secret',
      appToken: 'base',
      tableId: 'table',
    },
    {
      fetchImpl: async (url, options) => {
        calls.push({ url, method: options.method });
        if (url.includes('/auth/v3/')) {
          return jsonResponse({ code: 0, tenant_access_token: 'token', expire: 7200 });
        }
        if (url.includes('page_token=next')) {
          return jsonResponse({
            code: 0,
            data: {
              items: [
                {
                  record_id: 'newest',
                  created_time: '3000',
                  fields: { 公司名: 'Newest', 人工审核状态: '已拒绝', 是否允许发送: '否' },
                },
              ],
              has_more: false,
            },
          });
        }
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                record_id: 'oldest',
                created_time: '1000',
                fields: { 公司名: 'Oldest', 人工审核状态: '待审核', 是否允许发送: '否' },
              },
              {
                record_id: 'middle',
                created_time: '2000',
                fields: { 公司名: 'Middle', 人工审核状态: '已批准', 是否允许发送: true },
              },
            ],
            has_more: true,
            page_token: 'next',
          },
        });
      },
    },
  );

  const result = await client.listDraftRecords({ limit: 2 });

  assert.deepEqual(result.items.map((item) => item.recordId), ['newest', 'middle']);
  assert.deepEqual(result.summary, {
    total: 2,
    byReviewStatus: { 已拒绝: 1, 已批准: 1 },
    bySendPermission: { allowed: 1, blocked: 1 },
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => call.method), ['POST', 'GET', 'GET']);
  assert.match(calls[2].url, /page_token=next/);
});

test('Feishu send permission normalization defaults unknown values to blocked', () => {
  const values = ['否', '待确认', '', null, [{ text: 'no' }]];
  for (const value of values) {
    const item = normalizeDraftRecord({ fields: { 是否允许发送: value } });
    assert.equal(item.allowedToSend, false);
  }
});
