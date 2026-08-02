import assert from 'node:assert/strict';
import test from 'node:test';
import { FeishuClient, FOLLOWUP_FIELDS } from '../src/lib/feishu-client.mjs';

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
