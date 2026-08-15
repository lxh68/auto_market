import fs from 'node:fs';

export function loadEnv(path = '.env') {
  if (!fs.existsSync(path)) return {};

  const values = {};
  for (const raw of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index < 1) continue;

    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function createConfig({ envFile = '.env', processEnv = process.env } = {}) {
  const fileEnv = loadEnv(envFile);
  const env = { ...fileEnv, ...processEnv };

  return {
    server: {
      host: env.HOST || '127.0.0.1',
      port: Number(env.PORT || 8787),
    },
    fumeng: {
      baseUrl: (env.FUMENG_BASE_URL || 'https://opengw.fumamx.com').replace(/\/$/, ''),
      appId: env.FUMENG_APP_ID || '',
      appSecret: env.FUMENG_APP_SECRET || '',
      publicSeaOwnerId: env.FUMENG_PUBLIC_SEA_OWNER_ID || '',
    },
    openai: {
      baseUrl: (env.OPENAI_BASE_URL || '').replace(/\/$/, ''),
      apiKey: env.OPENAI_API_KEY || '',
      model: env.OPENAI_MODEL || 'gpt-5.6-terra',
      apiStyle: env.OPENAI_API_STYLE || 'chat_completions',
      reasoningEffort: env.OPENAI_REASONING_EFFORT || 'low',
      webSearchEnabled: parseBoolean(env.OPENAI_WEB_SEARCH_ENABLED, false),
    },
    feishu: {
      baseUrl: (env.FEISHU_BASE_URL || 'https://open.feishu.cn').replace(/\/$/, ''),
      appId: env.FEISHU_APP_ID || '',
      appSecret: env.FEISHU_APP_SECRET || '',
      appToken: env.FEISHU_APP_TOKEN || '',
      tableId: env.FEISHU_TABLE_ID || '',
    },
    brevo: {
      apiKey: env.BREVO_API_KEY || '',
      senderEmail: env.BREVO_SENDER_EMAIL || env.FROM_EMAIL || 'marketing@kulon.com',
      senderName: env.BREVO_SENDER_NAME || 'MEAN WELL KULON TEAM',
      replyToEmail: env.BREVO_REPLY_TO_EMAIL || 'marketing@kulon.com',
      webhookToken: env.BREVO_WEBHOOK_TOKEN || '',
      webhookPublicUrl: env.BREVO_WEBHOOK_PUBLIC_URL || '',
      databasePath: env.DELIVERY_DATABASE_PATH || '.data/delivery.sqlite',
    },
    sales: {
      teamName: env.SALES_TEAM_NAME || 'MEAN WELL KULON TEAM',
      email: env.SALES_EMAIL || 'marketing@kulon.com',
      companyName: env.YOUR_COMPANY_NAME || 'Hangzhou Kulon Electronics Co.,Ltd.',
      website: env.YOUR_WEBSITE || 'https://meanwell-led.com/',
      signatureBackgroundUrl:
        env.SIGNATURE_BACKGROUND_URL || 'https://meanwell.business/sign_images/bgc.png',
    },
  };
}

export function getCapabilityStatus(config) {
  return {
    fumeng: Boolean(config.fumeng.appId && config.fumeng.appSecret),
    openai: Boolean(config.openai.baseUrl && config.openai.apiKey && config.openai.model),
    feishu: Boolean(
      config.feishu.appId &&
        config.feishu.appSecret &&
        config.feishu.appToken &&
        config.feishu.tableId,
    ),
    webSearch: Boolean(
      config.openai.apiKey &&
        config.openai.webSearchEnabled &&
        config.openai.apiStyle === 'responses',
    ),
    brevo: Boolean(config.brevo.apiKey),
    deliveryTracking: Boolean(config.brevo.webhookToken),
    signature: Boolean(
      config.sales.teamName &&
        config.sales.email &&
        config.sales.companyName &&
        config.sales.website &&
        config.sales.signatureBackgroundUrl,
    ),
    sending: false,
  };
}
