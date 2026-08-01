import { AppError, readJsonResponse, requireConfiguration } from './errors.mjs';

export const FOLLOWUP_FIELDS = [
  '孚盟客户ID',
  '客户编号',
  '公司名称',
  '官网',
  '国家',
  '行业',
  '客户类型',
  '联系人',
  '邮箱',
  '职位',
  'AI判断',
  '客户画像',
  '痛点',
  '推荐产品',
  '邮件主题',
  '邮件正文',
  '个性化依据',
  '风险提示',
  '审核状态',
  '生成时间',
  'OpenAI模型',
];

export class FeishuClient {
  constructor(config, { fetchImpl = fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  assertConfigured() {
    requireConfiguration(
      {
        FEISHU_APP_ID: this.config.appId,
        FEISHU_APP_SECRET: this.config.appSecret,
        FEISHU_APP_TOKEN: this.config.appToken,
        FEISHU_TABLE_ID: this.config.tableId,
      },
      '飞书',
    );
  }

  async getTenantToken() {
    this.assertConfigured();
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;

    const response = await this.fetch(
      `${this.config.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: this.config.appId, app_secret: this.config.appSecret }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    const data = await readJsonResponse(response, '飞书鉴权');
    if (Number(data.code) !== 0 || !data.tenant_access_token) {
      throw new AppError(`飞书鉴权失败：${data.msg || data.code}`, {
        status: 502,
        code: 'FEISHU_AUTH_ERROR',
      });
    }
    this.token = data.tenant_access_token;
    this.tokenExpiresAt = Date.now() + Math.max(Number(data.expire || 7200) - 300, 60) * 1000;
    return this.token;
  }

  async request(path, { method = 'GET', body } = {}) {
    const token = await this.getTenantToken();
    const response = await this.fetch(`${this.config.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await readJsonResponse(response, '飞书多维表格');
    if (Number(data.code) !== 0) {
      throw new AppError(`飞书多维表格返回错误：${data.msg || data.code}`, {
        status: 502,
        code: 'FEISHU_API_ERROR',
        details: { upstreamCode: data.code },
      });
    }
    return data;
  }

  tablePath(suffix = '') {
    return `/open-apis/bitable/v1/apps/${encodeURIComponent(this.config.appToken)}/tables/${encodeURIComponent(this.config.tableId)}${suffix}`;
  }

  async listFields() {
    const data = await this.request(this.tablePath('/fields?page_size=100'));
    return data.data?.items || [];
  }

  async ensureDraftFields() {
    const existing = await this.listFields();
    const names = new Set(existing.map((field) => field.field_name));
    const created = [];

    for (const fieldName of FOLLOWUP_FIELDS) {
      if (names.has(fieldName)) continue;
      await this.request(this.tablePath('/fields'), {
        method: 'POST',
        body: { field_name: fieldName, type: 1 },
      });
      created.push(fieldName);
    }
    return { created, existing: existing.map((field) => field.field_name) };
  }

  async createDraftRecord({ customer, contact, draft }) {
    const fields = await this.listFields();
    const names = new Set(fields.map((field) => field.field_name));
    const missing = FOLLOWUP_FIELDS.filter((name) => !names.has(name));
    if (missing.length) {
      throw new AppError('飞书表缺少草稿字段，请先点击“初始化飞书字段”', {
        status: 409,
        code: 'FEISHU_FIELDS_MISSING',
        details: { missing },
      });
    }

    const primary = fields.find((field) => field.is_primary) || fields[0];
    const recommendedProducts = draft.recommendedProducts
      .map((item) => `${item.name}: ${item.reason}`)
      .join('\n');
    const recordFields = {
      孚盟客户ID: customer.id,
      客户编号: customer.billCode,
      公司名称: customer.companyName,
      官网: customer.website,
      国家: draft.country || customer.country,
      行业: draft.industry || customer.industry,
      客户类型: draft.customerType,
      联系人: contact.name,
      邮箱: contact.email,
      职位: contact.jobRole,
      AI判断: draft.qualified ? `建议开发：${draft.qualificationReason}` : `暂缓开发：${draft.qualificationReason}`,
      客户画像: draft.customerProfile,
      痛点: draft.painPoints.join('\n'),
      推荐产品: recommendedProducts,
      邮件主题: draft.emailSubject,
      邮件正文: draft.emailBody,
      个性化依据: draft.personalizationNotes.join('\n'),
      风险提示: draft.riskFlags.join('\n'),
      审核状态: '待审核',
      生成时间: new Date().toISOString(),
      OpenAI模型: draft.debug?.model || '',
    };
    if (primary?.field_name && !recordFields[primary.field_name]) {
      recordFields[primary.field_name] = `${customer.billCode || customer.id} | ${customer.companyName}`;
    }

    const data = await this.request(this.tablePath('/records'), {
      method: 'POST',
      body: { fields: recordFields },
    });
    return data.data?.record || data.data;
  }
}
