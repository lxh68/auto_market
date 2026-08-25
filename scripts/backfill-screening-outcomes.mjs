import fs from 'node:fs';
import path from 'node:path';
import { createConfig } from '../src/config.mjs';
import { FeishuClient } from '../src/lib/feishu-client.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';

function argument(name, fallback = '') {
  const prefix = `--${name}=`;
  return process.argv.find((item) => item.startsWith(prefix))?.slice(prefix.length) || fallback;
}

function latestAuditFile(directory) {
  const files = fs.readdirSync(directory)
    .filter((name) => /^audit-.*\.json$/.test(name))
    .sort();
  if (!files.length) throw new Error(`未在 ${directory} 找到审计文件`);
  return path.join(directory, files.at(-1));
}

function decisionReason(item) {
  return String(item.companyDecision || '')
    .replace(/^(精准|不精准|证据不足)\s*-\s*/u, '')
    .trim();
}

function emailStatuses(item) {
  return (item.contactAudit || [])
    .map((line) => String(line).match(/邮箱状态=([^ |]+)/u)?.[1] || '')
    .filter(Boolean);
}

function deriveOutcome(item, jobs) {
  const reviewStatus = String(item.feishuReviewStatus || '');
  const reason = decisionReason(item);
  if (reviewStatus.includes('不精准')) {
    return { result: '已排除·非精准', code: 'not_precise', reason: `官网与 AI 判断为非精准客户：${reason}` };
  }
  if (reviewStatus.includes('证据不足')) {
    return { result: '已排除·证据不足', code: 'qualification_uncertain', reason: `官网或公司资料证据不足，暂不营销：${reason}` };
  }
  if (reviewStatus.includes('Apollo待核对') || item.apolloStatus === 'company_mismatch') {
    return {
      result: '已排除·Apollo待核对',
      code: 'company_mismatch',
      reason: '客户业务可能精准，但 Apollo 未匹配到正确公司和已验证关键联系人，暂不营销。',
    };
  }
  if (jobs.active > 0) {
    return {
      result: '已进入营销队列',
      code: '',
      reason: `未排除：${jobs.active} 个联系人已进入待发送或已发送队列。`,
    };
  }
  const statuses = emailStatuses(item);
  if (statuses.length && statuses.every((status) => status !== 'verified')) {
    return {
      result: '已排除·邮箱未验证',
      code: 'contact_quality_failed',
      reason: `客户业务精准，但找到的 ${statuses.length} 个联系人邮箱均未验证，未通过发送质检。`,
    };
  }
  return {
    result: '已排除·无可用联系人',
    code: 'contact_not_found',
    reason: '客户未找到通过联系人、邮箱和邮件质检的收件人，暂不营销。',
  };
}

const config = createConfig();
const auditDirectory = path.resolve('.data/validation');
const auditPath = path.resolve(argument('file', latestAuditFile(auditDirectory)));
const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
const store = new MarketingStore({ databasePath: path.resolve(config.marketing.databasePath) });
const feishu = new FeishuClient(config.feishu);
const ensured = await feishu.ensureResearchAuditFields();
const summary = { auditPath, requested: audit.items.length, updated: 0, excluded: 0, failed: 0, createdFields: ensured.created, items: [] };

for (const item of audit.items) {
  const outcome = deriveOutcome(item, store.getCustomerJobSummary(item.customerId));
  try {
    await feishu.updateScreeningOutcome(item.feishuRecordId, {
      screeningResult: outcome.result,
      exclusionReason: outcome.reason,
      nextAction: outcome.code ? '已排除，保留背调记录' : '等待定时发送',
    });
    if (outcome.code) {
      store.recordExclusion({
        customerId: item.customerId,
        companyName: item.companyName,
        reasonCode: outcome.code,
        reason: outcome.reason,
        details: { source: 'validation_audit', feishuRecordId: item.feishuRecordId },
        createdAt: audit.generatedAt,
      });
      summary.excluded += 1;
    }
    summary.updated += 1;
    summary.items.push({ customerId: item.customerId, companyName: item.companyName, status: outcome.result, reason: outcome.reason });
  } catch (error) {
    summary.failed += 1;
    summary.items.push({ customerId: item.customerId, companyName: item.companyName, status: 'failed', error: error.message });
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
}

store.close();
console.log(JSON.stringify(summary, null, 2));
if (summary.failed) process.exitCode = 1;
