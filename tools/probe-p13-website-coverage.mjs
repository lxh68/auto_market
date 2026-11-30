// P13 只读实测：抽样 mismatch 客户，查孚盟"官网"字段与联系人邮箱域名覆盖率
// 用法: node tools/probe-p13-website-coverage.mjs 30
// 只读：仅调用 getCustomer，不写回孚盟、不调 Apollo
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sqlite3 from 'node:sqlite';
import { FumengClient } from '../src/lib/fumeng-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnv(file) {
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnv(path.join(root, '.env'));

const fumengConfig = {
  baseUrl: (process.env.FUMENG_BASE_URL || 'https://opengw.fumamx.com').replace(/\/$/, ''),
  appId: process.env.FUMENG_APP_ID || '',
  appSecret: process.env.FUMENG_APP_SECRET || '',
  publicSeaOwnerId: process.env.FUMENG_PUBLIC_SEA_OWNER_ID || '',
  writebackEnabled: false,
};

const limit = Number(process.argv[2] || 30);
const db = new sqlite3.DatabaseSync(path.join(root, '.data/marketing.sqlite'));
const rows = db.prepare(`
  select customer_id, company_name, created_at
  from enrichment_runs
  where status = 'company_mismatch' and created_at > '2026-09-25'
  group by customer_id
  order by created_at desc
  limit ?
`).all(limit);

console.log('样本数: ' + rows.length + '（近期 mismatch 客户，按 customer_id 去重）\n');

const client = new FumengClient(fumengConfig);
let withWeb = 0, withEmail = 0, err = 0;
const samples = [];

for (const r of rows) {
  try {
    const c = await client.getCustomer(r.customer_id);
    const web = String(c.website || '').trim();
    const email = String(c.mainContactEmail || '').trim();
    const domain = email.includes('@') ? email.split('@')[1].toLowerCase() : '';
    if (web) withWeb++;
    if (domain) withEmail++;
    samples.push({ name: r.company_name, web, domain });
    console.log('[' + r.company_name.slice(0, 30) + '] 官网=' + (web.slice(0, 34) || '—') + ' | 邮箱域名=' + (domain || '—'));
  } catch (e) {
    err++;
    console.log('[' + r.company_name.slice(0, 30) + '] 查询失败: ' + (e?.message || e));
  }
}

const valid = rows.length - err;
console.log('\n=== 覆盖率（有效样本 ' + valid + '，失败 ' + err + '）===');
console.log('  有官网 website 字段: ' + withWeb + ' / ' + valid + ' = ' + (valid ? (withWeb / valid * 100).toFixed(0) : 0) + '%');
console.log('  有联系人邮箱域名  : ' + withEmail + ' / ' + valid + ' = ' + (valid ? (withEmail / valid * 100).toFixed(0) : 0) + '%');
const any = samples.filter((s) => s.web || s.domain).length;
console.log('  两者任一可用      : ' + any + ' / ' + valid + ' = ' + (valid ? (any / valid * 100).toFixed(0) : 0) + '%');
console.log('\n可用于 Apollo 域名搜索的样本:');
for (const s of samples.filter((x) => x.domain || x.web)) {
  console.log('  ' + s.name.slice(0, 34) + ' -> ' + (s.domain || s.web));
}
