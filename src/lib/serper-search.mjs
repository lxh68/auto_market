// Serper 搜索兜底通道（2026-10-31 二轮拍板）：主通道（DeepSeek Search+Fetch）失败/未配置时，
// 用 Serper（Google SERP）搜公开信息，抓网页用 Node 内置 fetch 等价 httpx（website-research 既有
// SSRF 防护/重定向≤4/HTML→文本，同栈实现），材料同样交 MiMo 提取（大脑统一）。
// 接口形状：POST https://google.serper.dev/search，头 X-API-KEY，body { q, num }，
// 响应 organic[]（title/link/snippet）——flattenSearchResults 已兼容 organic 别名。
// 错误口径与 DeepSeek 同表：401/402 账号级（402 提示充值）、429/5xx 可重试、无结果 SERPER_SEARCH_EMPTY。
import { AppError, readJsonResponse, requireConfiguration } from './errors.mjs';
import { flattenSearchResults } from './deepseek-research.mjs';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

export class SerperSearchClient {
  constructor(config = {}, { fetchImpl = fetch } = {}) {
    this.config = config || {};
    this.fetch = fetchImpl;
  }

  get configured() {
    return Boolean(this.config.apiKey && this.config.searchUrl);
  }

  // Serper 搜索：关键词 → 公开信息文本（organic 标题/链接/摘要）。
  async search(query, { timeoutMs, count } = {}) {
    requireConfiguration({
      SERPER_API_KEY: this.config.apiKey,
      SERPER_SEARCH_URL: this.config.searchUrl,
    }, 'Serper 搜索');
    const response = await this.fetch(this.config.searchUrl, {
      method: 'POST',
      headers: {
        'X-API-KEY': this.config.apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ q: clean(query).slice(0, 256), num: Math.min(Math.max(Number(count) || 10, 1), 10) }),
      signal: AbortSignal.timeout(Math.min(Math.max(Number(timeoutMs) || this.config.timeoutMs || 30_000, 5_000), 60_000)),
    });
    const data = await readJsonResponse(response, 'Serper 搜索');
    const text = flattenSearchResults(data);
    if (!text) {
      throw new AppError('Serper 搜索没有返回可用结果', {
        status: 502,
        code: 'SERPER_SEARCH_EMPTY',
      });
    }
    return text;
  }
}
