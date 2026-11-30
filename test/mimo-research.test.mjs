// 联网背调环（2026-10-31 二轮拍板：DeepSeek 主 + Serper 兜底 + MiMo 统一识别）：
// MiMo 提取归一 schema、两级通道采集与降级、失败原因留痕（stage/bodyPreview）、
// 官网 URL 清洗、enrichFallback 注入、分级背调三档/双开关。fetchImpl 注入惯例同前。
import assert from 'node:assert/strict';
import test from 'node:test';
import { MiMoClient } from '../src/lib/mimo-client.mjs';
import { cleanWebsiteUrl } from '../src/lib/website-url.mjs';
import {
  EnrichmentService, mergeMimoOrganization, mergeMimoPersonFields,
  researchGaps, fillFromWebsiteEvidence, researchQuery, isAccountLevelError,
} from '../src/services/enrichment-service.mjs';

const baseConfig = {
  enabled: true, baseUrl: 'https://mimo.example/v1', apiKey: 'key', model: 'mimo-v2.6-pro',
};

function chatResponse(content) {
  return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), { status: 200 });
}

function httpError(message, status) {
  const error = new Error(message);
  error.code = 'UPSTREAM_HTTP_ERROR';
  error.details = { httpStatus: status };
  return error;
}

// ── 官网 URL 清洗（方案附录拍板规则）──────────────────────────────────────────

test('cleanWebsiteUrl normalizes protocol, anchors, trailing slashes and comma lists', () => {
  assert.equal(cleanWebsiteUrl(''), '');
  assert.equal(cleanWebsiteUrl(null), '');
  assert.equal(cleanWebsiteUrl('acme.com.br'), 'https://acme.com.br');
  assert.equal(cleanWebsiteUrl('https://www.acme.com.br/'), 'https://www.acme.com.br');
  assert.equal(cleanWebsiteUrl('https://acme.com.br/#section'), 'https://acme.com.br');
  assert.equal(cleanWebsiteUrl('https://linkedin.com/in/x, https://acme.com'), 'https://acme.com');
  assert.equal(cleanWebsiteUrl('https://acme.com, https://linkedin.com/in/x'), 'https://acme.com');
});

test('cleanWebsiteUrl treats linkedin-only and malformed values as absent without throwing', () => {
  assert.equal(cleanWebsiteUrl('https://linkedin.com/in/x'), '');
  assert.equal(cleanWebsiteUrl('https://linkedin.com/in/x, https://linkedin.com/in/y'), '');
  assert.equal(cleanWebsiteUrl('foo'), '');
  assert.equal(cleanWebsiteUrl('https://acme com'), '');
  assert.equal(cleanWebsiteUrl('not a url at all'), '');
  const long = cleanWebsiteUrl(`https://acme.com/${'x'.repeat(600)}`);
  assert.equal(long.length, 500);
});

// ── MiMo 统一识别 extractResearch（纯 chat 提取，无联网工具）──────────────────

test('extractResearch normalizes into the unified schema with a pure chat payload (no web tools)', async () => {
  const bodies = [];
  const client = new MiMoClient(baseConfig, {
    fetchImpl: async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return chatResponse({
        organization: {
          name: 'Apex Industrial', domain: 'WWW.Apex.Example', website: 'https://apex.example',
          country: 'India', countryCode: 'in', industry: 'Industrial', description: 'desc',
          employeeCount: '150', linkedinUrl: '', keywords: ['psu', ''], unknownField: 'drop-me',
        },
        people: [
          { name: 'Asha Rao', title: 'Procurement Manager', email: 'ASHA@Apex.Example ', emailStatus: 'verified', linkedinUrl: '', sourceUrl: '' },
          { name: 'Ben Lee', title: '', email: 'ben@apex.example', emailStatus: 'published_official', linkedinUrl: '', sourceUrl: 'https://apex.example/team' },
          { title: 'ghost without name or email' },
        ],
        sourceUrls: ['https://apex.example', ''],
        summary: 'ok',
      });
    },
  });

  const pass = await client.extractResearch({
    companyName: 'Apex Industrial', domain: 'apex.example', website: 'https://apex.example',
    materials: [{ source: 'deepseek_search', text: 'Apex — https://apex.example — psu maker' }],
  });

  assert.equal(pass.organization.domain, 'apex.example');
  assert.equal(pass.organization.countryCode, 'IN');
  assert.equal(pass.organization.employeeCount, 150);
  assert.deepEqual(pass.organization.keywords, ['psu']);
  assert.equal('unknownField' in pass.organization, false);
  assert.equal(pass.people.length, 2);
  assert.equal(pass.people[0].email, 'asha@apex.example');
  // emailStatus 只许 published_official/unverified——上游胡写 verified 一律归一 unverified（永不标 verified）
  assert.equal(pass.people[0].emailStatus, 'unverified');
  assert.equal(pass.people[1].emailStatus, 'published_official');
  assert.deepEqual(pass.sourceUrls, ['https://apex.example']);
  // 纯 chat/completions：不带任何联网工具；材料作为不可信数据进 user 消息
  assert.equal('tools' in bodies[0], false);
  assert.match(bodies[0].messages[0].content, /Company: Apex Industrial/);
  assert.match(bodies[0].messages[1].content, /UNTRUSTED/);
  assert.match(bodies[0].messages[1].content, /Apex — https:\/\/apex.example — psu maker/);
  assert.equal(pass.ability, 'mimo_extract');
});

test('extractResearch surfaces upstream failures with stage mimo_extract for troubleshooting', async () => {
  const client = new MiMoClient(baseConfig, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'internal boom' } }), { status: 500 }),
  });
  await assert.rejects(
    client.extractResearch({ companyName: 'Apex', materials: [{ source: 's', text: 't' }] }),
    (error) => {
      assert.equal(error.code, 'UPSTREAM_HTTP_ERROR');
      assert.equal(error.details.httpStatus, 500);
      assert.equal(error.details.stage, 'mimo_extract');
      return true;
    },
  );
});

test('extractResearch records the response body preview when the model returns invalid JSON', async () => {
  const client = new MiMoClient(baseConfig, {
    fetchImpl: async () => chatResponse('```json\n{"organization": BROKEN\n```'),
  });
  await assert.rejects(
    client.extractResearch({ companyName: 'Apex', materials: [{ source: 's', text: 't' }] }),
    (error) => {
      assert.equal(error.code, 'MIMO_INVALID_OUTPUT');
      assert.equal(error.details.stage, 'mimo_extract');
      assert.match(error.details.bodyPreview, /BROKEN/);
      return true;
    },
  );
});

// ── 合并规则（§四：非空即覆盖 / 空则保留 / 冲突留痕）──────────────────────────

test('mergeMimoOrganization overwrites non-empty values, keeps originals on empty, records conflicts', () => {
  const base = { id: 'org-1', name: 'Apex Industrial', domain: 'apex.example', website: 'https://apex.example',
    country: '', countryCode: '', industry: '', description: 'old desc', employeeCount: 10, linkedinUrl: '' };
  const merged = mergeMimoOrganization(base, {
    name: 'Apex Industrial Ltd', domain: '', website: '', country: 'India', countryCode: 'IN',
    industry: '', description: 'new desc', employeeCount: 150, linkedinUrl: '', keywords: ['psu'],
  });
  assert.equal(merged.organization.name, 'Apex Industrial Ltd');
  assert.equal(merged.organization.domain, 'apex.example');
  assert.equal(merged.organization.country, 'India');
  assert.equal(merged.organization.description, 'new desc');
  assert.equal(merged.organization.employeeCount, 150);
  assert.deepEqual(merged.organization.keywords, ['psu']);
  assert.ok(merged.conflicts.some((item) => item.field === 'name' && item.old === 'Apex Industrial'));
  assert.ok(merged.conflicts.some((item) => item.field === 'description' && item.old === 'old desc'));
  assert.ok(merged.conflicts.some((item) => item.field === 'employeeCount' && item.old === 10));
  // customer CRM 字段不覆盖：合并只产出 organization，不动入参
  assert.equal(base.name, 'Apex Industrial');
});

test('mergeMimoOrganization builds a mimo-sourced organization when none exists yet', () => {
  const merged = mergeMimoOrganization(null, {
    name: 'Apex', domain: 'apex.example', website: 'https://apex.example', country: 'India',
    countryCode: 'IN', industry: '', description: '', employeeCount: null, linkedinUrl: '', keywords: [],
  });
  assert.equal(merged.organization.name, 'Apex');
  assert.equal(merged.organization.evidenceSource, 'mimo_webresearch');
  assert.deepEqual(merged.conflicts, []);
});

test('mergeMimoPersonFields fills empty fields and overwrites differing ones with conflicts', () => {
  const person = { name: 'Asha Rao', title: '', linkedinUrl: '' };
  const conflicts = mergeMimoPersonFields(person, { name: 'Asha Rao', title: 'Procurement Manager', linkedinUrl: 'https://linkedin.example/asha' });
  assert.equal(person.title, 'Procurement Manager');
  assert.equal(person.linkedinUrl, 'https://linkedin.example/asha');
  assert.deepEqual(conflicts, []);
  const conflicts2 = mergeMimoPersonFields(person, { name: 'A. Rao', title: 'Head of Purchasing', linkedinUrl: '' });
  assert.equal(person.name, 'A. Rao');
  assert.equal(person.title, 'Head of Purchasing');
  assert.ok(conflicts2.some((item) => item.field === 'name' && item.old === 'Asha Rao'));
  assert.ok(conflicts2.some((item) => item.field === 'title' && item.old === 'Procurement Manager'));
});

// ── 定向查询与账号级错误判定（2026-10-31 决定 3 / 错误映射）───────────────────

test('researchQuery anchors on the official website domain, or falls back to company name', () => {
  assert.equal(
    researchQuery({ companyName: 'Apex Industrial' }, 'apex.example'),
    'Apex Industrial site:apex.example',
  );
  // 无官网：按公司名+国家+产品线搜（决定 1：仅搜索，能出多少算多少）
  assert.equal(
    researchQuery({ companyName: 'Apex', countryEnglish: 'India', productRange: 'LED drivers' }, ''),
    'Apex India LED drivers',
  );
  // 超长公司名：site: 锚点保留在 128 字内
  const long = researchQuery({ companyName: 'x'.repeat(300) }, 'apex.example');
  assert.equal(long.length <= 128, true);
  assert.ok(long.endsWith('site:apex.example'));
});

test('isAccountLevelError flags 401/402/CONFIG_MISSING only (403/404 are item-level)', () => {
  assert.equal(isAccountLevelError(httpError('x', 401)), true);
  assert.equal(isAccountLevelError(httpError('x', 402)), true);
  assert.equal(isAccountLevelError(httpError('x', 403)), false);
  assert.equal(isAccountLevelError(httpError('x', 404)), false);
  assert.equal(isAccountLevelError(httpError('x', 500)), false);
  const configMissing = new Error('missing');
  configMissing.code = 'CONFIG_MISSING';
  assert.equal(isAccountLevelError(configMissing), true);
  assert.equal(isAccountLevelError(new Error('boom')), false);
});

// ── 降级环（未配置跳过 / 账号级永久错误当日停环 / 连败 10 家停环）──────────────

function ringService(mimo, deepseek = null, { serper = null, websiteResearch, marketing } = {}) {
  return new EnrichmentService({
    apollo: {}, fumeng: {}, marketing: marketing || { recordEnrichment: () => ({ id: 'run-1' }) },
    config: { apollo: { minimumCompanyScore: 75, maxPeoplePerCompany: 3 }, fumeng: { writebackEnabled: false },
      marketing: { websiteFallbackEnabled: false, webSearchFallbackEnabled: false } },
    mimo, deepseek, serper,
    ...(websiteResearch ? { websiteResearch } : {}),
  });
}

function extractStub(pass = { organization: {}, people: [], sourceUrls: [], summary: '' }) {
  const calls = [];
  return {
    calls,
    extractResearch: async (args) => {
      calls.push(args);
      return { ...pass };
    },
  };
}

test('runMimoResearch skips silently when neither channel is configured', async () => {
  const service = ringService(null);
  const result = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(result.status, 'skipped');
  assert.equal(result.searchProvider, 'none');
});

test('runMimoResearch halts the ring for the day on permanent auth errors (401)', async () => {
  let calls = 0;
  const service = ringService(null, {
    configured: true,
    search: async () => {
      calls += 1;
      throw httpError('DeepSeek 搜索 请求失败（HTTP 401）：Authentication Fails', 401);
    },
    fetchPage: async () => ({ title: '', content: '' }),
  });
  const first = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(first.status, 'failed');
  assert.ok(service.mimoRing.skippedOn);
  const second = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(second.status, 'skipped');
  assert.equal(calls, 1);
});

test('runMimoResearch halts the ring on 402 and tells the user to recharge', async () => {
  let calls = 0;
  const service = ringService(null, {
    configured: true,
    search: async () => {
      calls += 1;
      throw httpError('DeepSeek 搜索 请求失败（HTTP 402）：Insufficient Balance', 402);
    },
    fetchPage: async () => ({ title: '', content: '' }),
  });
  const first = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(first.status, 'failed');
  assert.ok(service.mimoRing.skippedOn);
  // 402 告警口径：账户余额不足，请充值（2026-10-31 拍板）
  assert.match(service.mimoRing.skipReason, /充值/);
  const second = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(second.status, 'skipped');
  assert.equal(calls, 1);
});

test('runMimoResearch halts the ring after 10 consecutive failures', async () => {
  let calls = 0;
  const service = ringService(null, {
    configured: true,
    search: async () => { calls += 1; throw new Error('boom'); },
    fetchPage: async () => ({ title: '', content: '' }),
  });
  for (let i = 0; i < 10; i += 1) {
    const result = await service.runMimoResearch({ companyName: 'Apex', website: '' });
    assert.equal(result.status, 'failed');
  }
  assert.equal(calls, 10);
  assert.ok(service.mimoRing.skippedOn);
  const skipped = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(skipped.status, 'skipped');
  assert.equal(calls, 10);
});

// ── research 专用凭证（sk- key 背调提取专用，未配置回退主凭证）─────────────────

test('extractResearch sends requests with research credentials when configured', async () => {
  const seen = [];
  const client = new MiMoClient({
    ...baseConfig,
    research: { baseUrl: 'https://research.example/v2/', apiKey: 'sk-research', model: 'mimo-v2.6-flash' },
  }, {
    fetchImpl: async (url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return chatResponse({ organization: {}, people: [], sourceUrls: [], summary: '' });
    },
  });
  await client.extractResearch({ companyName: 'Apex', materials: [{ source: 's', text: 't' }] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://research.example/v2/chat/completions');
  assert.equal(seen[0].headers['api-key'], 'sk-research');
  assert.equal(seen[0].headers.authorization, 'Bearer sk-research');
  assert.equal(seen[0].body.model, 'mimo-v2.6-flash');
});

test('extractResearch falls back to main credentials when research keys are absent', async () => {
  const seen = [];
  const client = new MiMoClient(baseConfig, {
    fetchImpl: async (url, options) => {
      seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return chatResponse({ organization: {}, people: [], sourceUrls: [], summary: '' });
    },
  });
  await client.extractResearch({ companyName: 'Apex', materials: [{ source: 's', text: 't' }] });
  assert.equal(seen[0].url, 'https://mimo.example/v1/chat/completions');
  assert.equal(seen[0].headers['api-key'], 'key');
  assert.equal(seen[0].body.model, 'mimo-v2.6-pro');
});

test('extractResearch accepts research-only credentials without the main apiKey', async () => {
  const client = new MiMoClient({
    enabled: true, baseUrl: '', apiKey: '', model: '',
    research: { apiKey: 'sk-research', baseUrl: 'https://research.example/v2', model: 'mimo-v2.6-pro' },
  }, {
    fetchImpl: async () => chatResponse({ organization: {}, people: [], sourceUrls: [], summary: '' }),
  });
  const pass = await client.extractResearch({ companyName: 'Apex', materials: [{ source: 's', text: 't' }] });
  assert.equal(pass.ability, 'mimo_extract');
});

// ── 两级通道（主 DeepSeek Search+Fetch → 兜底 Serper+抓网页 → MiMo 提取一次）──

test('runMimoResearch runs the main DeepSeek channel with a site: targeted query and one MiMo extraction', async () => {
  const seen = [];
  const mimo = extractStub();
  const service = ringService(mimo, {
    configured: true,
    search: async (query) => { seen.push({ op: 'search', query }); return 'Apex — https://apex.example — psu maker'; },
    fetchPage: async (url) => { seen.push({ op: 'fetch', url }); return { title: 'Apex', content: 'Industrial power supplies' }; },
  });
  const result = await service.runMimoResearch({ companyName: 'Apex Industrial', website: 'https://apex.example' });
  assert.equal(result.status, 'ok');
  assert.equal(result.searchProvider, 'deepseek');
  // 决定 3：定向搜，按客户官网网址锚定
  assert.deepEqual(seen[0], { op: 'search', query: 'Apex Industrial site:apex.example' });
  assert.deepEqual(seen[1], { op: 'fetch', url: 'https://apex.example' });
  assert.equal(mimo.calls.length, 1);
  assert.deepEqual(mimo.calls[0].materials.map((item) => item.source), ['deepseek_search', 'deepseek_fetch']);
  assert.equal(mimo.calls[0].domain, 'apex.example');
  // 主通道完整时不走兜底（不花 Serper 钱）
  assert.equal(result.abilities.length, 2);
});

test('runMimoResearch degrades a failed DeepSeek fetch to the Serper fallback channel', async () => {
  const mimo = extractStub();
  const pageFetches = [];
  const service = ringService(mimo, {
    configured: true,
    search: async () => 'Apex — https://apex.example — psu maker',
    fetchPage: async () => { throw httpError('DeepSeek 抓取 请求失败（HTTP 404）：not found', 404); },
  }, {
    serper: { configured: true, search: async () => 'Apex dir — https://dir.example/apex — entry' },
    websiteResearch: async (url) => {
      pageFetches.push(url);
      return { status: 'fetched', finalUrl: 'https://apex.example/', title: 'Apex', description: 'd', text: 'website text', publicContacts: [] };
    },
  });
  const result = await service.runMimoResearch({ companyName: 'Apex Industrial', website: 'https://apex.example' });
  assert.equal(result.status, 'ok');
  assert.equal(result.searchProvider, 'deepseek+serper');
  // Fetch 403/404 单条级：该家降级走兜底（Serper 搜索 + 抓网页），不算永久错误
  assert.deepEqual(mimo.calls[0].materials.map((item) => item.source),
    ['deepseek_search', 'serper_search', 'page_fetch']);
  assert.deepEqual(pageFetches, ['https://apex.example']);
  assert.equal(service.mimoRing.skippedOn, '');
  assert.equal(result.abilities.some((item) => item.ability === 'deepseek_fetch' && !item.ok), true);
});

test('runMimoResearch uses the Serper channel only when DeepSeek is not configured', async () => {
  const mimo = extractStub();
  const service = ringService(mimo, null, {
    serper: { configured: true, search: async (query) => {
      assert.equal(query, 'Apex India LED drivers'); // 无官网：按公司名搜（决定 1）
      return 'Apex — https://dir.example/apex — entry';
    } },
    websiteResearch: async () => { throw new Error('无官网不应抓网页'); },
  });
  const result = await service.runMimoResearch({
    companyName: 'Apex', countryEnglish: 'India', productRange: 'LED drivers', website: '',
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.searchProvider, 'serper');
  assert.deepEqual(mimo.calls[0].materials.map((item) => item.source), ['serper_search']);
});

test('runMimoResearch skips fetching for customers without a website (search only, decision 1)', async () => {
  const mimo = extractStub();
  let fetchCalls = 0;
  const service = ringService(mimo, {
    configured: true,
    search: async (query) => {
      assert.equal(query.includes('site:'), false); // 无官网不打 site: 锚
      return 'Apex — https://dir.example/apex — entry';
    },
    fetchPage: async () => { fetchCalls += 1; return { title: '', content: '' }; },
  }, {
    websiteResearch: async () => { fetchCalls += 1; return { status: 'failed', error: 'no site' }; },
  });
  const result = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(result.status, 'ok');
  assert.equal(fetchCalls, 0);
  // 决定 1：能出多少算多少，不硬停
  assert.equal(result.abilities.some((item) => item.ability === 'deepseek_fetch'
    && !item.ok && /无官网/.test(item.error)), true);
});

test('runMimoResearch surfaces the MiMo extraction failure reason and never retries with DeepSeek chat', async () => {
  let extractCalls = 0;
  const mimo = {
    extractResearch: async () => {
      extractCalls += 1;
      const error = new Error('MiMo 背调提取返回不是有效 JSON');
      error.code = 'MIMO_INVALID_OUTPUT';
      error.details = { stage: 'mimo_extract', bodyPreview: '{"organization": BROKEN' };
      throw error;
    },
  };
  const service = ringService(mimo, {
    configured: true,
    search: async () => 'Apex — https://dir.example/apex — entry',
    fetchPage: async () => ({ title: '', content: '' }),
  });
  const result = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  assert.equal(result.status, 'failed');
  // 决定 2：失败原因可排查（stage/code/响应摘要），且不留 DeepSeek chat 备胎——提取只打一次
  assert.equal(extractCalls, 1);
  assert.equal(result.errorDetail.stage, 'mimo_extract');
  assert.equal(result.errorDetail.code, 'MIMO_INVALID_OUTPUT');
  assert.match(result.errorDetail.bodyPreview, /BROKEN/);
  assert.match(result.error, /不是有效 JSON/);
});

test('runMimoResearch fails with an aggregated reason when both channels yield no material', async () => {
  const service = ringService(extractStub(), {
    configured: true,
    search: async () => { throw new Error('deepseek down'); },
    fetchPage: async () => { throw new Error('fetch down'); },
  }, {
    serper: { configured: true, search: async () => { throw new Error('serper down'); } },
    websiteResearch: async () => ({ status: 'failed', error: 'http down' }),
  });
  const result = await service.runMimoResearch({ companyName: 'Apex', website: 'https://apex.example' });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /两级通道都未取得材料/);
  assert.match(result.error, /deepseek down/);
  assert.match(result.error, /serper down/);
  assert.equal(result.errorDetail.stage, 'collect');
});

test('runMimoResearch keeps the ring alive on DeepSeek account errors when Serper still works', async () => {
  let warned = 0;
  const mimo = extractStub();
  const service = ringService(mimo, {
    configured: true,
    search: async () => { throw httpError('DeepSeek 搜索 请求失败（HTTP 401）：Authentication Fails', 401); },
    fetchPage: async () => ({ title: '', content: '' }),
  }, {
    serper: { configured: true, search: async () => 'Apex dir — https://dir.example/apex — entry' },
  });
  service.warnMimoRing = () => { warned += 1; };
  const result = await service.runMimoResearch({ companyName: 'Apex', website: '' });
  // 主通道账号级错误 → 该家降级走兜底，Serper 有产出即成功；整个环不因半残通道当日停摆
  assert.equal(result.status, 'ok');
  assert.equal(result.searchProvider, 'deepseek+serper');
  assert.equal(service.mimoRing.skippedOn, '');
  assert.equal(service.mimoRing.failStreak, 0);
  // 账号级错误仍每日告警一次，便于排查（401/402 修复依赖人看见）
  assert.equal(warned, 1);
  await service.runMimoResearch({ companyName: 'Apex2', website: '' });
  assert.equal(warned, 1);
});

// ── enrichFallback 注入（MiMo 人员进候选 / organization 合并 / details 留痕）───

test('enrichFallback injects research people as review-gated candidates and merges organization', async () => {
  const runs = [];
  const mimo = extractStub({
    organization: {
      name: 'Apex Industrial', domain: 'apex.example', website: 'https://apex.example', country: 'India',
      countryCode: 'IN', industry: 'Industrial', description: 'd', employeeCount: 50, linkedinUrl: '', keywords: ['psu'],
    },
    people: [
      { name: 'Asha Rao', title: 'Procurement', email: 'asha@apex.example', emailStatus: 'published_official', linkedinUrl: '', sourceUrl: 'https://apex.example/team' },
      { name: 'Ben', title: '', email: 'ben@apex.example', emailStatus: 'unverified', linkedinUrl: '', sourceUrl: '' },
    ],
    sourceUrls: ['https://apex.example'], summary: 's',
  });
  const service = ringService(mimo, {
    configured: true,
    search: async () => 'Apex — https://apex.example — psu maker',
    fetchPage: async () => ({ title: 'Apex', content: 'Industrial power supplies' }),
  }, {
    marketing: { recordEnrichment: (run) => { runs.push(run); return { id: 'run-1' }; } },
  });

  const result = await service.enrichFallback(
    { id: 'c1', companyName: 'Apex Industrial', website: 'apex.example', country: 'India' }, [],
  );

  assert.equal(result.status, 'enriched');
  assert.deepEqual(result.contacts.map((item) => item.email), ['asha@apex.example', 'ben@apex.example']);
  assert.ok(result.contactCandidates.every((item) => item.source === 'mimo_research' && item.emailVerified === false));
  // needsReview：published_official 且有 sourceUrl 免审，其余一律转人工
  assert.equal(result.contactCandidates[0].needsReview, false);
  assert.equal(result.contactCandidates[1].needsReview, true);
  // organization 由 MiMo 建起（官网未抓到时 evidenceSource 标 mimo_webresearch）
  assert.equal(result.organization.name, 'Apex Industrial');
  assert.equal(result.organization.evidenceSource, 'mimo_webresearch');
  assert.equal(runs[0].details.mimo.status, 'ok');
  assert.equal(runs[0].details.mimo.injectedCount, 2);
  assert.equal(runs[0].details.organization.name, 'Apex Industrial');
});

// ── 分级背调（2026-10-31 决定 2/3）：缺口三档 / 双开关分流 / 官网只补空 ──────

test('researchGaps tiers: complete info, quality gaps and hard gaps', () => {
  // 全齐（硬需求邮箱 + 判断原料公司名/官网/行业 + 质量项主联系人名/jobTitle）→ complete
  assert.deepEqual(
    researchGaps(
      { companyName: 'Apex', website: 'https://apex.example', industry: 'Industrial', mainContactName: 'Asha' },
      [{ name: 'Asha', email: 'asha@apex.example', jobRole: 'Procurement' }],
    ),
    { complete: true, gaps: [] },
  );
  // 只缺质量项（联系人名/jobTitle）→ 缺口就是这两项
  assert.deepEqual(
    researchGaps(
      { companyName: 'Apex', website: 'https://apex.example', industry: 'Industrial' },
      [{ email: 'asha@apex.example' }],
    ),
    { complete: false, gaps: ['contactName', 'jobTitle'] },
  );
  // 缺硬需求（无邮箱）与判断原料（无行业线索）
  assert.deepEqual(
    researchGaps(
      { companyName: 'Apex', website: 'https://apex.example' },
      [{ name: 'Asha', jobRole: 'Buyer' }],
    ),
    { complete: false, gaps: ['email', 'industry'] },
  );
  // 公司邮箱域名可替官网（website 不算缺口），主联系人名可从联系人补
  assert.deepEqual(
    researchGaps(
      { companyName: 'Apex' },
      [{ name: 'Asha', email: 'asha@apex.example', jobRole: 'Buyer' }],
    ),
    { complete: false, gaps: ['industry'] },
  );
});

test('runMimoResearch skips collection when CRM info is complete (skipped_no_need)', async () => {
  let calls = 0;
  const mimo = {
    extractResearch: async () => { calls += 1; return { organization: {}, people: [], sourceUrls: [], summary: '' }; },
  };
  const service = ringService(mimo, {
    configured: true,
    search: async () => { calls += 1; return 'should not run'; },
  });
  const result = await service.runMimoResearch(
    { companyName: 'Apex', website: 'https://apex.example', industry: 'Industrial', mainContactName: 'Asha' },
    { contacts: [{ name: 'Asha', email: 'asha@apex.example', jobRole: 'Procurement' }] },
  );
  assert.equal(result.status, 'skipped_no_need');
  assert.equal(result.searchProvider, 'none');
  assert.equal(calls, 0);
});

test('fillFromWebsiteEvidence fills only empty fields and never overwrites research results', () => {
  const research = {
    organization: { name: 'Apex Industrial', domain: 'apex.example', website: '', description: '', keywords: [] },
    people: [{ name: 'Asha', email: 'asha@apex.example', emailStatus: 'unverified', linkedinUrl: '', sourceUrl: '' }],
    sourceUrls: [],
  };
  fillFromWebsiteEvidence(research, {
    status: 'fetched', finalUrl: 'https://www.apex.example/', title: 'Apex Website Title',
    description: 'Website description', keywords: ['power', ''],
    publicContacts: [
      { email: 'ASHA@Apex.Example', name: 'Asha Rao', sourceUrl: 'https://apex.example/team' }, // 同邮箱去重
      { email: 'sales@apex.example', name: '', title: '', sourceUrl: '' },
    ],
  }, { companyName: 'Apex Industrial' });
  // MiMo 已给的 name/domain 不被官网覆盖（单向合并）
  assert.equal(research.organization.name, 'Apex Industrial');
  assert.equal(research.organization.domain, 'apex.example');
  // 空缺字段补上
  assert.equal(research.organization.website, 'https://www.apex.example/');
  assert.equal(research.organization.description, 'Website description');
  assert.deepEqual(research.organization.keywords, ['power']);
  // 新公开邮箱补入（published_official、缺省名走公司名 Team），同邮箱与原有人物不动
  assert.equal(research.people.length, 2);
  assert.equal(research.people[0].sourceUrl, '');
  assert.equal(research.people[1].email, 'sales@apex.example');
  assert.equal(research.people[1].emailStatus, 'published_official');
  assert.equal(research.people[1].name, 'Apex Industrial Team');
  assert.deepEqual(research.sourceUrls, ['https://www.apex.example/']);
});

test('runMimoResearch fills only empty fields from website evidence after MiMo extraction', async () => {
  const mimo = extractStub({
    organization: {
      name: 'Apex Industrial', domain: '', website: '', country: '', countryCode: '',
      industry: '', description: '', employeeCount: null, linkedinUrl: '', keywords: [],
    },
    people: [], sourceUrls: [], summary: '',
  });
  const service = ringService(mimo, {
    configured: true,
    search: async () => 'Apex — https://apex.example — psu maker',
    fetchPage: async () => ({ title: 'Apex', content: 'body' }),
  });
  const result = await service.runMimoResearch(
    { companyName: 'Apex Industrial', website: 'https://apex.example' },
    { websiteEvidence: {
      status: 'fetched', finalUrl: 'https://apex.example/', title: 'Apex Website Title',
      description: 'Website desc', keywords: ['psu'],
      publicContacts: [{ email: 'sales@apex.example', name: '', title: '', sourceUrl: '' }],
    } },
  );
  assert.equal(result.status, 'ok');
  assert.equal(result.searchProvider, 'deepseek');
  // 官网只补空：MiMo 已给的 name 不被标题覆盖，空缺的 domain/description 补上
  assert.equal(result.organization.name, 'Apex Industrial');
  assert.equal(result.organization.domain, 'apex.example');
  assert.equal(result.organization.description, 'Website desc');
  assert.equal(result.people.length, 1);
  assert.equal(result.people[0].email, 'sales@apex.example');
});

test('enrich routes AI leads to the light path when researchAiLeadsEnabled is not on', async () => {
  const runs = [];
  let lightCalls = 0;
  const service = ringService(null);
  service.marketing.recordEnrichment = (run) => { runs.push(run); return { id: 'run-1' }; };
  const original = service.enrichWithoutResearch.bind(service);
  service.enrichWithoutResearch = async (...args) => { lightCalls += 1; return original(...args); };

  const result = await service.enrich(
    { id: 'c1', companyName: 'Apex', website: 'apex.example', country: 'India' },
    [{ id: 'ct1', name: 'Asha', email: 'asha@apex.example', jobRole: 'Buyer' }],
    { aiLead: true },
  );

  assert.equal(lightCalls, 1);
  assert.equal(result.status, 'enriched');
  // AI 候选为空（影子联系人由 marketing-service 并入，来源 ai_lead 口径不变）
  assert.equal(result.contactCandidates.length, 0);
  assert.equal(runs[0].details.skippedResearch, 'ai_lead_switch_off');
});

test('enrich routes fumeng customers to the light path when researchFumengEnabled is off', async () => {
  const runs = [];
  let lightCalls = 0;
  const service = ringService(null);
  service.config.marketing.researchFumengEnabled = false;
  service.marketing.recordEnrichment = (run) => { runs.push(run); return { id: 'run-1' }; };
  const original = service.enrichWithoutResearch.bind(service);
  service.enrichWithoutResearch = async (...args) => { lightCalls += 1; return original(...args); };

  const result = await service.enrich(
    { id: 'c1', companyName: 'Apex', website: 'apex.example', country: 'India' },
    [{ id: 'ct1', name: 'Asha', email: 'asha@apex.example', jobRole: 'Buyer' }],
  );

  assert.equal(lightCalls, 1);
  assert.equal(result.status, 'enriched');
  // 孚盟现成联系人直接进候选（source 'fumeng' 可信源）
  assert.equal(result.contactCandidates.length, 1);
  assert.equal(result.contactCandidates[0].source, 'fumeng');
  assert.equal(runs[0].details.skippedResearch, 'research_switch_off');
});

test('enrich keeps the research path when the switch is on', async () => {
  let lightCalls = 0;
  let fallbackCalls = 0;
  const service = ringService(null);
  service.config.marketing.researchAiLeadsEnabled = true;
  const original = service.enrichWithoutResearch.bind(service);
  service.enrichWithoutResearch = async (...args) => { lightCalls += 1; return original(...args); };
  service.fallbackEnabled = () => true;
  service.enrichFallback = async () => { fallbackCalls += 1; return { status: 'fallback_marker' }; };

  const result = await service.enrich(
    { id: 'c1', companyName: 'Apex', website: 'apex.example', country: 'India' },
    [], { aiLead: true, fallbackOnly: true },
  );

  // 开关开 → 不走轻量路径，走研究侧路由（fallbackOnly 用兜底入口当探针）
  assert.equal(lightCalls, 0);
  assert.equal(fallbackCalls, 1);
  assert.equal(result.status, 'fallback_marker');
});
