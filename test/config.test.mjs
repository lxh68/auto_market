import assert from 'node:assert/strict';
import test from 'node:test';
import { createConfig, getCapabilityStatus } from '../src/config.mjs';

test('relay configuration defaults to chat completions', () => {
  const config = createConfig({
    envFile: '/file/that/does/not/exist',
    processEnv: {
      FUMENG_APP_ID: 'app',
      FUMENG_APP_SECRET: 'secret',
      OPENAI_BASE_URL: 'https://relay.example/v1/',
      OPENAI_API_KEY: 'key',
      OPENAI_MODEL: 'relay-model',
    },
  });

  assert.equal(config.openai.baseUrl, 'https://relay.example/v1');
  assert.equal(config.openai.apiStyle, 'chat_completions');
  assert.equal(getCapabilityStatus(config).fumeng, true);
  assert.equal(getCapabilityStatus(config).openai, true);
  assert.equal(getCapabilityStatus(config).signature, false);
  assert.equal(getCapabilityStatus(config).sending, false);
});

test('signature capability requires all four business identity fields', () => {
  const config = createConfig({
    envFile: '/file/that/does/not/exist',
    processEnv: {
      SALES_NAME: 'Allen',
      SALES_WHATSAPP: '+86 10000000000',
      YOUR_COMPANY_NAME: 'Kulon',
      YOUR_WEBSITE: 'https://kulon.com',
    },
  });

  assert.equal(getCapabilityStatus(config).signature, true);
});
