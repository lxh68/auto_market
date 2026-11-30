// 存量可疑线索自动改名（一次性脚本，2026-11-04 用户拍板：不想人工改名）。
//
// 行为：meta.nameGuard.level === 'suspect' 且有建议名的线索 →
//   公司名 UPDATE 为建议名，nameGuard 升级为 renamed 并留档原名。
// suspect 且无建议名的保留不动（转接仍会拦，需人工处理或删除）。
// 不动状态、不动 payload_hash（不破坏对方幂等对账）、不改任何其他字段。
//
// 用法：
//   node tools/rename-suspect-leads.mjs          # 只看结果（dry-run）
//   node tools/rename-suspect-leads.mjs --apply  # 实际写入

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { normalizeCompanyName } from '../src/lib/company-name-guard.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = path.join(root, '.data', 'marketing.sqlite');
const apply = process.argv.includes('--apply');

const db = new DatabaseSync(dbPath);
const rows = db.prepare(`SELECT lead_id, company_name, meta_json FROM ai_leads
  WHERE json_extract(meta_json, '$.nameGuard.level') = 'suspect'`).all();

const stats = { renamed: 0, skippedNoSuggestion: 0, skippedSameName: 0 };
const update = db.prepare('UPDATE ai_leads SET company_name = ?, meta_json = ? WHERE lead_id = ?');

for (const row of rows) {
  const meta = JSON.parse(row.meta_json || '{}');
  const guard = meta.nameGuard || {};
  const suggested = String(guard.suggested || '').trim();
  if (!suggested) {
    stats.skippedNoSuggestion += 1;
    console.log(`[跳过·无建议名] ${row.company_name.slice(0, 46)}`);
    continue;
  }
  if (normalizeCompanyName(suggested) === normalizeCompanyName(row.company_name)) {
    stats.skippedSameName += 1;
    console.log(`[跳过·同名] ${row.company_name.slice(0, 46)}`);
    continue;
  }
  stats.renamed += 1;
  console.log(`[改名] ${row.company_name.slice(0, 40)} → ${suggested}`);
  if (apply) {
    meta.nameGuard = {
      level: 'renamed',
      originalCompanyName: row.company_name,
      suggested,
      reason: guard.reason || '',
      at: new Date().toISOString(),
    };
    update.run(suggested, JSON.stringify(meta), row.lead_id);
  }
}

db.close();
console.log(`\n汇总：改名 ${stats.renamed} 条，无建议名跳过 ${stats.skippedNoSuggestion} 条，同名跳过 ${stats.skippedSameName} 条${apply ? '（已写库）' : '（dry-run，加 --apply 才写库）'}`);
