// 公司名质量守卫（2026-11-04 拍板，分级拦截）。
//
// 背景：获客管道把网页栏目词/文章标题当公司名入库（Aktualności「新闻」、Tabela 1「表1」、
// Projekty「项目」等），导致转接配额白烧、人工审读浪费，还混进政府/市政机构。
//
// 分级：
//   A 级 public_institution —— 政府/公共机构：.gov 域名或市政/采购职务。入口拒收，不入池。
//   B 级 suspect           —— 公司名疑似网页栏目词：入库但打标，转接前需人工确认改名。
//   ok                     —— 正常企业，行为与改造前完全一致。
//
// 设计原则：宁可标记不可误杀。B 级只提示不改名也不拦入库；A 级只用高置信规则
// （.gov 域名 / 市政职务），实测 47 条池子里 0 误杀（Projekty/Products 这类"名字错但人是真的"
// 只进 B 级，改名即可正常发送）。

const PUBLIC_INSTITUTION_TITLE_PATTERN = /\b(municipal|government|governorate|public procurement|city council|town council|commune|mayor|town hall|ministry|prefecture|county office)\b/i;
const GOVERNMENT_DOMAIN_PATTERN = /(^|\.)gov(\.[a-z]{2,})?$/i;

// 网页菜单/栏目词（归一化后精确匹配）。发现新词往里加即可，加一个词零风险。
const NAVIGATION_WORDS = new Set([
  // 英语
  'news', 'products', 'projects', 'about', 'about us', 'contact', 'home', 'services',
  'offer', 'offers', 'downloads', 'references', 'portfolio', 'gallery', 'blog', 'pricing',
  'support', 'career', 'careers', 'faq', 'products and services', 'our projects',
  // 波兰语（实测来源）
  'aktualnosci', 'aktualne', 'produkty', 'projekty', 'realizacje', 'o nas', 'o firmie',
  'kontakt', 'strona glowna', 'oferta', 'uslugi', 'do pobrania', 'cennik', 'galeria',
  'wsparcie', 'kariera', 'rejestr umow', 'latarnie uliczne, oprawy',
]);

// 菜单词正则形态（带编号的表格、首页别名等）。
const NAVIGATION_PATTERNS = [
  /^tabela\s*\d*$/,
  /^strona\s*(glowna|główna)$/,
  /^produkty\s*\d*$/,
];

// 职务泛称：用于"公司名 == 联系人名"的辅助判据（真实企业联系人通常有具体职务）。
const GENERIC_TITLE_PATTERN = /\b(general|office|inquir|contact|administration|info|reception|secretariat)\b/i;

// 公司后缀：出现这些词的名称不按"标题句式"处理（Foshan GrowSpec BioTech Co., Ltd. 这类正常长名）。
const LEGAL_SUFFIX_PATTERN = /\b(co\.?,?\s*ltd|company|limited|llc|inc|gmbh|s\.?a\.?|s\.?r\.?l\.?|sp\.?\s*z\s*o\.?o|corp|corporation|group|holdings?|plc|pte|pty|bv|nv|ag|oy|ab|as)\b/i;

const COMPANY_SUFFIXES = /\b(co\.?,?|ltd|limited|llc|inc|gmbh|s\.?a\.?|s\.?r\.?l\.?|sp\.?\s*z\s*o\.?\s*o|corp|corporation|company|group|holdings?|plc|pte|pty)\b/i;

export function normalizeCompanyName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // 去变音符号：Aktualności → Aktualnosci
    .toLowerCase()
    .replace(/[«»"'`]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/g, '')
    .trim();
}

function domainOf(lead = {}) {
  const fromEmail = String(lead.contactEmail || '').split('@')[1] || '';
  return String(lead.domain || fromEmail || '').trim().toLowerCase();
}

// A 级：政府/公共机构（拒收）。
export function isPublicInstitution(lead = {}) {
  const host = domainOf(lead);
  if (host && GOVERNMENT_DOMAIN_PATTERN.test(host)) return true;
  const jobTitle = String(lead.jobTitle || '');
  if (PUBLIC_INSTITUTION_TITLE_PATTERN.test(jobTitle)) return true;
  return false;
}

// B 级：公司名疑似网页栏目词（标记 + 建议名）。
export function isSuspiciousCompanyName(lead = {}) {
  const raw = String(lead.companyName || '').trim();
  const normalized = normalizeCompanyName(raw);
  if (!normalized) return false;
  if (NAVIGATION_WORDS.has(normalized)) return true;
  if (NAVIGATION_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  // 标题句式信号（真实公司名极少出现）：
  if (raw.includes(':') && !LEGAL_SUFFIX_PATTERN.test(raw)) return true;
  if (String(raw).split(/\s+/).filter(Boolean).length >= 7 && !LEGAL_SUFFIX_PATTERN.test(raw)) return true;
  // 括号里带解释性短语（>1 词），如 "oświetlenie architektoniczne (iluminacja obiektów)"；
  // 正常公司括号多为地名/缩写（"Foo (Shanghai) Co., Ltd."）只有 1 词。
  const paren = raw.match(/\(([^)]{0,120})\)/);
  if (paren && !LEGAL_SUFFIX_PATTERN.test(raw) && paren[1].trim().split(/\s+/).filter(Boolean).length >= 2) return true;
  // 名字 == 联系人名，且职务是泛称（真实联系人一般不会有个人姓名 = 公司名 + 泛称职务）。
  const contactName = normalizeCompanyName(lead.contactName);
  if (contactName && contactName === normalized
    && GENERIC_TITLE_PATTERN.test(String(lead.jobTitle || ''))
    && !COMPANY_SUFFIXES.test(raw)) return true;
  return false;
}

// 从域名生成建议名：ledline.pl → Ledline；warehouse-lighting.com → Warehouse Lighting。
export function suggestCompanyNameFromDomain(domain = '') {
  const host = String(domain || '').split('@')[1] || String(domain || '');
  const cleanHost = host.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, '');
  const parts = cleanHost.split('.').filter(Boolean);
  if (parts.length < 2) return '';
  // 二级域名：example.com.br 取 example；example.co.uk 取 example。
  const skip = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'biz']);
  let index = parts.length - 2;
  if (skip.has(parts[index]) && index - 1 >= 0) index -= 1;
  const brand = parts[index];
  if (!brand || brand.length < 2) return '';
  return brand
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

// 统一入口：一条线索的名称体检结果。
export function evaluateLeadName(lead = {}) {
  if (isPublicInstitution(lead)) {
    return {
      level: 'public_institution',
      reason: '疑似政府/公共机构（.gov 域名或市政/采购职务），不适合营销',
      suggested: '',
    };
  }
  if (isSuspiciousCompanyName(lead)) {
    const suggested = suggestCompanyNameFromDomain(lead.domain || lead.contactEmail || '');
    return {
      level: 'suspect',
      reason: suggested
        ? `公司名疑似网页栏目词，建议改为「${suggested}」（来源：域名）`
        : '公司名疑似网页栏目词，请人工确认公司全称',
      suggested,
    };
  }
  return { level: 'ok', reason: '', suggested: '' };
}
