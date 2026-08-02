import { AppError, readJsonResponse, requireConfiguration } from './errors.mjs';

export const FOLLOWUP_FIELDS = [
  '公司名',
  '孚盟客户ID',
  '孚盟联系人ID',
  '联系人姓名',
  '联系人邮箱',
  '国家',
  '客户类型',
  '官网',
  '客户画像',
  'AI推荐产品',
  'AI邮件主题',
  'AI邮件正文',
  '人工审核状态',
  '是否允许发送',
  '备注',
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

  async checkDraftFields() {
    const existing = await this.listFields();
    const names = new Set(existing.map((field) => field.field_name));
    const missing = FOLLOWUP_FIELDS.filter((name) => !names.has(name));
    if (missing.length) {
      throw new AppError(`飞书表缺少必要字段：${missing.join(', ')}`, {
        status: 409,
        code: 'FEISHU_FIELDS_MISSING',
        details: { missing },
      });
    }
    return {
      ok: true,
      fieldCount: existing.length,
      requiredFieldCount: FOLLOWUP_FIELDS.length,
    };
  }

  async createDraftRecord({ customer, contact, draft }) {
    const fields = await this.listFields();
    const names = new Set(fields.map((field) => field.field_name));
    const missing = FOLLOWUP_FIELDS.filter((name) => !names.has(name));
    if (missing.length) {
      throw new AppError('飞书表缺少草稿字段，请先点击“检查飞书表结构”', {
        status: 409,
        code: 'FEISHU_FIELDS_MISSING',
        details: { missing },
      });
    }

    const recommendedProducts = draft.recommendedProducts
      .map((item) => `${item.name}: ${item.reason}`)
      .join('\n');
    const website = customer.website
      ? /^https?:\/\//i.test(customer.website)
        ? customer.website
        : `https://${customer.website}`
      : '';
    const notes = [
      `客户编号: ${customer.billCode || '-'}`,
      `联系人职位: ${contact.jobRole || '-'}`,
      `AI判断: ${draft.qualified ? '建议开发' : '建议暂缓'} - ${draft.qualificationReason}`,
      `行业: ${draft.industry || customer.industry || '-'}`,
      `痛点: ${draft.painPoints.join('; ') || '-'}`,
      `个性化依据: ${draft.personalizationNotes.join('; ') || '-'}`,
      `风险提示: ${draft.riskFlags.join('; ') || '无'}`,
      `合规问题: ${draft.compliance?.issues?.join('; ') || '无'}`,
      `模型: ${draft.debug?.model || '-'}`,
      `生成时间: ${new Date().toISOString()}`,
    ].join('\n');
    const recordFields = {
      公司名: customer.companyName,
      孚盟客户ID: customer.id,
      孚盟联系人ID: contact.id,
      联系人姓名: contact.name,
      联系人邮箱: contact.email,
      国家: draft.country || customer.country,
      客户类型: draft.customerType,
      ...(website ? { 官网: { link: website, text: customer.website } } : {}),
      客户画像: draft.customerProfile,
      AI推荐产品: recommendedProducts,
      AI邮件主题: draft.emailSubject,
      AI邮件正文: draft.emailBody,
      人工审核状态: '待审核',
      是否允许发送: '否',
      备注: notes,
    };

    const data = await this.request(this.tablePath('/records'), {
      method: 'POST',
      body: { fields: recordFields },
    });
    return data.data?.record || data.data;
  }
}
