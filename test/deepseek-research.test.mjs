// DeepSeek 联网搜索+抓取工具层（2026-10-31 二轮拍板）：DeepSeek 只做搜索+抓网页（手和眼），
// 结构化识别归 MiMo（mimo-client.extractResearch，另见 mimo-research.test.mjs）。
// 本文件按官方《网页搜索与抓取》文档校准请求形状（query≤128/need_content/summary 优先）、
// 新增 fetchPage、错误映射面（httpStatus 透传供上层判 401/402 账号级）。fetchImpl 注入惯例同前。
import assert from 'node:assert/strict';
import test from 'node:test';
import { DeepSeekResearchClient, flattenSearchResults } from '../src/lib/deepseek-research.mjs';

const dsConfig = {
  apiKey: 'sk-ds',
  searchUrl: 'https://api.deepseek.com/v1/tools/search',
  fetchUrl: 'https://api.deepseek.com/v1/tools/fetch',
  model: 'deepseek-v4-pro',
};

// ── flattenSearchResults 宽容归一（官方 results[] 优先，summary 给模型阅读）─────

test('flattenSearchResults handles strings, text fields and nested output shapes', () => {
  assert.equal(flattenSearchResults(null), '');
  assert.equal(flattenSearchResults(undefined), '');
  assert.equal(flattenSearchResults('plain text'), 'plain text');
  assert.equal(flattenSearchResults({ text: ' top answer ' }), 'top answer');
  assert.equal(flattenSearchResults({ content: 'body' }), 'body');
  assert.equal(flattenSearchResults({ output: { text: 'nested' } }), 'nested');
  assert.equal(flattenSearchResults({ output: { content: 'nested body' } }), 'nested body');
  // 顶层 text 优先于 output
  assert.equal(flattenSearchResults({ text: 'first', output: { text: 'second' } }), 'first');
});

test('flattenSearchResults prefers summary over content and snippet per item', () => {
  const text = flattenSearchResults({
    results: [
      {
        title: 'Apex', url: 'https://apex.example',
        snippet: 'front-end snippet', summary: 'model-facing summary', content: 'full content',
      },
      { title: 'Ben', link: 'https://ben.example', description: 'Directory entry' },
      'raw string item',
    ],
  });
  assert.equal(text, [
    'Apex — https://apex.example — model-facing summary',
    'Ben — https://ben.example — Directory entry',
    'raw string item',
  ].join('\n'));
  // summary 缺失时退 content，再退 snippet（organic 别名同样支持）
  assert.equal(
    flattenSearchResults({ organic: [{ title: 'Cid', link: 'https://cid.example', content: 'long body', snippet: 'short' }] }),
    'Cid — https://cid.example — long body',
  );
});

test('flattenSearchResults expands result arrays with field aliases and caps at 10 items', () => {
  const viaResults = flattenSearchResults({
    results: [
      { title: 'Apex', url: 'https://apex.example', snippet: 'Industrial supplies' },
      { title: 'Apex dir', link: 'https://dir.example/apex', description: 'Directory entry' },
      'raw string item',
    ],
  });
  assert.equal(viaResults, [
    'Apex — https://apex.example — Industrial supplies',
    'Apex dir — https://dir.example/apex — Directory entry',
    'raw string item',
  ].join('\n'));
  // organic/sourceUrl 别名同样支持，超出 10 条截断
  const many = flattenSearchResults({
    organic: Array.from({ length: 12 }, (_, index) => ({ title: `t${index}`, sourceUrl: `https://x.example/${index}` })),
  });
  assert.equal(many.split('\n').length, 10);
  assert.equal(flattenSearchResults({ items: ['only'] }), 'only');
});

test('flattenSearchResults falls back to truncated JSON for unknown shapes', () => {
  assert.equal(
    flattenSearchResults({ weird: { nested: 'shape' }, n: 1 }),
    JSON.stringify({ weird: { nested: 'shape' }, n: 1 }).slice(0, 8000),
  );
  // 识别出的搜索数组全为空 → 视作搜索无结果（空串，走 DEEPSEEK_SEARCH_EMPTY 降级），不喂空壳 JSON
  assert.equal(flattenSearchResults({ results: [] }), '');
});

// ── DeepSeekResearchClient：配置判定 / 请求形状 / 空结果 / 错误映射面 ──────────

test('configured requires apiKey plus both tool URLs (model no longer required)', () => {
  assert.equal(new DeepSeekResearchClient(dsConfig).configured, true);
  assert.equal(new DeepSeekResearchClient({ ...dsConfig, apiKey: '' }).configured, false);
  assert.equal(new DeepSeekResearchClient({ ...dsConfig, searchUrl: '' }).configured, false);
  assert.equal(new DeepSeekResearchClient({ ...dsConfig, fetchUrl: '' }).configured, false);
  // 2026-10-31 起提取归 MiMo，DEEPSEEK_MODEL 不再是必配项
  assert.equal(new DeepSeekResearchClient({ ...dsConfig, model: '' }).configured, true);
  assert.equal(new DeepSeekResearchClient({}).configured, false);
});

test('search rejects with CONFIG_MISSING when not configured', async () => {
  const client = new DeepSeekResearchClient({});
  await assert.rejects(client.search('Apex'), (error) => error.code === 'CONFIG_MISSING');
});

test('search posts {query<=128, count, need_content} with dual auth headers and flattens the response', async () => {
  const seen = [];
  const client = new DeepSeekResearchClient(dsConfig, {
    fetchImpl: async (url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({
        results: [{ title: 'Apex', url: 'https://apex.example', summary: 'psu maker summary' }],
      }), { status: 200 });
    },
  });
  const text = await client.search('Apex industrial site:apex.example');
  assert.equal(text, 'Apex — https://apex.example — psu maker summary');
  assert.equal(seen[0].url, dsConfig.searchUrl);
  assert.equal(seen[0].headers.authorization, 'Bearer sk-ds');
  assert.equal(seen[0].headers['api-key'], 'sk-ds');
  assert.deepEqual(seen[0].body, { query: 'Apex industrial site:apex.example', count: 10, need_content: true });
  // query 超长截断到官方上限 128 字符
  const long = await client.search('x'.repeat(300));
  assert.equal(long.length > 0, true);
  assert.equal(seen[1].body.query.length, 128);
});

test('search throws DEEPSEEK_SEARCH_EMPTY when no usable result comes back', async () => {
  const client = new DeepSeekResearchClient(dsConfig, {
    fetchImpl: async () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
  });
  await assert.rejects(client.search('Apex'), (error) => error.code === 'DEEPSEEK_SEARCH_EMPTY');
});

test('search surfaces upstream httpStatus (e.g. 402) for account-level mapping', async () => {
  const client = new DeepSeekResearchClient(dsConfig, {
    fetchImpl: async () => new Response(JSON.stringify({
      error: { message: 'Insufficient Balance' },
    }), { status: 402 }),
  });
  await assert.rejects(client.search('Apex'), (error) => {
    assert.equal(error.code, 'UPSTREAM_HTTP_ERROR');
    assert.equal(error.details.httpStatus, 402);
    assert.match(error.message, /Insufficient Balance/);
    return true;
  });
});

test('fetchPage posts {url} and returns the Markdown content', async () => {
  const seen = [];
  const client = new DeepSeekResearchClient(dsConfig, {
    fetchImpl: async (url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({
        title: 'Apex Industrial', content: '# Apex\nIndustrial power supplies',
      }), { status: 200 });
    },
  });
  const page = await client.fetchPage('https://apex.example');
  assert.deepEqual(page, { title: 'Apex Industrial', content: '# Apex\nIndustrial power supplies' });
  assert.equal(seen[0].url, dsConfig.fetchUrl);
  assert.equal(seen[0].headers.authorization, 'Bearer sk-ds');
  assert.deepEqual(seen[0].body, { url: 'https://apex.example' });
});

test('fetchPage throws DEEPSEEK_FETCH_EMPTY when neither title nor content comes back', async () => {
  const client = new DeepSeekResearchClient(dsConfig, {
    fetchImpl: async () => new Response(JSON.stringify({ title: '', content: '' }), { status: 200 }),
  });
  await assert.rejects(client.fetchPage('https://apex.example'), (error) => error.code === 'DEEPSEEK_FETCH_EMPTY');
});

test('fetchPage surfaces 403/404 with httpStatus so callers can degrade to the fallback channel', async () => {
  for (const status of [403, 404]) {
    const client = new DeepSeekResearchClient(dsConfig, {
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'fetch rejected' } }), { status }),
    });
    await assert.rejects(client.fetchPage('https://apex.example'), (error) => {
      assert.equal(error.details.httpStatus, status);
      return true;
    });
  }
});

// 2026-10-31 拍板：DeepSeek 只用来搜索和抓取——不再有 researchCustomer 聊天提取段。
test('client exposes only search/fetchPage tooling (no chat extraction)', () => {
  const client = new DeepSeekResearchClient(dsConfig);
  assert.equal(typeof client.search, 'function');
  assert.equal(typeof client.fetchPage, 'function');
  assert.equal(client.researchCustomer, undefined);
});
