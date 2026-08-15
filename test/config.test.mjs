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
      BREVO_API_KEY: 'brevo-key',
      BREVO_WEBHOOK_TOKEN: 'webhook-token',
    },
  });

  assert.equal(config.openai.baseUrl, 'https://relay.example/v1');
  assert.equal(config.openai.apiStyle, 'chat_completions');
  assert.equal(getCapabilityStatus(config).fumeng, true);
  assert.equal(getCapabilityStatus(config).openai, true);
  assert.equal(getCapabilityStatus(config).signature, true);
  assert.equal(getCapabilityStatus(config).brevo, true);
  assert.equal(getCapabilityStatus(config).deliveryTracking, true);
  assert.equal(getCapabilityStatus(config).sending, false);
});

test('signature configuration uses the approved team identity and supports overrides', () => {
  const config = createConfig({
    envFile: '/file/that/does/not/exist',
    processEnv: {
      SALES_TEAM_NAME: 'KULON EXPORT TEAM',
      SALES_EMAIL: 'export@kulon.com',
      YOUR_COMPANY_NAME: 'Kulon Electronics',
      YOUR_WEBSITE: 'https://kulon.com',
    },
  });

  assert.equal(getCapabilityStatus(config).signature, true);
  assert.equal(config.sales.teamName, 'KULON EXPORT TEAM');
  assert.equal(config.sales.email, 'export@kulon.com');
  assert.equal(config.sales.companyName, 'Kulon Electronics');
});
