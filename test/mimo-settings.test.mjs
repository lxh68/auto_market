import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getMiMoSettings, updateMiMoSettings } from '../src/lib/mimo-settings.mjs';

test('MiMo settings mask the key and persist independent inbox AI configuration', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-mimo-settings-'));
  const envPath = path.join(directory, '.env');
  fs.writeFileSync(envPath, 'OPENAI_API_KEY=keep-existing\n');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { mimo: {
    enabled: false, baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', apiKey: '', model: 'mimo-v2.5-pro', timeoutMs: 45_000,
  } };
  const settings = await updateMiMoSettings(config, {
    enabled: true, apiKey: 'secret-1234', model: 'mimo-v2.5-pro', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1/',
  }, { envPath });
  assert.equal(settings.enabled, true);
  assert.equal(settings.apiKey, '已配置 · 末尾 1234');
  assert.equal(JSON.stringify(settings).includes('secret-1234'), false);
  const source = fs.readFileSync(envPath, 'utf8');
  assert.match(source, /MIMO_INBOX_CLASSIFICATION_ENABLED=true/);
  assert.match(source, /MIMO_API_KEY=secret-1234/);
  assert.match(source, /OPENAI_API_KEY=keep-existing/);
  assert.equal(getMiMoSettings(config).configured, true);
});

test('MiMo settings require a key before enabling', async () => {
  const config = { mimo: {
    enabled: false, baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', apiKey: '', model: 'mimo-v2.5-pro',
  } };
  await assert.rejects(
    updateMiMoSettings(config, { enabled: true }, { envPath: '/tmp/not-written-mimo.env' }),
    (error) => error.code === 'MIMO_CONFIG_INVALID',
  );
});

test('MiMo settings never overwrite the key or enabled flag when not explicitly provided', async (t) => {
  // 回归守护 10-26 坑：前端保存面板（只发 baseUrl/model，或回显脱敏串）不得覆写 .env 的
  // MIMO_API_KEY 与 MIMO_INBOX_CLASSIFICATION_ENABLED。
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-mimo-settings-'));
  const envPath = path.join(directory, '.env');
  fs.writeFileSync(envPath, 'MIMO_API_KEY=real-secret-9999\nMIMO_INBOX_CLASSIFICATION_ENABLED=true\n');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { mimo: {
    enabled: true, baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', apiKey: 'real-secret-9999', model: 'mimo-v2.6-pro',
  } };
  // 场景1：只保存连接配置（不带 apiKey/enabled 字段）
  await updateMiMoSettings(config, { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }, { envPath });
  // 场景2：前端把脱敏串回显提交（"已配置 · 末尾 9999"）
  await updateMiMoSettings(config, { apiKey: '已配置 · 末尾 9999' }, { envPath });
  const source = fs.readFileSync(envPath, 'utf8');
  assert.match(source, /MIMO_API_KEY=real-secret-9999/);
  assert.match(source, /MIMO_INBOX_CLASSIFICATION_ENABLED=true/);
  assert.equal(source.includes('已配置'), false);
  assert.equal(config.mimo.apiKey, 'real-secret-9999');
  assert.equal(config.mimo.model, 'deepseek-chat');
  assert.equal(config.mimo.enabled, true);
});

test('MiMo settings accept any OpenAI-compatible model name', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-mimo-settings-'));
  const envPath = path.join(directory, '.env');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { mimo: {
    enabled: false, baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k', model: 'deepseek-chat',
  } };
  const settings = await updateMiMoSettings(config, { model: 'deepseek-reasoner' }, { envPath });
  assert.equal(settings.model, 'deepseek-reasoner');
  await assert.rejects(
    updateMiMoSettings(config, { model: 'bad model with spaces' }, { envPath }),
    (error) => error.code === 'MIMO_CONFIG_INVALID',
  );
});
