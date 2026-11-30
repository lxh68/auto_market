// P13 风险量化：如果【不排除公共免费邮箱域名】，拿它们去 Apollo 搜人会返回什么？
// 用法: node tools/probe-p13-freemail-risk.mjs
// 只读：只调 searchPeople（/mixed_people/api_search，不 reveal 邮箱、不消耗 credit）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const apollo = new ApolloClient({
  baseUrl: (process.env.APOLLO_BASE_URL || 'https://api.apollo.io').replace(/\/$/, ''),
  apiKey: process.env.APOLLO_API_KEY || '',
  maxPeoplePerCompany: 10,
  minimumCompanyScore: 75,
});

// 实测里 CRM 中真实出现的公共/ISP 邮箱域名
const FREEMAIL = [
  'gmail.com', 'outlook.com', 'yahoo.com', 'hotmail.com', 'rediffmail.com', 'indo.net.id',
];

console.log('=== 若不排除公共邮箱：拿这些域名去 Apollo 搜人会搜到谁 ===\n');

let totalPeople = 0;
for (const domain of FREEMAIL) {
  try {
    const res = await apollo.searchPeople({ domain, perPage: 10 });
    const people = res?.people || res?.contacts || [];
    const orgs = new Set();
    for (const p of people) {
      const o = p.organization?.name || p.organization_name || p.company || '';
      if (o) orgs.add(o);
    }
    totalPeople += people.length;
    const titles = people.slice(0, 3).map((p) => p.title || p.headline || '(无职位)');
    console.log(`[${domain}]`);
    console.log(`  返回人数: ${people.length}`);
    if (people.length) {
      console.log(`  所属公司(去重): ${[...orgs].slice(0, 5).join(' | ').slice(0, 120)}`);
      console.log(`  前3个职位: ${titles.join(' / ').slice(0, 120)}`);
    }
    console.log('');
  } catch (e) {
    console.log(`[${domain}] 调用失败: ${String(e.message || e).slice(0, 80)}\n`);
  }
}
console.log(`合计搜到 ${totalPeople} 人 —— 这些人全部与我们的客户无关。`);
