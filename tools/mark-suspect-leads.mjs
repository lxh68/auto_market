// 存量线索公司名体检（一次性脚本，2026-11-04 拍板）。
//
// 用途：给已入池的线索补打 nameGuard 标记（A 级标红"疑似公共机构"、B 级标黄"名称可疑"）。
// 只改 meta_json，不删任何数据、不动状态、不重算 payload_hash（不破坏对方幂等对账）。
//
// 用法：
//   node tools/mark-suspect-leads.mjs          # 只看结果（dry-run，不写库）
//   node tools/mark-suspect-leads.mjs --apply  # 实际写入

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { evaluateLeadName } from '../src/lib/company-name-guard.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = path.join(root, '.data', 'marketing.sqlite');
const apply = process.argv.includes('--apply');

const db = new DatabaseSync(dbPath);
const rows = db.prepare(`SELECT lead_id, company_name, domain, contact_email, contact_name, job_title, meta_json
  FROM ai_leads ORDER BY received_at DESC`).all();

const stats = { publicInstitution: 0, suspect: 0, ok: 0, changed: 0 };
const update = db.prepare('UPDATE ai_leads SET meta_json = ? WHERE lead_id = ?');

for (const row of rows) {
  const result = evaluateLeadName({
    companyName: row.company_name,
    domain: row.domain,
    contactEmail: row.contact_email,
    contactName: row.contact_name,
    jobTitle: row.job_title,
  });
  const meta = JSON.parse(row.meta_json || '{}');
  const before = JSON.stringify(meta.nameGuard || null);

  if (result.level === 'public_institution') {
    stats.publicInstitution += 1;
    meta.nameGuard = { level: 'public_institution', suggested: '', reason: result.reason, at: new Date().toISOString() };
  } else if (result.level === 'suspect') {
    stats.suspect += 1;
    meta.nameGuard = { level: 'suspect', suggested: result.suggested, reason: result.reason, at: new Date().toISOString() };
  } else {
    stats.ok += 1;
    delete meta.nameGuard;
  }

  const after = JSON.stringify(meta.nameGuard || null);
  const changed = before !== after;
  if (changed) stats.changed += 1;
  const label = result.level === 'public_institution' ? '[A 政府]' : result.level === 'suspect' ? '[B 可疑]' : '[正常]';
  console.log(`${label} ${row.company_name.slice(0, 46)}${result.suggested ? ` → ${result.suggested}` : ''}${changed ? '' : '（无变化）'}`);
  if (apply && changed) update.run(JSON.stringify(meta), row.lead_id);
}

db.close();
console.log(`\n汇总：A 级 ${stats.publicInstitution} 条，B 级 ${stats.suspect} 条，正常 ${stats.ok} 条，写入 ${apply ? stats.changed : 0} 条${apply ? '' : '（dry-run，加 --apply 才写库）'}`);
