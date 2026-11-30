import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.mjs';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function parseBoolean(value) {
  return value === true || ['1', 'true', 'yes', 'on'].includes(clean(value).toLowerCase());
}

function maskKey(value) {
  const key = clean(value);
  return key ? `已配置 · 末尾 ${key.slice(-4)}` : '未配置';
}

// ⑦（2026-10-27）：前端回显的脱敏串（"已配置 · 末尾 xxxx"/"未配置"）与空值都视为"保持不变"，
// 绝不能当作新 Key 写回 .env——这是 10-26 密钥被覆写致 401 的坑。
function isUnchangedKey(value) {
  const key = clean(value);
  return !key || key === '未配置' || key.startsWith('已配置');
}

function validateBaseUrl(value) {
  const normalized = clean(value).replace(/\/$/, '');
  let url;
  try { url = new URL(normalized); } catch {
    throw new AppError('AI模型地址不是有效 URL', { status: 400, code: 'MIMO_CONFIG_INVALID' });
  }
  if (url.protocol !== 'https:') {
    throw new AppError('AI模型地址必须使用 HTTPS', { status: 400, code: 'MIMO_CONFIG_INVALID' });
  }
  return normalized;
}

// ⑦（2026-10-27）：模型名放开为自由填写（后续可换 DeepSeek 等任意 OpenAI 兼容模型），
// 只做基本格式校验，不再限制白名单。
function validateModel(value) {
  const model = clean(value);
  if (!model || model.length > 120 || /\s/.test(model)) {
    throw new AppError('分类模型名不能为空，且不能包含空格（请按服务商文档填写模型名）', {
      status: 400,
      code: 'MIMO_CONFIG_INVALID',
    });
  }
  return model;
}

function envLine(key, value) {
  return `${key}=${String(value ?? '').replace(/\r?\n/g, '')}`;
}

export function getMiMoSettings(config) {
  return {
    enabled: Boolean(config.mimo.enabled),
    configured: Boolean(config.mimo.baseUrl && config.mimo.apiKey && config.mimo.model),
    baseUrl: config.mimo.baseUrl,
    model: config.mimo.model,
    apiKey: maskKey(config.mimo.apiKey),
    apiKeyConfigured: Boolean(config.mimo.apiKey),
  };
}

export async function updateMiMoSettings(config, input, { envPath = '.env' } = {}) {
  const body = input || {};
  const baseUrl = body.baseUrl === undefined ? config.mimo.baseUrl : validateBaseUrl(body.baseUrl);
  const model = body.model === undefined ? config.mimo.model : validateModel(body.model);
  // ⑦（2026-10-27）：脱敏串/空值 = 保持现有 Key 不变，防止把"已配置 · 末尾 xxxx"写坏 .env 密钥
  const apiKey = isUnchangedKey(body.apiKey) ? config.mimo.apiKey : clean(body.apiKey);
  const enabled = body.enabled === undefined ? config.mimo.enabled : parseBoolean(body.enabled);

  if (enabled && !apiKey) {
    throw new AppError('开启 AI模型询盘识别前必须填写 API Key', {
      status: 400,
      code: 'MIMO_CONFIG_INVALID',
    });
  }

  Object.assign(config.mimo, { baseUrl, model, apiKey, enabled });
  const absoluteEnvPath = path.resolve(envPath);
  let source = '';
  try { source = await fs.readFile(absoluteEnvPath, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // ⑦（2026-10-27 修 10-26 覆写坑）：只在显式提供新 Key / 显式改开关时才写对应 .env 行，
  // 其余情况保留 .env 原值，避免保存面板时误覆写密钥或 ENABLED 开关。
  const values = {
    MIMO_BASE_URL: baseUrl,
    MIMO_MODEL: model,
  };
  if (!isUnchangedKey(body.apiKey)) values.MIMO_API_KEY = apiKey;
  if (body.enabled !== undefined) values.MIMO_INBOX_CLASSIFICATION_ENABLED = enabled ? 'true' : 'false';
  let output = source;
  for (const [key, value] of Object.entries(values)) {
    const line = envLine(key, value);
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    output = pattern.test(output)
      ? output.replace(pattern, line)
      : `${output}${output && !output.endsWith('\n') ? '\n' : ''}${line}\n`;
  }
  await fs.writeFile(absoluteEnvPath, output, { mode: 0o600 });
  return getMiMoSettings(config);
}
