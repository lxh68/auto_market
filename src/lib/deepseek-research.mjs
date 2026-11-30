// DeepSeek 联网背调工具层（2026-10-31 二轮拍板）：DeepSeek 只做「搜索 + 抓网页」两件事
// （手和眼），结构化识别统一交 MiMo 模型（大脑，mimo-client.extractResearch）。
// 按 DeepSeek 官方《网页搜索与抓取》文档校准：
//   ① search()  POST https://api.deepseek.com/v1/tools/search
//               body { query(≤128字), count(1~50), need_content:true }（无结果不计费，正文白拿）
//               响应 { results:[{ title,url,snippet(给前端),summary(给模型 600~800字),content,... }] }
//               flatten 优先取 summary（文档明说"适用于给模型阅读"），空则 content/snippet。
//   ② fetchPage() POST https://api.deepseek.com/v1/tools/fetch
//               body { url(≤8192，须含 host) } → { title, content(Markdown) }，抓客户官网页。
// 错误映射（2026-10-31 拍板）：401(key 无效)/402(余额不足，告警提示充值)/CONFIG_MISSING 账号级
// 当日停环；Fetch 403(安全策略拒)/404(抓不到正文) 单条级，该家降级走 Serper 兜底；408/429/5xx
// 可重试（连败 10 家停环）；400 是代码 bug 改代码，不当永久。计费 Search/Fetch 各 5 元/千次成功。
import { AppError, readJsonResponse, requireConfiguration } from './errors.mjs';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

// 搜索响应宽容归一：官方形状 results[] 优先（summary → content → snippet），兼容 organic/items 等
// 别名（Serper 兜底通道复用同一函数）；不认识的形状整体 JSON 化截断，模型照提不误。
export function flattenSearchResults(data) {
  if (data === undefined || data === null) return '';
  if (typeof data === 'string') return data;
  for (const key of ['text', 'content', 'answer', 'summary']) {
    if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim();
  }
  if (data.output && typeof data.output === 'object') {
    for (const key of ['text', 'content', 'answer']) {
      if (typeof data.output[key] === 'string' && data.output[key].trim()) return data.output[key].trim();
    }
  }
  for (const key of ['results', 'organic', 'items', 'data', 'pages']) {
    const list = data[key];
    if (Array.isArray(list) && list.length) {
      return list.slice(0, 10).map((item) => {
        if (typeof item === 'string') return item;
        const title = clean(item?.title || item?.name || '');
        const url = clean(item?.url || item?.link || item?.sourceUrl || '');
        // summary 是官方"给模型阅读"的概要，优先于 content/snippet
        const snippet = clean(item?.summary || item?.content || item?.snippet
          || item?.description || item?.text || '').slice(0, 1500);
        return [title, url, snippet].filter(Boolean).join(' — ');
      }).filter(Boolean).join('\n').slice(0, 12000);
    }
  }
  // 识别出的搜索数组全为空 → 搜索无结果，返回空串让调用方抛 DEEPSEEK_SEARCH_EMPTY / SERPER_SEARCH_EMPTY
  // 走降级，不把 '{"results":[]}' 这类空壳 JSON 喂给提取模型冒充结果。
  if (['results', 'organic', 'items', 'data', 'pages'].some((key) => Array.isArray(data[key]))) {
    return '';
  }
  try {
    return JSON.stringify(data).slice(0, 8000);
  } catch {
    return '';
  }
}

export class DeepSeekResearchClient {
  constructor(config = {}, { fetchImpl = fetch } = {}) {
    this.config = config || {};
    this.fetch = fetchImpl;
  }

  // 2026-10-31 起 DeepSeek 只做搜索+抓取（提取归 MiMo），model 不再是必配项；
  // 两个 URL 未配置时由 config.mjs 给官方默认地址，这里如实判定。
  get configured() {
    return Boolean(this.config.apiKey && this.config.searchUrl && this.config.fetchUrl);
  }

  // ① DeepSeek Search API：关键词 → 公开信息文本。鉴权双头兼容（Bearer 为主，api-key 备）。
  async search(query, { timeoutMs } = {}) {
    requireConfiguration({
      DEEPSEEK_API_KEY: this.config.apiKey,
      DEEPSEEK_SEARCH_URL: this.config.searchUrl,
      DEEPSEEK_FETCH_URL: this.config.fetchUrl,
    }, 'DeepSeek 联网搜索');
    const response = await this.fetch(this.config.searchUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'api-key': this.config.apiKey,
        'content-type': 'application/json',
      },
      // 官方文档：query 1~128 字符必填；count 1~50 默认 10；need_content 白拿正文当补充材料。
      body: JSON.stringify({ query: clean(query).slice(0, 128), count: 10, need_content: true }),
      signal: AbortSignal.timeout(Math.min(Math.max(Number(timeoutMs) || this.config.searchTimeoutMs || 30_000, 5_000), 60_000)),
    });
    const data = await readJsonResponse(response, 'DeepSeek 搜索');
    const text = flattenSearchResults(data);
    if (!text) {
      throw new AppError('DeepSeek 搜索没有返回可用结果', {
        status: 502,
        code: 'DEEPSEEK_SEARCH_EMPTY',
      });
    }
    return text;
  }

  // ② DeepSeek Fetch API：抓客户官网页（锚点=官网网址）→ Markdown 正文，材料交 MiMo 提取。
  // 403（安全策略拒）/404（抓不到正文）是单条级错误，由上层降级走 Serper 兜底，不算永久。
  async fetchPage(url, { timeoutMs } = {}) {
    requireConfiguration({
      DEEPSEEK_API_KEY: this.config.apiKey,
      DEEPSEEK_SEARCH_URL: this.config.searchUrl,
      DEEPSEEK_FETCH_URL: this.config.fetchUrl,
    }, 'DeepSeek 抓取');
    const target = clean(url).slice(0, 8192);
    const response = await this.fetch(this.config.fetchUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'api-key': this.config.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ url: target }),
      signal: AbortSignal.timeout(Math.min(Math.max(Number(timeoutMs) || this.config.fetchTimeoutMs || 30_000, 5_000), 60_000)),
    });
    const data = await readJsonResponse(response, 'DeepSeek 抓取');
    const title = clean(data?.title);
    const content = clean(data?.content);
    if (!content && !title) {
      throw new AppError('DeepSeek 抓取没有返回正文', {
        status: 502,
        code: 'DEEPSEEK_FETCH_EMPTY',
      });
    }
    return { title, content };
  }

  async testConnection() {
    requireConfiguration({
      DEEPSEEK_API_KEY: this.config.apiKey,
      DEEPSEEK_SEARCH_URL: this.config.searchUrl,
      DEEPSEEK_FETCH_URL: this.config.fetchUrl,
    }, 'DeepSeek 联网搜索');
    return { ok: true, searchUrl: this.config.searchUrl, fetchUrl: this.config.fetchUrl };
  }
}
