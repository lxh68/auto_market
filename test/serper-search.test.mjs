// Serper 搜索兜底通道（2026-10-31 二轮拍板）：请求形状（X-API-KEY 头 / {q,num}）、
// organic 别名复用 flattenSearchResults、空结果与错误映射面（httpStatus 透传）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { SerperSearchClient } from '../src/lib/serper-search.mjs';

const serperConfig = {
  apiKey: 'sk-serper', searchUrl: 'https://google.serper.dev/search', timeoutMs: 30_000,
};

test('configured requires apiKey and searchUrl together', () => {
  assert.equal(new SerperSearchClient(serperConfig).configured, true);
  assert.equal(new SerperSearchClient({ ...serperConfig, apiKey: '' }).configured, false);
  assert.equal(new SerperSearchClient({ ...serperConfig, searchUrl: '' }).configured, false);
  assert.equal(new SerperSearchClient({}).configured, false);
});

test('search rejects with CONFIG_MISSING when not configured', async () => {
  const client = new SerperSearchClient({});
  await assert.rejects(client.search('Apex'), (error) => error.code === 'CONFIG_MISSING');
});

test('search posts {q,num} with the X-API-KEY header and flattens organic results', async () => {
  const seen = [];
  const client = new SerperSearchClient(serperConfig, {
    fetchImpl: async (url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({
        organic: [
          { title: 'Apex', link: 'https://apex.example', snippet: 'psu maker' },
          { title: 'Apex dir', link: 'https://dir.example/apex', snippet: 'Directory entry' },
        ],
      }), { status: 200 });
    },
  });
  const text = await client.search('Apex industrial site:apex.example');
  assert.equal(text, [
    'Apex — https://apex.example — psu maker',
    'Apex dir — https://dir.example/apex — Directory entry',
  ].join('\n'));
  assert.equal(seen[0].url, 'https://google.serper.dev/search');
  assert.equal(seen[0].headers['X-API-KEY'], 'sk-serper');
  assert.deepEqual(seen[0].body, { q: 'Apex industrial site:apex.example', num: 10 });
});

test('search throws SERPER_SEARCH_EMPTY when no organic result comes back', async () => {
  const client = new SerperSearchClient(serperConfig, {
    fetchImpl: async () => new Response(JSON.stringify({ organic: [] }), { status: 200 }),
  });
  await assert.rejects(client.search('Apex'), (error) => error.code === 'SERPER_SEARCH_EMPTY');
});

test('search surfaces upstream httpStatus (401/402) for account-level mapping', async () => {
  for (const status of [401, 402]) {
    const client = new SerperSearchClient(serperConfig, {
      fetchImpl: async () => new Response(JSON.stringify({ message: 'invalid api key' }), { status }),
    });
    await assert.rejects(client.search('Apex'), (error) => {
      assert.equal(error.code, 'UPSTREAM_HTTP_ERROR');
      assert.equal(error.details.httpStatus, status);
      return true;
    });
  }
});
