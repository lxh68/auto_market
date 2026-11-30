import assert from 'node:assert/strict';
import test from 'node:test';
import { MiMoClient } from '../src/lib/mimo-client.mjs';
import { createConfig } from '../src/config.mjs';

const draft = {
  qualified: true,
  qualificationReason: 'Relevant industrial buyer',
  country: 'India',
  region: 'Asia',
  industry: 'Industrial automation',
  customerType: 'trader',
  customerProfile: 'Industrial component trader',
  painPoints: ['lead time'],
  recommendedProducts: [{ name: 'LRS series', reason: 'General industrial use' }],
  emailSubject: 'Power supply support',
  emailBody: 'Dear Test Team,\n\nHello',
  personalizationNotes: ['CRM industry field'],
  riskFlags: [],
  compliance: { approved: true, issues: [] },
  reviewRequired: true,
};

function makeClient(fetchImpl, draftOverrides = {}) {
  return new MiMoClient(
    {
      enabled: true,
      baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
      apiKey: 'mimo-secret',
      model: 'mimo-v2.6-pro',
      timeoutMs: 45_000,
      draft: {
        maxCompletionTokens: 32_000,
        timeoutMs: 240_000,
        temperature: 0.5,
        thinkingEnabled: true,
        ...draftOverrides,
      },
    },
    { fetchImpl },
  );
}

function okResponse(body) {
  return new Response(
    JSON.stringify({
      id: 'chat-1',
      model: 'mimo-v2.6-pro',
      choices: [{ message: { content: JSON.stringify(body ?? draft) } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('MiMo draft maximizes thinking: enabled + json_schema strict + max_completion_tokens', async () => {
  let request;
  const client = makeClient(async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return okResponse();
  });

  const result = await client.createOutboundDraft({ instructions: 'Draft safely', input: '{}', customerId: 'c-1' });

  assert.equal(request.url, 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions');
  assert.equal(request.options.headers['api-key'], 'mimo-secret');
  assert.equal(request.options.headers.authorization, 'Bearer mimo-secret');
  assert.equal(request.body.model, 'mimo-v2.6-pro');
  // 极致思考配置：thinking enabled + max_completion_tokens 拉满（budget/reasoning_effort 已实测被忽略）
  assert.equal(request.body.thinking.type, 'enabled');
  assert.equal(request.body.max_completion_tokens, 32_000);
  assert.equal('budget' in request.body, false);
  assert.equal('reasoning_effort' in request.body, false);
  assert.equal(request.body.response_format.type, 'json_schema');
  assert.equal(request.body.response_format.json_schema.strict, true);
  assert.equal(request.body.temperature, 0.5);
  assert.equal(request.body.stream, false);
  assert.equal(result.emailSubject, 'Power supply support');
  assert.equal(result.debug.apiStyle, 'mimo_chat_completions');
  assert.equal(result.debug.formatMode, 'json_schema');
  assert.equal(result.debug.thinkingMode, 'enabled');
});

test('MiMo draft degradation chain drops format first, then thinking, then token param', async () => {
  const bodies = [];
  const client = makeClient(async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (bodies.length <= 3) return new Response('{"error":{"message":"unsupported"}}', { status: 400 });
    return okResponse();
  });

  const result = await client.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' });
  assert.equal(bodies.length, 4);
  // 档1-3 思考保持 enabled：json_schema → json_object → 纯文本（schema 写进提示词）
  assert.equal(bodies[0].response_format.type, 'json_schema');
  assert.equal(bodies[0].thinking.type, 'enabled');
  assert.equal(bodies[1].response_format.type, 'json_object');
  assert.equal(bodies[1].thinking.type, 'enabled');
  assert.match(bodies[1].messages[0].content, /JSON Schema/);
  assert.equal('response_format' in bodies[2], false);
  assert.equal(bodies[2].thinking.type, 'enabled');
  // 档4 才关思考
  assert.equal(bodies[3].thinking.type, 'disabled');
  assert.equal(bodies[3].max_completion_tokens, 32_000);
  assert.equal(result.debug.thinkingMode, 'disabled');
  assert.equal(result.debug.formatMode, 'json_object');
});

test('MiMo draft falls back to max_tokens legacy dialect as the last resort', async () => {
  const bodies = [];
  const client = makeClient(async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (bodies.length < 5) return new Response('{"error":{"message":"unsupported"}}', { status: 400 });
    return okResponse();
  });

  const result = await client.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' });
  assert.equal(bodies.length, 5);
  const last = bodies[4];
  assert.equal('max_tokens' in last, true);
  assert.equal('max_completion_tokens' in last, false);
  assert.equal('thinking' in last, false);
  assert.equal('response_format' in last, false);
  assert.equal(result.debug.thinkingMode, 'none');
  assert.equal(result.debug.formatMode, 'plain');
});

test('MiMo draft retries once at a looser variant when structured output fails to parse', async () => {
  const bodies = [];
  const client = makeClient(async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (bodies.length === 1) return okResponse('not-json at all');
    return okResponse();
  });

  const result = await client.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].response_format.type, 'json_schema');
  assert.equal(bodies[1].response_format.type, 'json_object');
  assert.equal(result.qualified, true);
});

test('MiMo draft surfaces OPENAI_* error codes for empty output and invalid drafts', async () => {
  const empty = makeClient(async () => new Response(
    JSON.stringify({ id: 'chat-2', choices: [{ message: { content: '' } }] }),
    { status: 200 },
  ));
  await assert.rejects(
    () => empty.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' }),
    (error) => error.code === 'OPENAI_EMPTY_OUTPUT',
  );

  // JSON 合法但缺必要字段 → 降档重试仍缺 → OPENAI_INVALID_OUTPUT（parseDraft 内统一整形，与中转站口径一致）
  const broken = makeClient(async () => okResponse({ qualified: true }));
  await assert.rejects(
    () => broken.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' }),
    (error) => error.code === 'OPENAI_INVALID_OUTPUT',
  );

  // 所有档位都被拒 → UPSTREAM_HTTP_ERROR（readJsonResponse 统一整形）
  const rejected = makeClient(async () => new Response('{"error":{"message":"quota"}}', { status: 400 }));
  await assert.rejects(
    () => rejected.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' }),
    (error) => error.code === 'UPSTREAM_HTTP_ERROR',
  );
});

test('MiMo draft validates configuration before calling the API', async () => {
  const client = new MiMoClient(
    { enabled: true, baseUrl: 'https://x.example/v1', apiKey: '', model: 'mimo-v2.6-pro' },
    { fetchImpl: async () => { throw new Error('must not be called'); } },
  );
  await assert.rejects(
    () => client.createOutboundDraft({ instructions: 'Draft', input: '{}', customerId: '1' }),
    (error) => error.code === 'CONFIG_MISSING',
  );
});

test('config reads draft provider and MiMo draft knobs with safe defaults and clamps', () => {
  const base = createConfig({
    envFile: '/nonexistent-env-file',
    processEnv: { MIMO_API_KEY: 'key', MIMO_BASE_URL: 'https://m.example/v1' },
  });
  assert.equal(base.draftProvider, 'relay');
  assert.deepEqual(base.mimo.draft, {
    maxCompletionTokens: 32_000,
    timeoutMs: 240_000,
    temperature: 0.5,
    thinkingEnabled: true,
  });

  const mimo = createConfig({
    envFile: '/nonexistent-env-file',
    processEnv: {
      DRAFT_PROVIDER: 'mimo',
      MIMO_DRAFT_MAX_COMPLETION_TOKENS: '999999',
      MIMO_DRAFT_TIMEOUT_MS: '1000',
      MIMO_DRAFT_TEMPERATURE: 'abc',
      MIMO_DRAFT_THINKING: 'false',
    },
  });
  assert.equal(mimo.draftProvider, 'mimo');
  assert.equal(mimo.mimo.draft.maxCompletionTokens, 32_000);
  assert.equal(mimo.mimo.draft.timeoutMs, 30_000);
  assert.equal(mimo.mimo.draft.temperature, 0.5);
  assert.equal(mimo.mimo.draft.thinkingEnabled, false);

  const invalid = createConfig({
    envFile: '/nonexistent-env-file',
    processEnv: { DRAFT_PROVIDER: 'deepseek' },
  });
  assert.equal(invalid.draftProvider, 'relay');
});
