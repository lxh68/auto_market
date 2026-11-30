import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function clean(value) { return value === undefined || value === null ? '' : String(value).trim(); }

/** 测验结果默认落盘目录（可用 SUBJECT_AB_REPORT_DIR 覆盖）。 */
export const DEFAULT_REPORT_DIR = 'workbuddy change record  /customer title test data';

/**
 * B4 主题 A/B 实验。
 *
 * 设计原则：
 * 1. 变体按「公司」分配而不是按「邮箱」。run-daily 里同一家公司的第 2 个及以后的联系人
 *    复用第一封的草稿（marketing-service 的 firstBundle），若按邮箱分配会出现
 *    「同一封主题被打上两个不同变体标签」的数据污染。
 * 2. 分配用确定性哈希而不是 Math.random()。同一家公司每次跑批拿到同一变体，
 *    避免重跑/补跑时样本串组。
 * 3. control 变体 = 完全不加指令，保持改版前的行为，作为对照基准。
 */
export const SUBJECT_VARIANTS = {
  control: {
    id: 'control',
    label: '对照组（现行写法）',
    instruction: '',
    secondTouch: null, // null = 沿用 email-composer 的原文案
  },
  benefit: {
    id: 'benefit',
    label: '客户利益式',
    instruction: [
      'Subject line style for this draft: write emailSubject from the buyer\'s commercial point of view.',
      'Focus on the outcome they care about (cost control, lead time, project fit, technical support).',
      '6-10 words, plain English, sentence case, no exclamation mark, no emoji, no seller company name.',
      'Do not state any price, discount, certification, or delivery promise that the supplied evidence does not support.',
    ].join(' '),
    secondTouch: (company) => (company
      ? `A cost and lead-time check on your power supply sourcing, ${company}`
      : 'A cost and lead-time check on your power supply sourcing'),
  },
  specific: {
    id: 'specific',
    label: '具体应用式',
    instruction: [
      'Subject line style for this draft: write emailSubject around the one most relevant application or',
      'MEAN WELL series for this specific customer, using the evidence supplied.',
      '6-10 words, plain English, sentence case, no exclamation mark, no emoji, no seller company name.',
      'Do not invent a model number, wattage, or certification that the supplied evidence does not support.',
    ].join(' '),
    secondTouch: (company) => (company
      ? `MEAN WELL shortlist for your builds — ${company}`
      : 'MEAN WELL shortlist for your current builds'),
  },
};

export const DEFAULT_VARIANTS = ['control', 'benefit'];

export function resolveVariants(input) {
  const source = Array.isArray(input)
    ? input
    : clean(input).split(',').map((item) => item.trim()).filter(Boolean);
  const normalized = source
    .map((item) => clean(item).toLowerCase())
    .filter((item) => SUBJECT_VARIANTS[item]);
  return normalized.length ? [...new Set(normalized)] : [...DEFAULT_VARIANTS];
}

/**
 * 确定性分配：同一个 key（公司 ID）永远落在同一个变体上，
 * 且在公司维度上接近均匀分布。
 */
export function pickVariant(key, variants = DEFAULT_VARIANTS) {
  const list = resolveVariants(variants);
  if (list.length <= 1) return list[0] || 'control';
  const digest = crypto.createHash('sha256').update(clean(key).toLowerCase()).digest('hex');
  return list[parseInt(digest.slice(0, 8), 16) % list.length];
}

/** 追加到 AI 提示词里的主题风格指令；control 返回空串，保持原行为。 */
export function subjectStyleInstruction(variantId) {
  return SUBJECT_VARIANTS[clean(variantId).toLowerCase()]?.instruction || '';
}

/** 把报表渲染成一份可直接看的 Markdown。 */
export function renderReportMarkdown(report, { now = new Date() } = {}) {
  const stamp = now.toISOString().slice(0, 10);
  const lines = [
    `# 主题 A/B 测验结果 · ${stamp}`,
    '',
    `- 统计窗口：最近 ${report.windowDays} 天（自 ${report.since.slice(0, 10)}）`,
    `- 实验状态：${report.enabled ? '开启' : '关闭'}`,
    `- 参与变体：${(report.variants || []).join('、')}`,
    '',
    '## 分组结果',
    '',
    '| 变体 | 已发送 | 已送达 | 已打开 | 打开率 | 送达率 | 硬退 |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];
  if (!report.rows.length) {
    lines.push('| _（暂无数据）_ | 0 | 0 | 0 | — | — | 0 |');
  }
  for (const row of report.rows) {
    lines.push(`| ${row.variant} | ${row.sent} | ${row.delivered} | ${row.opened} | `
      + `${(row.openRate * 100).toFixed(1)}% | ${(row.deliveredRate * 100).toFixed(1)}% | ${row.bounced} |`);
  }
  lines.push('');
  lines.push('## 结论');
  lines.push('');
  if (!report.rows.length) {
    lines.push('还没有带变体的邮件发出，或统计窗口内没有已发邮件。');
  } else if (!report.conclusive) {
    lines.push(`样本不足，**暂不下结论**。每个变体需要已送达 ≥ ${report.minSampleForConclusion} 封。`
      + `当前最多的一组只有 ${Math.max(...report.rows.map((row) => row.delivered))} 封已送达。`);
  } else {
    lines.push(`**${report.leader} 领先**，打开率 ${(report.leaderOpenRate * 100).toFixed(1)}%。`);
    lines.push('');
    lines.push('下一步：可把 `SUBJECT_AB_VARIANTS` 改为只保留该变体，或继续加入第三个变体做下一轮。');
  }
  lines.push('');
  lines.push('> 分母用「已送达」不用「已发出」：硬退的邮件没有机会被打开，'
    + '留在分母里会让退信率高的变体显得打开率差，那是假信号。');
  return lines.join('\n');
}

/**
 * 把测验结果写进结果文件夹。接口被调用时顺手落盘一份，
 * 不需要额外脚本或定时任务。失败不抛错，避免影响接口本身。
 */
export function writeReportFile(report, { dir = DEFAULT_REPORT_DIR, now = new Date() } = {}) {
  const target = path.resolve(dir);
  fs.mkdirSync(target, { recursive: true });
  const filePath = path.join(target, `主题AB测试结果-${now.toISOString().slice(0, 10)}.md`);
  fs.writeFileSync(filePath, `${renderReportMarkdown(report, { now })}\n`, 'utf8');
  return filePath;
}

export function describeVariants(variants = DEFAULT_VARIANTS) {
  return resolveVariants(variants).map((id) => ({
    id,
    label: SUBJECT_VARIANTS[id].label,
    hasInstruction: Boolean(SUBJECT_VARIANTS[id].instruction),
  }));
}
