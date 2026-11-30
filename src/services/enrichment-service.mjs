import { researchWebsite } from '../lib/website-research.mjs';
import { cleanWebsiteUrl } from '../lib/website-url.mjs';
import { getDomain } from 'tldts';
import { resolveCountryCode } from '../lib/scheduling.mjs';
import { AppError } from '../lib/errors.mjs';
import { normalizeDomain } from '../lib/apollo-client.mjs';
import { isMarketableCustomerState } from '../lib/customer-eligibility.mjs';
import { customerSourceOf, CUSTOMER_SOURCES } from '../lib/customer-source.mjs';

const TARGET_TITLES = [
  'procurement manager', 'purchasing manager', 'sourcing manager', 'buyer',
  'engineering manager', 'technical manager', 'product manager',
  'managing director', 'owner', 'founder', 'general manager', 'sales director',
  // 2026-10-27 同义词扩全（职称是英文自由文本，靠词表覆盖变体）
  'purchase manager', 'buying manager', 'category buyer', 'supply chain manager',
  'procurement officer', 'design manager', 'r&d manager', 'application engineer',
  'president', 'partner', 'director general',
];

// reveal 层级（措施二，2026-10-27 拍板）：
// P2 采购/工程/买手、P3 产品/老板/总经理；其下是"沾经理边"层与"其他"层。
const RE_TITLE_PROCUREMENT = /procurement|purchasing|sourcing|buyer|purchase|buying|categor|supply chain/i;
const RE_TITLE_ENGINEERING = /engineering|technical|product|design|r&d|research and development|application/i;
const RE_TITLE_BOSS = /owner|founder|managing director|general manager|chief executive|\bceo\b|president|partner|director general/i;
const RE_TITLE_MANAGER_LIKE = /director|head|manager|supervisor|lead\b|in charge|负责人|主管|经理/i;
// 明确无关岗位（HR/财务/前台/客服等）：不花 reveal 分，走官网公开邮箱兜底
const RE_TITLE_IRRELEVANT = /human resource|\bhr\b|finance|financial|account|payroll|reception|front desk|customer service|admin(istrative)?|secretary|cleaner|driver|intern|training|payable|receivable/i;

function titleTier(person) {
  const title = clean(person?.title || person?.jobRole);
  if (!title) return 'unknown';
  if (RE_TITLE_IRRELEVANT.test(title)) return 'irrelevant';
  if (RE_TITLE_PROCUREMENT.test(title)) return 'procurement';
  if (RE_TITLE_ENGINEERING.test(title)) return 'engineering';
  if (RE_TITLE_BOSS.test(title)) return 'boss';
  if (RE_TITLE_MANAGER_LIKE.test(title)) return 'manager';
  return 'other';
}

// 措施二 + 2026-10-27 细则：给免费搜到的人排出 reveal 名单（cap = 剩余额度，孚盟主联系人已花的 1 分在外）。
// 数量硬指标（拍板"≥60 分 reveal 3 人、40-59 分 reveal 2 人"）优先：按优先层顺序回填满额度，
// P2 采购/工程/买手按分取满 → 额度还有再补 P3 产品/老板/总经理。
// 优先层没人时：沾经理/负责人/主管边 1 人（挑最沾边的）→ 都不沾边至少 2 人 → 全是无关岗位 0 人。
export function buildRevealPlan(people, cap = 3) {
  if (cap <= 0) return [];
  const best = (arr) => [...arr].sort((a, b) => scorePerson(b) - scorePerson(a));
  const buckets = { procurement: [], engineering: [], boss: [], manager: [], other: [], unknown: [], irrelevant: [] };
  for (const person of people || []) buckets[titleTier(person)]?.push(person);
  const pool2 = best([...buckets.procurement, ...buckets.engineering]);
  const pool3 = best(buckets.boss);
  if (pool2.length || pool3.length) {
    return [...pool2, ...pool3].slice(0, cap);
  }
  const managers = best(buckets.manager);
  if (managers.length) return managers.slice(0, 1);
  const others = best([...buckets.other, ...buckets.unknown]);
  // 细则硬下限（用户拍板"就 reveal 俩个人，至少俩个人"）：都不沾经理边 → 至少 2 人，
  // 不被剩余额度压缩（主联系人已花 1 分时总花费可到 3 分）；全是无关岗位才 0 人。
  return others.slice(0, Math.max(2, Math.min(cap, others.length)));
}

// 措施一 C 信号：军用相关直接排除（与出箱守卫同一合规口径）
const RE_MILITARY = /military|defence|defense|weapon|army|navy|air force|missile|ammunition|军工|军用|导弹|弹药/i;

// 格式推断（最后手段）：名.姓 / f姓 / 名姓首 / 名_姓 / 名
const INFERRED_PATTERNS = [
  { key: 'first.last', build: (first, last) => `${first}.${last}` },
  { key: 'flast', build: (first, last) => `${first.charAt(0)}${last}` },
  { key: 'firstl', build: (first, last) => `${first}${last.charAt(0)}` },
  { key: 'first_last', build: (first, last) => `${first}_${last}` },
  { key: 'first', build: (first) => first },
];

function personNameParts(name) {
  const parts = clean(name).toLowerCase().split(/[\s.\-_]+/).filter(Boolean)
    .filter((part) => /^[a-z][a-z'-]{1,24}$/.test(part));
  if (parts.length < 2) return null;
  return { first: parts[0], last: parts[parts.length - 1] };
}

// 脏名/占位词/公司名当人名 → 不拼邮箱（拼了必错，宁可放弃）
function isInferableName(name, companyName) {
  const value = clean(name);
  if (!value || value.length < 3) return false;
  if (/^(n\/?a|unknown|none|null|info|sales|contact|test|admin|office|team|company|customer|manager|owner|director|mr|mrs|ms|miss|dr)\b/i.test(value)) {
    return false;
  }
  if (companyName && normalizedName(value) === normalizedName(companyName)) return false;
  return Boolean(personNameParts(value));
}

// 批量审核 B（2026-10-27 拍板）：同域名孚盟真实邮箱能反推出邮箱格式 → 该格式的推断邮箱自动放行；
// 反推不出格式的纯盲猜 → 进 needs_attention 人工审核。
function detectCorroboratedPattern(contacts, domain) {
  if (!domain) return null;
  const target = clean(domain).toLowerCase();
  for (const contact of contacts || []) {
    const parts = personNameParts(contact.name);
    if (!parts) continue;
    for (const address of splitEmails(contact.email)) {
      if (clean(address.split('@')[1]).toLowerCase() !== target) continue;
      const local = address.split('@')[0].toLowerCase();
      for (const pattern of INFERRED_PATTERNS) {
        if (pattern.build(parts.first, parts.last) === local) return pattern;
      }
    }
  }
  return null;
}

// P13 域名兜底用：公共邮箱、ISP 与社交平台域名不代表公司，必须排除。
// 实测依据：tools/probe-p13-freemail-risk.mjs 拿这 6 类域名调 searchPeople 全部返回 0 人，
// 排除它们不会损失任何可挽回客户，只是省下无效调用、避免触发 Apollo 429 限流。
const NON_COMPANY_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.com.au', 'yahoo.co.id',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com',
  'protonmail.com', 'proton.me', 'gmx.com', 'gmx.de', 'mail.com', 'yandex.ru', 'zoho.com',
  'rediffmail.com', 'indiatimes.com', 'qq.com', '163.com', '126.com', 'sina.com', 'sina.cn',
  'foxmail.com', 'aliyun.com', 'yeah.net', '21cn.com', 'tom.com', 'sohu.com',
  'naver.com', 'hanmail.net', 'daum.net', 'web.de', 't-online.de', 'libero.it',
  'virgilio.it', 'alice.it', 'tiscali.it', 'orange.fr', 'wanadoo.fr', 'free.fr', 'laposte.net',
  'terra.com.br', 'uol.com.br', 'bol.com.br', 'globo.com', 'bigpond.com', 'optusnet.com.au',
  'telstra.com', 'xtra.co.nz', 'shaw.ca', 'sympatico.ca', 'rogers.com', 'comcast.net',
  'sbcglobal.net', 'bellsouth.net', 'verizon.net', 'earthlink.net', 'cox.net', 'charter.net',
  'facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'linkedin.com', 'youtube.com',
  'tiktok.com', 'pinterest.com', 'wechat.com', 'weibo.com', 'wa.me', 'whatsapp.com',
]);

function isNonCompanyDomain(domain) {
  return NON_COMPANY_DOMAINS.has(clean(domain).toLowerCase());
}

// website 字段存在脏值，实测出现过 "luminiajaya.com,https://www.facebook.com/..." 这种多值拼接，
// 只取第一段，避免把 facebook.com 当成公司域名。
function cleanWebsiteValue(value) {
  const raw = clean(value);
  if (!raw) return '';
  return (raw.split(/[,;\s]+/).find(Boolean) || '');
}

function emailDomains(contacts) {
  const out = [];
  for (const contact of contacts || []) {
    for (const email of splitEmails(contact?.email)) {
      const at = email.lastIndexOf('@');
      if (at > 0) out.push(email.slice(at + 1));
    }
  }
  return out;
}

// 域名候选：官网优先，联系人邮箱域名兜底（公共/社交域名一律排除）
function candidateDomains(customer, contacts) {
  const out = [];
  const seen = new Set();
  const push = (rawDomain, source) => {
    const domain = normalizeDomain(rawDomain);
    if (!domain || seen.has(domain) || isNonCompanyDomain(domain)) return;
    seen.add(domain);
    out.push({ domain, source });
  };
  push(cleanWebsiteValue(customer?.website), 'website');
  for (const domain of emailDomains(contacts)) push(domain, 'contact_email');
  return out;
}

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function splitEmails(value) {
  return [...new Set(clean(value).toLowerCase().split(/[\s,;|]+/).filter((item) =>
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item)))];
}

function normalizedName(value) {
  return clean(value).toLowerCase()
    .replace(/\b(limited|ltd|llc|incorporated|inc|corp|corporation|company|co|gmbh|pvt|private|sarl|spa)\b/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
}

function tokenSimilarity(left, right) {
  const a = new Set(normalizedName(left).split(/\s+/).filter(Boolean));
  const b = new Set(normalizedName(right).split(/\s+/).filter(Boolean));
  if (!a.size || !b.size) return 0;
  const overlap = [...a].filter((token) => b.has(token)).length;
  return overlap / new Set([...a, ...b]).size;
}

export function scoreOrganization(customer, organization) {
  if (!organization) return 0;
  let score = 5;
  const customerDomain = normalizeDomain(customer.website);
  if (customerDomain && normalizeDomain(organization.domain) === customerDomain) score += 80;
  const leftName = normalizedName(customer.companyName);
  const rightName = normalizedName(organization.name);
  if (leftName && rightName && leftName === rightName) score += 75;
  else score += Math.round(tokenSimilarity(customer.companyName, organization.name) * 40);
  const customerCountry = clean(customer.countryEnglish || customer.country).toLowerCase();
  const customerCountryCode = clean(customer.countryCode).toLowerCase();
  const organizationCountry = clean(organization.country).toLowerCase();
  const organizationCountryCode = clean(organization.countryCode).toLowerCase();
  if ((customerCountry && organizationCountry && customerCountry === organizationCountry) ||
      (customerCountryCode && organizationCountryCode && customerCountryCode === organizationCountryCode)) {
    score += 15;
  }
  if (customer.industry && organization.industry && tokenSimilarity(customer.industry, organization.industry) > 0) score += 5;
  return Math.min(score, 100);
}

export function scorePerson(person) {
  const title = clean(person?.title).toLowerCase();
  let score = 0;
  if (/procurement|purchasing|sourcing|buyer/.test(title)) score += 50;
  if (/engineering|technical|product/.test(title)) score += 40;
  if (/owner|founder|managing director|general manager|chief executive|ceo/.test(title)) score += 35;
  if (/director|head|manager/.test(title)) score += 15;
  if (person?.emailStatus === 'verified') score += 30;
  if (person?.linkedinUrl) score += 5;
  return score;
}

function isVerified(person) {
  return ['verified', 'valid'].includes(clean(person?.emailStatus).toLowerCase());
}

function ignoreOptionalApolloLookup(error) {
  if (error?.code === 'APOLLO_CREDITS_EXHAUSTED') throw error;
  return null;
}

function findExistingContact(contacts, person) {
  const personEmail = clean(person.email).toLowerCase();
  if (personEmail) {
    const byEmail = contacts.find((contact) => clean(contact.email).toLowerCase() === personEmail);
    if (byEmail) return byEmail;
  }
  const personName = normalizedName(person.name);
  return contacts.find((contact) => personName && normalizedName(contact.name) === personName) || null;
}

// 前置分只留摘要（freePeople 太大不进结果/落库），供入队判断与审计
function prescoreSummary(prescore) {
  if (!prescore) return null;
  return {
    military: Boolean(prescore.military),
    freeScore: Number(prescore.freeScore || 0),
    B: Number(prescore.B || 0),
    total: Number(prescore.total ?? prescore.freeScore ?? 0),
    breakdown: prescore.breakdown || {},
    unqualified: Boolean(prescore.unqualified),
    reason: clean(prescore.reason),
  };
}

// ── MiMo 联网背调二次补全（2026-10-30 方案拍板）────────────────────────────────
// 合并规则（§四）：MiMo 非空即覆盖（补全或覆盖）、空则保留原值、冲突留痕（人工审核可见）。
// §三 schema 只含 organization/person/evidence——customer CRM 字段不覆盖（防写回孚盟副作用）。
// 门禁结论（company_mismatch / confidence 等）在合并前算好，合并只改结果字段内容。

export function mergeMimoOrganization(organization, mimoOrg) {
  const conflicts = [];
  if (!mimoOrg) return { organization, conflicts };
  const target = organization ? { ...organization } : {
    id: '', name: '', domain: '', website: '', description: '',
    country: '', countryCode: '', evidenceSource: 'mimo_webresearch',
  };
  for (const key of ['name', 'domain', 'website', 'country', 'countryCode', 'industry', 'description', 'linkedinUrl']) {
    const incoming = clean(mimoOrg[key]);
    if (!incoming) continue;
    if (clean(target[key]) && target[key] !== incoming) {
      conflicts.push({ field: key, old: target[key], new: incoming });
    }
    target[key] = incoming;
  }
  if (mimoOrg.employeeCount !== null && mimoOrg.employeeCount !== undefined && Number.isFinite(Number(mimoOrg.employeeCount))) {
    if (target.employeeCount != null && Number(target.employeeCount) !== Number(mimoOrg.employeeCount)) {
      conflicts.push({ field: 'employeeCount', old: target.employeeCount, new: mimoOrg.employeeCount });
    }
    target.employeeCount = Number(mimoOrg.employeeCount);
  }
  if (Array.isArray(mimoOrg.keywords) && mimoOrg.keywords.length) {
    target.keywords = [...mimoOrg.keywords];
  }
  return { organization: target, conflicts };
}

export function mergeMimoPersonFields(person, mimoPerson) {
  const conflicts = [];
  if (!person || !mimoPerson) return conflicts;
  for (const key of ['name', 'title', 'linkedinUrl']) {
    const incoming = clean(mimoPerson[key]);
    if (!incoming) continue;
    if (clean(person[key]) && person[key] !== incoming) {
      conflicts.push({ field: key, old: person[key], new: incoming });
    }
    person[key] = incoming;
  }
  return conflicts;
}

export function mimoDetails(mimoPass, extra = {}) {
  if (!mimoPass) return {};
  return {
    mimo: {
      status: mimoPass.status,
      abilities: mimoPass.abilities || [],
      searchProvider: mimoPass.searchProvider || 'mimo',
      gaps: mimoPass.gaps || [],
      sourceUrls: mimoPass.sourceUrls || [],
      queriedAt: mimoPass.queriedAt || '',
      summary: clean(mimoPass.summary).slice(0, 2000),
      conflicts: mimoPass.conflicts || [],
      error: clean(mimoPass.error).slice(0, 500),
      // 失败原因结构化留痕（2026-10-31 拍板：MiMo 提取失败必须可排查）：
      // stage=环节 / code=错误码 / httpStatus=上游 HTTP 状态 / bodyPreview=上游响应摘要。
      errorDetail: mimoPass.errorDetail || null,
      ...extra,
    },
  };
}

// ── 分级背调（2026-10-31 拍板）────────────────────────────────────────────────
// 决定 2：AI 获客线索跳过背调（双开关控制，true=跑背调；AI 侧=false、孚盟侧=true）。
// 决定 3：孚盟客户信息足（全）→ 跳过整个背调收集（skipped_no_need）；信息缺漏 →
// DeepSeek 搜索（主）→ 官网正则只补空（DeepSeek 已给的字段不覆盖，单向合并）。

const RE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 缺口检测（方案 §三/§四 层级 1）："信息满足"口径 = 硬需求（≥1 邮箱）+ 判断原料
// （公司名+官网/域名+行业线索）+ 质量项（主联系人、jobTitle）都齐 → 跳过收集环节。
// 注：公司画像不作缺口项——孚盟无此字段（见 fumeng-client mapCustomer），它本身是背调产出。
export function researchGaps(customer, contacts = []) {
  const list = Array.isArray(contacts) ? contacts : [];
  const gaps = [];
  const hasEmail = list.some((item) => RE_EMAIL.test(clean(item?.email)))
    || RE_EMAIL.test(clean(customer?.mainContactEmail));
  if (!hasEmail) gaps.push('email');
  if (!clean(customer?.companyName)) gaps.push('companyName');
  const companyEmailDomain = list
    .map((item) => clean(item?.email).split('@')[1] || '')
    .find((domain) => domain && !isNonCompanyDomain(domain)) || '';
  if (!normalizeDomain(customer?.website) && !companyEmailDomain) gaps.push('website');
  if (!clean(customer?.industry) && !clean(customer?.productRange)) gaps.push('industry');
  if (!clean(customer?.mainContactName) && !clean(list[0]?.name)) gaps.push('contactName');
  if (!list.some((item) => clean(item?.jobRole))) gaps.push('jobTitle');
  return { complete: gaps.length === 0, gaps };
}

// 官网正则兜底（决定 3）：只补 research 结果里空缺的字段——DeepSeek 已给的一律不覆盖（单向合并）。
export function fillFromWebsiteEvidence(research, evidence, customer = {}) {
  if (!research || !evidence || evidence.status !== 'fetched') return research;
  const org = research.organization || (research.organization = emptyResearchPass().organization);
  if (!clean(org.name) && clean(evidence.title)) org.name = clean(evidence.title).slice(0, 240);
  if (!clean(org.domain)) {
    const domain = normalizeDomain(evidence.finalUrl);
    if (domain) org.domain = domain;
  }
  if (!clean(org.website) && clean(evidence.finalUrl)) org.website = clean(evidence.finalUrl).slice(0, 500);
  if (!clean(org.description) && clean(evidence.description)) {
    org.description = clean(evidence.description).slice(0, 2000);
  }
  if (!org.keywords?.length && Array.isArray(evidence.keywords)) {
    org.keywords = evidence.keywords.map(clean).filter(Boolean).slice(0, 20);
  }
  const seen = new Set((research.people || []).map((person) => clean(person?.email).toLowerCase()).filter(Boolean));
  for (const published of evidence.publicContacts || []) {
    const address = clean(published?.email).toLowerCase();
    if (!address || seen.has(address)) continue;
    seen.add(address);
    research.people.push({
      name: clean(published.name) || `${clean(customer.companyName)} Team`,
      title: clean(published.title) || 'Business contact',
      email: address,
      emailStatus: 'published_official',
      linkedinUrl: '',
      sourceUrl: clean(published.sourceUrl).slice(0, 500),
    });
  }
  if (clean(evidence.finalUrl) && !research.sourceUrls.includes(clean(evidence.finalUrl))) {
    research.sourceUrls.push(clean(evidence.finalUrl));
  }
  return research;
}

export function emptyResearchPass(ability = 'website_fallback') {
  return {
    ability,
    organization: {
      name: '', domain: '', website: '', country: '', countryCode: '',
      industry: '', description: '', employeeCount: null, linkedinUrl: '', keywords: [],
    },
    people: [], sourceUrls: [], summary: '', conflicts: [],
  };
}

// 账号级永久错误判定（2026-10-31 拍板）：401（key 无效）/ 402（余额不足，提示充值）/
// CONFIG_MISSING → 当日停环；Fetch 403/404 是单条级、408/429/5xx 可重试，都不算账号级。
export function isAccountLevelError(error) {
  const httpStatus = Number(error?.details?.httpStatus ?? error?.status);
  return error?.code === 'CONFIG_MISSING' || httpStatus === 401 || httpStatus === 402;
}

// 定向搜索查询（2026-10-31 决定 3 拍板：根据客户官网网址搜）：
// 有官网 → `{公司名} site:{官网根域名}` 单轮定向（site: 锚点保留在 128 字内）；
// 无官网 → 按公司名+国家+产品线搜（决定 1：仅搜索，能出多少算多少）。
export function researchQuery(customer, root) {
  const company = clean(customer?.companyName);
  const anchor = clean(root) ? `site:${clean(root)}` : '';
  if (anchor) {
    const head = `${company} ${anchor}`.trim();
    return head.length <= 128 ? head : `${company.slice(0, Math.max(0, 128 - anchor.length - 1))} ${anchor}`.trim();
  }
  return [company, clean(customer?.countryEnglish || customer?.country), clean(customer?.productRange)]
    .filter(Boolean).join(' ').slice(0, 128);
}

// 信息足跳过收集（决定 3）：不打 Apollo 搜索/reveal，联系人直接用孚盟现成邮箱（source=fumeng 可信源）。
export function crmContactResults(customer, contacts = []) {
  const results = [];
  const seen = new Set();
  for (const contact of contacts || []) {
    for (const address of splitEmails(contact?.email)) {
      const key = address.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      results.push({
        person: {
          id: '', name: clean(contact.name), title: clean(contact.jobRole) || '',
          email: address, emailStatus: 'crm', linkedinUrl: clean(contact.linkedin) || '',
        },
        existingContact: contact,
        source: 'fumeng',
      });
    }
  }
  return results;
}

export class EnrichmentService {
  constructor({ apollo, fumeng, marketing, config, websiteResearch = researchWebsite, mimo = null, deepseek = null, serper = null }) {
    this.apollo = apollo;
    this.websiteResearch = websiteResearch;
    this.fumeng = fumeng;
    this.marketing = marketing;
    this.config = config;
    this.mimo = mimo;
    this.deepseek = deepseek;
    this.serper = serper;
    // 联网背调环状态（2026-10-31 起两级通道：DeepSeek 主 + Serper 兜底，MiMo 统一识别）：
    // 连续 10 家失败 / 账号级永久错误（401/402/CONFIG_MISSING）→ 当日停环 + 告警。
    this.mimoRing = { failStreak: 0, lastWarnAt: 0, skippedOn: '', skipReason: '', warnedChannels: {} };
  }

  // ── 联网背调环（2026-10-31 二轮拍板）────────────────────────────────────────
  // 架构：搜索/抓取只是"手和眼"，"大脑"统一是 MiMo 模型（提取失败不留 DeepSeek chat 备胎）。
  //   主通道   = DeepSeek Search（{公司名} site:{官网根域名} 单轮定向）+ DeepSeek Fetch（官网页）
  //   兜底通道 = Serper 搜索 + 抓网页（Node fetch 等价 httpx，website-research 既有安全抓取）
  //   两条通道材料合并后一次性交 MiMo 识别 → normalizeResearch 归一 → 官网正则只补空（单向）。
  // 跳过条件（不变）：AI 开关关 / 信息足 skipped_no_need / 当日停环。
  // 错误映射（2026-10-31 拍板）：401/402/CONFIG_MISSING 账号级当日停环（402 告警提示充值）；
  // DeepSeek Fetch 403/404 单条级，该家降级走兜底；408/429/5xx 可重试（连败 10 家停环）；
  // 无官网客户跳过"抓"仅搜索（能出多少算多少，不硬停）。失败原因一律留痕 details_json 供排查。
  async runMimoResearch(customer, { websiteEvidence = null, contacts = [], skipResearch = null } = {}) {
    const state = this.mimoRing;
    const today = new Date().toISOString().slice(0, 10);
    const gaps = skipResearch === true
      ? { complete: true, gaps: [] }
      : (this.config?.marketing?.researchGapCheckEnabled !== false
        ? researchGaps(customer, contacts)
        : { complete: false, gaps: [] });
    if (gaps.complete) {
      return {
        status: 'skipped_no_need', ability: 'gap_check', searchProvider: 'none',
        gaps: gaps.gaps, error: '信息满足（硬需求+判断原料+质量项全齐），跳过背调收集',
        queriedAt: new Date().toISOString(),
      };
    }
    if (state.skippedOn === today) {
      return { status: 'skipped', searchProvider: 'none', gaps: gaps.gaps, error: state.skipReason };
    }
    const website = cleanWebsiteUrl(customer.website);
    const evidenceText = websiteEvidence && websiteEvidence.status === 'fetched'
      ? `${clean(websiteEvidence.title)}\n${clean(websiteEvidence.description)}\n${String(websiteEvidence.text || '').slice(0, 2500)}`
      : '';
    const websiteFill = (pass) => fillFromWebsiteEvidence(pass, websiteEvidence, customer);
    if (!this.deepseek?.configured && !this.serper?.configured) {
      // 两级通道都未配置：不打任何联网 API，仅官网正则兜底（现状口径，一键可回退到这里）。
      const base = websiteFill(emptyResearchPass('website_fallback'));
      const filled = base.people.length || clean(base.organization.name) || clean(base.organization.description);
      return {
        ...base,
        status: filled ? 'ok' : 'skipped',
        // 有产出才算用上了官网兜底；无产出（跳过）如实报 none。
        searchProvider: filled ? 'website_fallback' : 'none', gaps: gaps.gaps,
        error: filled ? '两级通道均未配置，仅官网正则兜底' : '两级通道均未配置且官网无产出，跳过联网补全',
        queriedAt: new Date().toISOString(),
      };
    }
    try {
      const result = await this.collectAndExtract(customer, { website, evidenceText, state, today });
      state.failStreak = 0;
      // 官网正则兜底只补 MiMo 没提出来的字段（已给的不覆盖，单向合并，最后一级）。
      websiteFill(result);
      return {
        status: 'ok', ...result, gaps: gaps.gaps,
        queriedAt: new Date().toISOString(),
      };
    } catch (error) {
      state.failStreak += 1;
      const message = error.message || String(error);
      const httpStatus = Number(error?.details?.httpStatus ?? error?.status) || 0;
      // 账号级永久错误（鉴权 401 / 余额不足 402 / 配置缺失）当日立即停环——重试无意义。
      // 402 告警明确提示充值；403/404（Fetch 单条级）与 408/429/5xx（可重试）不算永久。
      const permanent = error?.code === 'CONFIG_MISSING' || httpStatus === 401 || httpStatus === 402;
      const rechargeHint = httpStatus === 402 ? '（账户余额不足，请充值后于明日自动恢复或重启本环）' : '';
      if (permanent || state.failStreak >= 10) {
        state.skippedOn = today;
        state.skipReason = permanent
          ? `鉴权/配置类永久错误（${error?.code || `HTTP ${httpStatus}`}）：${message}${rechargeHint}`
          : `连续 ${state.failStreak} 家失败：${message}`;
        this.warnMimoRing(permanent
          ? `联网背调鉴权/配置错误，今日暂停本环：${message}${rechargeHint}`
          : `联网背调连续 ${state.failStreak} 家失败，今日暂停本环：${message}`);
      } else if (!state.lastWarnAt || Date.now() - state.lastWarnAt >= 3_600_000) {
        this.warnMimoRing(`联网背调失败（连续第 ${state.failStreak} 家）：${message}`);
      }
      // 失败原因结构化留痕（2026-10-31 拍板：MiMo 提取失败必须可排查）。
      const errorDetail = {
        stage: clean(error?.details?.stage) || 'collect',
        code: clean(error?.code),
        httpStatus,
        message: message.slice(0, 300),
        bodyPreview: clean(error?.details?.bodyPreview || error?.details?.preview).slice(0, 300),
      };
      // 降级（最后一级）：官网正则兜底照常补空；补不出东西才算失败。
      const base = websiteFill(emptyResearchPass('website_fallback'));
      const filled = base.people.length || clean(base.organization.name) || clean(base.organization.description);
      if (filled) {
        return {
          ...base,
          status: 'ok',
          searchProvider: 'website_fallback', gaps: gaps.gaps,
          error: `联网背调失败（官网正则兜底）：${message}`,
          errorDetail,
          queriedAt: new Date().toISOString(),
        };
      }
      return {
        status: 'failed', searchProvider: 'none', gaps: gaps.gaps,
        error: message, errorDetail, queriedAt: new Date().toISOString(),
      };
    }
  }

  // 两级通道采集 + MiMo 统一识别：任一采集件失败不致命（该件降级/该家走兜底），
  // 材料全无才抛 RESEARCH_NO_MATERIAL；MiMo 提取失败即失败（不留 DeepSeek chat 备胎），
  // 错误带 stage=mimo_extract 上抛由外层留痕。
  async collectAndExtract(customer, { website, evidenceText = '', state = this.mimoRing, today = '' } = {}) {
    const root = normalizeDomain(website) || '';
    const query = researchQuery(customer, root);
    const materials = [];
    const abilities = [];
    const providers = [];
    let needFallback = false;
    let accountError = null;
    const collect = async (ability, run) => {
      try {
        const text = clean(await run()).slice(0, 8000);
        if (!text) throw new AppError(`${ability} 没有返回可用材料`, { status: 502, code: 'RESEARCH_NO_MATERIAL' });
        materials.push({ source: ability, text });
        abilities.push({ ability, ok: true, error: '' });
      } catch (error) {
        // 任何采集件失败 → 该件降级、必要时该家走兜底通道；账号级错误另记（分类用）+ 每日一次告警。
        needFallback = true;
        if (isAccountLevelError(error)) {
          accountError = accountError || error;
          const warnKey = `${today || new Date().toISOString().slice(0, 10)}:${ability}`;
          if (state && !state.warnedChannels[warnKey]) {
            state.warnedChannels[warnKey] = true;
            this.warnMimoRing(`联网背调通道账号级错误（${ability}）：${error.message || String(error)}${Number(error?.details?.httpStatus) === 402 ? '（账户余额不足，请充值）' : ''}`);
          }
        }
        abilities.push({ ability, ok: false, error: error.message || String(error) });
      }
    };

    // 主通道：DeepSeek Search（site: 定向单轮）+ DeepSeek Fetch（官网页）
    if (this.deepseek?.configured) {
      providers.push('deepseek');
      await collect('deepseek_search', () => this.deepseek.search(query));
      if (website) {
        await collect('deepseek_fetch', async () => {
          const page = await this.deepseek.fetchPage(website);
          return [clean(page?.title), clean(page?.content)].filter(Boolean).join('\n');
        });
      } else {
        // 决定 1/3（2026-10-31）：无官网客户跳过"抓"，仅搜索+MiMo 提取（能出多少算多少）。
        abilities.push({ ability: 'deepseek_fetch', ok: false, error: '无官网 URL，跳过抓取' });
      }
    } else {
      needFallback = true;
    }

    // 兜底通道（主失败/未配置才走）：Serper 搜索 + 抓网页（Node fetch 等价 httpx）
    if (needFallback) {
      if (this.serper?.configured) {
        providers.push('serper');
        await collect('serper_search', () => this.serper.search(query));
      }
      if (website) {
        const evidence = await this.websiteResearch(website, { deep: true })
          .catch((error) => ({ status: 'failed', error: error.message }));
        if (evidence?.status === 'fetched') {
          const text = clean([clean(evidence.title), clean(evidence.description), String(evidence.text || '')]
            .filter(Boolean).join('\n')).slice(0, 8000);
          if (text) {
            materials.push({ source: 'page_fetch', text });
            abilities.push({ ability: 'page_fetch', ok: true, error: '' });
          } else {
            abilities.push({ ability: 'page_fetch', ok: false, error: '抓网页无正文产出' });
          }
        } else {
          abilities.push({ ability: 'page_fetch', ok: false, error: clean(evidence?.error) || '抓网页无产出' });
        }
      }
    }

    if (!materials.length) {
      // 材料全无：聚合所有采集件失败原因；若含账号级错误（401/402/CONFIG_MISSING），
      // 把状态/错误码带上，由外层按账号级口径当日停环（402 提示充值）。
      const accountStatus = accountError ? Number(accountError?.details?.httpStatus ?? accountError?.status) || 0 : 0;
      throw new AppError(`两级通道都未取得材料：${abilities.filter((item) => !item.ok).map((item) => `${item.ability}：${item.error}`).join('；') || '无采集件'}`, {
        status: 502,
        code: accountError?.code || 'RESEARCH_NO_MATERIAL',
        details: {
          stage: 'collect',
          httpStatus: accountStatus,
          bodyPreview: clean(accountError?.details?.bodyPreview || accountError?.details?.preview).slice(0, 300),
        },
      });
    }

    // MiMo 统一识别（大脑，一次）：失败即失败并带原因（stage=mimo_extract），外层留痕。
    if (!this.mimo?.extractResearch) {
      throw new AppError('MiMo 提取入口未接入（mimo.extractResearch 缺失）', {
        status: 503,
        code: 'CONFIG_MISSING',
        details: { stage: 'mimo_extract' },
      });
    }
    const pass = await this.mimo.extractResearch({
      companyName: customer.companyName,
      domain: root,
      website,
      country: customer.countryEnglish || customer.country || '',
      productRange: customer.productRange || '',
      materials,
      evidenceText,
    });
    pass.abilities = abilities;
    pass.conflicts = pass.conflicts || [];
    pass.searchProvider = providers.join('+') || 'none';
    return pass;
  }

  warnMimoRing(message) {
    console.warn(`[mimo-research] ${message}`);
    this.mimoRing.lastWarnAt = Date.now();
  }

  // §四 合并入口：organization 字段级（非空即覆盖/空保留/冲突留痕）+ 同邮箱 person 字段级补全。
  // 只在门禁判定之后调用——不改 status/confidence 结论，只改结果字段内容。
  applyMimoResult(result, mimoPass) {
    const conflicts = [...(mimoPass?.conflicts || [])];
    if (!mimoPass || mimoPass.status !== 'ok') return { conflicts, injected: 0 };
    const merged = mergeMimoOrganization(result.organization, mimoPass.organization);
    conflicts.push(...merged.conflicts);
    result.organization = merged.organization;
    const byEmail = new Map((mimoPass.people || [])
      .filter((person) => clean(person.email))
      .map((person) => [clean(person.email).toLowerCase(), person]));
    const mergePerson = (person) => {
      if (!person || !clean(person.email)) return;
      const mimoPerson = byEmail.get(clean(person.email).toLowerCase());
      if (mimoPerson) conflicts.push(...mergeMimoPersonFields(person, mimoPerson));
    };
    mergePerson(result.person);
    for (const item of result.contactCandidates || []) mergePerson(item.person);
    return { conflicts, injected: 0 };
  }

  async findOrganization(customer, { expanded = false } = {}) {
    const domain = normalizeDomain(customer.website);
    if (domain) {
      const organization = await this.apollo.enrichOrganization(domain).catch(ignoreOptionalApolloLookup);
      const confidence = scoreOrganization(customer, organization);
      if (organization && confidence >= this.config.apollo.minimumCompanyScore) {
        return { organization, confidence };
      }
    }
    const country = customer.countryEnglish || customer.country;
    const candidateScore = (organization) => {
      const expected = resolveCountryCode(customer.countryEnglish || customer.country, customer.countryCode);
      const found = resolveCountryCode(organization?.country, organization?.countryCode);
      if (expanded && expected && found && expected !== found &&
          (!domain || normalizeDomain(organization?.domain) !== domain)) return 0;
      return scoreOrganization(customer, organization);
    };
    let candidates = await this.apollo.searchOrganizations({
      name: customer.companyName, country, limit: 5,
    });
    if (!candidates.length && country) {
      candidates = await this.apollo.searchOrganizations({
        name: customer.companyName, limit: 5,
      });
    }
    if (expanded && (!candidates.length || candidates.every((org) => candidateScore(org) < this.config.apollo.minimumCompanyScore))) {
      const alias = normalizedName(customer.companyName);
      if (alias && alias !== clean(customer.companyName).toLowerCase()) {
        candidates.push(...await this.apollo.searchOrganizations({ name: alias, country, limit: 10 }));
        if (candidates.every((org) => candidateScore(org) < this.config.apollo.minimumCompanyScore)) {
          candidates.push(...await this.apollo.searchOrganizations({ name: alias, limit: 10 }));
        }
      }
    }
    const ranked = candidates.map((organization) => ({ organization, confidence: candidateScore(organization) }))
      .sort((left, right) => right.confidence - left.confidence);
    if (expanded && !domain && ranked[1] && ranked[0].confidence - ranked[1].confidence < 10 &&
        normalizeDomain(ranked[0].organization.domain) !== normalizeDomain(ranked[1].organization.domain)) {
      return { organization: null, confidence: 0 };
    }
    return ranked[0] || { organization: null, confidence: 0 };
  }

  // P13 域名兜底：按公司名在 Apollo 搜不到时，改用官网/联系人邮箱域名直接搜人。
  // 只在按名匹配失败后触发，正常流程零影响。命中率低但能挽回一部分原本丢弃的客户。
  async domainFallback(customer, contacts) {
    if (!this.config.apollo?.domainFallbackEnabled) return null;
    const expected = resolveCountryCode(customer.countryEnglish || customer.country, customer.countryCode);
    for (const candidate of candidateDomains(customer, contacts)) {
      let people = [];
      try {
        // 先按目标职位精准搜；搜不到再不限职位放宽一次（searchPeople 不 reveal 邮箱，不消耗 credit）
        people = await this.apollo.searchPeople({
          domain: candidate.domain, titles: TARGET_TITLES, limit: 10,
        }) || [];
        if (!people.length) {
          people = await this.apollo.searchPeople({ domain: candidate.domain, limit: 10 }) || [];
        }
      } catch (error) {
        // 额度耗尽不是"这个域名搜不到"，必须上抛让 enrich() 切免费兜底，不能吞掉继续空转
        if (error?.code === 'APOLLO_CREDITS_EXHAUSTED') throw error;
        continue;
      }
      if (!people.length) continue;
      const rawOrg = people[0]?.raw?.organization || {};
      const found = resolveCountryCode(rawOrg.country, rawOrg.country_code);
      // 国家一致性校验：域名搜到的公司国家须与 CRM 一致，不一致则放弃（防发错人）
      if (expected && found && expected !== found) continue;
      const organization = {
        id: people[0].organizationId || clean(rawOrg.id),
        name: people[0].organizationName || clean(rawOrg.name),
        domain: normalizeDomain(rawOrg.domain || rawOrg.website_url) || candidate.domain,
        website: clean(rawOrg.website_url),
        country: clean(rawOrg.country) || clean(customer.countryEnglish || customer.country),
        countryCode: clean(rawOrg.country_code) || clean(customer.countryCode),
        industry: clean(rawOrg.industry),
        description: clean(rawOrg.description),
        employeeCount: rawOrg.estimated_num_employees ?? null,
        linkedinUrl: clean(rawOrg.linkedin_url),
        keywords: rawOrg.keywords || [],
        evidenceSource: 'domain_fallback',
      };
      return {
        organization,
        domain: candidate.domain,
        domainSource: candidate.source,
        peopleCount: people.length,
        countryChecked: Boolean(expected && found),
      };
    }
    return null;
  }

  // 措施四：reveal 预算闸门（people/match 命中 1 人 = 1 分）。
  revealBudgetLeft() {
    const daily = Number(this.config.apollo.revealDailyBudget || 200);
    const spent = Number(this.marketing.getRevealSpendToday?.() || 0);
    return Math.max(daily - spent, 0);
  }

  // 统一 reveal 出口：预算闸门 + 记账（命中才扣 1 分，与 Apollo 计费口径一致）。
  async revealPerson(payload) {
    if (!this.revealBudgetLeft()) return null;
    const matched = await this.apollo.matchPerson(payload).catch(ignoreOptionalApolloLookup);
    if (matched?.email) this.marketing.addRevealSpend?.(1);
    return matched;
  }

  async findContacts(customer, contacts, organization, { expanded = false, websiteEvidence = null, people = null, revealLimit = null } = {}) {
    const max = Math.min(this.config.apollo.maxPeoplePerCompany, 5);
    const results = [];
    const seenEmails = new Set();
    const addResult = (person, existingContact, source, extra = {}) => {
      const normalizedEmail = clean(person?.email).toLowerCase();
      if (!normalizedEmail || seenEmails.has(normalizedEmail) || results.length >= max) return;
      seenEmails.add(normalizedEmail);
      results.push({ person, existingContact, source, ...extra });
    };

    // 措施三（2026-10-27 拍板）：存量联系人只 match 主联系人 1 条（primary 优先、职位打分兜底），
    // 其余直接用孚盟现有数据（fumeng 回退），不再逐条花 match 分。
    // revealLimit=0（前置分 <40 路径）= 一分不花：主联系人 match 也不做，只用孚盟现有邮箱。
    const revealEnabled = revealLimit !== 0;
    const existingContacts = contacts
      .flatMap((contact) => splitEmails(contact.email).map((email) => ({ ...contact, email })))
      .sort((left, right) => (Number(right.primary) - Number(left.primary)) ||
        (scorePerson({ title: right.jobRole }) - scorePerson({ title: left.jobRole })));
    let primaryMatched = false;
    let primaryRevealed = false;
    for (const existing of existingContacts) {
      let matched = null;
      if (!primaryMatched) {
        primaryMatched = true;
        if (revealEnabled) {
          matched = await this.revealPerson({
            email: existing.email,
            domain: organization?.domain || customer.website,
          });
          if (matched?.email) primaryRevealed = true;
        }
      }
      if (matched?.email) {
        addResult(matched, existing, 'apollo_match');
      } else {
        addResult({
          id: '', name: existing.name, title: existing.jobRole, email: existing.email,
          emailStatus: 'crm', linkedinUrl: existing.linkedin,
        }, existing, 'fumeng');
      }
      if (results.length >= max) return results;
    }

    // reveal 计划额度 = 该客户总预算（revealLimit，含主联系人已花的 1 分）减去已花部分。
    // 免费搜人（0 分，官方口径 searchPeople 不 reveal 不扣分）。调用方可传入前置分阶段已搜到的结果复用。
    const revealBudget = revealLimit ?? max;
    const revealCap = Math.max(0, Math.min(revealBudget, max) - (primaryRevealed ? 1 : 0));
    if (revealEnabled && revealCap > 0) {
      let searchResults = people;
      if (!searchResults) {
        searchResults = await this.apollo.searchPeople({
          domain: organization?.domain || customer.website,
          organizationId: organization?.id,
          titles: TARGET_TITLES,
          limit: Math.min(Math.max(max * 4, 10), 25),
        });
      }
      let broadened = false;
      if (expanded && !searchResults.length) {
        broadened = true;
        searchResults = [...searchResults, ...await this.apollo.searchPeople({ domain: organization?.domain || customer.website,
          organizationId: organization?.id, titles: [], limit: 25 })];
      }
      const ranked = [...searchResults].sort((left, right) => scorePerson(right) - scorePerson(left));

      // 措施二（2026-10-27 拍板 + 当日细则）reveal 顺序：
      // 孚盟主联系人（上段已处理）→ P2 采购/工程/买手 1 人 → P3 产品/老板/总经理 1 人（额度还有才排）。
      // 细则：非优先职位且沾经理/负责人/主管边 → 1 人；都不沾边 → 至少 2 人；
      // 只有无关岗位（HR/财务/前台/客服）→ 不 reveal，走官网公开邮箱兜底。
      const plan = buildRevealPlan(ranked, revealCap);
      let matchedCount = 0;
      for (const candidate of plan) {
        if (results.length >= max) break;
        if (!this.revealBudgetLeft()) break;
        if (expanded && matchedCount++ >= 6) break;
        const matched = await this.revealPerson({
          id: candidate.id,
          firstName: candidate.firstName,
          lastName: candidate.lastName,
          domain: organization?.domain,
        });
        if (matched?.email && isVerified(matched)) {
          addResult(matched, findExistingContact(contacts, matched), 'apollo_search');
        }
      }
      if (expanded && !results.length && !broadened) {
        const broad = await this.apollo.searchPeople({ domain: organization?.domain || customer.website,
          organizationId: organization?.id, titles: [], limit: 25 });
        const alreadyTried = new Set(plan.map((person) => person.id));
        for (const candidate of buildRevealPlan(broad.filter((person) => !alreadyTried.has(person.id)), revealCap)) {
          if (results.length >= max) break;
          if (!this.revealBudgetLeft()) break;
          const matched = await this.revealPerson({ id: candidate.id, firstName: candidate.firstName,
            lastName: candidate.lastName, domain: organization?.domain });
          if (matched?.email && isVerified(matched)) addResult(matched, findExistingContact(contacts, matched), 'apollo_search');
        }
      }
    }
    if (expanded && results.length < max && websiteEvidence?.status === 'fetched') {
      const domain = getDomain(normalizeDomain(organization?.domain || customer.website));
      for (const published of websiteEvidence.publicContacts || []) {
        if (!domain || getDomain(published.email.split('@')[1]) !== domain) continue;
        addResult({ name: customer.companyName + ' Team', email: published.email,
          title: 'Business contact', emailStatus: 'published_official', sourceUrl: published.sourceUrl },
          findExistingContact(contacts, published), 'official_website');
      }
    }
    return results;
  }

  async findContact(customer, contacts, organization) {
    return (await this.findContacts(customer, contacts, organization))[0] || {
      person: null, existingContact: null, source: 'apollo_search',
    };
  }

  // 措施一（2026-10-27 拍板）：花 reveal 分之前的免费前置分（0-100）。
  // A 免费搜人命中采购/工程/老板类 30 · C 行业相关（军用直接排除）20 · E 孚盟企业域名邮箱 10 · D 官网抓取成功 10。
  // B 公司匹配置信 30（≥75 给满、50-74 给 15）只给免费分 ≥20 的公司花（1-3 分）。
  // ≥60 → reveal 3 人；40-59 → reveal 2 人；<40 → 不花一分，转待补全人工看。
  async prescoreCustomer(customer, contacts, { searchDomain = '' } = {}) {
    const breakdown = {};
    if (RE_MILITARY.test(`${clean(customer.industry)} ${clean(customer.productRange)}`)) {
      return { military: true, freeScore: 0, total: 0, revealLimit: 0, qualified: false,
        breakdown: { military: true }, freePeople: [], freePeopleDomain: '' };
    }
    let freeScore = 0;
    let freePeople = [];
    const domain = normalizeDomain(searchDomain) || candidateDomains(customer, contacts)[0]?.domain || '';
    if (domain) {
      try {
        freePeople = await this.apollo.searchPeople({ domain, titles: TARGET_TITLES, limit: 10 }) || [];
        if (!freePeople.length) freePeople = await this.apollo.searchPeople({ domain, limit: 10 }) || [];
      } catch (error) {
        if (error?.code === 'APOLLO_CREDITS_EXHAUSTED') throw error;
        freePeople = [];
      }
    }
    breakdown.A = freePeople.some((person) =>
      ['procurement', 'engineering', 'boss'].includes(titleTier(person))) ? 30 : 0;
    freeScore += breakdown.A;
    breakdown.C = (clean(customer.industry) || clean(customer.productRange)) ? 20 : 0;
    freeScore += breakdown.C;
    breakdown.E = emailDomains(contacts).some((item) => !isNonCompanyDomain(item)) ? 10 : 0;
    freeScore += breakdown.E;
    // D：官网轻抓一次（0 分 HTTP），抓取成功给 10（证据另在起草阶段深抓，不复用这份浅证据）
    // URL 清洗（2026-10-30 方案附录）：仅 linkedin/杂格式视同无官网
    const probeWebsite = cleanWebsiteUrl(customer.website);
    if (probeWebsite) {
      const probe = await this.websiteResearch(probeWebsite, { deep: false }).catch(() => null);
      breakdown.D = probe?.status === 'fetched' ? 10 : 0;
    } else {
      breakdown.D = 0;
    }
    freeScore += breakdown.D;
    return { military: false, freeScore, total: freeScore, revealLimit: 0,
      qualified: freeScore >= 40, breakdown, freePeople, freePeopleDomain: domain };
  }

  fallbackEnabled() {
    // 防御式访问：config 可能没有 marketing 段（早期测试/最小配置），视为兜底关闭
    return Boolean(this.config?.marketing?.websiteFallbackEnabled || this.config?.marketing?.webSearchFallbackEnabled);
  }

  // 免费兜底链路（2026-10-27 拍板：Apollo 无额度/预算用尽时自动启用；官网搜索/网页搜索各带开关）。
  // 来源顺序：孚盟邮箱（crm）→ 官网公开邮箱（published_official）→ 网页搜索人名线索（可选）→ 格式推断（inferred）。
  // 推断邮箱按批量审核 B 预筛：同域格式有佐证 → 自动放行；纯盲猜 → needs_attention 人工审核；脏名 → 放弃。
  async enrichFallback(customer, contacts, { researchSource = 'fallback', reason = '', websiteEvidence = null, freePeople = [], mimoPass = null } = {}) {
    const website = cleanWebsiteUrl(customer.website);
    const domain = normalizeDomain(website)
      || emailDomains(contacts).find((item) => !isNonCompanyDomain(item)) || '';
    const evidence = websiteEvidence || (this.config.marketing.websiteFallbackEnabled && website
      ? await this.websiteResearch(website, { deep: true }).catch(() => null)
      : null);
    // MiMo 二次补全（§二：主链路与免费兜底链路统一插入）：上游已跑过则沿用结果不重复打
    if (!mimoPass) mimoPass = await this.runMimoResearch(customer, { websiteEvidence: evidence, contacts });
    const candidates = [];
    const seen = new Set();
    const push = (person, existingContact, source, extra = {}) => {
      const address = clean(person?.email).toLowerCase();
      if (!address || seen.has(address)) return;
      seen.add(address);
      candidates.push({
        person, existingContact, source,
        emailVerified: isVerified(person), changes: [], writebackApplied: false, writebackError: '',
        ...extra,
      });
    };
    for (const existing of (contacts || [])
      .flatMap((contact) => splitEmails(contact.email).map((address) => ({ ...contact, email: address })))) {
      push({ id: '', name: existing.name, title: existing.jobRole, email: existing.email,
        emailStatus: 'crm', linkedinUrl: existing.linkedin }, existing, 'fumeng');
    }
    if (this.config.marketing.websiteFallbackEnabled && evidence?.status === 'fetched' && domain) {
      const root = getDomain(domain);
      for (const published of evidence.publicContacts || []) {
        if (!root || getDomain(published.email.split('@')[1]) !== root) continue;
        push({ name: `${customer.companyName} Team`, email: published.email, title: 'Business contact',
          emailStatus: 'published_official', sourceUrl: published.sourceUrl },
          findExistingContact(contacts, published), 'official_website');
      }
    }
    let webPeople = [];
    if (this.config.marketing.webSearchFallbackEnabled && this.webSearchLookup) {
      webPeople = await this.webSearchLookup(customer, domain).catch(() => []) || [];
    }
    // MiMo 二次补全人员补充（§四）：真实邮箱直接进候选不走拼格式；emailStatus 只许
    // published_official/unverified 永不标 verified；needsReview 转人工（真实校验交收件人可达性 4 查）
    let mimoInjected = 0;
    if (mimoPass?.status === 'ok') {
      for (const person of mimoPass.people || []) {
        const address = clean(person.email).toLowerCase();
        if (!address || seen.has(address)) continue;
        mimoInjected += 1;
        push({ id: '', name: clean(person.name), title: clean(person.title) || '',
          email: person.email, emailStatus: person.emailStatus === 'published_official' ? 'published_official' : 'unverified',
          linkedinUrl: clean(person.linkedinUrl) || '', sourceUrl: clean(person.sourceUrl) || '' },
          findExistingContact(contacts, person), 'mimo_research',
          { needsReview: person.emailStatus !== 'published_official' || !clean(person.sourceUrl) });
      }
    }
    const inferencePool = [...(freePeople || []), ...webPeople];
    const pattern = detectCorroboratedPattern(contacts, domain);
    if (domain) {
      for (const person of inferencePool) {
        if (!isInferableName(person.name, customer.companyName)) continue;
        const parts = personNameParts(person.name);
        const chosen = pattern || INFERRED_PATTERNS[0];
        push({ id: '', name: clean(person.name), title: clean(person.title) || '',
          email: `${chosen.build(parts.first, parts.last)}@${domain}`, emailStatus: 'inferred',
          linkedinUrl: clean(person.linkedinUrl) },
          findExistingContact(contacts, person), 'pattern_inferred',
          { needsReview: !pattern });
      }
    }
    const runSource = this.config.marketing.webSearchFallbackEnabled && webPeople.length
      ? 'web_search_fallback'
      : (this.config.marketing.websiteFallbackEnabled && evidence?.status === 'fetched'
        ? 'website_fallback' : 'fallback');
    const organization = evidence?.status === 'fetched'
      ? { id: '', name: evidence.title || customer.companyName, domain: normalizeDomain(evidence.finalUrl) || domain,
        website: evidence.finalUrl || '', description: evidence.description || '',
        country: customer.countryEnglish || customer.country, countryCode: customer.customerCode || customer.countryCode,
        evidenceSource: 'official_website' }
      : null;
    const confidence = organization ? scoreOrganization(customer, organization) : 0;
    const enrichedContacts = candidates.map((candidate) => ({
      contact: candidate.existingContact && clean(candidate.existingContact.email)
        ? candidate.existingContact
        : {
          id: '',
          name: clean(candidate.person.name) || clean(candidate.person.title) || `${customer.companyName} Team`,
          email: candidate.person.email,
          jobRole: clean(candidate.person.title) || '',
          linkedin: clean(candidate.person.linkedinUrl) || '',
          emailSource: candidate.source,
        },
      person: candidate.person,
      source: candidate.source,
      emailVerified: candidate.emailVerified,
      needsReview: Boolean(candidate.needsReview),
      changes: [],
      writebackApplied: false,
      writebackError: '',
    }));
    const status = enrichedContacts.length ? 'enriched' : 'contact_not_found';
    const first = enrichedContacts[0];
    const result = {
      status,
      customer: { ...customer, website: customer.website || organization?.website || customer.website },
      organization, confidence,
      contact: first?.contact || null,
      person: first?.person || null,
      contacts: enrichedContacts.map((item) => item.contact),
      contactCandidates: enrichedContacts,
      emailVerified: first?.emailVerified || false,
      changes: [],
      writebackApplied: true,
      fallback: { reason, inferredCount: enrichedContacts.filter((item) => item.source === 'pattern_inferred').length },
    };
    const mimoApplied = this.applyMimoResult(result, mimoPass);
    const run = this.marketing.recordEnrichment({
      researchSource, customerId: customer.id, companyName: customer.companyName,
      status: result.status, confidence,
      contactEmail: result.contact?.email || '', contactName: result.contact?.name || '',
      changes: [], details: {
        emailVerified: result.emailVerified,
        contactCount: enrichedContacts.length,
        sources: enrichedContacts.map((item) => item.source),
        organization: result.organization, enrichment: result,
        fallback: { reason, websiteFetched: evidence?.status === 'fetched', webPeopleCount: webPeople.length },
        ...mimoDetails(mimoPass, { conflicts: mimoApplied.conflicts, injectedCount: mimoInjected }),
      },
    });
    return { ...result, websiteEvidence: evidence, runId: run?.id || '', domainFallback: null };
  }

  async writeback(customer, contacts, organization, contactResult) {
    // AI 获客影子客户（ai:{leadId}）没有孚盟档案，跳过回填：
    // changes 置空防"未回填孚盟"质检误拦，existingContact 沿用影子联系人。
    if (customerSourceOf(customer?.id) === CUSTOMER_SOURCES.aiAcquisition) {
      const existing = contactResult.existingContact;
      return {
        applied: false,
        changes: [],
        contact: existing || (contactResult.person ? {
          id: '', name: contactResult.person.name, email: contactResult.person.email,
          jobRole: contactResult.person.title, linkedin: contactResult.person.linkedinUrl,
          emailSource: contactResult.source,
        } : null),
      };
    }
    const changes = [];
    if (!customer.website && organization?.website) {
      changes.push({ entity: 'customer', id: customer.id, field: 'web', value: organization.website });
    }
    const person = contactResult.person;
    const existing = contactResult.existingContact;
    if (person?.email && existing) {
      if (!clean(existing.name)) {
        changes.push({
          entity: 'contact', id: existing.id, field: 'contName',
          value: clean(person.name) || clean(person.title) || 'Apollo Contact',
        });
      }
      if (!existing.email) changes.push({ entity: 'contact', id: existing.id, field: 'mailAddress', value: person.email });
      if (!existing.linkedin && person.linkedinUrl) changes.push({ entity: 'contact', id: existing.id, field: 'linkedin', value: person.linkedinUrl });
      const alreadyRecorded = person.id && clean(existing.remarks).includes(person.id);
      if (((!existing.jobRole && person.title) || person.id) && !alreadyRecorded) {
        const apolloNote = [
          person.title ? `Apollo title: ${person.title}` : '',
          person.id ? `Apollo Person ID: ${person.id}` : '',
          `Enriched: ${new Date().toISOString()}`,
        ].filter(Boolean).join('; ');
        changes.push({
          entity: 'contact', id: existing.id, field: 'remarks',
          value: [clean(existing.remarks), apolloNote].filter(Boolean).join('\n'),
        });
      }
    } else if (person?.email) {
      changes.push({ entity: 'contact', id: '', field: 'create', value: person.email });
    }

    if (!this.config.fumeng.writebackEnabled || !changes.length) {
      return { applied: false, changes, contact: existing || (person ? {
        id: '', name: person.name, email: person.email, jobRole: person.title,
        linkedin: person.linkedinUrl, emailSource: 'apollo',
      } : null) };
    }

    const customerFields = Object.fromEntries(
      changes.filter((item) => item.entity === 'customer').map((item) => [item.field, item.value]),
    );
    if (Object.keys(customerFields).length) await this.fumeng.updateCustomerFields(customer.id, customerFields);

    let resolvedContact = existing;
    const contactFields = Object.fromEntries(
      changes.filter((item) => item.entity === 'contact' && item.field !== 'create')
        .map((item) => [item.field, item.value]),
    );
    if (existing && Object.keys(contactFields).length) {
      await this.fumeng.updateContactFields(existing.id, contactFields);
      resolvedContact = { ...existing, ...{
        name: contactFields.contName || existing.name,
        email: contactFields.mailAddress || existing.email,
        jobRole: person.title || existing.jobRole,
        linkedin: contactFields.linkedin || existing.linkedin,
        remarks: contactFields.remarks || existing.remarks,
      } };
    } else if (!existing && person?.email) {
      const contactName = clean(person.name) || clean(person.title) || 'Apollo Contact';
      const remarks = [
        contactResult.source === 'official_website' ? `Data source: Official website ${person.sourceUrl || ''}` : 'Data source: Apollo',
        person.title ? `Title: ${person.title}` : '',
        person.id ? `Person ID: ${person.id}` : '',
        `Verified: ${person.emailStatus || 'unknown'}`,
        `Enriched: ${new Date().toISOString()}`,
      ].filter(Boolean).join('; ');
      try {
        resolvedContact = await this.fumeng.addContact(customer, {
          name: contactName, email: person.email, jobRole: person.title,
          linkedin: person.linkedinUrl, remarks,
        });
      } catch (error) {
        if (!person.title || !/integer value|customint2|jobs/i.test(error.message)) throw error;
        resolvedContact = await this.fumeng.addContact(customer, {
          name: contactName, email: person.email, jobRole: '',
          linkedin: person.linkedinUrl, remarks,
        });
      }
      resolvedContact = { ...resolvedContact, jobRole: resolvedContact?.jobRole || person.title };
    }
    return { applied: true, changes, contact: resolvedContact };
  }

  // 开关关（决定 2）轻量路径：不跑任何背调收集（Apollo 搜索/reveal、官网抓取、DeepSeek 全不跑），
  // 只做军用排除等免费加工（prescore 用自带字段算）；孚盟联系人直接进候选，AI 线索候选为空——
  // 由 marketing-service 影子联系人并入（来源 ai_lead 口径一个像素不变）。
  async enrichWithoutResearch(customer, contacts = [], { researchSource = 'new', aiLead = false } = {}) {
    const prescore = {
      military: false, freeScore: 0, B: 0, total: 0, revealLimit: 0,
      unqualified: false, breakdown: {}, freePeople: [], freePeopleDomain: '',
    };
    if (RE_MILITARY.test(`${clean(customer.industry)} ${clean(customer.productRange)}`)) {
      prescore.military = true;
      prescore.breakdown = { military: true };
      const result = {
        status: 'military_excluded', customer, organization: null, confidence: 0,
        contact: null, changes: [], prescore: prescoreSummary(prescore),
      };
      const run = this.marketing.recordEnrichment({
        researchSource, customerId: customer.id, companyName: customer.companyName,
        status: result.status, confidence: 0,
        details: { prescore: prescoreSummary(prescore), skippedResearch: 'research_switch_off' },
      });
      return { ...result, websiteEvidence: undefined, runId: run?.id || '', domainFallback: null };
    }
    const domain = normalizeDomain(customer.website)
      || emailDomains(contacts).find((item) => !isNonCompanyDomain(item)) || '';
    const organization = {
      id: '', name: clean(customer.companyName), domain,
      website: cleanWebsiteUrl(customer.website) || '',
      description: '', country: customer.countryEnglish || customer.country,
      countryCode: customer.countryCode, evidenceSource: 'intake_fields',
    };
    const confidence = scoreOrganization(customer, organization);
    // 质量项里的行业线索/规模等免费字段计入前置分（A/D 花钱信号不算）
    prescore.breakdown.C = (clean(customer.industry) || clean(customer.productRange)) ? 20 : 0;
    prescore.breakdown.E = emailDomains(contacts).some((item) => !isNonCompanyDomain(item)) ? 10 : 0;
    prescore.freeScore = prescore.breakdown.C + prescore.breakdown.E;
    prescore.total = prescore.freeScore;
    const crmCandidates = aiLead ? [] : crmContactResults(customer, contacts);
    const contactCandidates = crmCandidates.map((candidate) => ({
      contact: candidate.existingContact && clean(candidate.existingContact.email)
        ? candidate.existingContact
        : {
          id: '', name: clean(candidate.person.name) || `${customer.companyName} Team`,
          email: candidate.person.email, jobRole: clean(candidate.person.title) || '',
          linkedin: clean(candidate.person.linkedinUrl) || '', emailSource: candidate.source,
        },
      person: candidate.person,
      source: candidate.source,
      emailVerified: false,
      needsReview: false,
      changes: [],
      writebackApplied: true,
      writebackError: '',
    }));
    const hasEmail = contactCandidates.length
      || (aiLead && (contacts || []).some((item) => RE_EMAIL.test(clean(item?.email))));
    const status = hasEmail ? 'enriched' : 'contact_not_found';
    const result = {
      status,
      customer: {
        ...customer,
        website: customer.website || organization.website,
        industry: customer.industry || organization.industry,
      },
      organization, confidence,
      contact: contactCandidates[0]?.contact || null,
      person: contactCandidates[0]?.person || null,
      contacts: contactCandidates.map((item) => item.contact),
      contactCandidates,
      emailVerified: false,
      changes: [],
      writebackApplied: true,
      prescore: prescoreSummary(prescore),
    };
    const run = this.marketing.recordEnrichment({
      researchSource, customerId: customer.id, companyName: customer.companyName,
      status: result.status, confidence,
      contactEmail: result.contact?.email || '', contactName: result.contact?.name || '',
      changes: [],
      details: {
        organization, prescore: prescoreSummary(prescore),
        skippedResearch: aiLead ? 'ai_lead_switch_off' : 'research_switch_off',
        sources: contactCandidates.map((item) => item.source),
      },
    });
    return { ...result, websiteEvidence: undefined, runId: run?.id || '', domainFallback: null };
  }

  async enrich(customer, contacts = [], { researchSource = 'new', expanded = false, fallbackOnly = false, aiLead = false } = {}) {
    if (!isMarketableCustomerState(customer.customerStateId)) {
      throw new AppError('客户不是可营销的未成交状态', {
        status: 409,
        code: 'CUSTOMER_NOT_ELIGIBLE',
      });
    }
    // 分级背调双开关（2026-10-31 决定 2，true=跑背调）：AI 获客线索跳过背调——获客系统已自带
    // 邮箱/公司名/联系人/网址，Apollo 搜索/reveal、官网抓取、DeepSeek 全不跑；孚盟客户跑背调。
    // 开关关 → 轻量路径：只做军用排除等免费加工，联系人用现成的。
    const researchEnabled = aiLead
      ? this.config?.marketing?.researchAiLeadsEnabled === true
      : this.config?.marketing?.researchFumengEnabled !== false;
    if (!researchEnabled) {
      return this.enrichWithoutResearch(customer, contacts, { researchSource, aiLead });
    }
    // 措施四延伸（2026-10-27 拍板）：额度耗尽已确认后，后续客户批量直走免费兜底，不再逐个打 Apollo 空转
    if (fallbackOnly && this.fallbackEnabled()) {
      return this.enrichFallback(customer, contacts, {
        researchSource: 'fallback', reason: 'apollo_credits_exhausted',
      });
    }
    // 措施四：当天 reveal 预算用尽 → 直接免费兜底（业务日切换自动恢复）
    if (!expanded && !this.revealBudgetLeft() && this.fallbackEnabled()) {
      return this.enrichFallback(customer, contacts, {
        researchSource: 'fallback', reason: 'reveal_daily_budget_exhausted',
      });
    }
    let fallback = null;
    let runSource = researchSource;
    let mimoPass = null;
    // 缺口检测（决定 3）：信息足 → 跳过收集环节（官网抓取、DeepSeek 搜索、Apollo reveal 都不跑，
    // details_json 记 skipped_no_need）；信息缺漏 → DeepSeek 主 + 官网正则补空。联系人用现成的。
    const gaps = this.config?.marketing?.researchGapCheckEnabled !== false
      ? researchGaps(customer, contacts)
      : { complete: false, gaps: [] };
    const skipCollection = gaps.complete;
    try {
      // 措施一（2026-10-27 拍板）：非 expanded 先算免费前置分，不达标不花一分。
      // 军用直接排除；免费分 <20 不做公司确认（B 不花）；总分 <40 reveal 0 人（转 needs_attention 人工看）。
      let prescore = null;
      let revealLimit = null;
      let skipOrganization = false;
      if (!expanded) {
        prescore = await this.prescoreCustomer(customer, contacts, {});
        if (prescore.military) {
          const result = {
            status: 'military_excluded', customer, organization: null, confidence: 0,
            contact: null, changes: [], prescore: prescoreSummary(prescore),
          };
          const run = this.marketing.recordEnrichment({
            researchSource: runSource, customerId: customer.id, companyName: customer.companyName,
            status: result.status, confidence: 0, details: { prescore: prescoreSummary(prescore) },
          });
          return { ...result, websiteEvidence: undefined, runId: run?.id || '', domainFallback: null };
        }
        // AI 获客豁免①（2026-10-30 拍板）：AI 线索已过人工闸门，前置分门是"防浪费 Apollo 积分"的，
        // 对 AI 线索是重复设卡——freeScore<20 也照常做公司确认（军用检测在上方保留，不受豁免影响）。
        skipOrganization = prescore.freeScore < 20 && !aiLead;
      }
      let organization = null;
      let confidence = 0;
      let websiteEvidence;
      const fallbackDetails = {};
      if (!skipOrganization) {
        ({ organization, confidence } = await this.findOrganization(customer, { expanded }));
        websiteEvidence = expanded ? await this.websiteResearch(cleanWebsiteUrl(customer.website) ||
          cleanWebsiteUrl(confidence >= this.config.apollo.minimumCompanyScore ? organization?.website : ''), { deep: true }) : undefined;
        if (expanded && (!organization || confidence < this.config.apollo.minimumCompanyScore) &&
            customer.website && websiteEvidence?.status === 'fetched' &&
            tokenSimilarity(customer.companyName, websiteEvidence.title) >= 0.5) {
          organization = { name: websiteEvidence.title, domain: normalizeDomain(websiteEvidence.finalUrl),
            website: websiteEvidence.finalUrl, description: websiteEvidence.description,
            country: customer.countryEnglish || customer.country, countryCode: customer.countryCode,
            evidenceSource: 'official_website' };
          confidence = scoreOrganization(customer, organization);
        }
        // P13 域名兜底：仅在按公司名匹配失败后触发，命中则用域名搜到的公司继续找人
        if (!organization || confidence < this.config.apollo.minimumCompanyScore) {
          fallback = await this.domainFallback(customer, contacts).catch(() => null);
          if (fallback) {
            organization = fallback.organization;
            confidence = scoreOrganization(customer, organization);
          }
        }
        // 兜底命中的单独记 source，便于事后统计这批低置信数据、必要时只关停这一路
        runSource = fallback
          ? (fallback.domainSource === 'website' ? 'domain_fallback' : 'domain_fallback_email')
          : researchSource;
        if (fallback) {
          fallbackDetails.domainFallback = { domain: fallback.domain, source: fallback.domainSource,
            peopleCount: fallback.peopleCount, countryChecked: fallback.countryChecked };
        }
        // MiMo 二次补全（方案 §二）：官网抓取后强制过一遍；门禁用原值判定，合并只改结果字段
        mimoPass = await this.runMimoResearch(customer, { websiteEvidence, contacts, skipResearch: skipCollection });
        if (!organization || (confidence < this.config.apollo.minimumCompanyScore && !fallback)) {
          const result = { status: 'company_mismatch', customer, organization, confidence, contact: null, changes: [],
            prescore: prescoreSummary(prescore) };
          const mimoApplied = this.applyMimoResult(result, mimoPass);
          const run = this.marketing.recordEnrichment({
            researchSource: runSource, customerId: customer.id, companyName: customer.companyName, status: result.status,
            confidence, apolloOrgId: organization?.id,
            details: { organization: result.organization, ...fallbackDetails,
              ...(prescore ? { prescore: prescoreSummary(prescore) } : {}),
              ...mimoDetails(mimoPass, { conflicts: mimoApplied.conflicts }) },
          });
          return { ...result, websiteEvidence, runId: run?.id || '', domainFallback: fallback };
        }
      }
      if (!mimoPass) mimoPass = await this.runMimoResearch(customer, { websiteEvidence, contacts, skipResearch: skipCollection });
      // 措施一 B 信号（公司匹配置信）与 reveal 档位：≥60→3 人、40-59→2 人、<40→0 人
      if (prescore) {
        const scoreB = skipOrganization ? 0 : (confidence >= 75 ? 30 : confidence >= 50 ? 15 : 0);
        prescore = { ...prescore, B: scoreB, total: prescore.freeScore + scoreB,
          breakdown: { ...(prescore.breakdown || {}), B: scoreB } };
        // AI 获客豁免①（2026-10-30 拍板）：total<40 不再置 unqualified/revealLimit=0，
        // AI 线索照常 reveal（档位逻辑不变）。孚盟客户（aiLead=false）行为一个像素不变。
        if (prescore.total < 40 && !aiLead) {
          prescore.unqualified = true;
          prescore.reason = prescore.reason || (skipOrganization ? 'free_score_below_20' : 'total_below_40');
          revealLimit = 0;
        } else {
          revealLimit = prescore.total >= 60 ? 3 : 2;
        }
      }
      const orgDomain = normalizeDomain(organization?.domain || customer.website);
      const reusablePeople = prescore?.freePeople?.length && normalizeDomain(prescore.freePeopleDomain) === orgDomain
        ? prescore.freePeople
        : null;
      // 缺口检测命中"信息足"（skipCollection）→ 不打 Apollo 搜索/reveal，联系人直接用现成的
      const contactResults = skipCollection
        ? crmContactResults(customer, contacts)
        : await this.findContacts(customer, contacts, organization, {
          expanded, websiteEvidence, revealLimit, people: reusablePeople,
        });
      if (!contactResults.length) {
        // 前置分不足且孚盟没有现成邮箱：最后走免费兜底链路（官网/网页/拼格式），仍然一分不花
        if (prescore?.unqualified && this.fallbackEnabled()) {
          const freeChain = await this.enrichFallback(customer, contacts, {
            researchSource: 'fallback', reason: prescore.reason, freePeople: prescore.freePeople, mimoPass,
          });
          return { ...freeChain, prescore: prescoreSummary(prescore) };
        }
        const result = { status: 'contact_not_found', customer, organization, confidence, contact: null, changes: [],
          prescore: prescoreSummary(prescore) };
        const mimoApplied = this.applyMimoResult(result, mimoPass);
        const run = this.marketing.recordEnrichment({
          researchSource: runSource, customerId: customer.id, companyName: customer.companyName, status: result.status,
          confidence, apolloOrgId: organization?.id,
          details: { organization: result.organization, ...fallbackDetails,
            ...(prescore ? { prescore: prescoreSummary(prescore) } : {}),
            ...mimoDetails(mimoPass, { conflicts: mimoApplied.conflicts }) },
        });
        return { ...result, websiteEvidence, runId: run?.id || '', domainFallback: fallback };
      }
      const enrichedContacts = [];
      for (const contactResult of contactResults) {
        try {
          // 跳过收集时联系人来自孚盟本身，没有 Apollo 新信息可回填
          const writeback = skipCollection
            ? { contact: contactResult.existingContact || null, changes: [], applied: true }
            : await this.writeback(customer, contacts, organization, contactResult);
          const contact = writeback.contact || {
            id: '',
            name: clean(contactResult.person.name) || clean(contactResult.person.title) || 'Apollo Contact',
            email: contactResult.person.email,
            jobRole: contactResult.person.title,
            linkedin: contactResult.person.linkedinUrl,
            emailSource: contactResult.source,
          };
          enrichedContacts.push({
            contact,
            person: contactResult.person,
            source: contactResult.source,
            emailVerified: isVerified(contactResult.person),
            changes: writeback.changes,
            writebackApplied: writeback.applied,
            writebackError: '',
          });
        } catch (error) {
          const existing = contactResult.existingContact;
          enrichedContacts.push({
            contact: {
              id: existing?.id || '',
              name: clean(existing?.name) || clean(contactResult.person.name) ||
                clean(contactResult.person.title) || 'Apollo Contact',
              email: contactResult.person.email,
              jobRole: contactResult.person.title || existing?.jobRole || '',
              linkedin: contactResult.person.linkedinUrl || existing?.linkedin || '',
              emailSource: contactResult.source,
            },
            person: contactResult.person,
            source: contactResult.source,
            emailVerified: isVerified(contactResult.person),
            changes: [],
            writebackApplied: false,
            writebackError: error.message,
          });
        }
      }
      // MiMo 二次补全人员补充（§四：emailStatus 只许 published_official/unverified 永不标 verified；
      // 不改首选联系人，新邮箱一律 needsReview 转人工，真实校验交收件人可达性 4 查）
      let mimoInjected = 0;
      if (mimoPass?.status === 'ok') {
        const knownEmails = new Set(enrichedContacts
          .map((item) => clean(item.person?.email).toLowerCase()).filter(Boolean));
        for (const person of mimoPass.people || []) {
          const address = clean(person.email).toLowerCase();
          if (!address || knownEmails.has(address)) continue;
          knownEmails.add(address);
          mimoInjected += 1;
          enrichedContacts.push({
            contact: { id: '', name: clean(person.name) || `${customer.companyName} Team`, email: person.email,
              jobRole: clean(person.title) || '', linkedin: clean(person.linkedinUrl) || '', emailSource: 'mimo_research' },
            person: { ...person },
            source: 'mimo_research',
            emailVerified: false,
            needsReview: true,
            changes: [],
            writebackApplied: false,
            writebackError: '',
          });
        }
      }
      const first = enrichedContacts[0];
      const result = {
        status: 'enriched', customer: {
          ...customer,
          website: customer.website || organization?.website,
          industry: customer.industry || organization?.industry,
        },
        organization, confidence, contact: first.contact, person: first.person,
        contacts: enrichedContacts.map((item) => item.contact),
        contactCandidates: enrichedContacts,
        emailVerified: first.emailVerified,
        changes: enrichedContacts.flatMap((item) => item.changes),
        writebackApplied: enrichedContacts.every((item) =>
          !item.writebackError && (item.writebackApplied || !item.changes.length)),
        prescore: prescoreSummary(prescore),
      };
      const mimoApplied = this.applyMimoResult(result, mimoPass);
      const run = this.marketing.recordEnrichment({
        researchSource: runSource, customerId: customer.id, companyName: customer.companyName, status: result.status,
        confidence, contactEmail: first.contact.email, contactName: first.contact.name,
        apolloOrgId: organization?.id, apolloPersonId: first.person?.id,
        changes: result.changes, details: {
          emailVerified: result.emailVerified,
          contactCount: enrichedContacts.length,
          sources: enrichedContacts.map((item) => item.source),
          writebackErrors: enrichedContacts.map((item) => item.writebackError).filter(Boolean),
          organization: result.organization, enrichment: result, ...fallbackDetails,
          ...(prescore ? { prescore: prescoreSummary(prescore) } : {}),
          ...mimoDetails(mimoPass, { conflicts: mimoApplied.conflicts, injectedCount: mimoInjected }),
        },
      });
      return { ...result, websiteEvidence, runId: run?.id || '', domainFallback: fallback };
    } catch (error) {
      // 额度耗尽（402/429）不是背调失败：切免费兜底链路继续，不打断当日流程
      if (error?.code === 'APOLLO_CREDITS_EXHAUSTED' && this.fallbackEnabled()) {
        return this.enrichFallback(customer, contacts, {
          researchSource: 'fallback', reason: `apollo_credits_exhausted: ${error.message}`, mimoPass,
        });
      }
      const run = this.marketing.recordEnrichment({
        researchSource: runSource, customerId: customer.id, companyName: customer.companyName, status: 'failed', error: error.message,
      });
      error.enrichmentRunId = run?.id || '';
      throw error;
    }
  }
}
