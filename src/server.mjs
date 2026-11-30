import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig, getCapabilityStatus } from './config.mjs';
import { AppError } from './lib/errors.mjs';
import { buildEmailHtml, getPublicSignature } from './lib/email-composer.mjs';
import { buildTestEmail, buildTestEmailDocument, validateTestEmailInput, TEST_PRODUCT_RECOMMENDATIONS } from './lib/test-email.mjs';
import { DELIVERY_STATUS, DeliveryStore, normalizeBrevoEvent } from './lib/delivery-store.mjs';
import { DEFAULT_REPORT_DIR, writeReportFile as writeSubjectVariantReport } from './lib/subject-variant.mjs';
import { ApolloClient } from './lib/apollo-client.mjs';
import { BrevoClient } from './lib/brevo-client.mjs';
import { FeishuClient } from './lib/feishu-client.mjs';
import { FumengClient } from './lib/fumeng-client.mjs';
import { InboxStore } from './lib/inbox-store.mjs';
import { buildInboundEmailDocument } from './lib/inbound-email-html.mjs';
import {
  getMailboxSettings,
  loadMailboxSettings,
  updateMailboxSettings,
} from './lib/mailbox-settings.mjs';
import { MarketingStore } from './lib/marketing-store.mjs';
import { SurveyStore } from './lib/survey-store.mjs';
import { buildXlsx } from './lib/xlsx-export.mjs';
import { collectDevelopableCustomers, buildDevelopableFeed, developableRows, DEVELOPABLE_COLUMNS } from './lib/developable-customers.mjs';
import { buildEnrichmentExport } from './lib/enrichment-preview-export.mjs';
import { LivernoIntakeStore } from './lib/liverno-intake-store.mjs';
import { AiLeadStore } from './lib/ai-lead-store.mjs';
import { customerSourceOf } from './lib/customer-source.mjs';
import { AutomationRunStore } from './lib/automation-run-store.mjs';
import { CompletionStore } from './lib/completion-store.mjs';
import { CompletionService } from './services/completion-service.mjs';
import { MiMoClient } from './lib/mimo-client.mjs';
import { DeepSeekResearchClient } from './lib/deepseek-research.mjs';
import { SerperSearchClient } from './lib/serper-search.mjs';
import { getMiMoSettings, updateMiMoSettings } from './lib/mimo-settings.mjs';
import { OpenAIClient } from './lib/openai-client.mjs';
import { DraftService } from './services/draft-service.mjs';
import { EnrichmentService } from './services/enrichment-service.mjs';
import { MarketingService, selectEmailProducts } from './services/marketing-service.mjs';
import { SurveyService } from './services/survey-service.mjs';
import { DevelopablePushService } from './services/developable-push-service.mjs';
import { MailboxMonitor } from './services/mailbox-monitor.mjs';
import { getRelaySettings, updateRelaySettings } from './lib/relay-settings.mjs';
import { getMarketingSettings, updateMarketingSettings } from './lib/marketing-settings.mjs';
import { isPrivateNetworkAddress } from './lib/network-access.mjs';
import { loadPriceCatalog } from './lib/price-catalog.mjs';
import { getProductImage, listProductImageModels } from './lib/product-images.mjs';
import { WebAuth, isLoopbackAddress } from './lib/web-auth.mjs';
import { UnsubscribeLink } from './lib/unsubscribe-link.mjs';
import {
  renderConfirmPage,
  renderInvalidPage,
  renderRestoredPage,
  renderUnsubscribedPage,
} from './lib/unsubscribe-page.mjs';

const config = createConfig();
await loadMailboxSettings(config);
const webAuth = new WebAuth(config);
const priceCatalog = await loadPriceCatalog(config.pricing);
const fumeng = new FumengClient(config.fumeng);
const apollo = new ApolloClient(config.apollo);
const openai = new OpenAIClient(config.openai);
const mimo = new MiMoClient(config.mimo);
// DeepSeek 联网搜索背调（2026-10-31 二轮）：主通道「搜索+抓取」（手和眼），识别归 MiMo；
// Serper 为兜底通道搜索。均未配置时背调环自动降级（仅官网正则兜底）。
const deepseek = new DeepSeekResearchClient(config.deepseek);
const serper = new SerperSearchClient(config.serper);
const feishu = new FeishuClient(config.feishu);
const brevo = new BrevoClient(config.brevo);
// MiMo 顶班（2026-10-29）：DRAFT_PROVIDER=mimo 时起草与公司分析走 MiMo（思考拉满）。
// DraftService 是起草唯一消费点，这里切换即全换；错误码沿用 OPENAI_*，下游落库/报表口径不变。
const draftClient = config.draftProvider === 'mimo' ? mimo : openai;
const drafts = new DraftService({
  fumeng, openai: draftClient, sales: config.sales,
  productFocus: config.marketing?.productFocus || {},
  messaging: config.marketing?.messaging || {},
});
const delivery = new DeliveryStore({ databasePath: path.resolve(config.brevo.databasePath) });
const marketingStore = new MarketingStore({ databasePath: path.resolve(config.marketing.databasePath) });
// 可开发客户对外推送（2026-11-24 拍板）：每天 21:00 把全量快照 POST 到商机管理系统。
// 聚合复用同一套 17 字段口径；定时器在文件末尾启动，状态落 .data/developable-push-state.json。
const developablePush = new DevelopablePushService({
  config,
  collect: () => collectDevelopableCustomers({ delivery, marketing: marketingStore, threshold: 1 }),
});
const livernoIntake = new LivernoIntakeStore({ db: marketingStore.db });
const aiLeads = new AiLeadStore({ db: marketingStore.db, nameGuardEnabled: config.marketing.aiLeadNameGuardEnabled !== false });
const automationRuns = new AutomationRunStore({ db: marketingStore.db });
automationRuns.recoverRunning();
const inbox = new InboxStore({ databasePath: path.resolve(config.mailbox.databasePath) });
const mailboxMonitor = new MailboxMonitor({
  config, inbox, marketing: marketingStore, feishu, mimo,
});
const deliveryBackfill = delivery.recordSentJobs(marketingStore.listSentJobs());
if (deliveryBackfill.accepted) {
  console.log(`Added ${deliveryBackfill.accepted} sent marketing emails to delivery tracking.`);
}
const cancelledLegacyMarketingJobs = config.marketing.enabled && priceCatalog.entries.length
  ? marketingStore.cancelJobsMissingExactProductImages()
  : 0;
if (cancelledLegacyMarketingJobs) {
  console.warn(`Cancelled ${cancelledLegacyMarketingJobs} legacy marketing jobs without exact model images.`);
}
const recoveredImageReadyJobs = config.marketing.enabled &&
  process.env.RECOVER_IMAGE_READY_CANCELLED_JOBS !== 'false'
  ? marketingStore.recoverImageReadyCancelledJobs()
  : 0;
if (recoveredImageReadyJobs) {
  console.log(`Restored ${recoveredImageReadyJobs} marketing jobs with valid product images.`);
}
const enrichment = new EnrichmentService({ apollo, fumeng, marketing: marketingStore, config, mimo, deepseek, serper });
const marketing = new MarketingService({
  fumeng, enrichment, drafts, marketing: marketingStore, brevo, delivery, feishu, config, priceCatalog,
  automationRuns,
  onResearchPaused: ({ reason }) => updateMarketingSettings(config, {
    researchEnabled: false,
    researchPauseReason: reason,
  }),
});
const completionStore = new CompletionStore({ db: marketingStore.db });
const completion = new CompletionService({ store: completionStore, marketing, config, automationRuns });

// 客户满意度问卷（2026-11-03 方案 V2）：独立 survey_queue/survey_meta，60 秒 tick 自调度。
// 与营销邮件完全隔离（不占 Brevo 额度、不进 marketing_jobs），发送走阿里企业邮箱 SMTP。
const surveyStore = new SurveyStore({ databasePath: path.resolve(config.marketing.databasePath) });
const surveyService = new SurveyService(config, { fumeng, store: surveyStore });

// AI 获客 A 阶段（2026-10-30 拍板方案乙）：影子客户通道 + 转接执行。
// 影子客户 = AI 线索自带资料直接上车（不在孚盟建档案），customer.id = `ai:{leadId}` 在孚盟零痕迹，
// 走同一条 01 主链路（3 个 aiLead 分流点在 marketing-service/enrichment-service 内）。
function buildAiLeadOverride(record) {
  const customer = {
    id: record.customerId,
    companyName: record.companyName,
    website: record.website || `https://${record.domain}`,
    country: record.country,
    countryEnglish: record.country,
    countryCode: '',
    industry: '',
    // productInterest 已随 2026-11-05 契约下线（对方不再传、本系统不落库）：productRange 置空，
    // 归类/起草回退行业推荐系列与通用话术（既有回退路径，与产品意向缺省时同口径）。
    productRange: '',
    customerStateId: '',
    customerStage: '',
    customerLevel: '',
    lastTrackDate: '',
    lastTrackInfo: '',
    remarks: 'AI 获客线索',
  };
  const contacts = [{
    id: `${record.customerId}:contact:1`,
    name: record.contactName,
    email: record.contactEmail,
    jobRole: record.jobTitle,
    linkedin: record.linkedin,
  }];
  return { customer, contacts };
}

// 转接执行：背调→公司判断→起草→质检→入审核队列（AI 线索 100% needs_attention）。
// 结果落 ai_leads.handoff_result/handoff_error；被关卡拦下不丢线索，编辑后可再点转接重试。
async function processAiLeadHandoff(leadId, { checkQuota = true } = {}) {
  const record = aiLeads.getRecord(leadId);
  if (!record) throw new AppError('线索不存在', { status: 404, code: 'NOT_FOUND' });
  const handoffLimit = Math.max(1, Number(config.marketing?.aiLeadHandoffDailyLimit ?? 150));
  if (checkQuota && aiLeads.countHandoffsToday() >= handoffLimit) {
    throw new AppError(`今日转接额度已用完（${handoffLimit} 条），明天再转`, {
      status: 429, code: 'HANDOFF_DAILY_LIMIT',
    });
  }
  // 名称可疑防线（2026-11-04 拍板）：带 nameGuard 标记的线索先要求人工确认公司名，避免白烧转接配额。
  // 用户在「编辑」里改名后标记自动清除，即可正常转接。
  if (record.meta?.nameGuard?.level === 'suspect') {
    const hint = record.meta.nameGuard.suggested ? `（建议改为「${record.meta.nameGuard.suggested}」）` : '';
    throw new AppError(`公司名疑似网页栏目词，请先在「编辑」中确认公司全称${hint}，改名后即可正常转接`, {
      status: 409, code: 'LEAD_NAME_SUSPECT',
    });
  }
  try {
    const outcome = await marketing.prepareCustomer({
      customerId: record.customerId,
      customerOverride: buildAiLeadOverride(record),
    });
    const jobs = (outcome.jobs || []).map((item) => ({
      jobId: item.job?.id || '',
      email: item.contact?.email || '',
      status: item.job?.status || '',
    }));
    const summary = {
      queued: Boolean(outcome.queued),
      queuedCount: outcome.queuedCount || 0,
      excludedCount: outcome.excludedCount || 0,
      needsReview: true,
      reason: outcome.reason || '',
      jobs,
      at: new Date().toISOString(),
    };
    aiLeads.markHandoff(leadId, {
      status: 'handed_off',
      result: summary,
      error: outcome.queued ? '' : (outcome.reason || '未产生可发送邮件'),
    });
    return aiLeads.getRecord(leadId);
  } catch (error) {
    aiLeads.markHandoff(leadId, { status: 'handed_off', error: error.message || '转接失败' });
    throw error;
  }
}

let completionRun = null;
let dailyMarketingRun = null;
let sendDueRun = null;
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const loginAttempts = new Map();
const LOGIN_ATTEMPT_LIMIT = 5;
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const UNSUBSCRIBE_PATH = config.unsubscribe?.path || '/api/public/unsubscribe';
const unsubscribeLink = new UnsubscribeLink({
  secret: config.unsubscribe?.tokenSecret || '',
  publicBaseUrl: config.unsubscribe?.publicBaseUrl || '',
  salesEmail: config.sales?.email || '',
  path: UNSUBSCRIBE_PATH,
});

function sendHtml(response, status, html) {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // 页面无脚本、无外部资源，因此可以把默认来源直接关掉。
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    'referrer-policy': 'no-referrer',
  });
  response.end(html);
}

// 退订是公开端点，必须限流：否则可被反复刷，把收件人批量写进停止名单。
const unsubscribeRateLimit = new Map();
function allowUnsubscribeRequest(ip) {
  const now = Date.now();
  const bucket = unsubscribeRateLimit.get(ip) || { count: 0, resetAt: now + 60_000 };
  if (bucket.resetAt <= now) {
    bucket.count = 0;
    bucket.resetAt = now + 60_000;
  }
  bucket.count += 1;
  unsubscribeRateLimit.set(ip, bucket);
  if (unsubscribeRateLimit.size > 5_000) unsubscribeRateLimit.clear();
  return bucket.count <= 30;
}

function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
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

function requestAddress(request) {
  return String(request.socket.remoteAddress || '').trim();
}

function requireWebSession(request) {
  const session = webAuth.readSession(request.headers.cookie);
  if (!session) {
    throw new AppError('请先登录营销控制台', {
      status: 401,
      code: 'WEB_LOGIN_REQUIRED',
    });
  }
  return session;
}

function loginRateKey(request) {
  return requestAddress(request) || 'unknown';
}

function assertLoginRateAvailable(request) {
  const key = loginRateKey(request);
  const now = Date.now();
  const attempts = (loginAttempts.get(key) || []).filter((time) => now - time < LOGIN_ATTEMPT_WINDOW_MS);
  if (attempts.length >= LOGIN_ATTEMPT_LIMIT) {
    throw new AppError('登录失败次数过多，请 15 分钟后再试', {
      status: 429,
      code: 'WEB_LOGIN_RATE_LIMITED',
    });
  }
  loginAttempts.set(key, attempts);
}

function recordFailedLogin(request) {
  const key = loginRateKey(request);
  const attempts = loginAttempts.get(key) || [];
  attempts.push(Date.now());
  loginAttempts.set(key, attempts);
}

function clearFailedLogins(request) {
  loginAttempts.delete(loginRateKey(request));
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

function requireLivernoAccess(request) {
  if (!config.liverno.handoffToken) {
    throw new AppError('Liverno 交接令牌尚未配置', {
      status: 503, code: 'LIVERNO_INTAKE_NOT_CONFIGURED',
    });
  }
  const authorization = String(request.headers.authorization || '');
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : '';
  if (!tokenMatches(bearer, config.liverno.handoffToken)) {
    throw new AppError('Liverno 交接请求未授权', { status: 401, code: 'UNAUTHORIZED' });
  }
}

function requireSettingsAccess(request) {
  const expected = config.marketing.settingsAdminToken;
  // A logged-in user may edit settings without copying the machine's
  // settings token into the browser (2026-10-31 fix: the old loopback-only
  // shortcut misclassified the host itself when browsed via its LAN IP,
  // bouncing the settings page to the login screen). The token below is
  // kept for headless/scripted callers.
  if (webAuth.readSession(request.headers.cookie)) return;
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

function startCompletionRun(options = {}) {
  const reason = completion.readiness();
  const messages = { completion_disabled: '请先开启自动补全', marketing_disabled: '营销总开关已暂停，补全暂不运行', trial_mode: '当前试运行模式暂不执行补全', integrations_unavailable: '补全所需的孚盟、飞书或 AI 连接未就绪' };
  if (reason) throw new AppError(messages[reason] || '自动补全暂时不能启动', { status: 409, code: 'COMPLETION_BLOCKED' });
  if (completionRun) return { started: false, reason: 'already_running' };
  const limit = Number(options.limit ?? config.marketing.dailyCompletionLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 300) throw new AppError('补全批次必须为 1–300 的整数', { status: 400, code: 'COMPLETION_LIMIT_INVALID' });
  const dashboard = completion.dashboard();
  if (dashboard.remainingToday <= 0) return { started: false, reason: 'daily_completion_limit_reached' };
  if (options.customerId) {
    const item = completionStore.get(options.customerId);
    if (!item || item.paused || item.attemptedToday || item.status !== 'waiting') throw new AppError('该客户当前不在可执行的补全队列中', { status: 409, code: 'COMPLETION_NOT_READY' });
  }
  completionRun = completion.run({ ...options, limit })
    .catch((error) => console.error('Completion run failed:', error.message))
    .finally(() => { completionRun = null; });
  return { started: true, limit, customerId: options.customerId || '' };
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

function runSendDueSafely(options = {}) {
  if (sendDueRun) return sendDueRun;
  sendDueRun = marketing.sendDue(options).finally(() => { sendDueRun = null; });
  return sendDueRun;
}

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

// 测试邮箱（2026-10-31 二轮）：与真实首封邮件完全同款——同一模板、同一选品函数
// selectEmailProducts 从报价库取真实产品卡（含图片），价格展示跟随 EMAIL_PRICES_VISIBLE。
function composeTestEmailMessage({ email, to: validatedTo = '', name = '', phone = '' }) {
  const to = clean(email || validatedTo).toLowerCase();
  const pricedProducts = priceCatalog
    ? selectEmailProducts({
      recommendedProducts: TEST_PRODUCT_RECOMMENDATIONS,
      catalog: priceCatalog,
      limit: config.pricing?.maxEmailModels || 8,
      emailAssets: config.emailAssets,
    })
    : [];
  return buildTestEmail({
    email: to,
    name,
    phone,
    sales: config.sales,
    pricedProducts,
    priceListDate: priceCatalog?.generatedDate || '',
    unsubscribeUrl: unsubscribeLink.urlFor(to),
    showPrices: config.marketing.emailPricesVisible === true,
  });
}

function productFamilyLabel(model, family) {
  const text = `${clean(model)} ${clean(family)}`.toUpperCase();
  if (/\b(?:HDR|NDR|EDR|SDR|MDR|DDR|DRP|DRS|DRC|DRDN|DRH)\b/.test(text)) return 'DIN-rail / DC cabinet';
  if (/\b(?:LRS|RSP|HRP|MSP|CSP|ERP|ERPF|SE)\b/.test(text)) return 'Enclosed AC/DC';
  if (/\b(?:ELG|HLG|XLG|HBG|NPF|LPF|LPV|LCM|PLC|PLN)\b/.test(text)) return 'LED driver';
  if (/\b(?:GST|GSM|AD|APC|APV|GS)\b/.test(text)) return 'Adapter';
  if (/\b(?:IRM|MPM|MFM|EPP|EPS|MPS|PMP)\b/.test(text)) return 'PCB / open-frame';
  if (/\b(?:DUPS|DR-UPS|DBU|DBUF|DPU)\b/.test(text)) return 'UPS / backup';
  return 'Power supply';
}

function publicProductEntry(entry) {
  const image = getProductImage(entry.model, config.emailAssets);
  return {
    model: entry.model,
    family: entry.family,
    category: productFamilyLabel(entry.model, entry.family),
    price: Number.isFinite(entry.emailPrice) ? entry.emailPrice : entry.marketingPrice,
    currency: entry.emailCurrency || entry.currency || priceCatalog.emailCurrency || 'USD',
    availability: entry.availability || 'In Stock',
    quoteDate: entry.quoteDate,
    imageUrl: image.imageUrl,
    imageAvailable: image.imageAvailable,
    imageSource: image.imageSource,
  };
}

function handlePublicProducts(request, response, url) {
  const query = clean(url.searchParams.get('q')).toUpperCase();
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 80), 1), 200);
  const imageOnly = url.searchParams.get('imageOnly') !== 'false';
  const terms = query.split(/\s+/).filter(Boolean);
  const entries = (priceCatalog.entries || [])
    .map(publicProductEntry)
    .filter((entry) => !imageOnly || entry.imageAvailable)
    .filter((entry) => {
      if (!terms.length) return true;
      const haystack = `${entry.model} ${entry.family} ${entry.category}`.toUpperCase();
      return terms.every((term) => haystack.includes(term));
    })
    .sort((left, right) => {
      const leftExact = query && left.model.toUpperCase() === query ? 0 : 1;
      const rightExact = query && right.model.toUpperCase() === query ? 0 : 1;
      return leftExact - rightExact
        || right.quoteDate.localeCompare(left.quoteDate)
        || left.model.localeCompare(right.model);
    })
    .slice(0, limit);

  return sendJson(response, 200, {
    products: entries,
    pricing: {
      available: Boolean(priceCatalog.entries.length),
      entryCount: priceCatalog.entries.length,
      generatedDate: priceCatalog.generatedDate,
      emailCurrency: priceCatalog.emailCurrency,
      error: priceCatalog.error,
    },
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
  if (url.pathname.startsWith('/api/liverno/')) {
    requireLivernoAccess(request);
    if (request.method === 'POST' && url.pathname === '/api/liverno/intake') {
      const receipt = livernoIntake.receive(await readBody(request));
      return sendJson(response, 202, receipt);
    }
    const receiptMatch = url.pathname.match(/^\/api\/liverno\/intake\/([^/]+)$/);
    if (request.method === 'GET' && receiptMatch) {
      const receipt = livernoIntake.get(decodeURIComponent(receiptMatch[1]));
      if (!receipt) throw new AppError('交接记录不存在', { status: 404, code: 'NOT_FOUND' });
      return sendJson(response, 200, receipt);
    }
  }
  // AI 获客线索交接（2026-10-29 一期）：免令牌 + 内网 IP 白名单（外网一律 403 FORBIDDEN_SOURCE）。
  // 对外契约见《AI获客线索交接接口文档》：错误形状固定 { ok:false, code, message }，
  // 与内部控制台接口的 { error: {...} } 形状不同，所以这里本地捕获整形，不走全局错误处理。
  if (url.pathname === '/api/ai-leads/intake' || url.pathname.startsWith('/api/ai-leads/intake/')) {
    const intakeMatch = url.pathname.match(/^\/api\/ai-leads\/intake\/([^/]+)$/);
    try {
      if (!isPrivateNetworkAddress(requestAddress(request))) {
        throw new AppError('仅允许内网调用该接口', { status: 403, code: 'FORBIDDEN_SOURCE' });
      }
      if (request.method === 'POST' && url.pathname === '/api/ai-leads/intake') {
        return sendJson(response, 200, aiLeads.receive(await readBody(request)));
      }
      if (request.method === 'GET' && intakeMatch) {
        const found = aiLeads.get(decodeURIComponent(intakeMatch[1]));
        if (!found) throw new AppError('交接记录不存在', { status: 404, code: 'NOT_FOUND' });
        return sendJson(response, 200, found);
      }
      throw new AppError('请求方法不支持', { status: 405, code: 'METHOD_NOT_ALLOWED' });
    } catch (error) {
      const status = error instanceof AppError ? error.status : 500;
      const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
      if (status >= 500) console.error(error);
      return sendJson(response, status, { ok: false, code, message: error.message || '服务内部错误' });
    }
  }
  // 控制台"ai获客"模块列表（内部只读，沿用现有网页接口惯例）。
  if (request.method === 'GET' && url.pathname === '/api/ai-leads') {
    return sendJson(response, 200, {
      items: aiLeads.list({ limit: url.searchParams.get('limit') }),
      handoffUsedToday: aiLeads.countHandoffsToday(),
      handoffDailyLimit: Math.max(1, Number(config.marketing?.aiLeadHandoffDailyLimit ?? 150)),
    });
  }
  // ai获客池 A 阶段六功能（2026-10-30 拍板）：编辑/删除/添加/转接 + 批量删除/批量转接。
  // 全部走登录会话鉴权（控制台接口区既有惯例）；intake 对外契约零变化。
  if (url.pathname === '/api/ai-leads/manual' && request.method === 'POST') {
    return sendJson(response, 200, { ok: true, lead: aiLeads.createManual(await readBody(request)) });
  }
  if (url.pathname === '/api/ai-leads/batch-delete' && request.method === 'POST') {
    const body = await readBody(request);
    const confirm = body?.confirm === true || String(body?.confirm) === '1';
    const ids = (Array.isArray(body?.leadIds) ? body.leadIds : [])
      .map((value) => String(value || '').trim()).filter(Boolean).slice(0, 500);
    const deleted = [];
    const requireConfirm = [];
    const failed = [];
    for (const leadId of ids) {
      const record = aiLeads.getRecord(leadId);
      if (!record) { failed.push({ leadId, reason: 'not_found' }); continue; }
      const jobs = marketingStore.getCustomerJobSummary(record.customerId);
      // 折中拍板（2026-10-30）：无下游邮件直接删；已有邮件在流程的需 confirm 二次确认。
      if (jobs.total > 0 && !confirm) {
        requireConfirm.push({ leadId, companyName: record.companyName, jobs });
        continue;
      }
      try {
        aiLeads.remove(leadId);
      } catch (error) {
        failed.push({ leadId, reason: error.code || 'remove_failed', message: error.message });
        continue;
      }
      aiLeads.addEvent(leadId, 'ai_lead_deleted', JSON.stringify({ record, jobs }));
      deleted.push(leadId);
    }
    return sendJson(response, 200, { ok: true, deleted, requireConfirm, failed });
  }
  if (url.pathname === '/api/ai-leads/batch-handoff' && request.method === 'POST') {
    const body = await readBody(request);
    const ids = (Array.isArray(body?.leadIds) ? body.leadIds : [])
      .map((value) => String(value || '').trim()).filter(Boolean).slice(0, 500);
    aiLeads.recoverStalePending();
    const handoffLimit = Math.max(1, Number(config.marketing?.aiLeadHandoffDailyLimit ?? 150));
    const remaining = Math.max(0, handoffLimit - aiLeads.countHandoffsToday());
    const accepted = [];
    const skipped = [];
    for (const leadId of ids) {
      if (accepted.length >= remaining) { skipped.push({ leadId, reason: 'handoff_daily_limit' }); continue; }
      const record = aiLeads.getRecord(leadId);
      if (!record) { skipped.push({ leadId, reason: 'not_found' }); continue; }
      if (record.status === 'pending') { skipped.push({ leadId, reason: 'in_progress' }); continue; }
      // 名称可疑（2026-11-04）：批量时直接跳过并回传原因，不占配额、不跑背调。
      if (record.meta?.nameGuard?.level === 'suspect') { skipped.push({ leadId, reason: 'lead_name_suspect' }); continue; }
      aiLeads.markHandoff(leadId, { status: 'pending' });
      accepted.push(leadId);
    }
    // 批量转接异步逐条跑（背调+起草一条 10-60 秒，同步等必超时）；每条完成即落自身状态。
    setImmediate(() => {
      (async () => {
        for (const leadId of accepted) {
          try {
            await processAiLeadHandoff(leadId, { checkQuota: false });
          } catch (error) {
            console.error(`ai lead batch handoff ${leadId} failed:`, error.message);
          }
        }
      })().catch((error) => console.error('ai lead batch handoff loop failed:', error));
    });
    return sendJson(response, 200, {
      ok: true, accepted, skipped,
      handoffDailyLimit: handoffLimit,
      handoffUsedToday: aiLeads.countHandoffsToday(),
    });
  }
  const aiLeadHandoffMatch = url.pathname.match(/^\/api\/ai-leads\/([^/]+)\/handoff$/);
  if (aiLeadHandoffMatch && request.method === 'POST') {
    const leadId = decodeURIComponent(aiLeadHandoffMatch[1]);
    const record = aiLeads.getRecord(leadId);
    if (!record) throw new AppError('线索不存在', { status: 404, code: 'NOT_FOUND' });
    if (record.status === 'pending') {
      throw new AppError('该线索正在批量转接处理中，稍后再试', { status: 409, code: 'HANDOFF_IN_PROGRESS' });
    }
    return sendJson(response, 200, { ok: true, lead: await processAiLeadHandoff(leadId) });
  }
  const aiLeadMatch = url.pathname.match(/^\/api\/ai-leads\/([^/]+)$/);
  if (aiLeadMatch && request.method === 'PATCH') {
    const leadId = decodeURIComponent(aiLeadMatch[1]);
    return sendJson(response, 200, { ok: true, lead: aiLeads.update(leadId, await readBody(request)) });
  }
  if (aiLeadMatch && request.method === 'DELETE') {
    const leadId = decodeURIComponent(aiLeadMatch[1]);
    const record = aiLeads.getRecord(leadId);
    if (!record) throw new AppError('线索不存在', { status: 404, code: 'NOT_FOUND' });
    const jobs = marketingStore.getCustomerJobSummary(record.customerId);
    const confirm = String(url.searchParams.get('confirm') || '') === '1';
    // 折中拍板（2026-10-30）：转接后一封邮件都没排上的直接删（无伤）；
    // 已有邮件在流程的要 ?confirm=1 二次确认——邮件仍会发出，但公司详情将无法查看。
    if (jobs.total > 0 && !confirm) {
      // 抛 AppError 走全局 { error: { code, message, details } } 形状，控制台前端按 code 做二次确认。
      throw new AppError(`该线索已有 ${jobs.total} 封邮件在流程中（已发 ${jobs.sent} 封），删除后邮件仍会正常发出，但其公司详情将无法查看、对方对账将查不到此线索。确认要删除请再点一次删除。`, {
        status: 409, code: 'CONFIRM_REQUIRED', details: { jobs },
      });
    }
    aiLeads.remove(leadId);
    aiLeads.addEvent(leadId, 'ai_lead_deleted', JSON.stringify({ record, jobs }));
    return sendJson(response, 200, { ok: true, deleted: leadId, jobs });
  }
  if (url.pathname === UNSUBSCRIBE_PATH) {
    if (request.method !== 'GET' && request.method !== 'POST') {
      throw new AppError('请求方法不支持', { status: 405, code: 'METHOD_NOT_ALLOWED' });
    }
    const token = String(url.searchParams.get('t') || '').trim();
    const emailAddress = unsubscribeLink.decode(token);
    if (!emailAddress) {
      return sendHtml(response, 400, renderInvalidPage({ contactEmail: config.sales?.email || '' }));
    }
    // GET 只展示确认页，绝不写库：企业安全网关会自动预取邮件里的每一个链接。
    if (request.method === 'GET') {
      return sendHtml(response, 200, renderConfirmPage({
        actionUrl: `${UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}`,
      }));
    }
    if (!allowUnsubscribeRequest(request.socket.remoteAddress || 'unknown')) {
      throw new AppError('退订请求过于频繁，请稍后再试', { status: 429, code: 'RATE_LIMITED' });
    }
    if (String(url.searchParams.get('action') || '').trim() === 'restore') {
      const restored = marketingStore.unsuppress(emailAddress, {
        reason: 'recipient_unsubscribed',
        maxAgeMs: 72 * 60 * 60 * 1000,
      });
      return sendHtml(response, 200, renderRestoredPage({ restored }));
    }
    marketingStore.suppress(emailAddress, 'recipient_unsubscribed', 'unsubscribe_link');
    if (config.unsubscribe?.blockCompany !== false) {
      marketingStore.suppressDomainPeers(emailAddress, 'company_colleague_unsubscribed', 'unsubscribe_link');
    }
    return sendHtml(response, 200, renderUnsubscribedPage({
      restoreUrl: `${UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}&action=restore`,
    }));
  }

  if (request.method === 'GET' && url.pathname === '/api/auth/status') {
    return sendJson(response, 200, {
      configured: webAuth.configured,
      authenticated: Boolean(webAuth.readSession(request.headers.cookie)),
      setupAllowed: !webAuth.configured && isLoopbackAddress(requestAddress(request)),
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/setup') {
    if (!isLoopbackAddress(requestAddress(request))) {
      throw new AppError('首次设置密码只能在运行服务的电脑上完成', {
        status: 403,
        code: 'WEB_AUTH_SETUP_LOCAL_ONLY',
      });
    }
    const body = await readBody(request);
    await webAuth.setupPassword(body.password);
    const session = webAuth.issueSession();
    return sendJson(response, 201, { ok: true, expiresAt: session.expiresAt }, { 'set-cookie': session.cookie });
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/login') {
    if (!webAuth.configured) {
      throw new AppError('请先在运行服务的电脑上设置网页登录密码', {
        status: 409,
        code: 'WEB_AUTH_NOT_CONFIGURED',
      });
    }
    assertLoginRateAvailable(request);
    const body = await readBody(request);
    if (!await webAuth.authenticate(body.password)) {
      recordFailedLogin(request);
      throw new AppError('登录密码不正确', {
        status: 401,
        code: 'WEB_AUTH_INVALID_CREDENTIALS',
      });
    }
    clearFailedLogins(request);
    const session = webAuth.issueSession();
    return sendJson(response, 200, { ok: true, expiresAt: session.expiresAt }, { 'set-cookie': session.cookie });
  }

  if (request.method === 'POST' && url.pathname === '/api/auth/logout') {
    return sendJson(response, 200, { ok: true }, { 'set-cookie': webAuth.clearSessionCookie() });
  }

  if (request.method === 'PUT' && url.pathname === '/api/auth/password') {
    requireWebSession(request);
    const body = await readBody(request);
    await webAuth.changePassword(body.currentPassword, body.newPassword);
    const session = webAuth.issueSession();
    return sendJson(response, 200, { ok: true, expiresAt: session.expiresAt }, { 'set-cookie': session.cookie });
  }

  if (request.method === 'GET' && url.pathname === '/api/health') {
    const dailyStats = { ...marketingStore.getDailyMarketingStats(), ...completionStore.stats() };
    const productImageModels = listProductImageModels(config.emailAssets);
    return sendJson(response, 200, {
      ok: true,
      capabilities: {
        ...getCapabilityStatus(config, priceCatalog),
        productImages: productImageModels.length > 0,
      },
      model: config.openai.model,
      // MiMo 顶班（2026-10-29）：起草通道与实际模型，验证生效看这里。
      draftProvider: config.draftProvider === 'mimo' ? 'mimo' : 'relay',
      draftModel: config.draftProvider === 'mimo' ? config.mimo.model : config.openai.model,
      dailySendLimit: config.marketing.dailySendLimit,
      controlledDailySendLimit: config.marketing.controlledSendEnabled ? config.marketing.controlledDailySendLimit : null,
      controlledRemainingEmailsToday: config.marketing.controlledSendEnabled
        ? Math.max(0, config.marketing.controlledDailySendLimit - marketingStore.getSentCountToday()) : null,
      marketing: getMarketingSettings(config, dailyStats),
      completion: { running: completion.running, intervalMinutes: 30, maxRounds: 3 },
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
      // P02：一键退订是否真的可用（需要密钥 + 公网地址同时具备）。
      unsubscribe: {
        oneClickEnabled: unsubscribeLink.enabled,
        publicBaseUrl: config.unsubscribe?.publicBaseUrl || '',
        blockCompany: config.unsubscribe?.blockCompany !== false,
      },
      // B4：主题 A/B 是否开启、当前参与实验的变体。
      subjectAbTest: {
        enabled: config.marketing?.subjectAbTest?.enabled !== false,
        variants: config.marketing?.subjectAbTest?.variants || 'control,benefit',
      },
      // A2/A4 第 1 层：行业归类记账与军用排除闸门的状态。
      industryClassify: {
        enabled: config.marketing?.industry?.enabled !== false,
        excludeMilitary: config.marketing?.industry?.excludeMilitary !== false,
      },
      mailbox: {
        ...getMailboxSettings(config),
        state: inbox.getState(config.mailbox.username),
      },
      bind: `${config.server.host}:${config.server.port}`,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/console/live') {
    return sendJson(response, 200, automationRuns.getConsoleSnapshot({
      eventLimit: url.searchParams.get('limit'),
    }));
  }

  if (request.method === 'GET' && url.pathname === '/api/public/email-products') {
    return handlePublicProducts(request, response, url);
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/relay') {
    requireSettingsAccess(request);
    return sendJson(response, 200, getRelaySettings(config));
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/relay') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    const settings = await updateRelaySettings(config, body, {
      envPath: process.env.RELAY_SETTINGS_PATH || '.env',
    });
    return sendJson(response, 200, settings);
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/mimo') {
    requireSettingsAccess(request);
    return sendJson(response, 200, getMiMoSettings(config));
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/mimo') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    const wasEnabled = config.mimo.enabled;
    const settings = await updateMiMoSettings(config, body);
    if (settings.enabled && !wasEnabled) {
      void mailboxMonitor.reclassifyPending({ limit: 200, includeFallback: true })
        .then(() => mailboxMonitor.syncPendingFeishu({ limit: 200 }))
        .catch((error) => console.error('Historical inbox classification failed:', error));
    }
    return sendJson(response, 200, settings);
  }

  if (request.method === 'POST' && url.pathname === '/api/settings/mimo/test') {
    requireSettingsAccess(request);
    return sendJson(response, 200, await mimo.testConnection());
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/mailbox') {
    requireSettingsAccess(request);
    return sendJson(response, 200, getMailboxSettings(config));
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/mailbox') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    const settings = await updateMailboxSettings(config, body);
    return sendJson(response, 200, settings);
  }

  if (request.method === 'POST' && url.pathname === '/api/settings/mailbox/test') {
    requireSettingsAccess(request);
    return sendJson(response, 200, await mailboxMonitor.testConnection());
  }

  // 测试邮箱（2026-10-31）：手动发一封测试邮件到指定邮箱，验证邮件可达性。
  // 走与正式营销邮件相同的 Brevo 通道（同发件人/签名），不入队列、不计日发限额。
  if (request.method === 'POST' && url.pathname === '/api/test-email/send') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    const input = validateTestEmailInput(body);
    const message = composeTestEmailMessage(input);
    const sent = await brevo.send({
      to: message.to,
      toName: message.name,
      subject: message.subject,
      htmlContent: message.html,
      textContent: message.text,
      campaign: 'test-email',
      unsubscribeHeaders: unsubscribeLink.headersFor(message.to),
    });
    return sendJson(response, 200, {
      ok: true,
      to: message.to,
      subject: message.subject,
      messageId: sent.messageId,
      sentAt: new Date().toISOString(),
    });
  }

  // ---- 客户满意度问卷（2026-11-03 方案 V2）----
  // 列表：网页会话即可读（与其它列表页一致）；同步/触发 tick/试发：走设置页鉴权（会话或设置令牌）。
  if (request.method === 'GET' && url.pathname === '/api/survey') {
    requireWebSession(request);
    const status = clean(url.searchParams.get('status')) || 'all';
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 300), 1), 1000);
    const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
    const items = surveyStore.list({ status, limit, offset }).map((item) => {
      const email = surveyService.render(item);
      return {
        ...item,
        subject: email.subject,
        templateLabel: email.templateLabel,
        previewIsSample: email.isSample,
      };
    });
    return sendJson(response, 200, {
      summary: surveyStore.summary(),
      settings: {
        enabled: config.survey.enabled,
        dailySendLimit: config.survey.dailySendLimit,
        sendHourStart: config.survey.sendHourStart,
        sendHourEnd: config.survey.sendHourEnd,
        readIntervalDays: config.survey.readIntervalDays,
        dealWonStateIds: config.survey.dealWonStateIds,
        formUrlCount: surveyService.formUrls().length,
        smtpConfigured: Boolean(
          (config.survey.smtp.pass || config.mailbox.password) &&
          (config.survey.smtp.user || config.mailbox.username),
        ),
        senderEmail: config.survey.smtp.senderEmail,
        senderName: config.survey.smtp.senderName,
      },
      items,
    });
  }

  const surveyEmailMatch = url.pathname.match(/^\/api\/survey\/([^/]+)\/email$/);
  if (request.method === 'GET' && surveyEmailMatch) {
    requireWebSession(request);
    const record = surveyStore.get(decodeURIComponent(surveyEmailMatch[1]));
    if (!record) throw new AppError('问卷记录不存在', { status: 404, code: 'NOT_FOUND' });
    return sendJson(response, 200, { ...record, email: surveyService.render(record) });
  }

  if (request.method === 'POST' && url.pathname === '/api/survey/sync') {
    requireSettingsAccess(request);
    const stats = await surveyService.refreshCustomers();
    return sendJson(response, 200, { ok: true, stats, summary: surveyStore.summary() });
  }

  if (request.method === 'POST' && url.pathname === '/api/survey/tick') {
    requireSettingsAccess(request);
    const result = await surveyService.tick();
    return sendJson(response, 200, { ok: true, result, summary: surveyStore.summary() });
  }

  if (request.method === 'POST' && url.pathname === '/api/survey/test-send') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    const result = await surveyService.testSend({
      to: clean(body.to),
      templateIndex: Number(body.templateIndex || 0),
      formIndex: Number(body.formIndex || 0),
      name: clean(body.name),
    });
    return sendJson(response, 200, { ok: true, ...result });
  }

  // 测试邮箱-问卷模式（2026-11-06）：3 模板 × 3 问卷链接 = 9 种组合清单（含双方名称），
  // 供控制台把 9 种可能全部列出供选择。只读，网页会话即可。
  if (request.method === 'GET' && url.pathname === '/api/survey/test-options') {
    requireWebSession(request);
    return sendJson(response, 200, surveyService.testOptions());
  }

  if (request.method === 'GET' && url.pathname === '/api/settings/marketing') {
    requireMarketingSettingsAccess(request);
    return sendJson(response, 200, getMarketingSettings(config, { ...marketingStore.getDailyMarketingStats(), ...completionStore.stats() }));
  }

  if (request.method === 'PUT' && url.pathname === '/api/settings/marketing') {
    requireMarketingSettingsAccess(request);
    if (config.marketing.pilotSendEnabled || config.marketing.controlledSendEnabled) {
      throw new AppError('受控试运行期间禁止从网页修改营销与发信开关', {
        status: 423, code: 'PILOT_SETTINGS_LOCKED',
      });
    }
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
    if (startingSending) startingTasks.push(runSendDueSafely({ limit: config.marketing.dailySendLimit }));
    if (startingTasks.length) {
      void Promise.all(startingTasks).catch((error) => console.error('Marketing start failed:', error));
    }
    return sendJson(response, 200, {
      ...getMarketingSettings(config, { ...marketingStore.getDailyMarketingStats(), ...completionStore.stats() }),
      starting: startingResearch || startingSending,
      startingResearch,
      startingSending,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/completion') {
    return sendJson(response, 200, completion.dashboard());
  }
  if (request.method === 'GET' && url.pathname === '/api/completion/results') {
    const scope = url.searchParams.get('scope') || 'today';
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    const snapshot = url.searchParams.has('snapshot') ? Number(url.searchParams.get('snapshot')) : null;
    if (!['today', 'all'].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > 100
      || !Number.isInteger(offset) || offset < 0 || (snapshot !== null && (!Number.isInteger(snapshot) || snapshot < 0))) {
      throw new AppError('补全结果查询参数无效', { status: 400, code: 'VALIDATION_ERROR' });
    }
    return sendJson(response, 200, completionStore.listAttempts({ scope, limit, offset, snapshot }));
  }
  if (request.method === 'POST' && url.pathname === '/api/completion/run') {
    requireSettingsAccess(request);
    const body = await readBody(request);
    return sendJson(response, 202, startCompletionRun({ limit: body.customerId ? 1 : body.limit, customerId: String(body.customerId || '') }));
  }
  const completionPause = url.pathname.match(/^\/api\/completion\/([^/]+)\/pause$/);
  if (request.method === 'PUT' && completionPause) {
    requireSettingsAccess(request);
    const body = await readBody(request);
    if (typeof body.paused !== 'boolean') throw new AppError('暂停补全必须为布尔值', { status: 400, code: 'VALIDATION_ERROR' });
    const item = completionStore.setPaused(decodeURIComponent(completionPause[1]), body.paused);
    if (!item) throw new AppError('补全记录不存在', { status: 404, code: 'NOT_FOUND' });
    return sendJson(response, 200, item);
  }

  if (request.method === 'GET' && url.pathname === '/api/customers') {
    const result = await fumeng.listCustomers({
      from: url.searchParams.get('from'),
      size: url.searchParams.get('size'),
      scope: url.searchParams.get('scope'),
      sortBy: url.searchParams.get('sortBy'),
      sortDirection: url.searchParams.get('sortDirection'),
    });
    // AI 获客一期：给每条客户加来源字段（只加字段不改形状，前端兼容）。
    // 客户池接口只代理孚盟，所以这里恒为 fumeng；ai获客客户走独立模块/接口。
    return sendJson(response, 200, {
      ...result,
      items: (result.items || []).map((item) => ({ ...item, source: 'fumeng' })),
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/email/signature') {
    return sendJson(response, 200, { signature: getPublicSignature(config.sales) });
  }

  if (request.method === 'GET' && url.pathname === '/api/delivery') {
    const period = deliveryPeriod(url.searchParams.get('period') || 'today');
    const campaign = url.searchParams.get('campaign') || 'all';
    const result = delivery.getDashboard({
      limit: url.searchParams.get('limit'),
      status: url.searchParams.get('status'),
      campaign,
      sort: url.searchParams.get('sort'),
      from: period.from,
      to: period.to,
    });
    const sentSummary = marketingStore.getSentSummary({ from: period.from, to: period.to, campaign });
    const items = result.items.map((item) => {
      const job = marketingStore.findJobByMessageId(item.messageId, item.accountId);
      return {
        ...item,
        jobId: job?.id || '',
        campaign: job?.campaign || item.campaign || '',
        companyName: job?.companyName || '',
        contactName: job?.contactName || '',
        country: job?.country || '',
        timeZone: job?.timeZone || '',
        scheduledAt: job?.scheduledAt || '',
        sentAt: job?.sentAt || item.firstEventAt || '',
        emailPreviewAvailable: Boolean(job?.htmlContent),
        customerSource: job ? customerSourceOf(job.customerId) : 'fumeng',
      };
    });
    return sendJson(response, 200, {
      ...result,
      items,
      period,
      sentSummary,
      screening: marketingStore.getScreeningDashboard({ limit: 20 }),
      secondTouch: marketing.getSecondTouchDashboard(),
      thirdTouch: marketing.getThirdTouchDashboard(),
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

  if (request.method === 'GET' && url.pathname === '/api/marketing/liverno-leads') {
    return sendJson(response, 200, { items: livernoIntake.list({ limit: url.searchParams.get('limit') }) });
  }

  const controlledApprovalMatch = url.pathname.match(/^\/api\/marketing\/jobs\/([^/]+)\/approve$/);
  if (request.method === 'POST' && controlledApprovalMatch) {
    if (!config.marketing.controlledSendEnabled || config.marketing.enabled !== false ||
      config.fumeng.writebackEnabled !== false) {
      throw new AppError('受控审批模式未就绪', { status: 423, code: 'CONTROLLED_MODE_NOT_READY' });
    }
    const result = marketingStore.approveControlledJob(decodeURIComponent(controlledApprovalMatch[1]), {
      startAt: config.marketing.controlledStartAt,
      allowedRecipients: config.marketing.controlledAllowedRecipients,
    });
    if (!result) throw new AppError('任务不符合审批条件，请核对新建时间、审核记录及收件人', {
      status: 409, code: 'JOB_NOT_APPROVABLE',
    });
    return sendJson(response, 200, { ok: true, jobId: result.job.id, approvedAt: result.approvedAt });
  }

  // B4：主题 A/B 实验结果（按变体分组的打开率）。只读，走既有鉴权。
  // 顺手把结果写一份 Markdown 到结果文件夹，省得每次手工整理。
  if (request.method === 'GET' && url.pathname === '/api/marketing/subject-variant-report') {
    const days = Number(url.searchParams.get('days')) || 14;
    const report = marketing.getSubjectVariantReport({ days });
    let savedTo = '';
    try {
      savedTo = writeSubjectVariantReport(report, {
        dir: config.marketing?.subjectAbTest?.reportDir || DEFAULT_REPORT_DIR,
      });
    } catch {
      savedTo = ''; // 落盘失败不影响接口返回
    }
    return sendJson(response, 200, { ...report, savedTo });
  }

  // A2/A4 第 1 层：按客户行业 / 客户类型分组的发送效果。只读，走既有鉴权。
  // groupBy=industry（默认，17 个标准行业）或 type（factory/contractor/distributor...）。
  if (request.method === 'GET' && url.pathname === '/api/marketing/industry-report') {
    const days = Number(url.searchParams.get('days')) || 14;
    const groupBy = url.searchParams.get('groupBy') === 'type' ? 'type' : 'industry';
    return sendJson(response, 200, marketing.getIndustryReport({ days, groupBy }));
  }

  if (request.method === 'POST' && url.pathname === '/api/marketing/controlled-queue') {
    if (!config.marketing.controlledSendEnabled || config.marketing.enabled !== false) {
      throw new AppError('受控排队模式未就绪', { status: 423, code: 'CONTROLLED_MODE_NOT_READY' });
    }
    const body = await readBody(request);
    const customerId = String(body.customerId || '').trim();
    const contactId = String(body.contactId || '').trim();
    const draft = body.draft;
    if (!customerId || !contactId || !draft?.qualified || !draft?.compliance?.approved ||
      !String(draft.emailSubject || '').trim() || !String(draft.emailBody || '').trim()) {
      throw new AppError('客户、联系人或邮件草稿未通过检查', { status: 422, code: 'DRAFT_NOT_READY' });
    }
    const [customer, contacts] = await Promise.all([
      fumeng.getCustomer(customerId), fumeng.listContacts(customerId),
    ]);
    const contact = contacts.find((item) => item.id === contactId);
    if (!contact?.email || marketingStore.isSuppressed(contact.email)) {
      throw new AppError('联系人不存在、缺少邮箱或处于禁止营销名单', {
        status: 409, code: 'RECIPIENT_BLOCKED',
      });
    }
    const result = await marketing.queueManualDraft({ customer, contact, draft, feishuRecordId: '' });
    return sendJson(response, 201, result);
  }

  // 待人工审核列表（2026-10-28 方案 C）：只读列出 needs_attention 邮件，供控制台"人工审核"独立页展示。
  // 与下方批量审核接口配套；沿用现有网页会话鉴权，不新增任何写操作。
  if (request.method === 'GET' && url.pathname === '/api/marketing/review-queue') {
    return sendJson(response, 200, marketingStore.listReviewJobs({ limit: url.searchParams.get('limit') }));
  }

  // 补全客户预览（2026-10-30）：只读活数据，供控制台「补全客户预览」模块对照 Apollo 补全与额度耗尽兜底补全。
  // source=apollo（Apollo 链路 new+completion）| fallback（兜底链路）；沿用现有网页会话鉴权，无任何写操作。
  if (request.method === 'GET' && url.pathname === '/api/marketing/enrichment-preview') {
    const source = url.searchParams.get('source') === 'fallback' ? 'fallback' : 'apollo';
    return sendJson(response, 200, marketingStore.listEnrichmentPreview({
      source,
      limit: url.searchParams.get('limit'),
      offset: url.searchParams.get('offset'),
    }));
  }

  // 导出 Excel（两模块各按各的完整字段出列；xlsx 由零依赖生成器构造）
  if (request.method === 'GET' && url.pathname === '/api/marketing/enrichment-preview/export') {
    const source = url.searchParams.get('source') === 'fallback' ? 'fallback' : 'apollo';
    const { filename, sheets } = buildEnrichmentExport(source, marketingStore.listEnrichmentPreviewExport(source));
    const buffer = buildXlsx(sheets);
    response.writeHead(200, {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'content-length': String(buffer.length),
      'cache-control': 'no-store',
    });
    return response.end(buffer);
  }

  // 单条详情（全字段，含 details/changes），供预览页点开卡片懒加载
  if (request.method === 'GET' && url.pathname.startsWith('/api/marketing/enrichment-preview/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/marketing/enrichment-preview/'.length));
    const run = id ? marketingStore.getEnrichmentPreview(id) : null;
    if (!run) throw new AppError('补全记录不存在', { status: 404, code: 'NOT_FOUND' });
    return sendJson(response, 200, run);
  }

  // 可开发客户（2026-11-14 拍板）：邮件状态里 打开≥threshold 或 点击≥threshold（任一满足）
  // 的收件人，阈值默认 1（可调）。只读聚合，沿用现有网页会话鉴权，无任何写操作。
  if (request.method === 'GET' && url.pathname === '/api/developable-customers') {
    const threshold = Number(url.searchParams.get('threshold')) || 1;
    const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
    const pageSize = Math.min(Math.max(Number(url.searchParams.get('pageSize')) || 20, 1), 200);
    const { items, ...rest } = collectDevelopableCustomers({
      delivery, marketing: marketingStore, threshold,
    });
    const start = (page - 1) * pageSize;
    return sendJson(response, 200, {
      ...rest,
      page,
      pageSize,
      pageCount: Math.max(Math.ceil(items.length / pageSize), 1),
      items: items.slice(start, start + pageSize),
    });
  }

  // 可开发客户导出 Excel（当前阈值下全量名单，列与模块一致；xlsx 由零依赖生成器构造）
  if (request.method === 'GET' && url.pathname === '/api/developable-customers/export') {
    const threshold = Number(url.searchParams.get('threshold')) || 1;
    const { items, ...rest } = collectDevelopableCustomers({
      delivery, marketing: marketingStore, threshold,
    });
    const day = new Date().toISOString().slice(0, 10);
    const filename = `可开发客户-打开或点击${rest.threshold}次及以上-${day}.xlsx`;
    const buffer = buildXlsx([{
      name: '可开发客户', columns: DEVELOPABLE_COLUMNS, rows: developableRows(items),
    }]);
    response.writeHead(200, {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'content-length': String(buffer.length),
      'cache-control': 'no-store',
    });
    return response.end(buffer);
  }

  // 可开发客户对外推送（2026-11-24 拍板）：每天 21:00 全量推到商机管理系统（Windows 192.168.2.217:8000）。
  // 两个内部接口，走登录会话鉴权（不加入 publicApi 白名单），不对外暴露任何新入口。
  // - status：看最近一次推送的时间/条数/created/updated/expired/失败原因
  // - run：手动补推或排障；body 支持 { mode:'full'|'incremental', dryRun, force }
  if (request.method === 'GET' && url.pathname === '/api/developable-push/status') {
    return sendJson(response, 200, { ok: true, ...developablePush.status() });
  }
  if (request.method === 'POST' && url.pathname === '/api/developable-push/run') {
    const body = await readBody(request);
    try {
      const result = await developablePush.runOnce({
        mode: body?.mode,
        dryRun: body?.dryRun === true,
        force: body?.force === true,
        trigger: 'manual',
      });
      return sendJson(response, 200, { ok: true, result });
    } catch (error) {
      const status = ['PUSH_UNCONFIGURED', 'PUSH_DISABLED', 'PUSH_EMPTY_SNAPSHOT', 'PUSH_SNAPSHOT_DROP'].includes(error.code)
        ? 400
        : (error.code === 'PUSH_RUNNING' ? 409 : 500);
      return sendJson(response, status, { ok: false, code: error.code || 'PUSH_FAILED', message: error.message });
    }
  }

  // 可开发客户对外读取（2026-11-23 拍板 v2.0）：从「我方定时推送」改为「我方提供只读 GET 接口、对方来拉」。
  // 免鉴权（已加入 publicApi 白名单）、纯只读、不写任何库；对方自带 since 水位拉增量，我方无状态。
  // 与内部 /api/developable-customers 共用 collectDevelopableCustomers()，17 个字段口径完全一致。
  // CORS 放开只读 GET，便于对方 Web 系统直接调用；不引入任何令牌/签名（按你「不做鉴权」的拍板）。
  const PUBLIC_DEVELOPABLE_CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': 'content-type',
  };
  if (request.method === 'OPTIONS' && url.pathname === '/api/public/developable-customers') {
    response.writeHead(204, { ...PUBLIC_DEVELOPABLE_CORS, 'cache-control': 'no-store' });
    return response.end();
  }
  if (request.method === 'GET' && url.pathname === '/api/public/developable-customers') {
    const threshold = Number(url.searchParams.get('threshold')) || 1;
    const since = String(url.searchParams.get('since') || '').trim();
    const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
    const pageSize = Math.min(Math.max(Number(url.searchParams.get('pageSize')) || 200, 1), 2000);
    let feed;
    let effectiveThreshold = threshold;
    try {
      const result = collectDevelopableCustomers({ delivery, marketing: marketingStore, threshold });
      effectiveThreshold = result.threshold;
      feed = buildDevelopableFeed({ items: result.items, since, page, pageSize });
    } catch (error) {
      if (error instanceof TypeError) {
        // 与全局错误处理同构（{"error":{code,message}}），并带上 CORS，保证对方 Web 端也能读到错误体
        return sendJson(response, 422, {
          error: { code: 'VALIDATION_ERROR', message: error.message },
        }, PUBLIC_DEVELOPABLE_CORS);
      }
      throw error;
    }
    return sendJson(response, 200, {
      ok: true,
      generatedAt: new Date().toISOString(),
      threshold: effectiveThreshold,
      mode: feed.mode,
      since: feed.since,
      total: feed.total,
      page: feed.page,
      pageSize: feed.pageSize,
      pageCount: feed.pageCount,
      customers: feed.customers,
    }, PUBLIC_DEVELOPABLE_CORS);
  }

  // 批量审核（2026-10-27 拍板 A 方案）：needs_attention 任务批量放行/放弃/单条改邮箱。
  // 沿用现有网页会话鉴权；只动 needs_attention 状态，queued/sent 等一律不受影响。
  // release → queued（进排期，日限额/出箱守卫照常把关）；discard → cancelled（数据保留）。
  if (request.method === 'POST' && url.pathname === '/api/marketing/jobs/batch-review') {
    const body = await readBody(request);
    const action = String(body.action || '').trim();
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
      .map((item) => String(item || '').trim()).filter(Boolean))];
    if (!['release', 'discard', 'update_email', 'resend'].includes(action)) {
      throw new AppError('action 必须是 release / discard / update_email / resend', { status: 422, code: 'VALIDATION_ERROR' });
    }
    if (!ids.length) throw new AppError('ids 不能为空', { status: 422, code: 'VALIDATION_ERROR' });
    if (ids.length > 500) throw new AppError('一次最多处理 500 条', { status: 422, code: 'VALIDATION_ERROR' });
    if (action === 'update_email') {
      if (ids.length !== 1) throw new AppError('update_email 每次只能改 1 条', { status: 422, code: 'VALIDATION_ERROR' });
      const job = marketingStore.getJob(ids[0]);
      if (!job || job.status !== 'needs_attention') {
        throw new AppError('任务不存在或不在需要检查状态', { status: 409, code: 'JOB_NOT_REVIEWABLE' });
      }
      const newEmail = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
        throw new AppError('新邮箱格式不正确', { status: 422, code: 'VALIDATION_ERROR' });
      }
      // 改邮箱必须重建退订 token（token 与邮箱绑定），正文里旧 ?t= 一律换新
      const newUrl = unsubscribeLink.urlFor(newEmail);
      const token = newUrl.includes('?t=') ? newUrl.split('?t=')[1] : '';
      const pattern = new RegExp(`(${UNSUBSCRIBE_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\?t=)[A-Za-z0-9_-]+`, 'g');
      const htmlContent = token ? String(job.htmlContent || '').replace(pattern, `$1${token}`) : String(job.htmlContent || '');
      const textContent = token ? String(job.textContent || '').replace(pattern, `$1${token}`) : String(job.textContent || '');
      const updated = marketingStore.updateJobEmailForReview(ids[0], newEmail, { htmlContent, textContent });
      if (!updated) throw new AppError('任务不在需要检查状态，未做修改', { status: 409, code: 'JOB_NOT_REVIEWABLE' });
      return sendJson(response, 200, { ok: true, action, updated: 1, job: { id: updated.id, email: updated.email, status: updated.status } });
    }
    // 人工重发（2026-11-03）：只重置"发送失败"的任务为待发送，供发送队列 failed 行使用。
    if (action === 'resend') {
      const result = marketingStore.requeueFailedJobs(ids);
      return sendJson(response, 200, { ok: true, action, updated: result.updated, requested: ids.length });
    }
    const result = marketingStore.batchReviewJobs(ids, action, { note: String(body.note || '').trim() });
    if (result?.error) throw new AppError('action 必须是 release / discard / update_email / resend', { status: 422, code: 'VALIDATION_ERROR' });
    return sendJson(response, 200, { ok: true, action, updated: result.updated, requested: ids.length });
  }

  if (request.method === 'GET' && url.pathname === '/api/inbox') {
    return sendJson(response, 200, {
      ...inbox.getDashboard({
        limit: url.searchParams.get('limit'),
        classification: url.searchParams.get('classification'),
        from: url.searchParams.get('from'),
        to: url.searchParams.get('to'),
      }),
      mailbox: {
        ...getMailboxSettings(config),
        state: inbox.getState(config.mailbox.username),
      },
    });
  }

  const inboxHandlingMatch = url.pathname.match(/^\/api\/inbox\/([^/]+)\/handling$/);
  if (request.method === 'GET' && inboxHandlingMatch) {
    const id = decodeURIComponent(inboxHandlingMatch[1]);
    const message = inbox.get(id);
    if (!message) throw new AppError('收件记录不存在', { status: 404, code: 'NOT_FOUND' });
    return sendJson(response, 200, { item: message, history: inbox.getHandlingHistory(id) });
  }
  if (request.method === 'PUT' && inboxHandlingMatch) {
    const id = decodeURIComponent(inboxHandlingMatch[1]);
    const message = inbox.get(id);
    if (!message) throw new AppError('收件记录不存在', { status: 404, code: 'NOT_FOUND' });
    if (!['inquiry', 'potential_interest'].includes(message.classification)) {
      throw new AppError('只有明确询盘和潜在意向需要处理状态', { status: 409, code: 'NOT_ACTIONABLE' });
    }
    const body = await readBody(request);
    const status = String(body.status || '').trim();
    const assignee = String(body.assignee || '').trim();
    const note = String(body.note || '').trim();
    const nextFollowUpAt = String(body.nextFollowUpAt || '').trim();
    if (!['pending', 'following', 'done'].includes(status)) {
      throw new AppError('处理状态无效', { status: 422, code: 'INVALID_HANDLING_STATUS' });
    }
    if (assignee.length > 100 || note.length > 4000) {
      throw new AppError('处理人或备注内容过长', { status: 422, code: 'HANDLING_CONTENT_TOO_LONG' });
    }
    if (status === 'done' && !note) {
      throw new AppError('标记为已完成前，请填写处理结果', { status: 422, code: 'HANDLING_RESULT_REQUIRED' });
    }
    if (nextFollowUpAt && Number.isNaN(new Date(nextFollowUpAt).getTime())) {
      throw new AppError('下次跟进时间无效', { status: 422, code: 'INVALID_FOLLOW_UP_AT' });
    }
    const item = inbox.updateHandling(id, { status, assignee, note, nextFollowUpAt });
    return sendJson(response, 200, { item, history: inbox.getHandlingHistory(id) });
  }

  const inboxHtmlMatch = url.pathname.match(/^\/api\/inbox\/([^/]+)\/html$/);
  if (request.method === 'GET' && inboxHtmlMatch) {
    const message = inbox.get(decodeURIComponent(inboxHtmlMatch[1]));
    if (!message) throw new AppError('收件记录不存在', { status: 404, code: 'NOT_FOUND' });
    if (!message.htmlBody) throw new AppError('该邮件没有可显示的 HTML 内容', { status: 404, code: 'HTML_NOT_AVAILABLE' });
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'content-security-policy': "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src https: http: data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    });
    response.end(buildInboundEmailDocument(message.htmlBody));
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/inbox/poll') {
    return sendJson(response, 200, await mailboxMonitor.poll());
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
    if (!tokenMatches(bearer, config.brevo.webhookToken)) {
      throw new AppError('Brevo Webhook 鉴权失败', { status: 401, code: 'UNAUTHORIZED' });
    }
    const accountId = await brevo.getVerifiedAccountId();
    const body = await readBody(request);
    const payloads = Array.isArray(body) ? body : [body];
    const events = payloads.map((payload) => normalizeBrevoEvent(payload, { accountId })).filter(Boolean);
    const attributedPayloads = payloads.map((payload) => {
      const event = normalizeBrevoEvent(payload, { accountId });
      const job = event?.messageId
        ? marketingStore.findJobByMessageId(event.messageId, accountId)
        : null;
      if (job && event.email && job.email !== event.email) {
        throw new AppError('Brevo 回执收件人与本地发送记录不一致', {
          status: 409, code: 'BREVO_RECIPIENT_MISMATCH',
        });
      }
      const matches = job && event.email && job.email === event.email;
      return {
        ...payload,
        tags: [],
        'X-Mailin-custom': matches
          ? { recordId: job.feishuRecordId, customerId: job.customerId, campaign: job.campaign }
          : {},
      };
    });
    const { acceptedMessageKeys, ...result } = delivery.ingest(attributedPayloads, { accountId });
    for (const event of events) {
      if (event && DELIVERY_STATUS[event.eventType]?.stop && event.email) {
        marketingStore.suppress(event.email, event.eventType, 'brevo_webhook');
      }
    }
    const trackingSummaries = delivery.getFeishuTrackingSummariesForMessages(
      acceptedMessageKeys,
    );
    if (getCapabilityStatus(config, priceCatalog).feishu) {
      for (const summary of trackingSummaries) {
        await feishu.updateDeliveryTracking(summary.recordId, summary);
      }
    }
    return sendJson(response, 202, { ok: true, ...result });
  }

  if (url.pathname.startsWith('/api/automation/')) {
    requireAutomationAccess(request);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/completion/run') {
    const body = await readBody(request);
    return sendJson(response, 202, startCompletionRun({ limit: body.limit }));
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

  if (request.method === 'POST' && url.pathname === '/api/automation/queue-third-touch') {
    const body = await readBody(request);
    const result = marketing.queueThirdTouch({ limit: body.limit });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/send-due') {
    const body = await readBody(request);
    const result = await runSendDueSafely({ limit: body.limit });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/automation/inbox/poll') {
    return sendJson(response, 200, await mailboxMonitor.poll());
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

  const customerMatch = url.pathname.match(/^\/api\/customers\/([^/]+)$/);
  if (request.method === 'GET' && customerMatch) {
    const customer = await fumeng.getCustomer(decodeURIComponent(customerMatch[1]));
    return sendJson(response, 200, { customer });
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

async function serveStatic(response, pathname, { embedded = false } = {}) {
  // 旧版控制台已下线归档（2026-10-30）：/ 与 /index.html 一律重定向到新控制台 /console-v2/
  if (pathname === '/' || pathname === '/index.html') {
    response.writeHead(302, { location: '/console-v2/', 'cache-control': 'no-store' });
    response.end();
    return;
  }
  const relative = pathname === '/console-v2' || pathname === '/console-v2/'
      ? 'console-v2/index.html'
    : pathname.startsWith('/email-assets/')
      ? `assets/${pathname.slice('/email-assets/'.length)}`
      : pathname.replace(/^\//, '');
  const target = path.resolve(publicDir, relative);
  if (!target.startsWith(`${publicDir}${path.sep}`)) {
    throw new AppError('文件不存在', { status: 404, code: 'NOT_FOUND' });
  }
  try {
    const body = await fs.readFile(target);
    const allowsInlineEmailStyles = pathname === '/newlord-meanwell-email.html'
      || pathname === '/marketing-email-builder.html'
      || pathname.startsWith('/console-v2/');
    const styleSrc = allowsInlineEmailStyles ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'";
    // /enrichment-preview.html 允许被同源 iframe 嵌入（新控制台 /console-v2/ 经 iframe 复用补全预览模块；
    // 邮件模板/使用说明模块 2026-10-30 拍板删除，/email-templates.html 不再被 iframe，例外随之收敛）
    const frameAncestors = pathname === '/enrichment-preview.html'
      ? "'self'" : "'none'";
    response.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(target)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'self'; ${styleSrc}; script-src 'self'; connect-src 'self'; img-src 'self' data: https:; frame-src 'self'; base-uri 'none'; frame-ancestors ${frameAncestors}`,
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
      const publicApi = url.pathname === '/api/health'
        || url.pathname === '/api/auth/status'
        || url.pathname === '/api/auth/setup'
        || url.pathname === '/api/auth/login'
        || url.pathname === '/api/auth/logout'
        || url.pathname === '/api/webhooks/brevo'
        || url.pathname === '/api/public/email-products'
        || url.pathname === '/api/public/developable-customers' // 2026-11-23 对外只读（对方系统拉取）
        || url.pathname === UNSUBSCRIBE_PATH
        || url.pathname.startsWith('/api/liverno/')
        || url.pathname.startsWith('/api/ai-leads/intake')
        || url.pathname.startsWith('/api/automation/');
      if (!publicApi) requireWebSession(request);
      await handleApi(request, response, url);
    } else if (request.method === 'GET') {
      const publicStatic = url.pathname === '/login.html'
        || url.pathname === '/login.js'
        || url.pathname === '/login.css'
        || url.pathname === '/newlord-meanwell-email.html'
        || url.pathname === '/newlord-meanwell-email.js'
        || url.pathname === '/marketing-email-builder.html'
        || url.pathname === '/marketing-email-builder.css'
        || url.pathname === '/marketing-email-builder.js'
        || url.pathname === '/assets/kulon-logo.png';
      if (!publicStatic && !webAuth.readSession(request.headers.cookie)) {
        response.writeHead(302, { location: '/login.html', 'cache-control': 'no-store' });
        response.end();
      } else if (url.pathname === '/test-email-preview.html') {
        // 测试邮箱预览（2026-10-31）：渲染与实际发送完全相同的邮件内容供控制台 iframe 展示。
        // 允许内联样式与 https 图片（邮件版式需要），只允许被同源页面嵌入。
        const message = composeTestEmailMessage({
          email: url.searchParams.get('email'),
          name: url.searchParams.get('name'),
          phone: url.searchParams.get('phone'),
        });
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: https:; frame-ancestors 'self'",
        });
        response.end(buildTestEmailDocument(message));
      } else if (url.pathname === '/survey-test-preview.html') {
        // 测试邮箱-问卷模式预览（2026-11-06）：渲染与 /api/survey/test-send 实际投递完全一致的
        // 问卷邮件（composeTest 同源，含 [TEST] 主题前缀），供控制台 iframe 展示，预览即所发。
        const message = surveyService.composeTest({
          to: url.searchParams.get('email'),
          templateIndex: Number(url.searchParams.get('templateIndex') || 0),
          formIndex: Number(url.searchParams.get('formIndex') || 0),
          name: url.searchParams.get('name') || '',
        });
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: https:; frame-ancestors 'self'",
        });
        response.end(buildTestEmailDocument(message));
      } else {
        await serveStatic(response, url.pathname, { embedded: url.searchParams.get('embed') === '1' });
      }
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
  console.log(`Mailbox monitoring: ${config.mailbox.enabled ? 'enabled' : 'disabled'}`);
  console.log(`MiMo inbox classification: ${mimo.configured ? 'enabled' : 'disabled'}`);
  if (process.env.STARTUP_MARKETING_BATCH_ENABLED !== 'false') setTimeout(() => {
    const ensureInboundFields = config.marketing.enabled && getCapabilityStatus(config, priceCatalog).feishu
      ? feishu.ensureInboundTrackingFields()
      : Promise.resolve({ created: [] });
    void Promise.all([
      config.marketing.enabled
        ? marketing.recoverIncompleteFeishuResearchAudits()
        : Promise.resolve({ recovered: 0, failed: 0 }),
      config.marketing.enabled
        ? marketing.recoverPendingFeishuArchives()
        : Promise.resolve({ recovered: 0, failed: 0 }),
      ensureInboundFields,
    ])
      .then(([summary, archiveSummary, inboundFields]) => {
        if (summary.recovered || summary.failed) {
          console.log(`Feishu research audit recovery: ${summary.recovered} recovered, ${summary.failed} failed.`);
        }
        if (archiveSummary?.recovered || archiveSummary?.failed) {
          console.log(`Feishu archive backfill: ${archiveSummary.recovered} recovered, ${archiveSummary.failed} failed.`);
        }
        if (inboundFields.created.length) {
          console.log(`Created Feishu inbound fields: ${inboundFields.created.join(', ')}`);
        }
        if (config.marketing.enabled && config.marketing.researchEnabled !== false) return runMarketingBatchSafely();
        return null;
      })
      .catch((error) => console.error('Startup recovery or marketing batch failed:', error));
  }, 1000).unref();

  // A2/A4 第 1 层：把历史任务的行业标签补上，让报表在新数据到来之前就能用。
  // 异步执行且失败静默，不影响启动与发送主流程。
  if (config.marketing?.industry?.enabled !== false) setTimeout(() => {
    try {
      const result = marketing.backfillIndustryKeys({ limit: 3000 });
      if (result?.updated) console.log(`Industry tagging: backfilled ${result.updated} historical jobs.`);
    } catch (error) {
      console.error('Industry backfill failed:', error?.message || error);
    }
  }, 4000).unref();

  // 飞书审计补写（2026-11-03 方案 B）：每 30 分钟把 archive_pending 的背调档案补写到飞书。
  // 与启动补写互补；失败保持待补写、不阻断主链路；定时器不阻塞退出。
  let archiveRecoveryRunning = false;
  setInterval(() => {
    if (archiveRecoveryRunning || !config.marketing.enabled) return;
    archiveRecoveryRunning = true;
    void marketing.recoverPendingFeishuArchives({ limit: 20 })
      .catch((error) => console.warn(`[feishu-archive] 定时补写异常：${error.message}`))
      .finally(() => { archiveRecoveryRunning = false; });
  }, 30 * 60_000).unref();
  // 客户满意度问卷（2026-11-03 方案 V2）：60 秒 tick 做三件事——月度同步成交客户 / 每业务日随机抽选排期 /
  // 到点 SMTP 发送。tick 自身无状态（全部落在 survey_queue + survey_meta），进程重启自动续上；
  // 单飞（service 内 running 标记）避免上一次没跑完就叠下一次。SURVEY_ENABLED=false 时直接跳过。
  if (config.survey.enabled) {
    console.log(`Customer survey: enabled (${config.survey.dailySendLimit}/day, ${config.survey.sendHourStart}:00-${config.survey.sendHourEnd}:00 local, forms=${surveyService.formUrls().length})`);
    const runSurveyTick = () => void surveyService.tick()
      .then((result) => {
        if (result?.send?.sent?.length) {
          console.log(`[survey] 已发送 ${result.send.sent.length} 封：${result.send.sent.map((item) => item.email).join(', ')}`);
        }
        if (result?.errors?.length) console.warn(`[survey] tick 告警：${result.errors.join(' | ')}`);
      })
      .catch((error) => console.warn(`[survey] tick 异常：${error.message}`));
    setTimeout(runSurveyTick, 8000).unref();
    setInterval(runSurveyTick, 60_000).unref();
  } else {
    console.log('Customer survey: disabled (SURVEY_ENABLED=false)');
  }

  // AI 获客池"自动转接"（2026-11-14 拍板）：开关开时新进线索自动走转接全流程（背调+起草），
  // 受每日转接限额（aiLeadHandoffDailyLimit）约束，超了次日自动续；名称可疑（nameGuard.suspect）
  // 的跳过等人工改名确认，转接失败的不自动重试（尊重人工判断，界面可手动重试）。
  // 关=维持手动转接。内部调度触发，intake 对外契约零变化；单飞防重入，逐条串行执行。
  let autoHandoffRunning = false;
  const runAiLeadAutoHandoff = () => {
    if (autoHandoffRunning || !config.marketing.enabled || !config.marketing.aiLeadsAutoHandoff) return;
    autoHandoffRunning = true;
    void (async () => {
      try {
        aiLeads.recoverStalePending();
        const handoffLimit = Math.max(1, Number(config.marketing?.aiLeadHandoffDailyLimit ?? 150));
        const candidates = aiLeads.listReceived({ limit: 50 })
          .filter((lead) => lead.meta?.nameGuard?.level !== 'suspect');
        for (const lead of candidates) {
          if (aiLeads.countHandoffsToday() >= handoffLimit) break;
          aiLeads.markHandoff(lead.leadId, { status: 'pending' });
          try {
            await processAiLeadHandoff(lead.leadId, { checkQuota: false });
            console.log(`[ai-leads] auto handoff ${lead.leadId} (${lead.companyName}) done`);
          } catch (error) {
            console.warn(`[ai-leads] auto handoff ${lead.leadId} failed: ${error.message}`);
          }
        }
      } catch (error) {
        console.warn(`[ai-leads] auto handoff tick 异常：${error.message}`);
      } finally {
        autoHandoffRunning = false;
      }
    })();
  };
  setInterval(runAiLeadAutoHandoff, 60_000).unref();
  setTimeout(runAiLeadAutoHandoff, 15_000).unref();

  // 可开发客户对外推送（2026-11-24 拍板）：每天 21:00（本地时间/北京时间）推一次 full 全量快照到商机管理系统。
  // tick 无状态：lastPushDate 落 .data/developable-push-state.json，重启后当天推过就不再重复；
  // 到点之后启动进程也会补推一次。单飞在 service 内，避免上次没跑完叠下一次。
  if (config.marketing.developablePushEnabled && config.marketing.developablePushUrl) {
    console.log(`Developable push: enabled (${config.marketing.developablePushMode} @ ${config.marketing.developablePushHour}:00 local → ${config.marketing.developablePushUrl})`);
    const runDevelopablePushTick = () => { void developablePush.maybeRunScheduled(); };
    setTimeout(runDevelopablePushTick, 20_000).unref();
    setInterval(runDevelopablePushTick, 60_000).unref();
  } else {
    console.log('Developable push: disabled (DEVELOPABLE_PUSH_ENABLED / DEVELOPABLE_PUSH_URL)');
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; closing KULON marketing service.`);
  server.close(() => {
    delivery.close();
    marketingStore.close();
    surveyStore.close();
    inbox.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
