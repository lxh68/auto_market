#!/usr/bin/env node
/**
 * 询盘判定放宽（2026-10-29）——存量收件箱分类重刷。
 *
 * 做什么：对 inbox.sqlite 里当前 classification='unrelated' 的存量邮件，用
 *   「放宽后的确定性规则」（mailbox-monitor.mjs deterministicClassification）重算分类：
 *   只允许翻转到询盘/线索（inquiry / potential_interest，带【B级线索】理由），其余原判不动。
 *
 * 范围与承诺（与商讨方案一致）：
 *   - 可写（--apply）：classification_source='rule' 的行（规则 3/4/5 判的，含 6 封 B2B 平台信）。
 *   - 只读参考：classification_source='mimo' 的行（AI 读过内容判的）——仅打印"确定性规则会怎么判"，
 *     供人工核对，永不动它的标签（尊重原 AI 判定，防广告推销翻成线索）。
 *   - 其余分类（inquiry/auto_reply/bounce/ordinary_reply/opt_out）一律不碰。
 *
 * 用法：node tools/reclassify-inbox.mjs           # dry-run，只打印对照
 *       node tools/reclassify-inbox.mjs --apply   # 写库（先备份 .data/inbox.sqlite！）
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { deterministicClassification } from '../src/services/mailbox-monitor.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = path.join(projectRoot, '.data', 'inbox.sqlite');
const apply = process.argv.includes('--apply');
const now = new Date().toISOString();
const FLIP_OK = new Set(['inquiry', 'potential_interest']);

const db = new DatabaseSync(dbPath);
const rows = db.prepare(`
  SELECT id, received_at, from_email, subject, text_body, marketing_job_id,
         classification, classification_source, classification_reason
  FROM inbox_messages
  WHERE classification = 'unrelated'
  ORDER BY received_at
`).all();

let flipCount = 0;
const counts = {};

for (const row of rows) {
  const matched = Boolean(row.marketing_job_id);
  const result = deterministicClassification(
    { subject: row.subject, text: row.text_body, headers: undefined },
    row.from_email,
    matched,
  );
  if (result.classification === 'unrelated') continue;

  const isRuleSource = row.classification_source === 'rule';
  const canApply = isRuleSource && FLIP_OK.has(result.classification);
  counts[result.classification] = (counts[result.classification] || 0) + 1;

  console.log(`${canApply ? '[翻转]' : '[参考-不改]'} ${row.received_at.slice(0, 10)} | ${row.from_email}`);
  console.log(`    主题：${row.subject.slice(0, 70)}`);
  console.log(`    判定：${row.classification}(${row.classification_source}) → ${result.classification}`);
  console.log(`    理由：${result.reason}`);
  if (canApply && apply) {
    db.prepare(`
      UPDATE inbox_messages SET
        classification = ?, classification_source = 'rule', classification_confidence = ?,
        classification_reason = ?, classification_summary = ?, classification_details_json = ?,
        classifier_model = '', classification_error = '', classified_at = ?
      WHERE id = ?
    `).run(
      result.classification,
      result.confidence,
      result.reason,
      result.summary || '',
      JSON.stringify({ ...(result.details || {}), reclassifiedAt: now, reclassifyReason: 'inquiry-relax-20261029' }),
      now,
      row.id,
    );
    flipCount += 1;
  }
}

console.log('\n—— 汇总 ——');
console.log(`扫描（classification=unrelated）：${rows.length} 封`);
console.log(`确定性规则判为线索的：${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('、') || '0 封'}`);
if (apply) {
  console.log(`已写库翻转：${flipCount} 封（仅 rule 来源行）`);
} else {
  console.log('dry-run 未写库。核对无误后加 --apply 执行。');
}
db.close();
