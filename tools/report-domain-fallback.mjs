// P13 域名兜底专用报表：导出"低置信数据"明细，供人工审读兜底有没有发错人。
// 用法: node tools/report-domain-fallback.mjs [天数，默认30]
// 只读：只查本地 marketing.sqlite，不调任何外部接口，不写业务数据。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const days = Number(process.argv[2] || 30);
const dbPath = path.join(root, '.data/marketing.sqlite');
const outDir = path.join(root, 'workbuddy change record  ', 'domain-fallback-review');

if (!fs.existsSync(dbPath)) {
  console.error(`找不到数据库: ${dbPath}`);
  process.exit(1);
}

const since = new Date(Date.now() - days * 86400000).toISOString();
const db = new DatabaseSync(dbPath);

const rows = db.prepare(`
  SELECT company_name, status, confidence, contact_email, contact_name,
         details_json, created_at, feishu_sync_status
  FROM enrichment_runs
  WHERE research_source IN ('domain_fallback', 'domain_fallback_email')
    AND created_at >= ?
  ORDER BY created_at DESC
`).all(since);

const totals = db.prepare(`
  SELECT research_source AS source, status, COUNT(*) AS n
  FROM enrichment_runs
  WHERE created_at >= ?
  GROUP BY research_source, status
  ORDER BY n DESC
`).all(since);

console.log(`=== 域名兜底报表（近 ${days} 天）===`);
console.log(`命中兜底的记录: ${rows.length} 条\n`);

if (!rows.length) {
  console.log('近 ' + days + ' 天没有兜底记录。');
  console.log('可能原因：开关 ENRICH_DOMAIN_FALLBACK_ENABLED 未开启，或服务未重启、改动未生效。\n');
  console.log('=== 同期全部背调来源分布（用于确认改动是否生效）===');
  for (const t of totals) console.log(`  ${t.source} / ${t.status}: ${t.n}`);
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const outFile = path.join(outDir, `域名兜底明细-${stamp}.md`);

const lines = [];
lines.push(`# 域名兜底明细（近 ${days} 天）`);
lines.push('');
lines.push(`导出时间：${new Date().toISOString().slice(0, 19).replace('T', ' ')}`);
lines.push(`命中记录：**${rows.length} 条**`);
lines.push('');
lines.push('> 这批是按公司名在 Apollo 搜不到、改用域名搜到的人。');
lines.push('> `contact_email` 来源为邮箱域名的风险高于来源为官网的，重点审这一类。');
lines.push('');
lines.push('| # | CRM 公司名 | 状态 | 匹配分 | 用的域名 | 域名来源 | 搜到人数 | 国家已校验 | 找到的联系人 | 时间 |');
lines.push('|---|---|---|---|---|---|---|---|---|---|');

rows.forEach((row, index) => {
  let details = {};
  try { details = JSON.parse(row.details_json || '{}'); } catch { details = {}; }
  const fb = details.domainFallback || {};
  const org = details.organization || {};
  lines.push([
    index + 1,
    row.company_name || '-',
    row.status || '-',
    row.confidence ?? '-',
    fb.domain || org.domain || '-',
    fb.source === 'website' ? '官网' : (fb.source === 'contact_email' ? '联系人邮箱' : '-'),
    fb.peopleCount ?? '-',
    fb.countryChecked ? '是' : '否',
    row.contact_email || '-',
    (row.created_at || '').slice(0, 16).replace('T', ' '),
  ].map((cell) => String(cell).replace(/\|/g, '/')).join(' | '));
});

lines.push('');
lines.push('## 同期全部背调来源分布');
lines.push('');
lines.push('| 来源 | 状态 | 条数 |');
lines.push('|---|---|---|');
for (const t of totals) lines.push(`| ${t.source} | ${t.status} | ${t.n} |`);

lines.push('');
lines.push('## 怎么判断兜底有没有发错人');
lines.push('');
lines.push('1. 看「用的域名」和「CRM 公司名」是否对得上——对不上就是风险 1 的场景');
lines.push('2. 重点看「域名来源 = 联系人邮箱」的行：这类可能搜到的是另一家公司的人');
lines.push('3. 若发现明显发错，把 `ENRICH_DOMAIN_FALLBACK_ENABLED=false` 即可只关停这一路');

fs.writeFileSync(outFile, lines.join('\n') + '\n');
console.log(`已导出 ${rows.length} 条到:\n  ${outFile}\n`);
console.log('=== 前 15 条预览 ===');
for (const row of rows.slice(0, 15)) {
  let details = {};
  try { details = JSON.parse(row.details_json || '{}'); } catch { details = {}; }
  const fb = details.domainFallback || {};
  console.log(`  ${(row.company_name || '-').slice(0, 28).padEnd(30)}${String(fb.domain || '-').padEnd(28)}${fb.source === 'website' ? '官网' : '邮箱'}  ${row.status}`);
}
