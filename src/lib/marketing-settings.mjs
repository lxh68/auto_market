import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.mjs';

function envLine(key, value) {
  return `${key}=${String(value ?? '').replace(/\r?\n/g, '')}`;
}

export function validateCompanyLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 300) {
    throw new AppError('每日营销公司数必须是 1-300 的整数', {
      status: 400,
      code: 'MARKETING_CONFIG_INVALID',
    });
  }
  return parsed;
}

export function validateCandidateLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 300) {
    throw new AppError('每日取客背调上限必须是 1-300 的整数', {
      status: 400,
      code: 'MARKETING_CONFIG_INVALID',
    });
  }
  return parsed;
}

export function validateCompletionLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 300) {
    throw new AppError('每日自动补全上限必须是 1-300 的整数', { status: 400, code: 'MARKETING_CONFIG_INVALID' });
  }
  return parsed;
}

export function validateMarketingEnabled(value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new AppError('营销开关必须是布尔值', {
    status: 400,
    code: 'MARKETING_CONFIG_INVALID',
  });
}

// 发送配额 50:250（2026-11-14）：孚盟/AI 获客每日发信上限，各 1-300 整数。
export function validateDailyEmailLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 300) {
    throw new AppError('每日发信配额必须是 1-300 的整数', { status: 400, code: 'MARKETING_CONFIG_INVALID' });
  }
  return parsed;
}

export function getMarketingSettings(config, stats = {}) {
  const prepared = Number(stats.companiesPreparedToday || 0);
  const marketed = Number(stats.companiesMarketedToday || 0);
  const apolloResearchToday = Number(stats.apolloResearchToday || 0);
  const feishuResearchRecordedToday = Number(stats.feishuResearchRecordedToday || 0);
  return {
    enabled: config.marketing.enabled !== false,
    researchEnabled: config.marketing.researchEnabled !== false,
    researchPauseReason: config.marketing.researchPauseReason || '',
    dailyCompanyLimit: config.marketing.dailyCompanyLimit,
    dailyCandidateLimit: config.marketing.dailyCandidateLimit ?? 50,
    dailyResearchLimit: config.marketing.dailyResearchLimit,
    completionEnabled: Boolean(config.marketing.completionEnabled),
    dailyCompletionLimit: config.marketing.dailyCompletionLimit ?? 15,
    completionUsedToday: Number(stats.completionUsedToday || 0),
    completionRemainingToday: Math.max((config.marketing.dailyCompletionLimit ?? 15) - Number(stats.completionUsedToday || 0), 0),
    companiesMarketedToday: marketed,
    companiesPreparedToday: prepared,
    companiesResearchedTotal: Number(stats.companiesResearchedTotal || 0),
    companiesMarketedTotal: Number(stats.companiesMarketedTotal || 0),
    apolloResearchToday,
    feishuResearchRecordedToday,
    feishuResearchMissingToday: Math.max(apolloResearchToday - feishuResearchRecordedToday, 0),
    remainingCompaniesToday: Math.max(config.marketing.dailyCompanyLimit - marketed, 0),
    remainingCandidatesToday: Math.max((config.marketing.dailyCandidateLimit ?? 50) - prepared, 0),
    remainingResearchToday: Math.max(config.marketing.dailyResearchLimit - apolloResearchToday, 0),
    dailySendLimit: config.marketing.dailySendLimit,
    emailsAllocatedToday: Number(stats.emailsAllocatedToday || 0),
    emailsSentToday: Number(stats.emailsSentToday || 0),
    remainingEmailsToday: Math.max(config.marketing.dailySendLimit - Number(stats.emailsSentToday || 0), 0),
    excludedToday: Number(stats.excludedCompaniesToday || 0),
    sendingEnabled: Boolean(config.brevo.sendingEnabled),
    // ③（2026-10-27）：免费兜底双开关——官网搜索兜底 / 网页搜索兜底
    websiteFallbackEnabled: Boolean(config.marketing.websiteFallbackEnabled),
    webSearchFallbackEnabled: Boolean(config.marketing.webSearchFallbackEnabled),
    // 孚盟流程总开关（2026-11-11 拍板）：true=增强流程（证据部分契合就放行+邮箱兜底），false=孚盟现有流程。
    fumengEnhancedFlow: Boolean(config.marketing.fumengEnhancedFlow),
    // 发送配额 50:250（2026-11-14 拍板）：孚盟/AI 获客每日发信上限，自动化设置→历史客户自动补全板块可改。
    fumengDailyEmailLimit: config.marketing.fumengDailyEmailLimit ?? 50,
    aiLeadDailyEmailLimit: config.marketing.aiLeadDailyEmailLimit ?? 250,
    // AI 获客池"自动转接"（2026-11-14）：开=新进线索自动转接进人工审核。
    aiLeadsAutoHandoff: Boolean(config.marketing.aiLeadsAutoHandoff),
    // 人工审核"自动审核"（2026-11-14）：开=质量通过自动排期发送、没通过进人工；关=AI 线索一律强制人工审。
    reviewAutoApprove: Boolean(config.marketing.reviewAutoApprove),
    researchReady: Boolean(config.marketing.enabled !== false && config.marketing.researchEnabled !== false),
    sendingReady: Boolean(config.marketing.enabled !== false && config.brevo.sendingEnabled),
  };
}

export async function updateMarketingSettings(config, input, { envPath = '.env' } = {}) {
  const body = input || {};
  const dailyCompanyLimit = validateCompanyLimit(
    body.dailyCompanyLimit === undefined ? config.marketing.dailyCompanyLimit : body.dailyCompanyLimit,
  );
  const dailyCandidateLimit = validateCandidateLimit(
    body.dailyCandidateLimit === undefined ? (config.marketing.dailyCandidateLimit ?? 50) : body.dailyCandidateLimit,
  );
  const dailyCompletionLimit = validateCompletionLimit(body.dailyCompletionLimit === undefined
    ? (config.marketing.dailyCompletionLimit ?? 15) : body.dailyCompletionLimit);
  const completionEnabled = body.completionEnabled === undefined
    ? Boolean(config.marketing.completionEnabled) : validateMarketingEnabled(body.completionEnabled);
  const hasMarketingToggle = body.enabled !== undefined;
  const hasResearchToggle = body.researchEnabled !== undefined;
  const hasSendingToggle = body.sendingEnabled !== undefined;
  const enabled = !hasMarketingToggle
    ? config.marketing.enabled !== false
    : validateMarketingEnabled(body.enabled);
  const sendingEnabled = hasSendingToggle
    ? validateMarketingEnabled(body.sendingEnabled)
    : hasMarketingToggle
      ? enabled
      : Boolean(config.brevo.sendingEnabled);
  const researchEnabled = hasResearchToggle
    ? validateMarketingEnabled(body.researchEnabled)
    : config.marketing.researchEnabled !== false;
  const researchPauseReason = researchEnabled
    ? ''
    : String(body.researchPauseReason || config.marketing.researchPauseReason || 'manual').trim();
  // ③（2026-10-27）：官网搜索/网页搜索兜底开关，同营销开关布尔口径
  const hasWebsiteFallbackToggle = body.websiteFallbackEnabled !== undefined;
  const hasWebSearchFallbackToggle = body.webSearchFallbackEnabled !== undefined;
  const websiteFallbackEnabled = hasWebsiteFallbackToggle
    ? validateMarketingEnabled(body.websiteFallbackEnabled)
    : Boolean(config.marketing.websiteFallbackEnabled);
  const webSearchFallbackEnabled = hasWebSearchFallbackToggle
    ? validateMarketingEnabled(body.webSearchFallbackEnabled)
    : Boolean(config.marketing.webSearchFallbackEnabled);
  // 孚盟流程总开关（2026-11-11）：与兜底开关同口径——改内存立即生效 + 写 .env 保持久化，
  // 控制台一键开/关，免重启；false=孚盟现有流程（回滚）。
  const hasFumengEnhancedToggle = body.fumengEnhancedFlow !== undefined;
  const fumengEnhancedFlow = hasFumengEnhancedToggle
    ? validateMarketingEnabled(body.fumengEnhancedFlow)
    : Boolean(config.marketing.fumengEnhancedFlow);
  // 发送配额 50:250 + 两开关（2026-11-14）：同 fumengEnhancedFlow 口径——改内存立即生效 + 写 .env 持久化。
  const hasFumengEmailLimit = body.fumengDailyEmailLimit !== undefined;
  const hasAiLeadEmailLimit = body.aiLeadDailyEmailLimit !== undefined;
  const fumengDailyEmailLimit = hasFumengEmailLimit
    ? validateDailyEmailLimit(body.fumengDailyEmailLimit)
    : (config.marketing.fumengDailyEmailLimit ?? 50);
  const aiLeadDailyEmailLimit = hasAiLeadEmailLimit
    ? validateDailyEmailLimit(body.aiLeadDailyEmailLimit)
    : (config.marketing.aiLeadDailyEmailLimit ?? 250);
  const hasAutoHandoffToggle = body.aiLeadsAutoHandoff !== undefined;
  const aiLeadsAutoHandoff = hasAutoHandoffToggle
    ? validateMarketingEnabled(body.aiLeadsAutoHandoff)
    : Boolean(config.marketing.aiLeadsAutoHandoff);
  const hasAutoApproveToggle = body.reviewAutoApprove !== undefined;
  const reviewAutoApprove = hasAutoApproveToggle
    ? validateMarketingEnabled(body.reviewAutoApprove)
    : Boolean(config.marketing.reviewAutoApprove);
  config.marketing.dailyCompanyLimit = dailyCompanyLimit;
  config.marketing.dailyCandidateLimit = dailyCandidateLimit;
  config.marketing.dailyCompletionLimit = dailyCompletionLimit;
  config.marketing.completionEnabled = completionEnabled;
  config.marketing.enabled = enabled;
  config.marketing.researchEnabled = researchEnabled;
  config.marketing.researchPauseReason = researchPauseReason;
  config.marketing.websiteFallbackEnabled = websiteFallbackEnabled;
  config.marketing.webSearchFallbackEnabled = webSearchFallbackEnabled;
  config.marketing.fumengEnhancedFlow = fumengEnhancedFlow;
  config.marketing.fumengDailyEmailLimit = fumengDailyEmailLimit;
  config.marketing.aiLeadDailyEmailLimit = aiLeadDailyEmailLimit;
  config.marketing.aiLeadsAutoHandoff = aiLeadsAutoHandoff;
  config.marketing.reviewAutoApprove = reviewAutoApprove;
  config.brevo.sendingEnabled = sendingEnabled;

  const absoluteEnvPath = path.resolve(envPath);
  let source = '';
  try { source = await fs.readFile(absoluteEnvPath, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const values = [
    ['DAILY_COMPANY_LIMIT', dailyCompanyLimit],
    ['DAILY_CANDIDATE_LIMIT', dailyCandidateLimit],
    ['DAILY_COMPLETION_LIMIT', dailyCompletionLimit],
    ['AUTO_COMPLETION_ENABLED', completionEnabled],
    ['MARKETING_AUTOMATION_ENABLED', enabled],
  ];
  if (hasMarketingToggle || hasSendingToggle) values.push(['EMAIL_SENDING_ENABLED', sendingEnabled]);
  if (hasResearchToggle) {
    values.push(['APOLLO_RESEARCH_ENABLED', researchEnabled]);
    values.push(['APOLLO_RESEARCH_PAUSE_REASON', researchPauseReason]);
  }
  if (hasWebsiteFallbackToggle) values.push(['WEBSITE_FALLBACK_ENABLED', websiteFallbackEnabled]);
  if (hasWebSearchFallbackToggle) values.push(['WEB_SEARCH_FALLBACK_ENABLED', webSearchFallbackEnabled]);
  if (hasFumengEnhancedToggle) values.push(['FUMENG_ENHANCED_FLOW_ENABLED', fumengEnhancedFlow]);
  if (hasFumengEmailLimit) values.push(['FUMENG_DAILY_EMAIL_LIMIT', fumengDailyEmailLimit]);
  if (hasAiLeadEmailLimit) values.push(['AI_LEAD_DAILY_EMAIL_LIMIT', aiLeadDailyEmailLimit]);
  if (hasAutoHandoffToggle) values.push(['AI_LEADS_AUTO_HANDOFF_ENABLED', aiLeadsAutoHandoff]);
  if (hasAutoApproveToggle) values.push(['REVIEW_AUTO_APPROVE_ENABLED', reviewAutoApprove]);
  let output = source;
  for (const [key, value] of values) {
    const line = envLine(key, value);
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    output = pattern.test(output)
      ? output.replace(pattern, line)
      : `${output}${output && !output.endsWith('\n') ? '\n' : ''}${line}\n`;
  }
  await fs.writeFile(absoluteEnvPath, output, { mode: 0o600 });
  return getMarketingSettings(config);
}
