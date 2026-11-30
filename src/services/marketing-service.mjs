import {
  buildFirstTouchEmailHtml,
  buildFirstTouchEmailText,
  buildSecondTouchEmailHtml,
  buildSecondTouchEmailText,
  buildSecondTouchSubject,
  buildThirdTouchSubject,
} from '../lib/email-composer.mjs';
import { isMarketableCustomerState } from '../lib/customer-eligibility.mjs';
import { AppError } from '../lib/errors.mjs';
import {
  isInsideSendWindow,
  nextSendTime,
  resolveCountryCode,
  resolveTimeZone,
} from '../lib/scheduling.mjs';
import { modelMatchesPrefix, selectPricedModels } from '../lib/price-catalog.mjs';
import { industryProductEntry } from '../lib/industry-products.mjs';
import { getProductImage, listProductImageModels } from '../lib/product-images.mjs';
import { EmailDeliverabilityGate } from '../lib/email-deliverability-gate.mjs';
import { UnsubscribeLink } from '../lib/unsubscribe-link.mjs';
import { pickVariant, resolveVariants } from '../lib/subject-variant.mjs';
import { classifyIndustry, industryLabel, isAutoSendingBlocked } from '../lib/industry-map.mjs';
import { SendCircuitBreaker } from '../lib/send-circuit-breaker.mjs';
import { scorePerson } from './enrichment-service.mjs';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function summarizeScreeningBatch(results = []) {
  const summary = {
    qualified: 0,
    excluded: 0,
    pending: 0,
    enriched: 0,
    companyMismatch: 0,
    contactNotFound: 0,
    failed: 0,
    queuedCompanies: 0,
    queuedEmails: 0,
    contactsFound: 0,
    contactsCreated: 0,
  };
  for (const result of results) {
    const enrichmentStatus = clean(result?.enrichment?.status || (
      result?.reason === 'prepare_failed' ? 'failed' : ''
    ));
    if (enrichmentStatus === 'enriched') summary.enriched += 1;
    if (enrichmentStatus === 'company_mismatch') summary.companyMismatch += 1;
    if (enrichmentStatus === 'contact_not_found') summary.contactNotFound += 1;
    if (enrichmentStatus === 'failed') summary.failed += 1;

    if (result?.decision?.qualified === true) summary.qualified += 1;
    else if (result?.decision?.qualified === false || result?.reason === 'not_precise') summary.excluded += 1;
    else summary.pending += 1;

    const contactCandidates = result?.enrichment?.contactCandidates;
    const contacts = result?.enrichment?.contacts;
    summary.contactsFound += Array.isArray(contactCandidates)
      ? contactCandidates.length
      : Array.isArray(contacts)
        ? contacts.length
        : result?.enrichment?.contact?.email ? 1 : 0;
    summary.contactsCreated += (result?.enrichment?.changes || []).filter((change) => (
      change?.entity === 'contact' && change?.field === 'create'
    )).length;
    if (result?.queued) summary.queuedCompanies += 1;
    summary.queuedEmails += Array.isArray(result?.jobs)
      ? result.jobs.filter((job) => job?.created !== false).length
      : Number(result?.queuedCount || 0);
  }
  return summary;
}

function automationOutcome(result = {}) {
  if (result.queued) return 'queued';
  if (result.reason === 'not_precise') return 'excluded';
  if (result.reason === 'prepare_failed' || result.error) return 'failed';
  return 'waiting';
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(value).toLowerCase());
}

const COMPANY_EMAIL_LIMIT = 5;
const MIN_EMAIL_MODELS = 6;
const ACCEPTED_PRODUCT_IMAGE_SOURCES = new Set([
  'exact_model_asset',
  'exact_model_manifest',
  'base_model_asset',
]);
const SECOND_TOUCH_CAMPAIGN = 'second_touch_v1';
const THIRD_TOUCH_CAMPAIGN = 'third_touch_v1';
const imageReadyCatalogCache = new WeakMap();

function withProductImages(products, emailAssets) {
  return products.map((product) => ({
    ...product,
    ...getProductImage(product.model, emailAssets),
  }));
}

function imageReadyCatalog(catalog, emailAssets) {
  if (catalog && typeof catalog === 'object' && imageReadyCatalogCache.has(catalog)) {
    return imageReadyCatalogCache.get(catalog);
  }
  const ready = {
    ...catalog,
    entries: (catalog?.entries || []).filter((entry) => {
      const image = getProductImage(entry.model, emailAssets);
      return image.imageAvailable && ACCEPTED_PRODUCT_IMAGE_SOURCES.has(image.imageSource);
    }),
  };
  if (catalog && typeof catalog === 'object') imageReadyCatalogCache.set(catalog, ready);
  return ready;
}

/**
 * P3 拍板（选择层强约束）：行业归类置信时，行业 priced 清单优先占位——
 * 选型里至少一半（4 卡取 2、8 卡取 4，等比口径）来自行业清单，
 * 清单在报价库凑不够就降级为有多少放多少，不硬造；剩余位仍由 AI 推荐自由发挥。
 * industrySeries 为空（未分类/不置信）时行为与改版前完全一致。
 *
 * 型号匹配兜底链（2026-11-14 拍板）：AI 推荐为空/偏少导致首封凑不满 6 卡时，
 * 先用行业推荐系列、再用通用六族（LRS/RSP/HDR/MDR/NDR/XDR）合成推荐补到 6 卡，
 * 不再让「AI 没给弹药」卡死发送。合成推荐的 reason 只做选型凭据，不进客户邮件。
 * 守卫全保留：PLC 同名陷阱不进清单、SD↔SDR 误配由 modelMatchesPrefix 挡、
 * 行业配额 4 选 2 口径不变。报价库没货就不硬造。
 * 只服务首封闸门（MIN_EMAIL_MODELS=6）：limit < 6 的调用（二/三轮 4 卡等）不启用兜底，
 * 保持原选型语义；补到 6 即止，不强塞满 limit。
 */
const GENERIC_FALLBACK_SERIES = ['LRS', 'RSP', 'HDR', 'MDR', 'NDR', 'XDR'];

function fillWithFallbackSeries(selected, { catalog, limit, industrySeries = [] }) {
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 8);
  const current = Array.isArray(selected) ? selected : [];
  if (safeLimit < MIN_EMAIL_MODELS || current.length >= MIN_EMAIL_MODELS) return current;
  const pickedKeys = new Set(current.map((product) => clean(product.model).toUpperCase()));
  const fallbackSeries = [
    ...(Array.isArray(industrySeries) ? industrySeries : []).filter(Boolean),
    ...GENERIC_FALLBACK_SERIES,
  ].filter((series, index, all) => all.indexOf(series) === index);
  const fills = selectPricedModels({
    recommendedProducts: fallbackSeries.map((series) => ({
      name: `${series} SERIES`,
      reason: 'priced catalog fallback',
    })),
    catalog: {
      ...catalog,
      entries: (catalog?.entries || []).filter((entry) => !pickedKeys.has(clean(entry.model).toUpperCase())),
    },
    limit: MIN_EMAIL_MODELS - current.length,
  });
  return [...current, ...fills];
}

function selectWithIndustryQuota({ recommendedProducts, catalog, limit, industrySeries = [] }) {
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 8);
  const seriesList = (Array.isArray(industrySeries) ? industrySeries : []).filter(Boolean);
  if (!seriesList.length) {
    return fillWithFallbackSeries(
      selectPricedModels({ recommendedProducts, catalog, limit: safeLimit }),
      { catalog, limit: safeLimit, industrySeries },
    );
  }
  const quota = Math.min(Math.max(2, Math.ceil(safeLimit / 2)), safeLimit);
  const industryEntries = (catalog?.entries || []).filter((entry) => (
    seriesList.some((series) => modelMatchesPrefix(entry.model, series))
  ));
  if (!industryEntries.length) {
    return fillWithFallbackSeries(
      selectPricedModels({ recommendedProducts, catalog, limit: safeLimit }),
      { catalog, limit: safeLimit, industrySeries },
    );
  }
  // 先选 AI 真实推荐过的行业型号；不够配额再按系列优先级补行业代表型号（合成推荐）。
  const industryCatalog = { ...catalog, entries: industryEntries };
  const quotaPicks = selectPricedModels({ recommendedProducts, catalog: industryCatalog, limit: quota });
  let fills = [];
  if (quotaPicks.length < quota) {
    const pickedKeys = new Set(quotaPicks.map((product) => clean(product.model).toUpperCase()));
    fills = selectPricedModels({
      recommendedProducts: seriesList.map((series) => ({ name: `${series} SERIES`, reason: 'industry catalog fit' })),
      catalog: { ...industryCatalog, entries: industryEntries.filter((entry) => !pickedKeys.has(clean(entry.model).toUpperCase())) },
      limit: quota - quotaPicks.length,
    });
  }
  const quotaSelected = [...quotaPicks, ...fills];
  const selectedKeys = new Set(quotaSelected.map((product) => clean(product.model).toUpperCase()));
  const freePicks = selectPricedModels({ recommendedProducts, catalog, limit: safeLimit })
    .filter((product) => !selectedKeys.has(clean(product.model).toUpperCase()));
  return fillWithFallbackSeries([...quotaSelected, ...freePicks].slice(0, safeLimit), {
    catalog,
    limit: safeLimit,
    industrySeries,
  });
}

export function selectEmailProducts({ recommendedProducts, catalog, limit, emailAssets, industrySeries = [] }) {
  const select = (activeCatalog) => selectWithIndustryQuota({
    recommendedProducts,
    catalog: activeCatalog,
    limit,
    industrySeries,
  });
  const selected = withProductImages(select(catalog), emailAssets);
  if (selected.every((product) => (
    product.imageAvailable && ACCEPTED_PRODUCT_IMAGE_SOURCES.has(product.imageSource)
  ))) return selected;

  const alternatives = withProductImages(select(imageReadyCatalog(catalog, emailAssets)), emailAssets);
  return alternatives.length >= MIN_EMAIL_MODELS ? alternatives : selected;
}

export function addBusinessDays(value, days) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  let remaining = Math.max(Math.floor(Number(days) || 0), 0);
  while (remaining > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (![0, 6].includes(date.getUTCDay())) remaining -= 1;
  }
  return date;
}

export function secondTouchEligibleAt(sentAt, openCount, config = {}) {
  const delayDays = Number(openCount) >= 2
    ? Number(config.secondTouchMultiOpenDelayDays || 2)
    : Number(config.secondTouchSingleOpenDelayDays || 5);
  return addBusinessDays(sentAt, delayDays);
}

/** 第三轮：二轮发出后满 N 个工作日且仍未回复才排队（3 封封顶，不再有第四轮）。 */
export function thirdTouchEligibleAt(sentAt, config = {}) {
  const delayDays = Number(config.thirdTouchDelayDays || 7);
  return addBusinessDays(sentAt, delayDays);
}

/**
 * 退订 token 每次生成都不同（AES-GCM 随机 IV），同一邮箱两次 urlFor 得到不同链接。
 * 比较排队内容是否变化时先归一化 token，否则每次都会误判"内容变了"而反复重写排队邮件、刷事件日志。
 * 只用于比较，不改写内容本身；库里的旧 token 依然有效。
 */
function normalizeVolatileTokens(content) {
  return String(content || '').replace(/\?t=[A-Za-z0-9_-]{8,}/g, '?t=TOKEN');
}

function recordExclusion(marketing, customer, candidate, reasonCode, reason, details = {}) {
  marketing.recordExclusion?.({
    customerId: customer.id,
    companyName: customer.companyName,
    country: customer.country,
    contactEmail: candidate?.contact?.email,
    reasonCode,
    reason,
    details,
  });
}

function decisionReason(decision) {
  return clean(decision?.reason) || '未提供具体判断依据';
}

export function screeningOutcome({ enrichment, decision }) {
  if (enrichment?.status === 'failed') {
    return {
      result: '待补全·背调失败',
      code: 'research_failed',
      reason: `未排除：Apollo 背调失败，等待重试。${clean(enrichment.error) || '未知错误'}`,
    };
  }
  if (enrichment?.status === 'military_excluded') {
    return {
      result: '明确排除·军用相关',
      code: 'military_excluded',
      reason: '行业/产品涉军用设备，按合规口径排除自动营销（2026-10-27 拍板：军用直接排除）。',
    };
  }
  if (decision?.qualified === false) {
    return {
      result: '明确排除·非精准',
      code: 'not_precise',
      reason: `非精准客户：${decisionReason(decision)}`,
    };
  }
  if (decision?.qualified !== true) {
    const analysisFailed = decision?.source === 'analysis_error';
    return {
      result: analysisFailed ? '待补全·AI分析失败' : '待核验',
      code: analysisFailed ? 'analysis_failed' : 'qualification_uncertain',
      reason: analysisFailed
        ? `未排除：AI 公司判断失败，等待重试。${decisionReason(decision)}`
        : `未排除：当前证据不足，等待补充公司资料。${decisionReason(decision)}`,
    };
  }
  if (enrichment?.status === 'company_mismatch') {
    return {
      result: '营销目标·待补全',
      code: 'company_mismatch',
      reason: `未排除：客户业务精准，但 Apollo 尚未匹配到正确公司及已验证关键联系人，继续补全。${decisionReason(decision)}`,
    };
  }
  if (enrichment?.status !== 'enriched') {
    const prescore = enrichment?.prescore;
    return {
      result: '营销目标·待补全',
      code: clean(enrichment?.status) || 'contact_not_found',
      reason: prescore
        ? `未排除：客户业务精准，但前置分 ${prescore.total ?? prescore.freeScore}/40 不足，未花 Apollo 分，转待补全人工看。${decisionReason(decision)}`
        : `未排除：客户业务精准，但 Apollo 尚未找到可用关键联系人，继续补全。${decisionReason(decision)}`,
    };
  }
  return { result: '联系人与邮件质检中', code: '', reason: '' };
}

function reconstructInterruptedEnrichment(run, contacts = []) {
  const sources = run.details?.sources || [];
  const fallbackContact = run.contactEmail ? [{
    id: '', name: run.contactName || 'Apollo Contact', email: run.contactEmail,
    jobRole: '', linkedin: '',
  }] : [];
  const seenEmails = new Set();
  const availableContacts = [...contacts, ...fallbackContact].filter((item) => {
    const address = clean(item.email).toLowerCase();
    if (!address || seenEmails.has(address)) return false;
    seenEmails.add(address);
    return true;
  }).slice(0, COMPANY_EMAIL_LIMIT);
  const contactCandidates = availableContacts.map((contact, index) => ({
    source: sources[index] || 'fumeng_after_apollo',
    emailVerified: index === 0 ? Boolean(run.details?.emailVerified) : false,
    contact,
    person: {
      id: index === 0 ? run.apolloPersonId : '',
      name: contact.name,
      title: contact.jobRole,
      email: contact.email,
      emailStatus: index === 0 && run.details?.emailVerified ? 'verified' : 'historical_unknown',
      linkedinUrl: contact.linkedin,
    },
    changes: [],
    writebackApplied: true,
  }));
  return {
    status: run.status,
    confidence: run.confidence,
    organization: run.details?.organization || { id: run.apolloOrgId },
    contactCandidates,
    contact: contactCandidates[0]?.contact || null,
    changes: run.changes,
    error: run.error,
    apolloOrgId: run.apolloOrgId,
  };
}

function reuseEnrichment(run, customer, contacts) {
  const previous = run.details?.enrichment;
  const original = previous || reconstructInterruptedEnrichment(run, contacts);
  const candidates = (original.contactCandidates || []).flatMap((candidate) => {
    const live = contacts.find((c) => clean(c.email).toLowerCase() === clean(candidate.contact?.email).toLowerCase());
    if (!live || candidate.writebackError) return [];
    return [{ ...candidate, contact: live, source: candidate.source || 'fumeng', changes: [], writebackApplied: false }];
  });
  // 复用不重查 Apollo（措施五）：状态按"现在还有没有活邮箱"重新推导——
  // 有 → enriched（孚盟邮箱照用，AI 判断照走）；没有 → contact_not_found；军用排除保持不变。
  const status = run.status === 'military_excluded'
    ? 'military_excluded'
    : (candidates.length ? 'enriched' : 'contact_not_found');
  return { ...original, status, customer, changes: [], contactCandidates: candidates,
    contact: candidates[0]?.contact || null, runId: run.id, reusedApolloData: true };
}

function recordId(record) {
  return record?.record_id || record?.recordId || record?.id || '';
}

/**
 * 传输层/网络类发送失败可自动重试（2026-11-03）：DNS 抽风、连接重置、超时、上游 5xx。
 * 业务性失败（内容质检、资格不符、孚盟参数错误）不重试，避免无谓重跑。
 */
export function isTransientSendError(error) {
  if (!error) return false;
  const message = String(error.message || error);
  if (/孚盟 API 返回错误/.test(message)) return false;
  const status = Number(error.status);
  if (status >= 500 && status <= 599) return true;
  return /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|network|timed? ?out/i.test(message);
}

export function websiteDecision(evidence, modelDraft) {
  if (evidence?.signals?.directFit) {
    return {
      qualified: true,
      reason: '客户官网直接展示 MEAN WELL，并包含工业自动化或电源产品证据。',
      source: 'official_website_direct_evidence',
    };
  }
  const reason = clean(modelDraft?.qualificationReason) || 'AI 未提供公司判断依据';
  if (modelDraft?.qualified === true) {
    return { qualified: true, reason, source: 'ai_with_website_evidence' };
  }
  if (modelDraft?.reviewRequired) {
    return {
      qualified: null,
      reason,
      source: 'insufficient_evidence',
    };
  }
  if (evidence?.status !== 'fetched' || clean(evidence?.text).length < 200) {
    return {
      qualified: null,
      reason: reason || '官网证据不足，暂不能判断是否为精准客户。',
      source: 'insufficient_evidence',
    };
  }
  return {
    qualified: false,
    reason,
    source: 'ai_with_website_evidence',
  };
}

// P4 出箱兜底：价格已按拍板隐藏时，主题/正文不得再出现价格与货币金额。
// 模板层已全部收进 showPrices 开关，这里防的是 AI 自由文本里漏出价格。
const PRICE_LEAK_PATTERN = /\b(?:USD|CNY|RMB|EUR|GBP|US\$)\s*[$€£¥]?\s*\d|\b\d[\d,.]*\s*(?:USD|CNY|RMB|EUR|GBP)\b|[$€£¥]\s?\d/i;

// P2 出箱兜底：国家词表（名称 + 形容词等常见变体，小写存储）。
// 口径是"邮件完全不写国家"，所以各国变体都拦；但不收录大区词（Asian/European/African/American）
// 与人名同形词（Jordan/Georgia/Chad），避免把"the Asian market"这类合法大区表述误伤。
const COUNTRY_MENTION_FORMS = [
  'egypt', 'egyptian', 'pakistan', 'pakistani', 'india', 'indian', 'bangladesh', 'bangladeshi',
  'sri lanka', 'sri lankan', 'nepal', 'nepalese', 'nepali', 'turkey', 'turkiye', 'turkish',
  'iran', 'iranian', 'iraq', 'iraqi', 'israel', 'israeli', 'saudi arabia', 'saudi',
  'united arab emirates', 'uae', 'emirati', 'qatar', 'qatari', 'kuwait', 'kuwaiti',
  'oman', 'omani', 'bahrain', 'bahraini', 'yemen', 'yemeni', 'lebanon', 'lebanese',
  'syria', 'syrian', 'kazakhstan', 'kazakh', 'uzbekistan', 'uzbek', 'azerbaijan', 'azerbaijani',
  'russia', 'russian', 'ukraine', 'ukrainian', 'belarus', 'belarusian', 'moldova', 'moldovan',
  'poland', 'polish', 'germany', 'german', 'france', 'french', 'italy', 'italian',
  'spain', 'spanish', 'portugal', 'portuguese', 'netherlands', 'dutch', 'holland',
  'belgium', 'belgian', 'switzerland', 'swiss', 'austria', 'austrian', 'sweden', 'swedish',
  'norway', 'norwegian', 'denmark', 'danish', 'finland', 'finnish', 'greece', 'greek',
  'romania', 'romanian', 'hungary', 'hungarian', 'czech republic', 'czechia', 'czech',
  'united kingdom', 'britain', 'british', 'england', 'scotland', 'scottish', 'wales', 'welsh', 'uk',
  'ireland', 'irish', 'serbia', 'serbian', 'croatia', 'croatian', 'bulgaria', 'bulgarian',
  'slovakia', 'slovak', 'slovenia', 'slovenian', 'lithuania', 'lithuanian', 'latvia', 'latvian',
  'estonia', 'estonian', 'georgia', 'georgian', 'armenia', 'armenian',
  'united states', 'usa', 'america', 'canada', 'canadian', 'mexico', 'mexican',
  'brazil', 'brazilian', 'argentina', 'argentine', 'argentinian', 'chile', 'chilean',
  'colombia', 'colombian', 'peru', 'peruvian', 'venezuela', 'venezuelan', 'ecuador', 'ecuadorian',
  'bolivia', 'bolivian', 'panama', 'panamanian', 'cuba', 'cuban',
  'nigeria', 'nigerian', 'ghana', 'ghanaian', 'kenya', 'kenyan', 'tanzania', 'tanzanian',
  'uganda', 'ugandan', 'ethiopia', 'ethiopian', 'senegal', 'senegalese', 'ivory coast', 'ivorian',
  'south africa', 'south african', 'morocco', 'moroccan', 'algeria', 'algerian',
  'tunisia', 'tunisian', 'libya', 'libyan', 'sudan', 'sudanese',
  'australia', 'australian', 'new zealand',
  'china', 'chinese', 'japan', 'japanese', 'korea', 'korean', 'mongolia', 'mongolian',
  'vietnam', 'vietnamese', 'thailand', 'thai', 'malaysia', 'malaysian', 'indonesia', 'indonesian',
  'philippines', 'philippine', 'filipino', 'singapore', 'singaporean', 'myanmar', 'burma', 'burmese',
  'cambodia', 'cambodian', 'laos', 'lao', 'taiwan', 'taiwanese',
];
// 按长度倒序，保证 "united states" 先于短变体匹配；客户国家原名动态补进去。
const COUNTRY_MENTION_PATTERN = new RegExp(
  `\\b(?:${[...new Set(COUNTRY_MENTION_FORMS)].sort((a, b) => b.length - a.length).map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'i',
);

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 扫主题+正文里的国家词。先把收件公司名/联系人名/邮箱掩掉再扫，
 * 避免"公司名里带国家"（Egyptian Trading Co）这类误报；命中返回命中的词，否则空串。
 */
function detectCountryMention(text, customer = null) {
  let masked = String(text || '');
  const masks = [customer?.companyName, customer?.name, customer?.contactName]
    .map((value) => String(value || '').trim())
    .filter((value) => value.length >= 4);
  for (const value of masks) {
    masked = masked.replace(new RegExp(escapeRegExp(value), 'gi'), ' ');
  }
  const customerCountry = String(customer?.country || '').trim();
  const hit = masked.match(COUNTRY_MENTION_PATTERN);
  if (hit) return hit[0];
  if (customerCountry.length >= 4) {
    const countryPattern = new RegExp(`\\b${escapeRegExp(customerCountry)}\\b`, 'i');
    const countryHit = masked.match(countryPattern);
    if (countryHit) return countryHit[0];
  }
  return '';
}

function draftQuality({ enrichment, draft, autoApproveScore, showPrices = false, customer = null, contentGuardEnabled = true, forceManualReview = false, relaxQualification = false }) {
  const issues = [];
  const warnings = [];
  const subject = clean(draft.emailSubject);
  const body = clean(draft.emailBody);
  const wordCount = body.split(/\s+/).filter(Boolean).length;
  // forceManualReview（AI 线索，2026-10-30 拍板）：公司判断已由"豁免②"放行，
  // draft 自评 qualified/reviewRequired 降为提示不再拦；内容类 issues（价格/国家词/中文等）照拦。
  // relaxQualification（孚盟增强流程，2026-11-11 拍板）：证据部分契合就放行——
  // 两条资格类 issues 同样降为 warnings；内容类 issues 照拦不误。
  if (!draft.qualified) {
    if (forceManualReview) warnings.push('AI 自评非精准，转人工复核（AI 线索强制人工）');
    else if (relaxQualification) warnings.push('AI 自评非精准，证据部分契合放行（孚盟增强流程）');
    else issues.push('客户被 AI 判定为不适合营销');
  }
  if (!draft.compliance?.approved) issues.push(...(draft.compliance?.issues || ['AI 合规检查未通过']));
  if (draft.reviewRequired && !draft.qualified) {
    if (forceManualReview) warnings.push('AI 标记为需要核对，转人工复核');
    else if (relaxQualification) warnings.push('AI 标记为需要核对，证据部分契合放行（孚盟增强流程）');
    else issues.push('AI 标记为需要核对');
  }
  if (draft.reviewRequired && draft.qualified) warnings.push('AI 建议核对，但公司已判定为精准客户');
  if (!subject || subject.length > 100) issues.push('邮件主题为空或过长');
  if (wordCount < 70 || wordCount > 230) issues.push('邮件正文长度不在 70-230 词范围');
  if (/\{\{|\[\s*(name|company|email)\s*\]|<\s*(name|company|email)\s*>/i.test(`${subject}\n${body}`)) {
    issues.push('邮件仍包含未替换占位符');
  }
  const bodyWithoutGreeting = body.replace(/^dear\s+[^,\n]{1,120},?\s*/i, '').trim();
  if (/[\u3400-\u9fff\uf900-\ufaff]/.test(`${subject}\n${bodyWithoutGreeting}`)) {
    issues.push('英文邮件正文仍包含中文字符');
  }
  // P4/P2 出箱兜底（默认开，OUTBOX_CONTENT_GUARD_ENABLED 可关）：
  // 价格已隐藏时主题/正文出现价格金额、或任意国家词残留 → 拦自动发送转人工，不猜改写。
  if (contentGuardEnabled !== false) {
    if (showPrices !== true && PRICE_LEAK_PATTERN.test(`${subject}\n${body}`)) {
      issues.push('邮件主题或正文包含价格/货币金额（价格已按拍板隐藏，转人工处理）');
    }
    const countryHit = detectCountryMention(`${subject}\n${body}`, {
      ...customer,
      contactName: customer?.contactName || enrichment?.contact?.name || '',
    });
    if (countryHit) {
      issues.push(`邮件主题或正文提及国家「${countryHit}」（拍板口径只写大区，转人工处理）`);
    }
  }
  if (!validEmail(enrichment.contact?.email)) issues.push('收件邮箱格式无效');
  if (!enrichment.emailVerified) warnings.push('收件邮箱未标记为已验证，已通过格式和来源检查');
  if (enrichment.writebackError) issues.push(`Apollo 新信息回填孚盟失败：${enrichment.writebackError}`);
  if (enrichment.changes?.length && !enrichment.writebackApplied) issues.push('Apollo 新信息尚未回填孚盟');

  let score = Math.round(enrichment.confidence * 0.6);
  if (enrichment.emailVerified) score += 20;
  score += Math.min(scorePerson({
    title: enrichment.contact?.jobRole,
    linkedinUrl: enrichment.contact?.linkedin,
  }), 10);
  if (validEmail(enrichment.contact?.email)) score += 10;
  if (draft.qualified && draft.compliance?.approved) score += 10;
  score = Math.min(Math.max(score - Math.max(issues.length - 1, 0) * 5, 0), 100);
  const trustedContactSource = ['apollo_match', 'apollo_search', 'fumeng', 'official_website'].includes(clean(enrichment.source));
  // AI 线索（forceManualReview）：跳过 score/可信来源自动放行判定——反正100%进人工审，
  // 只要内容 issues 干净即可入队（needs_attention），score 仅作展示。
  const approved = issues.length === 0 && (
    forceManualReview ||
    relaxQualification ||
    score >= autoApproveScore ||
    (draft.qualified && trustedContactSource && validEmail(enrichment.contact?.email))
  );
  return { approved, score, issues, warnings, wordCount };
}

export class MarketingService {
  constructor({
    fumeng, enrichment, drafts, marketing, brevo, delivery = null, feishu = null,
    config, priceCatalog = null, onResearchPaused = null, automationRuns = null,
  }) {
    this.fumeng = fumeng;
    this.enrichment = enrichment;
    this.drafts = drafts;
    this.marketing = marketing;
    this.brevo = brevo;
    this.delivery = delivery;
    this.feishu = feishu;
    this.config = config;
    this.priceCatalog = priceCatalog;
    this.onResearchPaused = onResearchPaused;
    this.automationRuns = automationRuns;
    this.deliverabilityGate = new EmailDeliverabilityGate({
      delivery,
      config: config.marketing?.deliverabilityGate || {},
    });
    this.unsubscribe = new UnsubscribeLink({
      secret: config.unsubscribe?.tokenSecret || '',
      publicBaseUrl: config.unsubscribe?.publicBaseUrl || '',
      salesEmail: config.sales?.email || '',
      path: config.unsubscribe?.path || '/api/public/unsubscribe',
    });
    this.circuitBreaker = new SendCircuitBreaker({
      delivery, store: marketing, config: config.marketing?.bounceCircuit || {},
    });
  }

  /**
   * P05 预热：按"发信起点"推算今天的日上限。
   * 起点默认取**第一封成功发出的时间** —— 已经跑了很久的域名会自动落在最高档，
   * 不会莫名其妙被压量；只有真正的新域名才会从 20 封/天开始爬。
   */
  warmupDailyLimit(now = new Date()) {
    const base = Number(this.config.marketing.dailySendLimit) || 300;
    const warmup = this.config.marketing.warmup || {};
    if (warmup.enabled === false || !Array.isArray(warmup.ramp) || !warmup.ramp.length) return base;
    const startAt = Date.parse(warmup.startAt || this.marketing.firstSentAt?.() || '');
    if (!Number.isFinite(startAt)) return base;
    const days = (now.getTime() - startAt) / 86_400_000;
    if (days < 0) return base;
    const step = Math.min(Math.floor(days / (Number(warmup.daysPerStep) || 3)), warmup.ramp.length - 1);
    return Math.min(base, warmup.ramp[step]);
  }

  /**
   * P03：同一家公司第 N 个联系人，相对第 1 个延后 N × gapHours。
   * 延后之后必须重新对齐到该时区的发送窗口 —— 否则 +48h 会把邮件丢到半夜。
   */
  scheduleCompanyContact({ timeZone, jitterMinutes = 0, serialIndex = 0 }) {
    const window = {
      startHour: this.config.marketing.sendWindowStartHour,
      endHour: this.config.marketing.sendWindowEndHour,
    };
    const base = nextSendTime({ timeZone, jitterMinutes, ...window });
    if (!base || serialIndex <= 0) return base;
    const gapHours = Number(this.config.marketing.companySerialGapHours) || 0;
    if (gapHours <= 0) return base;
    // 逐个递推而不是 base + N×gap：遇到周末/节假日被顺延时，后一封要接着顺延，
    // 否则第 2、3 封会被挤到同一天的同一时刻（实测会撞车）。
    let cursor = base;
    for (let step = 0; step < serialIndex; step += 1) {
      const next = nextSendTime({
        from: new Date(Date.parse(cursor) + gapHours * 3_600_000),
        timeZone, jitterMinutes, ...window,
      });
      if (!next) break;
      cursor = next;
    }
    return cursor;
  }

  /**
   * B4：给一家公司分配标题变体。关闭实验时返回空串，行为与改版前完全一致。
   * 用确定性哈希而非随机数 —— 同一家公司重跑/补跑时仍落在同一组，样本不会串组。
   */
  subjectVariantFor(customerId) {
    const config = this.config.marketing?.subjectAbTest || {};
    if (config.enabled === false) return '';
    return pickVariant(customerId, config.variants);
  }

  /**
   * A2/A4 第 1 层：把 AI/CRM 产出的行业文本归并到 17 个标准行业之一。
   *
   * 只用于「记账 + 报表」，不参与任何邮件内容的生成，因此改它不是改文案。
   * 后续第 2/3 层（产品侧重、行业话术）才会用到这个结果去影响内容。
   */
  /**
   * A2/A4 第 1 层：把 AI/CRM 产出的行业文本归并到 17 个标准行业之一。
   *
   * 只用于「记账 + 报表」，不参与任何邮件内容的生成，因此改它不是改文案。
   * 后续第 2/3 层（产品侧重、行业话术）才会用到这个结果去影响内容。
   *
   * 必须与 draft-service 的判定口径保持一致：两边都用 industry + productRange。
   * 否则会出现「按 A 行业推荐了货、报表却记成 B 行业」，改动好坏无法归因。
   */
  industryClassificationFor(draft = {}, extra = {}) {
    return classifyIndustry({
      industry: draft?.industry,
      customerProfile: draft?.customerProfile,
      // productRange 优先取 CRM 客户对象（第 2/3 层正是看它），草稿里通常没有这个字段。
      productRange: extra.productRange || draft?.productRange || '',
      keywords: extra.keywords || [],
    });
  }

  /**
   * 敏感行业的自动发送闸门。
   * 目前已拍板：军用设备及军事应用不参与自动发送（出口管制与合规风险）。
   * 开关默认开启，可通过配置随时关闭回退。
   */
  autoSendingBlockedFor(industryKey) {
    const config = this.config.marketing?.industry || {};
    return isAutoSendingBlocked(industryKey, { enabled: config.excludeMilitary !== false });
  }

  /**
   * B4 报表：按标题变体分组统计打开率。
   * 数据横跨两个库（marketing.sqlite 存变体，delivery.sqlite 存回执），
   * 用 Brevo message_id 做关联键在内存里汇总。
   */
  getSubjectVariantReport({ days = 14 } = {}) {
    const windowDays = Math.min(Math.max(Number(days) || 14, 1), 180);
    const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    const jobs = this.marketing.getSentJobsForVariantReport?.({ since }) || [];
    const outcomes = this.delivery?.getMessageOutcomeMap?.({ sinceIso: since }) || new Map();
    const buckets = new Map();
    for (const job of jobs) {
      const key = job.subjectVariant || 'unassigned';
      if (!buckets.has(key)) {
        buckets.set(key, {
          variant: key,
          sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0,
          openRate: 0, deliveredRate: 0,
        });
      }
      const bucket = buckets.get(key);
      bucket.sent += 1;
      const outcome = outcomes.get(job.messageId);
      const status = outcome?.status || '';
      if (status === 'opened' || status === 'clicked') bucket.opened += 1;
      if (status === 'clicked') bucket.clicked += 1;
      if (status === 'delivered' || status === 'opened' || status === 'clicked') bucket.delivered += 1;
      if (['hard_bounce', 'invalid_email', 'blocked'].includes(status)) bucket.bounced += 1;
    }
    const rows = [...buckets.values()].map((bucket) => ({
      ...bucket,
      // 分母用「已送达」而不是「已发出」：硬退的邮件根本没有机会被打开，
      // 把它们留在分母里会让退信率高的变体看起来"打开率差"，那是假信号。
      openRate: bucket.delivered ? Number((bucket.opened / bucket.delivered).toFixed(4)) : 0,
      deliveredRate: bucket.sent ? Number((bucket.delivered / bucket.sent).toFixed(4)) : 0,
    })).sort((a, b) => b.openRate - a.openRate);
    const leader = rows.find((row) => row.delivered >= 100);
    return {
      windowDays,
      since,
      enabled: this.config.marketing?.subjectAbTest?.enabled !== false,
      variants: resolveVariants(this.config.marketing?.subjectAbTest?.variants),
      rows,
      // 只有样本量够才给结论，避免 3 封里打开 2 封就宣称胜出。
      conclusive: Boolean(leader),
      leader: leader?.variant || '',
      leaderOpenRate: leader?.openRate || 0,
      minSampleForConclusion: 100,
    };
  }

  /**
   * A2/A4 第 1 层报表：按客户行业 / 客户类型分组统计发送效果。
   *
   * 与 B4 共用同一套口径：数据横跨 marketing.sqlite（行业标签）与 delivery.sqlite（回执），
   * 用 Brevo message_id 关联；打开率分母用「已送达」而非「已发出」。
   *
   * 目的：让后续第 2/3 层改提示词之后，能量化"改了到底变好还是变差"。
   * 现在这一层本身不改动任何邮件内容。
   */
  getIndustryReport({ days = 14, groupBy = 'industry' } = {}) {
    const mode = groupBy === 'type' ? 'type' : 'industry';
    const windowDays = Math.min(Math.max(Number(days) || 14, 1), 180);
    const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    const jobs = this.marketing.getSentJobsForIndustryReport?.({ since }) || [];
    const outcomes = this.delivery?.getMessageOutcomeMap?.({ sinceIso: since }) || new Map();
    const totals = new Map();
    for (const job of jobs) {
      const key = (mode === 'type' ? job.customerType : job.industryKey) || 'unassigned';
      if (!totals.has(key)) {
        totals.set(key, {
          key,
          label: mode === 'industry' ? industryLabel(key) : key,
          sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, openRate: 0, deliveredRate: 0,
        });
      }
      const bucket = totals.get(key);
      bucket.sent += 1;
      const status = outcomes.get(job.messageId)?.status || '';
      if (status === 'opened' || status === 'clicked') bucket.opened += 1;
      if (status === 'clicked') bucket.clicked += 1;
      if (status === 'delivered' || status === 'opened' || status === 'clicked') bucket.delivered += 1;
      if (['hard_bounce', 'invalid_email', 'blocked'].includes(status)) bucket.bounced += 1;
    }
    const rows = [...totals.values()].map((bucket) => ({
      ...bucket,
      openRate: bucket.delivered ? Number((bucket.opened / bucket.delivered).toFixed(4)) : 0,
      deliveredRate: bucket.sent ? Number((bucket.delivered / bucket.sent).toFixed(4)) : 0,
    })).sort((a, b) => b.sent - a.sent);
    return {
      windowDays,
      since,
      groupBy: mode,
      rows,
      totalSent: rows.reduce((sum, row) => sum + row.sent, 0),
      // 第 1 层只呈现事实，不下结论；样本门槛留给将来第 2/3 层的 A/B 判断。
      note: '本报表只做分组呈现。样本量较小时打开率波动大，不宜据此下结论。',
    };
  }

  /**
   * 回填历史任务的行业标签，让报表在第一批新数据到来之前就能用。
   * 幂等，失败不影响主流程连续。
   */
  backfillIndustryKeys({ limit = 2000 } = {}) {
    if (typeof this.marketing?.backfillIndustryKeys !== 'function') return { updated: 0, skipped: true };
    try {
      return this.marketing.backfillIndustryKeys({ limit, classify: (draft) => this.industryClassificationFor(draft) });
    } catch (error) {
      return { updated: 0, skipped: true, error: error?.message || String(error) };
    }
  }

  async recoverIncompleteFeishuResearchAudits({ limit = 100 } = {}) {
    if (!this.feishu?.updateResearchRecord || !this.marketing.listIncompleteEnrichmentAudits) {
      return { found: 0, recovered: 0, failed: 0, failures: [] };
    }
    const runs = this.marketing.listIncompleteEnrichmentAudits({ limit });
    const summary = { found: runs.length, recovered: 0, failed: 0, failures: [] };
    for (const run of runs) {
      let customer = {
        id: run.customerId,
        companyName: run.companyName,
        country: '',
        website: run.details?.organization?.website || run.details?.organization?.domain || '',
      };
      let contacts = [];
      try {
        const [customerResult, contactsResult] = await Promise.allSettled([
          this.fumeng.getCustomer(run.customerId),
          this.fumeng.listContacts(run.customerId),
        ]);
        if (customerResult.status === 'fulfilled') customer = customerResult.value;
        if (contactsResult.status === 'fulfilled') contacts = contactsResult.value;
        const enrichment = reconstructInterruptedEnrichment(run, contacts);
        await this.feishu.updateResearchRecord(run.feishuRecordId, {
          customer,
          contacts,
          enrichment,
          screeningResult: '待补全·流程恢复',
          exclusionReason: '未排除：Apollo 背调已完成，但服务在 AI 筛选前中断；背调信息已自动补写，等待后续重新分析。',
        });
        this.marketing.attachEnrichmentFeishuRecord(run.id, {
          recordId: run.feishuRecordId,
          status: 'synced',
        });
        summary.recovered += 1;
      } catch (error) {
        this.marketing.attachEnrichmentFeishuRecord(run.id, {
          recordId: run.feishuRecordId,
          status: 'failed',
          error: error.message,
        });
        summary.failed += 1;
        summary.failures.push({
          customerId: run.customerId,
          companyName: run.companyName,
          error: error.message,
        });
      }
    }
    return summary;
  }

  /**
   * 飞书审计补写（2026-11-03 方案 B）：建档/回写失败的背调运行标 archive_pending，
   * 这里按本地 enrichment_runs 重建客户与背调资料 → 补建飞书记录并回写，成功后置 synced。
   * 失败保持 archive_pending 等下次重试，任何情况下都不阻断主链路。
   */
  async recoverPendingFeishuArchives({ limit = 20 } = {}) {
    if (!this.feishu?.createResearchRecord || !this.feishu?.updateResearchRecord) {
      return { found: 0, recovered: 0, failed: 0, skipped: true };
    }
    if (typeof this.marketing.listPendingFeishuArchives !== 'function') {
      return { found: 0, recovered: 0, failed: 0, skipped: true };
    }
    const runs = this.marketing.listPendingFeishuArchives({ limit });
    const summary = { found: runs.length, recovered: 0, failed: 0, failures: [] };
    for (const run of runs) {
      try {
        let customer = {
          id: run.customerId,
          companyName: run.companyName,
          country: '',
          website: run.details?.organization?.website || run.details?.organization?.domain || '',
        };
        let contacts = [];
        if (!String(run.customerId || '').startsWith('ai:')) {
          const [customerResult, contactsResult] = await Promise.allSettled([
            this.fumeng.getCustomer(run.customerId),
            this.fumeng.listContacts(run.customerId),
          ]);
          if (customerResult.status === 'fulfilled') customer = customerResult.value;
          if (contactsResult.status === 'fulfilled') contacts = contactsResult.value;
        } else if (run.contactEmail) {
          contacts = [{ email: run.contactEmail, name: run.contactName || '' }];
        }
        let recordIdValue = run.feishuRecordId || '';
        if (!recordIdValue) {
          const created = await this.feishu.createResearchRecord({ customer, contacts });
          recordIdValue = recordId(created);
          if (!recordIdValue) throw new Error('飞书补建未返回记录 ID');
        }
        const enrichment = reconstructInterruptedEnrichment(run, contacts);
        await this.feishu.updateResearchRecord(recordIdValue, {
          customer,
          contacts,
          enrichment,
          screeningResult: '待补写·档案已补建',
          exclusionReason: '',
        });
        this.marketing.attachEnrichmentFeishuRecord?.(run.id, {
          recordId: recordIdValue, status: 'synced',
        });
        summary.recovered += 1;
      } catch (error) {
        this.marketing.attachEnrichmentFeishuRecord?.(run.id, {
          recordId: run.feishuRecordId || '', status: 'archive_pending', error: error.message,
        });
        summary.failed += 1;
        summary.failures.push({ customerId: run.customerId, companyName: run.companyName, error: error.message });
      }
    }
    if (summary.failed) {
      console.warn(`[feishu-archive] 补写未完成：${summary.recovered} 成功 / ${summary.failed} 失败（保持待补写，稍后重试）`);
    }
    return summary;
  }

  async listCandidates({ limit = 10 } = {}) {
    const stats = this.marketing.getDailyMarketingStats?.() || {};
    const remainingCandidates = Math.max(
      Number(this.config.marketing.dailyCandidateLimit ?? 50) - Number(stats.companiesPreparedToday || 0), 0,
    );
    const remainingResearch = Math.max(
      Number(this.config.marketing.dailyResearchLimit ?? 1000) - Number(stats.apolloResearchToday || 0), 0,
    );
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100, remainingCandidates, remainingResearch);
    if (!safeLimit) return { total: 0, scanned: 0, sourceTotal: 0, items: [] };
    const items = [];
    let from = 0;
    let total = Number.POSITIVE_INFINITY;
    let scanned = 0;
    while (items.length < safeLimit && from < total) {
      const result = await this.fumeng.listCustomers({
        from, size: 50, scope: 'public', sortBy: 'lastTrack', sortDirection: 'asc',
      });
      total = Number(result.total || 0);
      scanned += result.items.length;
      for (const customer of result.items) {
        if (!isMarketableCustomerState(customer.customerStateId)) continue;
        if (this.marketing.hasRecentCustomerActivity(
          customer.id,
          this.config.marketing.companyCooldownDays,
        )) continue;
        items.push(customer);
        if (items.length >= safeLimit) break;
      }
      from += result.items.length;
      if (!result.items.length) break;
    }
    return { total: items.length, scanned, sourceTotal: Number.isFinite(total) ? total : 0, items };
  }

  async runDailyMarketing({
    companyLimit = this.config.marketing.dailyCompanyLimit || 300,
    researchLimit = this.config.marketing.dailyResearchLimit || 1000,
    allowWhenPaused = false,
  } = {}) {
    const batchStartedAt = new Date().toISOString();
    const targetCompanies = Math.min(Math.max(Number(companyLimit) || 300, 1), 300);
    const requestedResearch = Math.min(Math.max(Number(researchLimit) || 1000, 1), 1000);
    const dailySendLimit = this.config.marketing.dailySendLimit;
    const initialStats = this.marketing.getDailyMarketingStats?.() || {};
    const remainingDailyResearch = Math.max(
      Number(this.config.marketing.dailyResearchLimit || 1000) -
        Number(initialStats.apolloResearchToday || 0),
      0,
    );
    const maxResearch = Math.min(requestedResearch, remainingDailyResearch);
    if (this.config.marketing.enabled === false && !allowWhenPaused) {
      const stats = initialStats;
      return {
        paused: true,
        reason: 'marketing_disabled',
        targetCompanies,
        researchLimit: maxResearch,
        dailySendLimit,
        companiesMarketedToday: Number(stats.companiesMarketedToday || 0),
        emailsAllocatedToday: Number(stats.emailsAllocatedToday || 0),
        remainingEmailsToday: Math.max(dailySendLimit - Number(stats.emailsSentToday || 0), 0),
        researched: 0,
        scanned: 0,
        sourceTotal: 0,
        results: [],
      };
    }
    if (this.config.marketing.researchEnabled === false) {
      const stats = initialStats;
      return {
        paused: true,
        reason: this.config.marketing.researchPauseReason || 'apollo_research_paused',
        message: 'Apollo 背调已暂停；已有邮件队列仍可继续发送。',
        targetCompanies,
        researchLimit: 0,
        dailySendLimit,
        companiesMarketedToday: Number(stats.companiesMarketedToday || 0),
        emailsAllocatedToday: Number(stats.emailsAllocatedToday || 0),
        remainingEmailsToday: Math.max(dailySendLimit - Number(stats.emailsSentToday || 0), 0),
        researched: 0,
        scanned: 0,
        sourceTotal: 0,
        results: [],
      };
    }
    if (this.priceCatalog && !listProductImageModels(this.config.emailAssets).length) {
      const stats = initialStats;
      return {
        paused: true,
        reason: 'product_images_not_ready',
        message: '尚未上传任何具体型号产品图，暂不继续背调或排队。',
        targetCompanies,
        researchLimit: maxResearch,
        dailySendLimit,
        companiesMarketedToday: Number(stats.companiesMarketedToday || 0),
        emailsAllocatedToday: Number(stats.emailsAllocatedToday || 0),
        remainingEmailsToday: Math.max(dailySendLimit - Number(stats.emailsSentToday || 0), 0),
        researched: 0,
        scanned: 0,
        sourceTotal: 0,
        results: [],
      };
    }
    const results = [];
    let researched = 0;
    let scanned = 0;
    let sourceTotal = 0;
    let researchPauseReason = '';
    let researchPausePersistenceError = '';
    // 措施四（2026-10-27 拍板）：额度/预算耗尽后切免费兜底继续跑，不停整个流程；run 结束记 fallbackUsed
    let fallbackOnly = false;
    let fallbackUsedCount = 0;
    const automationRun = this.automationRuns?.start({
      workflow: '01', trigger: allowWhenPaused ? 'validation' : 'n8n', targetCount: maxResearch,
      metadata: { targetCompanies, source: allowWhenPaused ? 'validation' : 'automatic' },
    });
    try {
      researchLoop: while (researched < maxResearch) {
        const stats = this.marketing.getDailyMarketingStats?.() || { companiesMarketedToday: 0 };
        if (Number(stats.companiesMarketedToday || 0) >= targetCompanies) break;
        const batchSize = Math.min(50, maxResearch - researched);
        const candidates = await this.listCandidates({ limit: batchSize });
        scanned += candidates.scanned;
        sourceTotal = candidates.sourceTotal;
        if (!candidates.items.length) break;
        for (const customer of candidates.items) {
          if (researched >= maxResearch) break;
          const current = this.marketing.getDailyMarketingStats?.() || { companiesMarketedToday: 0 };
          if (Number(current.companiesMarketedToday || 0) >= targetCompanies) break;
          researched += 1;
          const progress = automationRun ? ({ stage, message, details }) => this.automationRuns.event(automationRun.id, {
            customerId: customer.id, companyName: customer.companyName, stage, message, details,
          }) : null;
          try {
            const result = await this.prepareCustomer({
              customerId: customer.id,
              researchWebsite: true,
              allowWhenPaused,
              fallbackOnly,
              progress,
            });
            results.push(result);
            const fallbackReason = result.enrichment?.fallback?.reason || '';
            const fallbackUsed = Boolean(fallbackReason);
            if (fallbackUsed) fallbackUsedCount += 1;
            // 额度耗尽/reveal 日预算用尽 → 当日后续客户批量走免费兜底（单客户前置分不足不算）
            if (fallbackReason === 'apollo_credits_exhausted' || fallbackReason === 'reveal_daily_budget_exhausted' ||
                fallbackReason.startsWith('apollo_credits_exhausted')) {
              fallbackOnly = true;
            }
            this.automationRuns?.completeItem(automationRun.id, {
              customerId: customer.id, companyName: customer.companyName,
              outcome: automationOutcome(result), queuedEmails: result.queuedCount || 0,
              message: result.queued ? `已排期 ${result.queuedCount || 0} 封邮件` : result.reason || '等待后续处理',
              details: { reason: result.reason || '', queuedCount: result.queuedCount || 0, fallbackUsed },
            });
          } catch (error) {
            const failed = { queued: false, reason: 'prepare_failed', customerId: customer.id, error: error.message };
            results.push(failed);
            this.automationRuns?.completeItem(automationRun.id, {
              customerId: customer.id, companyName: customer.companyName, outcome: 'failed',
              message: error.message, details: { code: error.code || '' },
            });
            if (error?.code === 'APOLLO_CREDITS_EXHAUSTED') {
              if (this.enrichment?.fallbackEnabled?.()) {
                // 兜底开着：额度耗尽改切免费兜底继续跑，不全停（2026-10-27 拍板）
                fallbackOnly = true;
                fallbackUsedCount += 1;
                continue;
              }
              researchPauseReason = 'apollo_credits_exhausted';
              this.config.marketing.researchEnabled = false;
              this.config.marketing.researchPauseReason = researchPauseReason;
              try {
                await this.onResearchPaused?.({ reason: researchPauseReason, error });
              } catch (pauseError) {
                researchPausePersistenceError = pauseError.message;
              }
              break researchLoop;
            }
          }
        }
      }
    } catch (error) {
      this.automationRuns?.finish(automationRun?.id, { status: 'failed', error: error.message });
      throw error;
    }
    const finalStats = this.marketing.getDailyMarketingStats?.() || { companiesMarketedToday: 0 };
    const response = {
      targetCompanies,
      researchLimit: maxResearch,
      dailySendLimit,
      companiesMarketedToday: Number(finalStats.companiesMarketedToday || 0),
      emailsAllocatedToday: Number(finalStats.emailsAllocatedToday || 0),
      emailsSentToday: Number(finalStats.emailsSentToday || 0),
      remainingEmailsToday: Math.max(dailySendLimit - Number(finalStats.emailsSentToday || 0), 0),
      excludedToday: Number(finalStats.excludedToday || 0),
      remainingResearchToday: Math.max(
        Number(this.config.marketing.dailyResearchLimit || 1000) -
          Number(finalStats.apolloResearchToday || 0),
        0,
      ),
      researched,
      scanned,
      sourceTotal,
      results,
      fallbackUsed: fallbackUsedCount,
      researchPaused: Boolean(researchPauseReason),
      researchPauseReason,
      researchPausePersistenceError,
    };
    const screeningBatch = this.marketing.recordScreeningBatch?.({
      source: allowWhenPaused ? 'validation' : 'automatic',
      startedAt: batchStartedAt,
      completedAt: new Date().toISOString(),
      researched,
      scanned,
      ...summarizeScreeningBatch(results),
    }) || null;
    this.automationRuns?.finish(automationRun?.id, {
      status: researchPauseReason ? 'paused' : 'completed',
      error: researchPausePersistenceError,
      metadata: { researched, scanned, sourceTotal, researchPauseReason, fallbackUsed: fallbackUsedCount },
    });
    return { ...response, screeningBatch };
  }

  async prepareCustomer({ customerId, researchWebsite = true, allowWhenPaused = false, completion = null, progress = null, fallbackOnly = false, customerOverride = null } = {}) {
    const report = (stage, message, details = {}) => progress?.({ stage, message, details });
    // AI 获客影子客户通道（2026-10-30 拍板方案乙）：customerOverride 携带 customer+contacts 直接上车，
    // 跳过孚盟读取；AI 线索在孚盟零痕迹。aiLead=true 驱动 3 个分流点（前置分门/公司判断 uncertain/型号门槛），
    // 孚盟客户（customerOverride=null）所有分支口径零变化。
    const aiLead = Boolean(customerOverride);
    if (!aiLead && !clean(customerId)) {
      throw new AppError('customerId 不能为空', { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (this.config.marketing.enabled === false && !allowWhenPaused) {
      return { queued: false, reason: 'marketing_disabled' };
    }
    if (this.config.marketing.researchEnabled === false && !completion?.reuseRun) {
      return {
        queued: false,
        reason: this.config.marketing.researchPauseReason || 'apollo_research_paused',
      };
    }
    // AI 线索独立配额（150/日）在转接入口计数，不占孚盟候选/公司日额（getDailyMarketingStats 也已排除 ai:）。
    const dailyStats = !allowWhenPaused && !aiLead ? this.marketing.getDailyMarketingStats?.() || {} : {};
    if (!allowWhenPaused && !aiLead && !completion && Number(dailyStats.companiesPreparedToday || 0) >=
      Number(this.config.marketing.dailyCandidateLimit ?? 50)) {
      return { queued: false, reason: 'daily_candidate_limit_reached' };
    }
    if (!allowWhenPaused && !aiLead && Number(dailyStats.companiesMarketedToday || 0) >=
      Number(this.config.marketing.dailyCompanyLimit ?? 300)) {
      return { queued: false, reason: 'daily_company_limit_reached' };
    }
    // 2026-11-03 方案 B（用户拍板）：飞书审计降级为"尽力而为"，不再作为调用 Apollo 的前置闸门。
    // 缺配置只记本地待补写（archive_pending），背调/起草照常执行；审计档案由补写循环事后补齐。
    const feishuAuditAvailable = Boolean(this.feishu?.createResearchRecord && this.feishu?.updateResearchRecord);
    if (!feishuAuditAvailable) {
      console.warn('[feishu-archive] 飞书审计客户端未配置，本次背调照常执行并标记待补写');
    }

    report(aiLead ? 'ai_lead_read' : 'fumeng_read', aiLead ? '已载入 AI 线索影子资料' : '正在读取孚盟客户和联系人');
    const [customer, contacts] = aiLead
      ? [customerOverride.customer, customerOverride.contacts || []]
      : await Promise.all([
          this.fumeng.getCustomer(customerId),
          this.fumeng.listContacts(customerId),
        ]);
    report('eligibility_check', '孚盟资料已读取，正在检查客户资格', { contactCount: contacts.length });
    if (completion && !isMarketableCustomerState(customer.customerStateId)) {
      throw new AppError('客户已成交、停业或拒绝联系，停止自动补全', { status: 409, code: 'CUSTOMER_NOT_ELIGIBLE' });
    }
    // 方案 A（2026-10-28 拍板）：01 主链路在付费研究前先查近期成功背调记录——
    // RESEARCH_REUSE_MAX_AGE_DAYS（默认 45）天内有非 failed 记录则复用（0 Apollo 积分），
    // 无记录/超窗才重新研究。completion 链路沿用其自带 reuseRun，行为不变。
    const reuseRun = completion?.reuseRun
      || (completion ? null : (this.marketing.latestReusableEnrichment?.(customerId, {
        maxAgeDays: this.config.marketing.researchReuseMaxAgeDays,
      }) || null));
    let researchRecordId = '';
    let archivePendingReason = '';
    if (feishuAuditAvailable) {
      try {
        report('feishu_record', reuseRun?.feishuRecordId ? '复用飞书背调记录' : '正在创建飞书背调记录');
        const researchRecord = reuseRun?.feishuRecordId
          ? { record_id: reuseRun.feishuRecordId }
          : await this.feishu.createResearchRecord({ customer, contacts });
        researchRecordId = recordId(researchRecord);
        if (!researchRecordId) archivePendingReason = '飞书建档未返回记录 ID';
      } catch (error) {
        // 方案 B：建档失败不排除客户、不阻断 Apollo——转"待补写"，背调与起草照常继续。
        archivePendingReason = error?.message || String(error);
        console.warn(`[feishu-archive] 建档失败，继续背调并标记待补写：${archivePendingReason}`);
      }
    } else {
      archivePendingReason = '飞书审计客户端未配置';
    }
    // auditWritable=false 时：跳过后所有飞书写入（含读回核对），运行记录标 archive_pending 等补写循环补齐。
    let auditWritable = Boolean(researchRecordId);

    let enrichment;
    try {
      report('apollo_enrichment', reuseRun ? '正在复用已有 Apollo 背调资料' : '正在执行 Apollo 公司和联系人补全', {
        reusedApolloData: Boolean(reuseRun),
      });
      enrichment = reuseRun
        ? reuseEnrichment(reuseRun, customer, contacts)
        : await this.enrichment.enrich(customer, contacts, {
            researchSource: completion ? 'completion' : 'new', expanded: Boolean(completion),
            fallbackOnly: Boolean(fallbackOnly) && !completion,
            aiLead,
          });
      if (completion) {
        report('fumeng_verification', '正在核对孚盟补全回填');
        enrichment.writebackVerified = await this.verifyCompletionWriteback(customer, enrichment);
        if (!enrichment.writebackVerified) {
          for (const candidate of enrichment.contactCandidates || []) candidate.writebackError ||= '孚盟回填读回验证失败';
        }
        enrichment.completionContext = { attemptId: completion.attemptId, round: completion.round || 1,
          reusedApolloData: Boolean(completion.reuseRun), writebackVerified: enrichment.writebackVerified,
          changedFields: enrichment.changes?.length || 0 };
      }
    } catch (error) {
      const failed = { status: 'failed', customer, confidence: 0, changes: [], error: error.message };
      const outcome = screeningOutcome({ enrichment: failed });
      if (auditWritable) {
        try {
          await this.feishu.updateResearchRecord(researchRecordId, {
            customer,
            contacts,
            enrichment: failed,
            screeningResult: outcome.result,
            exclusionReason: outcome.reason,
          });
          this.marketing.attachEnrichmentFeishuRecord?.(error.enrichmentRunId, {
            recordId: researchRecordId, status: 'synced',
          });
        } catch (syncError) {
          this.marketing.attachEnrichmentFeishuRecord?.(error.enrichmentRunId, {
            recordId: researchRecordId, status: 'failed', error: syncError.message,
          });
        }
      } else {
        this.marketing.attachEnrichmentFeishuRecord?.(error.enrichmentRunId, {
          recordId: '', status: 'archive_pending', error: archivePendingReason,
        });
      }
      recordExclusion(this.marketing, customer, null, outcome.code, outcome.reason, { error: error.message });
      throw error;
    }
    this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, auditWritable
      ? { recordId: researchRecordId, status: 'created' }
      : { recordId: '', status: 'archive_pending', error: archivePendingReason });

    // 措施一 C 信号（2026-10-27 拍板）：军用相关直接排除，不再走 AI 分析与起草
    if (enrichment.status === 'military_excluded') {
      const outcome = screeningOutcome({ enrichment, decision: null });
      recordExclusion(this.marketing, customer, null, outcome.code, outcome.reason);
      if (auditWritable) {
        try {
          await this.feishu.updateResearchRecord(researchRecordId, {
            customer,
            contacts,
            enrichment,
            screeningResult: outcome.result,
            exclusionReason: outcome.reason,
          });
          this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
            recordId: researchRecordId, status: 'synced',
          });
        } catch (syncError) {
          this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
            recordId: researchRecordId, status: 'failed', error: syncError.message,
          });
        }
      }
      return {
        queued: false,
        reason: 'military_excluded',
        enrichment,
        researchRecordId,
      };
    }

    const minimumCompanyScore = Number(this.config.apollo?.minimumCompanyScore || 75);
    const trustedApolloWebsite = Number(enrichment.confidence || 0) >= minimumCompanyScore
      ? enrichment.organization?.website || enrichment.organization?.domain
      : '';
    const assessedCustomer = {
      ...(enrichment.customer || customer),
      website: (enrichment.customer || customer).website || trustedApolloWebsite || '',
      industry: (enrichment.customer || customer).industry || enrichment.organization?.industry || '',
    };
    report('website_research', '正在采集和整理客户官网证据');
    const websiteEvidence = enrichment.websiteEvidence || (researchWebsite && this.drafts.researchCompany
      ? await this.drafts.researchCompany(assessedCustomer, { deep: Boolean(completion) })
      : undefined);
    const candidates = (enrichment.contactCandidates || (enrichment.contact?.email ? [{
      contact: enrichment.contact,
      person: enrichment.person,
      emailVerified: enrichment.emailVerified,
      changes: enrichment.changes,
      writebackApplied: enrichment.writebackApplied,
    }] : [])).filter((item) => item.contact?.email).slice(0, COMPANY_EMAIL_LIMIT);
    // AI 线索影子联系人并入候选（2026-10-30 方案乙）：对方自带 contactName/contactEmail 是最可靠的收件人，
    // 与背调产出按邮箱去重后保留（已在背调产出里的不重复加），来源标 ai_lead（故意不进可信来源白名单）。
    if (aiLead) {
      const seen = new Set(candidates.map((item) => String(item.contact?.email || '').toLowerCase()));
      for (const shadowContact of contacts) {
        const email = String(shadowContact?.email || '').toLowerCase();
        if (!email || seen.has(email)) continue;
        seen.add(email);
        candidates.unshift({
          contact: shadowContact,
          person: { name: shadowContact.name, title: shadowContact.jobRole, email },
          emailVerified: false,
          source: 'ai_lead',
          changes: [],
          writebackApplied: true,
          writebackError: '',
        });
      }
      candidates.length = Math.min(candidates.length, COMPANY_EMAIL_LIMIT);
    }
    // 决定 1 方案 A（2026-10-31 拍板）：company_mismatch（停发待补全）接人工审核——
    // 有孚盟现成联系人邮箱的照常起草 → needs_attention 进人工审核页，标注"公司匹配存疑/待补全"，
    // 人工放行/改邮箱/放弃；无联系人邮箱的仍落"待补全"（没法起草）。军用排除仍硬停。
    const companyMismatchReview = !aiLead && enrichment.status === 'company_mismatch';
    // 孚盟流程总开关（2026-11-11 拍板）：FUMENG_ENHANCED_FLOW_ENABLED
    //   true = 本次修改流程（资格放宽=证据部分契合就放行 + 孚盟邮箱兜底 + prescore 不再强制人工）；
    //   false = 孚盟现有流程原样（默认值，一键回滚口径）。
    // 只作用于孚盟客户；AI 获客（aiLead）行为完全不变。
    const enhancedFlow = !aiLead && this.config.marketing.fumengEnhancedFlow === true;
    if (companyMismatchReview) {
      const seen = new Set(candidates.map((item) => String(item.contact?.email || '').toLowerCase()));
      for (const existing of contacts) {
        const email = String(existing?.email || '').toLowerCase();
        if (!email || seen.has(email)) continue;
        seen.add(email);
        candidates.push({
          contact: existing,
          person: { name: existing.name, title: existing.jobRole, email },
          emailVerified: false,
          source: 'fumeng',
          changes: [],
          writebackApplied: true,
          writebackError: '',
        });
      }
      candidates.length = Math.min(candidates.length, COMPANY_EMAIL_LIMIT);
    }
    // 孚盟增强流程邮箱兜底（2026-11-11 拍板）：背调未满/证据不足导致候选为空时，
    // 直接用孚盟现成联系人邮箱起草（仿 companyMismatchReview 合并块，不等 Apollo 补齐）。
    if (enhancedFlow && !candidates.length) {
      const seen = new Set(candidates.map((item) => String(item.contact?.email || '').toLowerCase()));
      for (const existing of contacts) {
        const email = String(existing?.email || '').toLowerCase();
        if (!email || seen.has(email)) continue;
        seen.add(email);
        candidates.push({
          contact: existing,
          person: { name: existing.name, title: existing.jobRole, email },
          emailVerified: false,
          source: 'fumeng',
          changes: [],
          writebackApplied: true,
          writebackError: '',
        });
      }
      candidates.length = Math.min(candidates.length, COMPANY_EMAIL_LIMIT);
    }
    const analysisContact = candidates[0]?.contact || contacts.find((item) => item.email) || {
      id: '', name: '', email: '', jobRole: '',
    };
    let firstBundle;
    let decision;
    try {
      report('ai_analysis', '正在执行 AI 客户判断和首封邮件分析', {
        contactCount: candidates.length,
        evidencePages: websiteEvidence?.pages?.length || 0,
      });
      // B4：变体按「公司」分配。同一家公司后续联系人复用 firstBundle（同一封主题），
      // 若按邮箱分配会让同一主题被打上不同变体标签，污染统计。
      firstBundle = await this.drafts.analyzeCompanyFromData({
        customer: assessedCustomer,
        contact: analysisContact,
        researchWebsite,
        websiteEvidence,
        organizationEvidence: enrichment.organization,
        subjectVariant: this.subjectVariantFor(customer.id),
      });
      decision = websiteDecision(websiteEvidence, firstBundle.draft);
    } catch (error) {
      decision = {
        qualified: null,
        reason: `AI 公司判断失败：${error.message}`,
        source: 'analysis_error',
      };
    }
    const firstDraft = firstBundle?.draft
      ? decision.qualified === true
        ? { ...firstBundle.draft, qualified: true, qualificationReason: decision.reason }
        : firstBundle.draft
      : undefined;
    const preliminaryOutcome = screeningOutcome({ enrichment, decision });
    if (auditWritable) {
    try {
      report('feishu_verification', completion ? '正在更新并读回核对飞书补全记录' : '正在更新飞书背调结果');
      await this.feishu.updateResearchRecord(researchRecordId, {
        customer: assessedCustomer,
        contacts,
        enrichment,
        websiteEvidence,
        decision,
        draft: firstDraft,
        screeningResult: preliminaryOutcome.result,
        exclusionReason: preliminaryOutcome.reason,
      });
      this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
        recordId: researchRecordId, status: 'synced',
      });
      if (this.feishu.getDraftRecord) {
        const savedAudit = await this.feishu.getDraftRecord(researchRecordId);
        if (String(savedAudit.customerId) !== String(customer.id) || !savedAudit.customerSummary) {
          throw new Error('飞书客户概要读回核对失败');
        }
        if (completion && !savedAudit.notes?.includes(completion.attemptId)) {
          throw new Error('飞书补全留痕读回核对失败');
        }
        enrichment.feishuReadbackVerified = true;
      }
    } catch (error) {
      // 方案 B（2026-11-03 拍板）：飞书更新/读回失败只影响审计档案，不再排除客户、不再 502 阻断，
      // 标记 archive_pending 交给补写循环；背调结果与起草照常继续。
      auditWritable = false;
      this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
        recordId: researchRecordId, status: 'archive_pending', error: error.message,
      });
      console.warn(`[feishu-archive] 更新/读回失败，继续起草并标记待补写：${error.message}`);
      report('feishu_verification', '飞书审计暂不可用，已标记待补写，继续起草');
    }
    } else if (enrichment.runId) {
      this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
        recordId: researchRecordId, status: 'archive_pending',
        error: archivePendingReason || '飞书建档待补写',
      });
    }

    if (decision.qualified === false) {
      this.marketing.resolveCompanyExclusions?.(customer.id, decision.reason);
      recordExclusion(this.marketing, customer, null, preliminaryOutcome.code, preliminaryOutcome.reason, {
        qualificationReason: decision.reason,
        website: websiteEvidence?.finalUrl || assessedCustomer.website,
        matchedTerms: websiteEvidence?.signals?.matchedTerms || [],
      });
      return {
        queued: false,
        reason: 'not_precise',
        enrichment,
        decision,
        researchRecordId,
        websiteEvidence,
      };
    }
    // AI 获客豁免②（2026-10-30 拍板）：AI 线索判断"不确定"（证据不足/分析失败）不再停在待核验，
    // 继续走起草（判断结果仍作为素材喂给起草）；decision.qualified===false（明确判非精准）两个来源都拦。
    // 孚盟增强流程（2026-11-11 拍板）：证据部分契合（判不出/证据不足）也放行走起草；
    // 明确判非精准（上一闸门 qualified===false）仍硬拦不放。
    if (decision.qualified !== true && !aiLead && !enhancedFlow) {
      recordExclusion(this.marketing, customer, null, preliminaryOutcome.code, preliminaryOutcome.reason, {
        qualificationReason: decision.reason,
        website: websiteEvidence?.finalUrl || assessedCustomer.website,
      });
      return {
        queued: false,
        reason: decision.source === 'analysis_error' ? 'analysis_failed' : 'qualification_uncertain',
        enrichment,
        decision,
        researchRecordId,
        websiteEvidence,
      };
    }

    this.marketing.resolveCompanyExclusions?.(customer.id, decision.reason);
    // AI 线索豁免（2026-10-30，随豁免②）：company_mismatch/contact_not_found 等背调未满状态下，
    // 只要自带联系人候选够用就继续起草（对方自带邮箱是 AI 线索最大的价值）；孚盟客户行为不变。
    // 决定 1 方案 A：company_mismatch 且有联系人候选 → 不落"待补全"，照常起草转人工审。
    // 孚盟增强流程（2026-11-11）：背调未满不再直接落"待补全"（增强流程已用孚盟邮箱兜底补候选），
    // 但兜底后仍无任何邮箱候选的（!candidates.length）没法起草，照旧落待补全。
    if ((!aiLead && !enhancedFlow && enrichment.status !== 'enriched' && !companyMismatchReview) || !candidates.length) {
      const outcome = enrichment.status !== 'enriched'
        ? preliminaryOutcome
        : {
            result: '营销目标·待补全',
            code: 'contact_not_found',
            reason: '未排除：客户业务精准，但尚未找到可用联系人邮箱，继续补全。',
          };
      recordExclusion(this.marketing, customer, null, outcome.code, outcome.reason, {
        qualificationReason: decision.reason,
      });
      if (auditWritable && outcome.reason !== preliminaryOutcome.reason) {
        await this.feishu.updateResearchRecord(researchRecordId, {
          customer: assessedCustomer,
          contacts,
          enrichment,
          websiteEvidence,
          decision,
          draft: firstDraft,
          screeningResult: outcome.result,
          exclusionReason: outcome.reason,
        });
      }
      return {
        queued: false,
        reason: enrichment.status,
        enrichment,
        decision,
        researchRecordId,
        websiteEvidence,
      };
    }

    // P3 第 2 层强约束：行业归类置信时，行业 priced 清单占一半选型位（4 选 2 等比）。
    const productIndustry = this.industryClassificationFor(firstDraft, {
      productRange: assessedCustomer?.productRange || customer?.productRange || '',
    });
    const productIndustryEntry = productIndustry.confident ? industryProductEntry(productIndustry.key) : null;
    const productIndustrySeries = productIndustryEntry ? [...(productIndustryEntry.priced || [])] : [];
    const productsWithImages = this.priceCatalog
      ? selectEmailProducts({
          recommendedProducts: firstDraft?.recommendedProducts || [],
          catalog: this.priceCatalog,
          limit: this.config.pricing?.maxEmailModels || 8,
          emailAssets: this.config.emailAssets,
          industrySeries: productIndustrySeries,
        })
      : [];
    // P3 零交集告警：行业清单与最终选品完全不相交（或清单在报价库无货）时记告警事件，
    // 不挡发送——先观察两周再决定是否升级为拦截。
    const industryHits = productIndustrySeries.filter((series) => (
      productsWithImages.some((product) => modelMatchesPrefix(product.model, series))
    )).length;
    const industryZeroIntersection = Boolean(productIndustrySeries.length) && industryHits === 0;
    if (industryZeroIntersection) {
      report('industry_products', `行业 ${productIndustry.label} 的推荐系列与最终选品零交集（告警，不挡发送）`, {
        industryKey: productIndustry.key,
        industrySeries: productIndustrySeries,
        selectedModels: productsWithImages.map((product) => product.model),
      });
    }
    if (this.priceCatalog && !this.priceCatalog.entries?.length) {
      const reason = `未排除：客户业务精准且联系人可用，但报价目录不可用，暂不发送。${this.priceCatalog.error || '报价目录没有有效型号。'}`;
      recordExclusion(this.marketing, customer, null, 'price_catalog_unavailable', reason, {
        qualificationReason: decision.reason,
        priceCatalogError: this.priceCatalog.error || 'empty',
      });
      if (auditWritable) {
        await this.feishu.updateResearchRecord(researchRecordId, {
          customer: assessedCustomer, contacts, enrichment, websiteEvidence, decision, draft: firstDraft,
          screeningResult: '营销目标·待补全', exclusionReason: reason,
        });
      } else {
        this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
          recordId: '', status: 'archive_pending', error: archivePendingReason || '飞书建档待补写',
        });
      }
      return { queued: false, reason: 'price_catalog_unavailable', enrichment, decision, researchRecordId, websiteEvidence };
    }
    const missingProductImages = productsWithImages.filter((product) => !product.imageAvailable);
    if (this.priceCatalog && missingProductImages.length) {
      const missingModels = missingProductImages.map((product) => product.model).join(', ');
      const reason = `未排除：客户业务精准且联系人可用，但报价型号缺少对应的具体产品图，暂不发送。待补充型号：${missingModels}。图片不能用系列横幅或分类代表图代替。`;
      recordExclusion(this.marketing, customer, null, 'product_images_missing', reason, {
        qualificationReason: decision.reason,
        missingModels: missingProductImages.map((product) => product.model),
        matchedModels: productsWithImages.filter((product) => product.imageAvailable).map((product) => product.model),
      });
      if (auditWritable) {
        await this.feishu.updateResearchRecord(researchRecordId, {
          customer: assessedCustomer, contacts, enrichment, websiteEvidence, decision, draft: firstDraft,
          screeningResult: '营销目标·待补全', exclusionReason: reason,
        });
      } else {
        this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
          recordId: '', status: 'archive_pending', error: archivePendingReason || '飞书建档待补写',
        });
      }
      return {
        queued: false,
        reason: 'product_images_missing',
        missingModels: missingProductImages.map((product) => product.model),
        pricedProducts: productsWithImages,
        enrichment,
        decision,
        researchRecordId,
        websiteEvidence,
      };
    }
    // AI 线索型号门槛（2026-10-30 拍板）：≥3 即可发（报价卡少两行但能发）；孚盟保持 MIN_EMAIL_MODELS=6 不变。
    const minEmailModels = aiLead ? 3 : MIN_EMAIL_MODELS;
    if (this.priceCatalog && productsWithImages.length < minEmailModels) {
      const reason = `未排除：客户业务精准且联系人可用，但 AI 推荐只匹配到 ${productsWithImages.length} 个型号，少于首封邮件要求的 ${minEmailModels}-${this.config.pricing?.maxEmailModels || 8} 个型号，暂不发送。`;
      recordExclusion(this.marketing, customer, null, 'price_models_insufficient', reason, {
        recommendedProducts: firstDraft?.recommendedProducts || [],
        matchedModels: productsWithImages.map((product) => product.model),
      });
      if (auditWritable) {
        await this.feishu.updateResearchRecord(researchRecordId, {
          customer: assessedCustomer, contacts, enrichment, websiteEvidence, decision, draft: firstDraft,
          screeningResult: '营销目标·待补全', exclusionReason: reason,
        });
      } else {
        this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
          recordId: '', status: 'archive_pending', error: archivePendingReason || '飞书建档待补写',
        });
      }
      return {
        queued: false,
        reason: 'price_models_insufficient',
        enrichment,
        decision,
        researchRecordId,
        websiteEvidence,
        pricedProducts: productsWithImages,
      };
    }
    const queuedJobs = [];
    const excluded = [];
    const contactOutcomes = [];
    // P03：同一家公司的联系人串行排期。基数取"库里该公司已在队列里的封数"，
    // 这样跨批次也不会重新从 0 开始，避免第二天又把 5 个人挤在一起。
    const companyQueuedBase = this.marketing.countQueuedForCustomer?.(customer.id) || 0;
    const companySerialOffsets = new Map();
    report('email_generation', '正在生成、质检并排期联系人邮件', { contactCount: candidates.length });
    for (const [index, candidate] of candidates.entries()) {
      if (!this.marketing.canContact({
        customerId: customer.id,
        recipient: candidate.contact.email,
        cooldownDays: this.config.marketing.companyCooldownDays,
        companyEmailLimit: COMPANY_EMAIL_LIMIT,
      })) {
        excluded.push({ candidate, reason: 'duplicate_or_company_limit' });
        contactOutcomes.push({ email: candidate.contact.email, status: '未入队', reason: '邮箱已营销过或公司已达到 5 个联系人上限' });
        continue;
      }

      if (this.deliverabilityGate?.config?.enabled !== false) {
        const gate = await this.deliverabilityGate.assess(candidate.contact.email, {
          emailVerified: candidate.emailVerified,
        });
        if (!gate.allowed) {
          const reasonMap = {
            invalid_email: '邮箱格式无效',
            mx_missing: '邮箱域名没有 MX 记录（域名无法收信）',
            domain_bounce_history: '该域名历史硬退且从未送达过',
            domain_bounce_rate: '该域名历史硬退占比过高',
          };
          const reason = `邮箱可投递性门槛未通过：${gate.reasons.map((code) => reasonMap[code] || code).join('；')}`;
          excluded.push({ candidate, reason: 'email_deliverability_rejected', gate });
          contactOutcomes.push({ email: candidate.contact.email, status: '未入队', reason });
          continue;
        }
      }

      const candidateEnrichment = {
        ...enrichment,
        contact: candidate.contact,
        person: candidate.person,
        emailVerified: candidate.emailVerified,
        source: candidate.source,
        changes: candidate.changes,
        writebackApplied: candidate.writebackApplied,
        writebackError: candidate.writebackError || '',
      };
      let bundle;
      try {
        bundle = index === 0
          ? { ...(firstBundle || {}), draft: firstDraft }
          : await this.drafts.generateFromData({
              customer: assessedCustomer,
              contact: candidate.contact,
              researchWebsite,
              websiteEvidence,
              qualificationDecision: decision,
              organizationEvidence: enrichment.organization,
              subjectVariant: this.subjectVariantFor(customer.id),
            });
      } catch (error) {
        const reason = `AI 邮件生成失败：${error.message}`;
        excluded.push({ candidate, reason: 'draft_generation_failed' });
        contactOutcomes.push({ email: candidate.contact.email, status: '未入队', reason });
        continue;
      }
      // 决定 1 方案 A：人工审核页标注"公司匹配存疑/待补全"（riskFlags 在审核页显示为黄色提示）
      if (companyMismatchReview) {
        bundle.draft = {
          ...bundle.draft,
          riskFlags: [...(bundle.draft.riskFlags || []),
            '公司匹配存疑/待补全：Apollo 尚未匹配到正确公司及已验证关键联系人，人工审核确认后放行'],
        };
      }
      // 自动审核开关（2026-11-14 拍板："全部自动审核发送，通过的发送，没通过的我来人工审核"，
      // 审核范围维持现状——只有被拦的进人工）：开=质检未过的进人工队列（needs_attention）由人工处理，
      // 质检全过且无风险标记的自动排队发送；关=回到现状（质检未过直接排除补全、AI 线索 100% 强制人工审）。
      const autoApproveEnabled = this.config.marketing.reviewAutoApprove === true;
      const quality = draftQuality({
        enrichment: candidateEnrichment,
        draft: bundle.draft,
        autoApproveScore: this.config.marketing.autoApproveScore,
        showPrices: this.config.marketing.emailPricesVisible === true,
        contentGuardEnabled: this.config.marketing.outboxContentGuardEnabled !== false,
        customer: { ...assessedCustomer, contactName: candidate.contact?.name || '' },
        // AI 线索豁免②（2026-10-30 拍板）：score 自动放行门槛对 AI 无意义，资格自评降为提示不拦，
        // 只看内容 issues（价格/国家词/中文等出箱守卫照拦不误）。自动审核开关只改路由，不改质检口径。
        forceManualReview: aiLead,
        // 孚盟增强流程（2026-11-11 拍板）：资格判不出/证据不足的，两条资格类 issues 降为 warnings 放行。
        relaxQualification: enhancedFlow && decision.qualified !== true,
      });
      // AI 线索质检口径：内容 issues 一票拦；孚盟客户保持原 approved（issues+分数）口径。
      const qualityBlocked = aiLead ? quality.issues.length > 0 : !quality.approved;
      if (qualityBlocked && !autoApproveEnabled) {
        // 自动审核关闭（现状）：质检未过直接排除，系统继续补全。
        const reason = `联系人或邮件质检未通过：${quality.issues.join('；')}`;
        excluded.push({ candidate, reason: 'contact_quality_failed', quality });
        contactOutcomes.push({ email: candidate.contact.email, status: '未入队', reason });
        continue;
      }
      const feishuRecordId = researchRecordId;
      const customerCountryCode = resolveCountryCode(
        assessedCustomer.country,
        assessedCustomer.countryCode || enrichment.organization?.countryCode,
      );
      const organizationCountryCode = resolveCountryCode(
        enrichment.organization?.country,
        enrichment.organization?.countryCode,
      );
      const organizationLocation = !organizationCountryCode || organizationCountryCode === customerCountryCode
        ? { state: enrichment.organization?.state, city: enrichment.organization?.city }
        : {};
      const timeZone = resolveTimeZone(
        assessedCustomer.country,
        customerCountryCode,
        organizationLocation,
      );
      if (!timeZone) {
        const reason = '客户国家无法匹配可靠时区，暂不发送，等待补充国家信息。';
        excluded.push({ candidate, reason: 'timezone_missing' });
        contactOutcomes.push({ email: candidate.contact.email, status: '未入队', reason });
        continue;
      }
      const jitterMinutes = [...String(customer.id + candidate.contact.email)].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 45;
      const serialIndex = companyQueuedBase + (companySerialOffsets.get(customer.id) || 0);
      const scheduledAt = this.scheduleCompanyContact({
        timeZone, jitterMinutes, serialIndex,
      });
      const unsubscribeUrl = this.unsubscribe.urlFor(candidate.contact.email);
      const htmlContent = buildFirstTouchEmailHtml({
        body: bundle.draft.emailBody,
        sales: this.config.sales,
        customer: assessedCustomer,
        contact: candidate.contact,
        pricedProducts: productsWithImages,
        priceListDate: this.priceCatalog?.generatedDate || '',
        unsubscribeUrl,
        region: bundle.draft.region || firstDraft?.region || '',
        showPrices: this.config.marketing.emailPricesVisible === true,
      });
      const textContent = buildFirstTouchEmailText({
        body: bundle.draft.emailBody,
        sales: this.config.sales,
        customer: assessedCustomer,
        contact: candidate.contact,
        pricedProducts: productsWithImages,
        priceListDate: this.priceCatalog?.generatedDate || '',
        unsubscribeUrl,
        region: bundle.draft.region || firstDraft?.region || '',
        showPrices: this.config.marketing.emailPricesVisible === true,
      });
      // A2/A4 第 1 层：行业归类（纯记账）。同一结果兼作敏感行业的发送闸门。
      // 与第 2/3 层共用同一套判定输入，保证"推荐了哪行业的货"和"报表记成哪个行业"一致。
      const industryClassification = this.industryClassificationFor(bundle.draft, {
        productRange: assessedCustomer?.productRange || customer?.productRange || '',
      });
      if (this.autoSendingBlockedFor(industryClassification.key)) {
        const reason = `行业 ${industryClassification.label} 已排除自动发送（合规）`;
        excluded.push({ candidate, reason: 'industry_excluded' });
        contactOutcomes.push({ email: candidate.contact.email, status: '未入队', reason });
        continue;
      }
      // 批量审核 B（2026-10-27）：格式推断邮箱有同域佐证（needsReview=false）才自动排队，
      // 纯盲猜进 needs_attention 人工审；前置分 <40 的客户（prescore.unqualified）一律人工审后再发。
      // 决定 1 方案 A（2026-10-31）：company_mismatch 一律进人工审，人工确认公司匹配后再放行。
      // 孚盟增强流程（2026-11-11 拍板）：prescore 前置分不足（<40）不再强制人工——
      // 资格判定已放宽到"证据部分契合就放行"，prescore.unqualified 不再单独卡人工审。
      // 自动审核开（2026-11-14 拍板）：没通过的（质检未过/风险标记）进人工队列由人工处理，
      // 通过的自动排队发送，AI 线索不再 100% 强制人工；自动审核关：AI 线索维持 2026-10-30
      // 拍板 100% 强制人工审（ai_lead_manual_review），质检过了也不自动放行。
      const needsReview = qualityBlocked || (aiLead && !autoApproveEnabled) || companyMismatchReview
        || Boolean(candidate.needsReview)
        || (!enhancedFlow && Boolean(enrichment.prescore?.unqualified));
      const result = this.marketing.enqueue({
        customerId: customer.id,
        contactId: candidate.contact.id,
        companyName: customer.companyName,
        contactName: candidate.contact.name,
        email: candidate.contact.email,
        country: assessedCustomer.country,
        timeZone,
        subject: bundle.draft.emailSubject,
        htmlContent,
        textContent,
        status: needsReview ? 'needs_attention' : 'queued',
        score: quality.score,
        scheduledAt,
        apollo: {
          organizationId: enrichment.organization?.id,
          personId: candidate.person?.id,
          confidence: enrichment.confidence,
          emailVerified: candidate.emailVerified,
        },
        draft: { ...bundle.draft, pricing: { priceListDate: this.priceCatalog?.generatedDate || '', products: productsWithImages } },
        writeback: { applied: candidate.writebackApplied, changes: candidate.changes },
        feishuRecordId,
        researchSource: completion ? 'completion' : 'new',
        subjectVariant: this.subjectVariantFor(customer.id),
        industryKey: industryClassification.key,
        customerType: bundle.draft.customerType || '',
      });
      // P3 零交集告警：记在任务事件里，便于两周后按事件名统计命中率。
      if (industryZeroIntersection && result.created) {
        this.marketing.addEvent?.(
          result.job.id,
          'industry_products_zero_intersection',
          `${productIndustry.key}（${productIndustrySeries.join('/')}）与选品零交集`,
        );
      }
      // AI 线索标记：审核页/邮件状态页可见。自动审核关（10-30 拍板）或质检/风险未过 → 人工审；
      // 自动审核开且全过 → 自动放行也留痕，方便审计"这条为什么没经人工"。
      if (aiLead && result.created) {
        this.marketing.addEvent?.(
          result.job.id,
          needsReview ? 'ai_lead_manual_review' : 'ai_lead_auto_review_passed',
          needsReview
            ? (autoApproveEnabled
              ? 'AI 获客线索（影子客户通道），自动审核未全过，转人工审核后放行'
              : 'AI 获客线索（影子客户通道），按拍板 100% 人工审核后放行')
            : 'AI 获客线索（影子客户通道），自动审核通过，自动进入发送排期',
        );
      }
      // 自动审核开：质检未过不再静默排除，落 needs_attention 时留"没通过的我来人工审核"依据。
      if (qualityBlocked && autoApproveEnabled && result.created) {
        this.marketing.addEvent?.(
          result.job.id,
          'quality_blocked_manual_review',
          `自动审核未通过，转人工审核：${quality.issues.join('；') || '质检未达自动放行标准（分数/来源不足）'}`,
        );
      }
      queuedJobs.push({ ...result, quality, feishuRecordId, contact: candidate.contact });
      contactOutcomes.push({
        email: candidate.contact.email,
        status: needsReview ? '待人工检查' : '已排队',
        reason: `关联公司记录 ${feishuRecordId}${needsReview ? '（需人工审核后放行）' : ''}`,
      });
      // 只有真正入队才推进公司内的序号
      companySerialOffsets.set(customer.id, (companySerialOffsets.get(customer.id) || 0) + 1);
    }

    const queued = queuedJobs.length > 0;
    report('queue_verification', queued ? `已生成 ${queuedJobs.length} 封邮件，正在完成飞书记录` : '没有邮件通过质检，正在记录待补全原因', {
      queuedCount: queuedJobs.length,
      excludedCount: excluded.length,
    });
    const finalExclusionReason = queued
      ? ''
      : `未排除：客户业务精准，但尚未找到通过联系人、邮箱和邮件质检的收件人，系统继续补全。当前问题：${[
          ...new Set(contactOutcomes.map((item) => item.reason).filter(Boolean)),
        ].join('；') || '无可用联系人'}`;
    if (!queued) {
      recordExclusion(this.marketing, customer, null, 'contact_quality_failed', finalExclusionReason, {
        contactOutcomes,
        qualificationReason: decision.reason,
      });
    }
    if (auditWritable) {
      try {
        await this.feishu.updateResearchRecord(researchRecordId, {
          customer: assessedCustomer,
          contacts,
          enrichment,
          websiteEvidence,
          decision,
          draft: firstDraft,
          contactOutcomes,
          screeningResult: queued ? '已进入营销队列' : '营销目标·待补全',
          exclusionReason: finalExclusionReason,
        });
        this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
          recordId: researchRecordId, status: 'synced',
        });
      } catch (error) {
        // 方案 B：终版回写失败不再阻断入队/返回，只标记待补写。
        this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
          recordId: researchRecordId, status: 'archive_pending', error: error.message,
        });
        console.warn(`[feishu-archive] 终版回写失败，标记待补写：${error.message}`);
      }
    } else if (enrichment.runId) {
      this.marketing.attachEnrichmentFeishuRecord?.(enrichment.runId, {
        recordId: '', status: 'archive_pending', error: archivePendingReason || '飞书建档待补写',
      });
    }
    return {
      queued: queuedJobs.length > 0,
      queuedCount: queuedJobs.length,
      excludedCount: excluded.length,
      quality: queuedJobs[0]?.quality || excluded[0]?.quality,
      enrichment,
      decision,
      researchRecordId,
      feishuRecordId: queuedJobs[0]?.feishuRecordId || '',
      jobs: queuedJobs,
      excluded,
      ...(queuedJobs[0] || {}),
    };
  }

  async verifyCompletionWriteback(customer, enrichment) {
    if ((enrichment.contactCandidates || []).some((item) => item.writebackError)) return false;
    if (!(enrichment.changes || []).length) return true;
    const [saved, contacts] = await Promise.all([
      this.fumeng.getCustomer(customer.id), this.fumeng.listContacts(customer.id),
    ]);
    const fields = { contName: 'name', mailAddress: 'email', linkedin: 'linkedin', remarks: 'remarks' };
    return enrichment.changes.every((change) => {
      if (change.entity === 'customer') return change.field === 'web' && normalizeDomain(saved.website) === normalizeDomain(change.value);
      if (change.field === 'create') return contacts.some((c) => clean(c.email).toLowerCase() === clean(change.value).toLowerCase());
      const contact = contacts.find((c) => String(c.id) === String(change.id));
      return contact && fields[change.field] && clean(contact[fields[change.field]]) === clean(change.value);
    });
  }

  async queueManualDraft({ customer, contact, draft, feishuRecordId }) {
    if (this.config.marketing.controlledSendEnabled &&
      this.marketing.findLatestJob?.({ customerId: customer.id, recipient: contact.email })) {
      throw new AppError('该联系人已有营销任务，请人工核对历史记录，不自动重排', {
        status: 409, code: 'CONTROLLED_DUPLICATE_JOB',
      });
    }
    const timeZone = resolveTimeZone(customer.country, customer.countryCode);
    if (!timeZone) {
      throw new AppError('邮件暂未排队：客户国家无法匹配可靠时区，请先补充国家信息', {
        status: 422,
        code: 'TIMEZONE_MISSING',
      });
    }
    const jitterMinutes = [...String(customer.id)].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 45;
    const scheduledAt = nextSendTime({
      timeZone,
      startHour: this.config.marketing.sendWindowStartHour,
      endHour: this.config.marketing.sendWindowEndHour,
      jitterMinutes,
    });
    // P3：人工路径同样走行业配额（与自动路径同一套判定输入）。
    const manualIndustry = this.industryClassificationFor(draft, { productRange: customer?.productRange || '' });
    const manualIndustryEntry = manualIndustry.confident ? industryProductEntry(manualIndustry.key) : null;
    const productsWithImages = this.priceCatalog
      ? selectEmailProducts({
          recommendedProducts: draft.recommendedProducts || [],
          catalog: this.priceCatalog,
          limit: this.config.pricing?.maxEmailModels || 8,
          emailAssets: this.config.emailAssets,
          industrySeries: manualIndustryEntry ? [...(manualIndustryEntry.priced || [])] : [],
        })
      : [];
    if (this.priceCatalog && productsWithImages.some((product) => !product.imageAvailable)) {
      throw new AppError('邮件暂未排队：报价型号缺少对应的具体产品图，请先补充型号图片', {
        status: 422,
        code: 'PRODUCT_IMAGES_MISSING',
        details: { missingModels: productsWithImages.filter((product) => !product.imageAvailable).map((product) => product.model) },
      });
    }
    const unsubscribeUrl = this.unsubscribe.urlFor(contact.email);
    const htmlContent = buildFirstTouchEmailHtml({
      body: draft.emailBody,
      sales: this.config.sales,
      customer,
      contact,
      pricedProducts: productsWithImages,
      priceListDate: this.priceCatalog?.generatedDate || '',
      unsubscribeUrl,
      region: draft.region || '',
      showPrices: this.config.marketing.emailPricesVisible === true,
    });
    const textContent = buildFirstTouchEmailText({
      body: draft.emailBody,
      sales: this.config.sales,
      customer,
      contact,
      pricedProducts: productsWithImages,
      priceListDate: this.priceCatalog?.generatedDate || '',
      unsubscribeUrl,
      region: draft.region || '',
      showPrices: this.config.marketing.emailPricesVisible === true,
    });
    const existing = this.marketing.findLatestJob?.({ customerId: customer.id, recipient: contact.email });
    if (existing) {
      return {
        created: false,
        job: this.marketing.attachFeishuRecord(existing.id, {
          recordId: feishuRecordId,
          subject: draft.emailSubject,
          htmlContent,
          textContent,
          scheduledAt,
          status: 'queued',
        }),
      };
    }
    return this.marketing.enqueue({
      customerId: customer.id,
      contactId: contact.id,
      companyName: customer.companyName,
      contactName: contact.name,
      email: contact.email,
      country: customer.country,
      timeZone,
      subject: draft.emailSubject,
      htmlContent,
      textContent,
      status: 'queued',
      score: 0,
      scheduledAt,
      draft: { ...draft, pricing: { priceListDate: this.priceCatalog?.generatedDate || '', products: productsWithImages } },
      feishuRecordId,
      // A2/A4 第 1 层：行业记账。人工路径不执行行业排除闸门——那是针对自动发送的限制。
      industryKey: manualIndustry.key,
      customerType: draft.customerType || '',
    });
  }

  getSecondTouchCandidates({ now = new Date() } = {}) {
    if (!this.delivery?.listOpenedRecipients || !this.marketing?.findJobByMessageId) return [];
    const current = new Date(now);
    const candidates = [];
    for (const engagement of this.delivery.listOpenedRecipients({ limit: 10_000 })) {
      const firstJob = this.marketing.findJobByMessageId(engagement.messageId, engagement.accountId);
      if (!firstJob || firstJob.campaign !== 'initial_outreach_v1' || firstJob.status !== 'sent') continue;
      if (this.marketing.isSuppressed?.(firstJob.email)) continue;
      const eligibleAt = secondTouchEligibleAt(firstJob.sentAt, engagement.openCount, this.config.marketing);
      if (!eligibleAt || eligibleAt > current) continue;
      const existing = this.marketing.findCampaignJob?.({
        campaign: SECOND_TOUCH_CAMPAIGN,
        customerId: firstJob.customerId,
        recipient: firstJob.email,
      }) || null;
      candidates.push({ engagement, firstJob, eligibleAt: eligibleAt.toISOString(), existing });
    }
    candidates.sort((left, right) => (
      right.engagement.openCount - left.engagement.openCount ||
      left.eligibleAt.localeCompare(right.eligibleAt) ||
      right.engagement.lastOpenAt.localeCompare(left.engagement.lastOpenAt)
    ));
    const selected = [];
    const companyCounts = new Map();
    const maxPerCompany = Number(this.config.marketing.secondTouchMaxContactsPerCompany || 2);
    for (const candidate of candidates) {
      const companyKey = candidate.firstJob.customerId || candidate.firstJob.companyName;
      const count = companyCounts.get(companyKey) || 0;
      if (count >= maxPerCompany) continue;
      companyCounts.set(companyKey, count + 1);
      selected.push(candidate);
    }
    return selected;
  }

  getSecondTouchDashboard({ now = new Date() } = {}) {
    const summary = this.marketing.getCampaignSummary?.(SECOND_TOUCH_CAMPAIGN) || {
      total: 0, queued: 0, sent: 0, failed: 0, byStatus: {},
    };
    const candidates = this.getSecondTouchCandidates({ now });
    const pilotLimit = Number(this.config.marketing.secondTouchPilotLimit || 50);
    return {
      enabled: this.config.marketing.secondTouchEnabled === true,
      campaign: SECOND_TOUCH_CAMPAIGN,
      pilotLimit,
      eligible: candidates.length,
      readyToQueue: candidates.filter((candidate) => !candidate.existing).length,
      queued: summary.queued,
      sent: summary.sent,
      failed: summary.failed,
      total: summary.total,
      remainingPilot: Math.max(pilotLimit - summary.total, 0),
    };
  }

  getSecondTouchProducts(firstJob) {
    const storedProducts = (firstJob.draft?.pricing?.products || []).slice(0, 4);
    let products = storedProducts;
    if (this.priceCatalog?.entries?.length) {
      const imageByModel = new Map(storedProducts.map((product) => [clean(product.model).toUpperCase(), product]));
      products = selectPricedModels({
        recommendedProducts: storedProducts.map((product) => ({
          name: product.model,
          reason: product.recommendation || '',
        })),
        catalog: this.priceCatalog,
        limit: 4,
      }).map((product) => {
        const stored = imageByModel.get(clean(product.model).toUpperCase()) || {};
        return {
          ...product,
          imageUrl: stored.imageUrl || '',
          imageLabel: stored.imageLabel || '',
          imagePath: stored.imagePath || '',
          imageAvailable: Boolean(stored.imageAvailable),
          imageSource: stored.imageSource || '',
          missingReason: stored.missingReason || '',
        };
      });
    }
    return products.filter((product) => (
      clean(product.currency).toUpperCase() === 'USD' &&
      product.imageAvailable &&
      ACCEPTED_PRODUCT_IMAGE_SOURCES.has(product.imageSource)
    )).slice(0, 4);
  }

  queueSecondTouch({ now = new Date(), limit } = {}) {
    const dashboard = this.getSecondTouchDashboard({ now });
    if (!dashboard.enabled) return { ...dashboard, created: 0, skipped: 'second_touch_disabled', jobs: [] };
    const safeLimit = Math.min(
      Math.max(Number(limit) || dashboard.pilotLimit, 1),
      dashboard.remainingPilot,
    );
    const jobs = [];
    const skipped = [];
    let refreshed = 0;
    const candidates = this.getSecondTouchCandidates({ now });
    for (const candidate of candidates) {
      const { engagement, firstJob } = candidate;
      const products = this.getSecondTouchProducts(firstJob);
      if (products.length < 4) {
        skipped.push({ firstJobId: firstJob.id, reason: 'four_product_images_required' });
        continue;
      }
      const customer = {
        companyName: firstJob.companyName,
        country: firstJob.country,
        countryEnglish: firstJob.draft?.country,
        industry: firstJob.draft?.industry,
      };
      const contact = { name: firstJob.contactName, email: firstJob.email };
      const jitterMinutes = [...String(firstJob.customerId + firstJob.email)]
        .reduce((sum, character) => sum + character.charCodeAt(0), 0) % 45;
      const scheduledAt = nextSendTime({
        from: new Date(Math.max(new Date(now).getTime(), new Date(candidate.eligibleAt).getTime())),
        timeZone: firstJob.timeZone,
        startHour: this.config.marketing.sendWindowStartHour,
        endHour: this.config.marketing.sendWindowEndHour,
        jitterMinutes,
      });
      if (!scheduledAt) {
        skipped.push({ firstJobId: firstJob.id, reason: 'timezone_missing' });
        continue;
      }
      // B4：二轮沿用首封的变体，保证同一收件人全流程口径一致。
      const subject = buildSecondTouchSubject({ customer, variant: firstJob.subjectVariant });
      // P2 出箱兜底：跟进邮件的唯一自由文本是行业标签，出现国家词即跳过排队转人工（不猜改写）。
      const followupCountryHit = this.config.marketing.outboxContentGuardEnabled !== false
        ? detectCountryMention(`${subject} ${customer.companyName} ${firstJob.draft?.industry || ''} ${customer.industry || ''}`, customer)
        : '';
      if (followupCountryHit) {
        skipped.push({ firstJobId: firstJob.id, reason: `outbox_country_guard:${followupCountryHit}` });
        continue;
      }
      const templateInput = {
        sales: this.config.sales,
        customer,
        contact,
        draft: firstJob.draft,
        pricedProducts: products,
        priceListDate: this.priceCatalog?.generatedDate || firstJob.draft?.pricing?.priceListDate || '',
        unsubscribeUrl: this.unsubscribe.urlFor(firstJob.email),
        showPrices: this.config.marketing.emailPricesVisible === true,
      };
      const secondTouchDraft = {
        ...firstJob.draft,
        touchNumber: 2,
        sourceJobId: firstJob.id,
        sourceOpenCount: engagement.openCount,
        pricing: {
          ...(firstJob.draft?.pricing || {}),
          priceListDate: this.priceCatalog?.generatedDate || firstJob.draft?.pricing?.priceListDate || '',
          products,
        },
      };
      if (candidate.existing) {
        const htmlContent = buildSecondTouchEmailHtml(templateInput);
        const textContent = buildSecondTouchEmailText(templateInput);
        const contentChanged = candidate.existing.subject !== subject ||
          normalizeVolatileTokens(candidate.existing.htmlContent) !== normalizeVolatileTokens(htmlContent) ||
          normalizeVolatileTokens(candidate.existing.textContent) !== normalizeVolatileTokens(textContent) ||
          JSON.stringify(candidate.existing.draft) !== JSON.stringify(secondTouchDraft);
        const updated = contentChanged
          ? this.marketing.updateQueuedContent?.(candidate.existing.id, {
              subject, htmlContent, textContent, draft: secondTouchDraft,
            })
          : null;
        if (updated) refreshed += 1;
        continue;
      }
      if (jobs.length >= safeLimit) continue;
      // A2/A4：二轮继承首封的行业标签；若首封行业已被排除则不再跟进。
      const secondTouchIndustryKey = firstJob.industryKey || this.industryClassificationFor(firstJob.draft || {}).key;
      if (this.autoSendingBlockedFor(secondTouchIndustryKey)) continue;
      const result = this.marketing.enqueue({
        campaign: SECOND_TOUCH_CAMPAIGN,
        customerId: firstJob.customerId,
        contactId: firstJob.contactId,
        companyName: firstJob.companyName,
        contactName: firstJob.contactName,
        email: firstJob.email,
        country: firstJob.country,
        timeZone: firstJob.timeZone,
        subject,
        htmlContent: buildSecondTouchEmailHtml(templateInput),
        textContent: buildSecondTouchEmailText(templateInput),
        status: 'queued',
        score: firstJob.score,
        scheduledAt,
        apollo: firstJob.apollo,
        draft: secondTouchDraft,
        writeback: firstJob.writeback,
        feishuRecordId: firstJob.feishuRecordId,
        subjectVariant: firstJob.subjectVariant || this.subjectVariantFor(firstJob.customerId),
        industryKey: secondTouchIndustryKey,
        customerType: firstJob.customerType || '',
      });
      if (result.created) jobs.push({
        id: result.job.id,
        campaign: result.job.campaign,
        customerId: result.job.customerId,
        scheduledAt: result.job.scheduledAt,
      });
    }
    const updated = this.getSecondTouchDashboard({ now });
    return {
      ...updated,
      created: jobs.length,
      refreshed,
      jobs,
      skipped,
      ...(!safeLimit && !refreshed ? { skippedReason: 'pilot_limit_reached' } : {}),
    };
  }

  /** 第三轮候选：从二轮已发名单派生——满 N 个工作日、未回复（不在抑制名单）、未发过三轮。 */
  getThirdTouchCandidates({ now = new Date() } = {}) {
    if (!this.marketing?.listCampaignJobs) return [];
    const current = new Date(now);
    const candidates = [];
    for (const secondJob of this.marketing.listCampaignJobs(SECOND_TOUCH_CAMPAIGN, { status: 'sent' })) {
      if (this.marketing.isSuppressed?.(secondJob.email)) continue;
      const eligibleAt = thirdTouchEligibleAt(secondJob.sentAt, this.config.marketing);
      if (!eligibleAt || eligibleAt > current) continue;
      const existing = this.marketing.findCampaignJob?.({
        campaign: THIRD_TOUCH_CAMPAIGN,
        customerId: secondJob.customerId,
        recipient: secondJob.email,
      }) || null;
      candidates.push({ secondJob, eligibleAt: eligibleAt.toISOString(), existing });
    }
    candidates.sort((left, right) => (
      left.eligibleAt.localeCompare(right.eligibleAt) ||
      String(left.secondJob.sentAt || '').localeCompare(String(right.secondJob.sentAt || ''))
    ));
    const selected = [];
    const companyCounts = new Map();
    const maxPerCompany = Number(this.config.marketing.thirdTouchMaxContactsPerCompany || 2);
    for (const candidate of candidates) {
      const companyKey = candidate.secondJob.customerId || candidate.secondJob.companyName;
      const count = companyCounts.get(companyKey) || 0;
      if (count >= maxPerCompany) continue;
      companyCounts.set(companyKey, count + 1);
      selected.push(candidate);
    }
    return selected;
  }

  getThirdTouchDashboard({ now = new Date() } = {}) {
    const summary = this.marketing.getCampaignSummary?.(THIRD_TOUCH_CAMPAIGN) || {
      total: 0, queued: 0, sent: 0, failed: 0, byStatus: {},
    };
    const candidates = this.getThirdTouchCandidates({ now });
    const pilotLimit = Number(this.config.marketing.thirdTouchPilotLimit || 50);
    return {
      enabled: this.config.marketing.thirdTouchEnabled === true,
      campaign: THIRD_TOUCH_CAMPAIGN,
      pilotLimit,
      eligible: candidates.length,
      readyToQueue: candidates.filter((candidate) => !candidate.existing).length,
      queued: summary.queued,
      sent: summary.sent,
      failed: summary.failed,
      total: summary.total,
      remainingPilot: Math.max(pilotLimit - summary.total, 0),
    };
  }

  /** 第三轮排队：3 封封顶（首封+2 轮跟进），内容沿用二轮版式微调（touchNumber=3）。 */
  queueThirdTouch({ now = new Date(), limit } = {}) {
    const dashboard = this.getThirdTouchDashboard({ now });
    if (!dashboard.enabled) return { ...dashboard, created: 0, skipped: 'third_touch_disabled', jobs: [] };
    const safeLimit = Math.min(
      Math.max(Number(limit) || dashboard.pilotLimit, 1),
      dashboard.remainingPilot,
    );
    const jobs = [];
    const skipped = [];
    let refreshed = 0;
    const candidates = this.getThirdTouchCandidates({ now });
    for (const candidate of candidates) {
      const { secondJob } = candidate;
      // 第三轮沿用二轮的推荐型号，客户看到的还是同一份 shortlist。
      const products = (secondJob.draft?.pricing?.products || []).slice(0, 4);
      if (products.length < 4) {
        skipped.push({ secondJobId: secondJob.id, reason: 'four_product_images_required' });
        continue;
      }
      const customer = {
        companyName: secondJob.companyName,
        country: secondJob.country,
        countryEnglish: secondJob.draft?.country,
        industry: secondJob.draft?.industry,
      };
      const contact = { name: secondJob.contactName, email: secondJob.email };
      const jitterMinutes = [...String(secondJob.customerId + secondJob.email)]
        .reduce((sum, character) => sum + character.charCodeAt(0), 0) % 45;
      const scheduledAt = nextSendTime({
        from: new Date(Math.max(new Date(now).getTime(), new Date(candidate.eligibleAt).getTime())),
        timeZone: secondJob.timeZone,
        startHour: this.config.marketing.sendWindowStartHour,
        endHour: this.config.marketing.sendWindowEndHour,
        jitterMinutes,
      });
      if (!scheduledAt) {
        skipped.push({ secondJobId: secondJob.id, reason: 'timezone_missing' });
        continue;
      }
      const subject = buildThirdTouchSubject({ customer });
      // P2 出箱兜底：同二轮，行业标签出现国家词即跳过排队转人工。
      const thirdCountryHit = this.config.marketing.outboxContentGuardEnabled !== false
        ? detectCountryMention(`${subject} ${customer.companyName} ${secondJob.draft?.industry || ''} ${customer.industry || ''}`, customer)
        : '';
      if (thirdCountryHit) {
        skipped.push({ secondJobId: secondJob.id, reason: `outbox_country_guard:${thirdCountryHit}` });
        continue;
      }
      const templateInput = {
        sales: this.config.sales,
        customer,
        contact,
        draft: secondJob.draft,
        pricedProducts: products,
        priceListDate: this.priceCatalog?.generatedDate || secondJob.draft?.pricing?.priceListDate || '',
        unsubscribeUrl: this.unsubscribe.urlFor(secondJob.email),
        touchNumber: 3,
        showPrices: this.config.marketing.emailPricesVisible === true,
      };
      const thirdTouchDraft = {
        ...secondJob.draft,
        touchNumber: 3,
        sourceJobId: secondJob.id,
        pricing: {
          ...(secondJob.draft?.pricing || {}),
          priceListDate: this.priceCatalog?.generatedDate || secondJob.draft?.pricing?.priceListDate || '',
          products,
        },
      };
      if (candidate.existing) {
        const htmlContent = buildSecondTouchEmailHtml(templateInput);
        const textContent = buildSecondTouchEmailText(templateInput);
        const contentChanged = candidate.existing.subject !== subject ||
          normalizeVolatileTokens(candidate.existing.htmlContent) !== normalizeVolatileTokens(htmlContent) ||
          normalizeVolatileTokens(candidate.existing.textContent) !== normalizeVolatileTokens(textContent) ||
          JSON.stringify(candidate.existing.draft) !== JSON.stringify(thirdTouchDraft);
        const updated = contentChanged
          ? this.marketing.updateQueuedContent?.(candidate.existing.id, {
              subject, htmlContent, textContent, draft: thirdTouchDraft,
            })
          : null;
        if (updated) refreshed += 1;
        continue;
      }
      if (jobs.length >= safeLimit) continue;
      const thirdTouchIndustryKey = secondJob.industryKey || this.industryClassificationFor(secondJob.draft || {}).key;
      if (this.autoSendingBlockedFor(thirdTouchIndustryKey)) continue;
      const result = this.marketing.enqueue({
        campaign: THIRD_TOUCH_CAMPAIGN,
        customerId: secondJob.customerId,
        contactId: secondJob.contactId,
        companyName: secondJob.companyName,
        contactName: secondJob.contactName,
        email: secondJob.email,
        country: secondJob.country,
        timeZone: secondJob.timeZone,
        subject,
        htmlContent: buildSecondTouchEmailHtml(templateInput),
        textContent: buildSecondTouchEmailText(templateInput),
        status: 'queued',
        score: secondJob.score,
        scheduledAt,
        apollo: secondJob.apollo,
        draft: thirdTouchDraft,
        writeback: secondJob.writeback,
        feishuRecordId: secondJob.feishuRecordId,
        subjectVariant: secondJob.subjectVariant || this.subjectVariantFor(secondJob.customerId),
        industryKey: thirdTouchIndustryKey,
        customerType: secondJob.customerType || '',
      });
      if (result.created) jobs.push({
        id: result.job.id,
        campaign: result.job.campaign,
        customerId: result.job.customerId,
        scheduledAt: result.job.scheduledAt,
      });
    }
    const updated = this.getThirdTouchDashboard({ now });
    return {
      ...updated,
      created: jobs.length,
      refreshed,
      jobs,
      skipped,
      ...(!safeLimit && !refreshed ? { skippedReason: 'pilot_limit_reached' } : {}),
    };
  }

  async sendDue({ limit = 10, now = new Date() } = {}) {
    const pilot = this.config.marketing.pilotSendEnabled === true;
    const controlled = this.config.marketing.controlledSendEnabled === true;
    if (controlled && (pilot || this.config.marketing.enabled !== false ||
      this.config.fumeng.writebackEnabled !== false ||
      this.config.marketing.researchEnabled !== false ||
      this.config.mailbox?.enabled !== false ||
      !Number.isFinite(Date.parse(this.config.marketing.controlledStartAt)) ||
      !Number.isInteger(this.config.marketing.controlledDailySendLimit) ||
      this.config.marketing.controlledDailySendLimit < 1 ||
      this.config.marketing.controlledDailySendLimit > 20)) {
      return { reserved: 0, sent: 0, failed: 0, cancelled: 0, skipped: 'controlled_safety_blocked', results: [] };
    }
    if (pilot && (this.config.marketing.enabled !== false ||
      this.config.fumeng.writebackEnabled !== false ||
      this.config.marketing.pilotApprovedJobIds?.length !== 1 ||
      this.config.marketing.pilotTestRecipients?.length !== 1 ||
      this.config.marketing.pilotDailySendLimit !== 1 ||
      !Number.isFinite(Date.parse(this.config.marketing.pilotStartAt)))) {
      return { reserved: 0, sent: 0, failed: 0, cancelled: 0, skipped: 'pilot_safety_blocked', results: [] };
    }
    if (this.config.marketing.enabled === false && !pilot && !controlled) {
      return { reserved: 0, sent: 0, failed: 0, cancelled: 0, skipped: 'marketing_disabled', results: [] };
    }
    if (!this.config.brevo.sendingEnabled) {
      return { reserved: 0, sent: 0, failed: 0, cancelled: 0, skipped: 'sending_disabled', results: [] };
    }
    // P05：退信熔断。试点/受控是定向验证，不受熔断影响。
    if (!pilot && !controlled && this.circuitBreaker.config.enabled) {
      const circuit = this.circuitBreaker.evaluate({ now });
      if (circuit.open) {
        return {
          reserved: 0, sent: 0, failed: 0, cancelled: 0, skipped: 'bounce_circuit_open',
          circuit: {
            reasons: circuit.reasons, sample: circuit.sample,
            hardBounceRate: Number(circuit.hardBounceRate.toFixed(4)),
            complaintRate: Number(circuit.complaintRate.toFixed(4)),
            stats: circuit.stats,
          },
          results: [],
        };
      }
    }
    let secondTouch = { created: 0, skipped: 'pilot_mode' };
    let thirdTouch = { created: 0, skipped: 'pilot_mode' };
    if (!pilot && !controlled) {
      try {
        secondTouch = this.queueSecondTouch({ now });
      } catch (error) {
        secondTouch = { created: 0, error: error.message };
      }
      try {
        thirdTouch = this.queueThirdTouch({ now });
      } catch (error) {
        thirdTouch = { created: 0, error: error.message };
      }
    }
    let accountId;
    try {
      accountId = (await this.brevo.checkAccess?.())?.accountId;
      if (!accountId) throw new Error('Brevo 账户身份未验证');
    } catch (error) {
      return {
        reserved: 0,
        sent: 0,
        failed: 0,
        cancelled: 0,
        skipped: 'brevo_access_blocked',
        error: error.message,
        results: [],
      };
    }
    const recovered = 0;
    const jobs = this.marketing.reserveDue({
      limit: pilot || controlled ? 1 : limit,
      dailyLimit: pilot ? this.config.marketing.pilotDailySendLimit || 1
        : controlled ? this.config.marketing.controlledDailySendLimit
          // P05：正式发送才套预热爬坡（老域名会自动落在最高档，实际等于不压制）
          : this.warmupDailyLimit(now),
      now,
      controlledStartAt: controlled ? this.config.marketing.controlledStartAt : '',
      formalStartAt: !pilot && !controlled ? this.config.marketing.formalSendStartAt : '',
      // 发送配额按源分账（2026-11-14 拍板 50:250）：孚盟 50 封/天、AI 获客 250 封/天，
      // 在全局限额（预热爬坡）内各自封顶；数字可在自动化设置里改。试点/受控发送不套配额。
      sourceLimits: pilot || controlled ? null : {
        fumeng: Number(this.config.marketing.fumengDailyEmailLimit) || 0,
        aiLead: Number(this.config.marketing.aiLeadDailyEmailLimit) || 0,
      },
      // P03：试点/受控发送要能一对一定向，不能被域名闸门挡住；正式发送才启用。
      domainCooldownMs: pilot || controlled ? 0 : Number(this.config.marketing.domainSendCooldownMs) || 0,
      isEligible: (job) => {
        if (pilot && (job.id !== this.config.marketing.pilotApprovedJobIds[0] ||
          !Number.isFinite(Date.parse(job.createdAt)) ||
          Date.parse(job.createdAt) < Date.parse(this.config.marketing.pilotStartAt) ||
          job.campaign !== 'pilot_internal_test' ||
          job.email !== this.config.marketing.pilotTestRecipients[0])) return false;
        if (controlled && !this.config.marketing.controlledAllowedRecipients?.includes(job.email)) return false;
        if (pilot) {
          return true;
        }
        return isInsideSendWindow(now, job.timeZone, {
          startHour: this.config.marketing.sendWindowStartHour,
          endHour: this.config.marketing.sendWindowEndHour,
        });
      },
    });
    const results = [];
    for (const [index, job] of jobs.entries()) {
      try {
        if (this.marketing.isSuppressed(job.email)) {
          results.push({ id: job.id, status: 'cancelled', reason: 'suppressed' });
          this.marketing.markCancelled(job.id, 'Recipient is suppressed');
          continue;
        }
        const internalPilot = pilot && job.campaign === 'pilot_internal_test';
        if (pilot && !internalPilot && !job.feishuRecordId) {
          this.marketing.markCancelled(job.id, '人工试运行要求先绑定审核记录');
          results.push({ id: job.id, status: 'cancelled', reason: 'review_record_missing' });
          continue;
        }
        if (!internalPilot && this.priceCatalog && !job.draft?.pricing?.products?.length) {
          const reason = '旧版邮件任务未使用当前报价模板，已取消，避免发送过期内容。';
          this.marketing.markCancelled(job.id, reason);
          results.push({ id: job.id, status: 'cancelled', reason: 'legacy_template' });
          continue;
        }
        if (!internalPilot && this.priceCatalog && job.draft?.pricing?.products?.some((product) => (
          !product.imageAvailable || !ACCEPTED_PRODUCT_IMAGE_SOURCES.has(product.imageSource)
        ))) {
          const reason = '邮件任务缺少具体型号产品图，已取消，避免把系列横幅或分类图当作型号实物图发送。';
          this.marketing.markCancelled(job.id, reason);
          results.push({ id: job.id, status: 'cancelled', reason: 'product_images_missing' });
          continue;
        }
        // 方案 B（2026-11-03 拍板）：飞书审计降级为尽力而为，缺飞书记录不再推迟发送；
        // 人工试运行（pilot）对审核记录的硬要求保留（见上）。
        // AI 线索影子客户（2026-11-03）：customerId = `ai:{leadId}` 在孚盟不存在，孚盟接口把
        // masterKeyId 当 long 解析会直接反序列化失败。影子客户自带资料上车（server.mjs:117 设计），
        // 这里跳过孚盟读取/资格复核/回写，其余（Brevo 发送、交付记录）保持不变。
        const isAiShadow = String(job.customerId || '').startsWith('ai:');
        let customer;
        let contact;
        if (isAiShadow) {
          customer = {
            id: job.customerId,
            companyName: job.companyName,
            website: job.website || '',
            country: job.country || '',
            customerStateId: '',
          };
          contact = { id: job.contactId || '', email: job.email, name: job.contactName || '' };
        } else if (!internalPilot) {
          const contacts = await this.fumeng.listContacts(job.customerId);
          customer = await this.fumeng.getCustomer(job.customerId);
          if (!isMarketableCustomerState(customer.customerStateId)) {
            this.marketing.markCancelled(job.id, `Customer state changed to ${customer.customerState || customer.customerStateId}`);
            results.push({ id: job.id, status: 'cancelled', reason: 'customer_not_eligible' });
            continue;
          }
          contact = contacts.find((item) => item.id === job.contactId) ||
            contacts.find((item) => clean(item.email).toLowerCase() === job.email);
          if (!contact) {
            this.marketing.markCancelled(job.id, 'Recipient no longer exists in Fumeng');
            results.push({ id: job.id, status: 'cancelled', reason: 'contact_missing' });
            continue;
          }
        }
        const sent = await this.brevo.send({
          to: job.email,
          toName: job.contactName,
          subject: job.subject,
          htmlContent: job.htmlContent,
          textContent: job.textContent,
          customerId: job.customerId,
          jobId: job.id,
          campaign: job.campaign,
          unsubscribeHeaders: this.unsubscribe.headersFor(job.email),
        });
        const sentAt = new Date();
        this.marketing.markSent(job.id, sent.messageId, sentAt.toISOString(), accountId);
        if (this.delivery?.recordSent) {
          try {
            this.delivery.recordSent({
              messageId: sent.messageId,
              email: job.email,
              subject: job.subject,
              occurredAt: sentAt.toISOString(),
              recordId: job.feishuRecordId,
              customerId: job.customerId,
              campaign: job.campaign,
              accountId,
            });
            this.marketing.addEvent(job.id, 'delivery_status_recorded');
          } catch (error) {
            this.marketing.addEvent(job.id, 'delivery_status_record_failed', error.message);
          }
        }
        if (this.feishu?.updateSendStatus && job.feishuRecordId) {
          try {
            await this.feishu.updateSendStatus(job.feishuRecordId, {
              status: '已发送', sentAt,
            });
            this.marketing.addEvent(job.id, 'feishu_send_status_updated');
          } catch (error) {
            this.marketing.addEvent(job.id, 'feishu_send_status_update_failed', error.message);
          }
        }
        if (this.config.fumeng.writebackEnabled && !isAiShadow) {
          try {
            await this.fumeng.addEmailFollowup({
              customer, contact, subject: job.subject, sentAt: new Date(), messageId: sent.messageId,
            });
            this.marketing.addEvent(job.id, 'fumeng_followup_created');
          } catch (error) {
            this.marketing.addEvent(job.id, 'fumeng_followup_failed', error.message);
          }
        }
        results.push({ id: job.id, status: 'sent', messageId: sent.messageId });
      } catch (error) {
        if (pilot || controlled) {
          const updated = this.marketing.markFailed(job.id, error, { allowRetry: false });
          results.push({ id: job.id, status: updated?.status || 'failed', error: error.message });
          break;
        }
        const updated = this.marketing.markFailed(job.id, error, { allowRetry: isTransientSendError(error) });
        results.push({ id: job.id, status: updated?.status || 'failed', error: error.message });
        // 批次连坐改进（2026-11-03）：整批推迟从 24 小时缩到 30 分钟，网络抖动后更快自愈。
        for (const reservedJob of jobs.slice(index + 1)) {
          this.marketing.deferJob(reservedJob.id, '发送批次发生异常，等待人工核查',
            new Date(Date.now() + 30 * 60_000).toISOString(), { restoreAttempt: true });
          results.push({ id: reservedJob.id, status: 'deferred', reason: 'batch_stopped' });
        }
        break;
      }
    }
    return {
      reserved: jobs.length,
      sent: results.filter((item) => item.status === 'sent').length,
      failed: results.filter((item) => ['failed', 'retry'].includes(item.status)).length,
      cancelled: results.filter((item) => item.status === 'cancelled').length,
      recovered,
      secondTouch,
      thirdTouch,
      results,
    };
  }
}

export { draftQuality, PRICE_LEAK_PATTERN, detectCountryMention };
