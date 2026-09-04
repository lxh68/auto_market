import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig, getCapabilityStatus } from './config.mjs';
import { AppError } from './lib/errors.mjs';
import { buildEmailHtml, getPublicSignature } from './lib/email-composer.mjs';
import { DELIVERY_STATUS, DeliveryStore, normalizeBrevoEvent } from './lib/delivery-store.mjs';
import { ApolloClient } from './lib/apollo-client.mjs';
import { BrevoClient } from './lib/brevo-client.mjs';
import { FeishuClient } from './lib/feishu-client.mjs';
import { FumengClient } from './lib/fumeng-client.mjs';
import { MarketingStore } from './lib/marketing-store.mjs';
import { OpenAIClient } from './lib/openai-client.mjs';
import { DraftService } from './services/draft-service.mjs';
import { EnrichmentService } from './services/enrichment-service.mjs';
import { MarketingService } from './services/marketing-service.mjs';
import { getRelaySettings, updateRelaySettings } from './lib/relay-settings.mjs';
import { getMarketingSettings, updateMarketingSettings } from './lib/marketing-settings.mjs';
import { isPrivateNetworkAddress } from './lib/network-access.mjs';
import { loadPriceCatalog } from './lib/price-catalog.mjs';
import { listProductImageModels } from './lib/product-images.mjs';

const config = createConfig();
const priceCatalog = await loadPriceCatalog(config.pricing);
const fumeng = new FumengClient(config.fumeng);
const apollo = new ApolloClient(config.apollo);
const openai = new OpenAIClient(config.openai);
const feishu = new FeishuClient(config.feishu);
const brevo = new BrevoClient(config.brevo);
const drafts = new DraftService({ fumeng, openai, sales: config.sales });
const delivery = new DeliveryStore({ databasePath: path.resolve(config.brevo.databasePath) });
const marketingStore = new MarketingStore({ databasePath: path.resolve(config.marketing.databasePath) });
const deliveryBackfill = delivery.recordSentJobs(marketingStore.listSentJobs());
if (deliveryBackfill.accepted) {
  console.log(`Added ${deliveryBackfill.accepted} sent marketing emails to delivery tracking.`);
}
const cancelledLegacyMarketingJobs = priceCatalog.entries.length
  ? marketingStore.cancelJobsMissingExactProductImages()
  : 0;
if (cancelledLegacyMarketingJobs) {
  console.warn(`Cancelled ${cancelledLegacyMarketingJobs} legacy marketing jobs without exact model images.`);
}
const enrichment = new EnrichmentService({ apollo, fumeng, marketing: marketingStore, config });
const marketing = new MarketingService({
  fumeng, enrichment, drafts, marketing: marketingStore, brevo, delivery, feishu, config, priceCatalog,
  onResearchPaused: ({ reason }) => updateMarketingSettings(config, {
    researchEnabled: false,
    researchPauseReason: reason,
  }),
});
let dailyMarketingRun = null;
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function sendJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw new AppError('请求内容过大', { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError('请求不是有效 JSON', { status: 400, code: 'INVALID_JSON' });
  }
}

function tokenMatches(candidate, expected) {
  if (!candidate || !expected) return false;
  const left = Buffer.from(String(candidate));
  const right = Buffer.from(String(expected));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requireAutomationAccess(request) {
  if (!config.marketing.automationToken) {
    throw new AppError('n8n 自动化 Token 尚未配置', {
      status: 503,
      code: 'AUTOMATION_NOT_CONFIGURED',
    });
  }
  const authorization = String(request.headers.authorization || '');
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : '';
  if (!tokenMatches(bearer, config.marketing.automationToken)) {
    throw new AppError('n8n 自动化请求未授权', { status: 401, code: 'UNAUTHORIZED' });
  }
}

function requireSettingsAccess(request) {
  const expected = config.marketing.settingsAdminToken;
  if (!expected) {
    if (!isPrivateNetworkAddress(request.socket.remoteAddress)) {
      throw new AppError('网页配置接口仅允许本机或私有局域网访问', {
        status: 403,
        code: 'SETTINGS_LOCAL_ONLY',
      });
    }
    return;
  }
  const authorization = String(request.headers.authorization || '');
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : String(request.headers['x-settings-token'] || '').trim();
  if (!tokenMatches(bearer, expected)) {
    throw new AppError('网页配置接口未授权', { status: 401, code: 'UNAUTHORIZED' });
  }
}

function requireMarketingSettingsAccess(request) {
  requireSettingsAccess(request);
}

function runDailyMarketingSafely(options = {}) {
  if (dailyMarketingRun) return dailyMarketingRun;
  dailyMarketingRun = marketing.runDailyMarketing(options)
    .finally(() => { dailyMarketingRun = null; });
  return dailyMarketingRun;
}

function runMarketingBatchSafely() {
  return runDailyMarketingSafely({
    researchLimit: Math.min(config.marketing.dailyResearchLimit, 10),
  });
}

function deliveryPeriod(period = 'today', now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === 'yesterday') {
    const end = new Date(start);
    start.setDate(start.getDate() - 1);
    return { key: period, label: '昨天已发送', from: start.toISOString(), to: end.toISOString() };
  }
  if (period === 'last24h') {
    return { key: period, label: '最近24小时', from: new Date(now.getTime() - 86_400_000).toISOString(), to: now.toISOString() };
  }
  if (period === 'last7d') {
    start.setDate(start.getDate() - 7);
    return { key: period, label: '最近7天', from: start.toISOString(), to: now.toISOString() };
  }
  if (period === 'all') return { key: period, label: '全部已发送', from: '', to: '' };
  return { key: 'today', label: '今天已发送', from: start.toISOString(), to: now.toISOString() };
}

async function handleApi(request, response, url) {
  if (request.method === 'GET' && url.pathname === '/api/health') {
    const dailyStats = marketingStore.getDailyMarketingStats();
    const productImageModels = listProductImageModels(config.emailAssets);
    return sendJson(response, 200, {
      ok: true,
      capabilities: {
        ...getCapabilityStatus(config, priceCatalog),
        productImages: productImageModels.length > 0,
      },
      model: config.openai.model,
      dailySendLimit: config.marketing.dailySendLimit,
      marketing: getMarketingSettings(config, dailyStats),
      pricing: {
        available: Boolean(priceCatalog.entries.length),
        entryCount: priceCatalog.entries.length,
        generatedDate: priceCatalog.generatedDate,
        emailCurrency: priceCatalog.emailCurrency,
        cnyPerUsd: priceCatalog.cnyPerUsd,
        error: priceCatalog.error,
      },
      productImages: {
        ready: productImageModels.length > 0,
        availableCount: productImageModels.length,
      },
      brevo: brevo.getAccessStatus(),
      bind: `${config.server.host}:${config.server.port}`,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/relay') {
    requireSettingsAccess(request);
    return sendJson(response, 200, getRelaySettings(config));
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/relay') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    const settings = await updateRelaySettings(config, body);
    return sendJson(response, 200, settings);
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/marketing') {
    requireMarketingSettingsAccess(request);
    return sendJson(response, 200, getMarketingSettings(config, marketingStore.getDailyMarketingStats()));
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/marketing') {
    requireMarketingSettingsAccess(request);
    const body = await readBody(request);
    const settings = await updateMarketingSettings(config, body);
    const requestedMarketingEnabled = body.enabled === true || ['1', 'true', 'yes', 'on'].includes(String(body.enabled || '').toLowerCase());
    const requestedResearchEnabled = body.researchEnabled === true || ['1', 'true', 'yes', 'on'].includes(String(body.researchEnabled || '').toLowerCase());
    const requestedSendingEnabled = body.sendingEnabled === true || ['1', 'true', 'yes', 'on'].includes(String(body.sendingEnabled || '').toLowerCase());
    const startingResearch = Boolean(
      settings.enabled && settings.researchEnabled && (requestedMarketingEnabled || requestedResearchEnabled),
    );
    const startingSending = Boolean(
      settings.enabled && settings.sendingEnabled && (requestedMarketingEnabled || requestedSendingEnabled),
    );
    const startingTasks = [];
    if (startingResearch) startingTasks.push(runMarketingBatchSafely());
    if (startingSending) startingTasks.push(marketing.sendDue({ limit: config.marketing.dailySendLimit }));
    if (startingTasks.length) {
      void Promise.all(startingTasks).catch((error) => console.error('Marketing start failed:', error));
    }
    return sendJson(response, 200, {
      ...settings,
      starting: startingResearch || startingSending,
      startingResearch,
      startingSending,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/customers') {
    const result = await fumeng.listCustomers({
      from: url.searchParams.get('from'),
      size: url.searchParams.get('size'),
      scope: url.searchParams.get('scope'),
      sortBy: url.searchParams.get('sortBy'),
      sortDirection: url.searchParams.get('sortDirection'),
    });
    return sendJson(response, 200, result);
  }

  if (request.method === 'GET' && url.pathname === '/api/email/signature') {
    return sendJson(response, 200, { signature: getPublicSignature(config.sales) });
  }

  if (request.method === 'GET' && url.pathname === '/api/delivery') {
    const period = deliveryPeriod(url.searchParams.get('period') || 'today');
    const result = delivery.getDashboard({
      limit: url.searchParams.get('limit'),
      status: url.searchParams.get('status'),
      from: period.from,
      to: period.to,
    });
    const sentSummary = marketingStore.getSentSummary({ from: period.from, to: period.to });
    const items = result.items.map((item) => {
      const job = marketingStore.findJobByMessageId(item.messageId);
      return {
        ...item,
        jobId: job?.id || '',
        campaign: job?.campaign || '',
        companyName: job?.companyName || '',
        contactName: job?.contactName || '',
        country: job?.country || '',
        timeZone: job?.timeZone || '',
        scheduledAt: job?.scheduledAt || '',
        sentAt: job?.sentAt || item.firstEventAt || '',
        emailPreviewAvailable: Boolean(job?.htmlContent),
      };
    });
    return sendJson(response, 200, {
      ...result,
      items,
      period,
      sentSummary,
      screening: marketingStore.getScreeningDashboard({ limit: 20 }),
      secondTouch: marketing.getSecondTouchDashboard(),
      webhookConfigured: Boolean(config.brevo.webhookToken),
      publicUrlConfigured: Boolean(config.brevo.webhookPublicUrl),
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/marketing') {
    return sendJson(response, 200, marketingStore.getDashboard({
      limit: url.searchParams.get('limit'),
      status: url.searchParams.get('status'),
    }));
  }

  const emailPreviewDocumentMatch = url.pathname.match(/^\/api\/marketing\/jobs\/([^/]+)\/email-preview\/document$/);
  if (request.method === 'GET' && emailPreviewDocumentMatch) {
    const job = marketingStore.getJob(decodeURIComponent(emailPreviewDocumentMatch[1]));
    if (!job) throw new AppError('邮件任务不存在', { status: 404, code: 'NOT_FOUND' });
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; font-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    });
    response.end(job.htmlContent);
    return;
  }

  const emailPreviewMatch = url.pathname.match(/^\/api\/marketing\/jobs\/([^/]+)\/email-preview$/);
  if (request.method === 'GET' && emailPreviewMatch) {
    const job = marketingStore.getJob(decodeURIComponent(emailPreviewMatch[1]));
    if (!job) throw new AppError('邮件任务不存在', { status: 404, code: 'NOT_FOUND' });
    return sendJson(response, 200, {
      id: job.id,
      companyName: job.companyName,
      contactName: job.contactName,
      email: job.email,
      subject: job.subject,
      status: job.status,
      scheduledAt: job.scheduledAt,
      sentAt: job.sentAt,
      messageId: job.messageId,
      documentUrl: `/api/marketing/jobs/${encodeURIComponent(job.id)}/email-preview/document`,
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/webhooks/brevo') {
    if (!config.brevo.webhookToken) {
      throw new AppError('Brevo Webhook 尚未配置', {
        status: 503,
        code: 'BREVO_WEBHOOK_NOT_CONFIGURED',
      });
    }
    const authorization = String(request.headers.authorization || '');
    const bearer = authorization.toLowerCase().startsWith('bearer ')
      ? authorization.slice(7).trim()
      : '';
    const candidate = bearer || String(request.headers['x-brevo-webhook-token'] || '').trim();
    if (!tokenMatches(candidate, config.brevo.webhookToken)) {
      throw new AppError('Brevo Webhook 鉴权失败', { status: 401, code: 'UNAUTHORIZED' });
    }
    const body = await readBody(request);
    const result = delivery.ingest(body);
    for (const payload of Array.isArray(body) ? body : [body]) {
      const event = normalizeBrevoEvent(payload);
      if (event && DELIVERY_STATUS[event.eventType]?.stop && event.email) {
        marketingStore.suppress(event.email, event.eventType, 'brevo_webhook');
      }
    }
    return sendJson(response, 202, { ok: true, ...result });
  }

  if (url.pathname.startsWith('/api/automation/')) {
    requireAutomationAccess(request);
  }

  if (request.method === 'GET' && url.pathname === '/api/automation/candidates') {
    const result = await marketing.listCandidates({ limit: url.searchParams.get('limit') });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/run-daily') {
    const body = await readBody(request);
    const result = await runDailyMarketingSafely({ companyLimit: body.companyLimit, researchLimit: body.researchLimit });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/run-validation') {
    const body = await readBody(request);
    const researchLimit = Number(body.researchLimit || 10);
    if (!Number.isInteger(researchLimit) || researchLimit < 1 || researchLimit > 10) {
      throw new AppError('安全试跑客户数必须是 1-10 的整数', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    if (config.brevo.sendingEnabled) {
      throw new AppError('安全试跑要求先关闭邮件发送开关', {
        status: 409,
        code: 'VALIDATION_REQUIRES_SENDING_DISABLED',
      });
    }
    const result = await runDailyMarketingSafely({
      companyLimit: 300,
      researchLimit,
      allowWhenPaused: true,
    });
    return sendJson(response, 200, {
      ...result,
      validationMode: true,
      sendingDisabled: true,
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/validate-customer') {
    const body = await readBody(request);
    if (config.brevo.sendingEnabled) {
      throw new AppError('安全试跑要求先关闭邮件发送开关', {
        status: 409,
        code: 'VALIDATION_REQUIRES_SENDING_DISABLED',
      });
    }
    const result = await marketing.prepareCustomer({
      customerId: body.customerId,
      researchWebsite: true,
      allowWhenPaused: true,
    });
    return sendJson(response, 200, {
      ...result,
      validationMode: true,
      sendingDisabled: true,
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/prepare') {
    const body = await readBody(request);
    const result = await marketing.prepareCustomer({
      customerId: body.customerId,
      researchWebsite: Boolean(body.researchWebsite),
    });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/queue-second-touch') {
    const body = await readBody(request);
    const result = marketing.queueSecondTouch({ limit: body.limit });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/send-due') {
    const body = await readBody(request);
    const result = await marketing.sendDue({ limit: body.limit });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/email/preview') {
    const body = await readBody(request);
    return sendJson(response, 200, {
      html: buildEmailHtml({ body: body.emailBody || '', sales: config.sales }),
    });
  }

  const contactMatch = url.pathname.match(/^\/api\/customers\/([^/]+)\/contacts$/);
  if (request.method === 'GET' && contactMatch) {
    const items = await fumeng.listContacts(decodeURIComponent(contactMatch[1]));
    return sendJson(response, 200, { items });
  }

  if (request.method === 'POST' && url.pathname === '/api/drafts/generate') {
    const body = await readBody(request);
    const result = await drafts.generate(body);
    return sendJson(response, 200, result);
  }

  if (request.method === 'GET' && url.pathname === '/api/feishu/schema') {
    const result = await feishu.checkDraftFields();
    return sendJson(response, 200, result);
  }

  if (request.method === 'GET' && url.pathname === '/api/feishu/drafts') {
    const result = await feishu.listDraftRecords({ limit: url.searchParams.get('limit') });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/feishu/drafts') {
    const body = await readBody(request);
    if (!body.customer || !body.contact || !body.draft) {
      throw new AppError('缺少 customer、contact 或 draft', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    const record = await feishu.createDraftRecord(body);
    const recordId = record?.record_id || record?.recordId || record?.id || '';
    const queued = recordId
      ? await marketing.queueManualDraft({
        customer: body.customer,
        contact: body.contact,
        draft: body.draft,
        feishuRecordId: recordId,
      })
      : null;
    return sendJson(response, 201, { record, queued });
  }

  throw new AppError('接口不存在', { status: 404, code: 'NOT_FOUND' });
}

async function serveStatic(response, pathname) {
  const relative = pathname === '/'
    ? 'index.html'
    : pathname.startsWith('/email-assets/')
      ? `assets/${pathname.slice('/email-assets/'.length)}`
      : pathname.replace(/^\//, '');
  const target = path.resolve(publicDir, relative);
  if (!target.startsWith(`${publicDir}${path.sep}`)) {
    throw new AppError('文件不存在', { status: 404, code: 'NOT_FOUND' });
  }
  try {
    const body = await fs.readFile(target);
    response.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(target)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: https:; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    response.end(body);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new AppError('文件不存在', { status: 404, code: 'NOT_FOUND' });
    }
    throw error;
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(request, response, url);
    } else if (request.method === 'GET') {
      await serveStatic(response, url.pathname);
    } else {
      throw new AppError('请求方法不支持', { status: 405, code: 'METHOD_NOT_ALLOWED' });
    }
  } catch (error) {
    const status = error instanceof AppError ? error.status : 500;
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    if (status >= 500) console.error(error);
    sendJson(response, status, {
      error: { code, message: error.message || '服务内部错误', details: error.details },
    });
  }
});

server.listen(config.server.port, config.server.host, () => {
  console.log(`KULON marketing service: http://${config.server.host}:${config.server.port}`);
  console.log(`Apollo: ${config.apollo.apiKey ? 'configured' : 'waiting for API key'}`);
  console.log(`Fumeng write-back: ${config.fumeng.writebackEnabled ? 'enabled' : 'disabled'}`);
  console.log(`Email sending: ${config.brevo.sendingEnabled ? 'enabled' : 'disabled'}`);
  setTimeout(() => {
    void marketing.recoverIncompleteFeishuResearchAudits()
      .then((summary) => {
        if (summary.recovered || summary.failed) {
          console.log(`Feishu research audit recovery: ${summary.recovered} recovered, ${summary.failed} failed.`);
        }
        if (config.marketing.enabled && config.marketing.researchEnabled !== false) return runMarketingBatchSafely();
        return null;
      })
      .catch((error) => console.error('Startup recovery or marketing batch failed:', error));
  }, 1000).unref();
});
