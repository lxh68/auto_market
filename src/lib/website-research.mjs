import dns from 'node:dns/promises';
import net from 'node:net';
import { getDomain } from 'tldts';
import { normalizeDomain } from './apollo-client.mjs';

const MAX_HTML_LENGTH = 750_000;
const MAX_EVIDENCE_LENGTH = 12_000;
const RELEVANCE_TERMS = [
  'mean well', 'meanwell', 'power supply', 'power supplies', 'switching power',
  'industrial automation', 'automation', 'electrical', 'electronics', 'control cabinet',
  'led driver', 'led lighting', 'fuentes de alimentación', 'fuentes switching',
  'automatización industrial', 'equipamiento industrial', 'electrónica', 'control industrial',
  'alimentation', 'automatisation', 'stromversorgung', 'automatisierung',
];

function decodeEntities(value) {
  const named = new Map([
    ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '],
  ]);
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const numeric = entity[1].toLowerCase() === 'x'
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(numeric) ? String.fromCodePoint(numeric) : match;
    }
    return named.get(entity.toLowerCase()) ?? match;
  });
}

function compact(value) {
  return decodeEntities(value).replace(/\s+/g, ' ').trim();
}

function tagContent(html, tagName) {
  const match = String(html || '').match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
  return compact(match?.[1]?.replace(/<[^>]+>/g, ' ') || '');
}

function metaContent(html, name) {
  const tags = String(html || '').match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const attributes = {};
    for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
    }
    if ((attributes.name || attributes.property || '').toLowerCase() === name.toLowerCase()) {
      return compact(attributes.content);
    }
  }
  return '';
}

export function extractWebsiteEvidence(html, finalUrl = '') {
  const source = String(html || '').slice(0, MAX_HTML_LENGTH);
  const title = tagContent(source, 'title');
  const description = metaContent(source, 'description') || metaContent(source, 'og:description');
  const keywords = metaContent(source, 'keywords');
  const visibleText = compact(source
    .replace(/<!--([\s\S]*?)-->/g, ' ')
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' '));
  const combined = compact([title, description, keywords, visibleText].filter(Boolean).join(' '));
  const normalized = combined.toLowerCase();
  const matchedTerms = RELEVANCE_TERMS.filter((term) => normalized.includes(term));
  const meanWellMentioned = /\bmean\s*well\b|\bmeanwell\b/i.test(combined);
  return {
    status: combined ? 'fetched' : 'empty',
    finalUrl,
    title,
    description,
    keywords,
    text: combined.slice(0, MAX_EVIDENCE_LENGTH),
    signals: {
      meanWellMentioned,
      matchedTerms,
      directFit: meanWellMentioned,
    },
  };
}

function isPublicIp(address) {
  const value = String(address || '').toLowerCase().split('%')[0];
  if (net.isIP(value) === 4) {
    const parts = value.split('.').map(Number);
    const [a, b] = parts;
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIP(value) === 6) {
    return !(value === '::' || value === '::1' || value.startsWith('fc') ||
      value.startsWith('fd') || /^fe[89ab]/.test(value));
  }
  return false;
}

async function assertPublicHost(hostname, lookupImpl) {
  if (hostname === 'localhost' || net.isIP(hostname)) {
    if (!isPublicIp(hostname)) throw new Error('官网地址指向本地或私有网络');
    return;
  }
  const addresses = await lookupImpl(hostname, { all: true });
  if (!addresses.length || addresses.some((item) => !isPublicIp(item.address))) {
    throw new Error('官网域名未解析到公共网络地址');
  }
}

async function readPage(url, { fetchImpl, lookupImpl, timeoutMs, siteDomain = '' }) {
  let current = new URL(url);
  for (let redirect = 0; redirect < 4; redirect += 1) {
    if (!['http:', 'https:'].includes(current.protocol) || current.username || current.password) throw new Error('官网地址协议无效');
    if (siteDomain && getDomain(current.hostname) !== siteDomain) throw new Error('官网补证据不跟随外部网站');
    await assertPublicHost(current.hostname, lookupImpl);
    const response = await fetchImpl(current, {
      redirect: 'manual', headers: { accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8',
        'user-agent': 'KULON-B2B-Research/1.0' }, signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      current = new URL(response.headers.get('location'), current); continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = response.headers.get('content-type') || '';
    if (type && !/text\/html|application\/xhtml\+xml|text\/plain/i.test(type)) throw new Error(`不支持的官网内容类型：${type}`);
    const html = (await response.text()).slice(0, MAX_HTML_LENGTH);
    return { html, evidence: extractWebsiteEvidence(html, current.toString()) };
  }
  throw new Error('官网重定向次数过多');
}

function evidenceLinks(html, root) {
  const links = [];
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const url = new URL(decodeEntities(match[1]), root);
      if (!['http:', 'https:'].includes(url.protocol) || getDomain(url.hostname) !== getDomain(new URL(root).hostname)) continue;
      if (!/product|about|company|contact|solution|automation|power|电源|产品|关于|联系/i.test(url.pathname + match[2])) continue;
      url.hash = ''; if (url.search || /\.(pdf|jpg|png|zip)$/i.test(url.pathname)) continue;
      if (url.href !== root) links.push(url.href);
    } catch {}
  }
  return [...new Set(links)].slice(0, 3);
}

export async function researchWebsite(website, {
  fetchImpl = fetch, lookupImpl = dns.lookup, timeoutMs = 20_000, deep = false,
} = {}) {
  const domain = normalizeDomain(website);
  const empty = { finalUrl: '', title: '', description: '', keywords: '', text: '',
    signals: { meanWellMentioned: false, matchedTerms: [], directFit: false } };
  if (!domain) return { ...empty, status: 'missing' };
  let lastError = '';
  for (const protocol of ['https:', 'http:']) {
    try {
      const options = { fetchImpl, lookupImpl, timeoutMs };
      const first = await readPage(`${protocol}//${domain}/`, options);
      if (!deep) return first.evidence;
      const root = first.evidence.finalUrl;
      const urls = evidenceLinks(first.html, root);
      if (!urls.length) urls.push(...['products', 'about-us', 'contact-us'].map((p) => new URL(p, root).href));
      const pages = [first]; const failures = [];
      for (const url of urls.slice(0, 3)) {
        try { pages.push(await readPage(url, { ...options, siteDomain: getDomain(new URL(root).hostname) })); }
        catch (error) { failures.push({ url, error: error.message }); }
      }
      const evidence = extractWebsiteEvidence(pages.map((page) => page.evidence.text.slice(0, 3000)).join(' '), root);
      const publicContacts = new Map();
      for (const page of pages) {
        const visible = page.html.replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
        for (const found of visible.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) {
          const email = found[0].toLowerCase();
          if (getDomain(email.split('@')[1]) === getDomain(new URL(root).hostname)) {
            publicContacts.set(email, { email, sourceUrl: page.evidence.finalUrl });
          }
        }
      }
      return { ...first.evidence, ...evidence, title: first.evidence.title, description: first.evidence.description,
        pages: pages.map((page) => ({ url: page.evidence.finalUrl, title: page.evidence.title })),
        publicContacts: [...publicContacts.values()].slice(0, 5), pageFailures: failures };
    } catch (error) { lastError = error.message; }
  }
  return { ...empty, status: 'failed', error: lastError || '官网读取失败' };
}
