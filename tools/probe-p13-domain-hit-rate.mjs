// P13 只读实测第二步：用真实公司域名调 Apollo 搜人，验证命中率
// 用法: node tools/probe-p13-domain-hit-rate.mjs 30
// 只读：只调 searchPeople（/mixed_people/api_search，不 reveal 邮箱、不消耗 credit）
//       绝不调 matchPerson（那才是扣 credit 的补全接口）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sqlite3 from 'node:sqlite';
import { FumengClient } from '../src/lib/fumeng-client.mjs';
import { ApolloClient } from '../src/lib/apollo-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnv(file) {
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = val;
  }
}
loadEnv(path.join(root, '.env'));

const fumeng = new FumengClient({
  baseUrl: (process.env.FUMENG_BASE_URL || 'https://opengw.fumamx.com').replace(/\/$/, ''),
  appId: process.env.FUMENG_APP_ID || '',
  appSecret: process.env.FUMENG_APP_SECRET || '',
  publicSeaOwnerId: process.env.FUMENG_PUBLIC_SEA_OWNER_ID || '',
  writebackEnabled: false,
});
const apollo = new ApolloClient({
  baseUrl: (process.env.APOLLO_BASE_URL || 'https://api.apollo.io').replace(/\/$/, ''),
  apiKey: process.env.APOLLO_API_KEY || '',
  maxPeoplePerCompany: 5,
  minimumCompanyScore: 75,
});

// 公共邮箱 / ISP 域名：不代表公司，不能用于域名搜索
const FREE = new Set([
  'gmail.com', 'yahoo.com', 'yahoo.com.au', 'yahoo.co.uk', 'outlook.com', 'hotmail.com',
  'live.com', 'msn.com', 'icloud.com', 'aol.com', 'protonmail.com', 'rediffmail.com',
  'indo.net.id', 'mail.com', 'gmx.com', 'yandex.com', 'zoho.com', 'qq.com', '163.com',
]);

const limit = Number(process.argv[2] || 30);
const db = new sqlite3.DatabaseSync(path.join(root, '.data/marketing.sqlite'));
const rows = db.prepare(`
  select customer_id, company_name
  from enrichment_runs
  where status = 'company_mismatch' and created_at > '2026-09-25'
  group by customer_id
  order by created_at desc
  limit ?
`).all(limit);

console.log('样本: ' + rows.length + ' 家近期 mismatch 客户\n');
console.log('步骤1 孚盟取域名 → 步骤2 Apollo 按域名搜人\n');

const results = [];
for (const r of rows) {
  let domain = '';
  try {
    const c = await fumeng.getCustomer(r.customer_id);
    const web = String(c.website || '').split(',')[0].trim();
    const email = String(c.mainContactEmail || '').trim();
    const ed = email.includes('@') ? email.split('@')[1].toLowerCase() : '';
    if (web) {
      domain = web.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
    }
    if (!domain && ed && !FREE.has(ed)) domain = ed;
  } catch (e) {
    results.push({ name: r.company_name, domain: '', people: 0, note: '孚盟查询失败' });
    continue;
  }
  if (!domain) {
    results.push({ name: r.company_name, domain: '', people: 0, note: '无可用域名' });
    continue;
  }
  try {
    const people = await apollo.searchPeople({ domain, limit: 10 });
    const n = (people || []).length;
    const sample = n ? (people[0].firstName || '') + ' ' + (people[0].lastName || '') + ' / ' + (people[0].title || '') : '';
    results.push({ name: r.company_name, domain, people: n, note: sample.slice(0, 46) });
  } catch (e) {
    results.push({ name: r.company_name, domain, people: 0, note: 'Apollo 出错: ' + String(e?.message || e).slice(0, 40) });
  }
}

console.log('=== 逐家结果 ===');
for (const x of results) {
  const flag = x.people > 0 ? '命中 ' + x.people + ' 人' : '未命中';
  console.log('  ' + (x.name || '').slice(0, 26).padEnd(28) + (x.domain || '—').padEnd(26) + flag.padEnd(12) + x.note);
}

const withDomain = results.filter((x) => x.domain);
const hit = withDomain.filter((x) => x.people > 0);
const totalPeople = hit.reduce((s, x) => s + x.people, 0);
console.log('\n=== 汇总 ===');
console.log('  mismatch 样本总数      : ' + results.length);
console.log('  有可用真实域名         : ' + withDomain.length + ' = ' + (withDomain.length / results.length * 100).toFixed(0) + '%');
console.log('  域名搜人命中           : ' + hit.length + ' / ' + withDomain.length + ' = ' + (withDomain.length ? (hit.length / withDomain.length * 100).toFixed(0) : 0) + '%');
console.log('  命中者合计找到联系人   : ' + totalPeople + ' 人');
console.log('  折算对全部 mismatch 的挽回率: ' + (hit.length / results.length * 100).toFixed(0) + '%');
