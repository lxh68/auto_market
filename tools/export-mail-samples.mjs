#!/usr/bin/env node
/**
 * 导出真实已发邮件样本，用于「重启前 vs 重启后」对比。
 *
 * 用法：
 *   node tools/export-mail-samples.mjs                      # 导出 15 封最近的，到 before-restart/
 *   node tools/export-mail-samples.mjs --slot after         # 导出到 after-restart/
 *   node tools/export-mail-samples.mjs --slot after --since 2026-10-25T20:00
 *                                                           # 只导出该时刻之后发出的邮件
 *   node tools/export-mail-samples.mjs --limit 20           # 改样本数
 *
 * 说明：
 *   - 只读打开 marketing.sqlite，不写入任何业务数据。
 *   - 按行业归类分组，每组取最近一封，保证样本覆盖不同行业，便于同行业对比。
 *   - 本文件不在快照 manifest 中，不会影响正式启动器的完整性校验。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifyIndustry, industryLabel } from '../src/lib/industry-map.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const slot = arg('slot', 'before');
const limit = Number(arg('limit', 15));
const since = arg('since', null);
const BASE = 'workbuddy change record  /odl_new_email';
const OUT = path.join(BASE, slot === 'after' ? 'after-restart' : 'before-restart');
const TITLE = slot === 'after' ? '重启后样本' : '重启前样本';

const db = new DatabaseSync('.data/marketing.sqlite', { readOnly: true });
const sql = `
  SELECT id, company_name, contact_name, email, subject, html_content, text_content, sent_at, draft_json, campaign
  FROM marketing_jobs
  WHERE status='sent' AND html_content IS NOT NULL AND length(html_content) > 800
  ${since ? 'AND sent_at >= ?' : ''}
  ORDER BY sent_at DESC LIMIT 5000
`;
const rows = since ? db.prepare(sql).all(since) : db.prepare(sql).all();
if (!rows.length) {
  console.log(`没有找到符合条件的已发邮件${since ? `（自 ${since} 起）` : ''}`);
  process.exit(0);
}
// 确认有数据后才建目录，避免留下空文件夹
fs.mkdirSync(OUT, { recursive: true });

const byKey = new Map();
for (const r of rows) {
  let d = {};
  try { d = JSON.parse(r.draft_json || '{}'); } catch { d = {}; }
  const cls = classifyIndustry({
    industry: d.industry,
    customerProfile: d.customerProfile,
    productRange: d.productRange,
  });
  if (!byKey.has(cls.key)) byKey.set(cls.key, []);
  if (byKey.get(cls.key).length < 40) byKey.get(cls.key).push({ ...r, key: cls.key, confident: cls.confident, draft: d });
}
const order = [...byKey].sort((a, b) => b[1].length - a[1].length);
const picked = [];
for (const [, list] of order) { if (picked.length >= limit) break; picked.push(list[0]); }
for (const [, list] of order) {
  for (const item of list) { if (picked.length >= limit) break; if (!picked.includes(item)) picked.push(item); }
  if (picked.length >= limit) break;
}

const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unknown';
const htmlToText = (h) => String(h || '')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'")
  .replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();

const index = [];
const plain = [];
picked.forEach((p, i) => {
  const n = String(i + 1).padStart(2, '0');
  const file = `${n}-${p.key}-${safe(p.company_name)}.html`;
  fs.writeFileSync(path.join(OUT, file), p.html_content);
  const recs = (p.draft.recommendedProducts || []).map((x) => String(x.name || '')).slice(0, 6);
  const body = htmlToText(p.text_content || p.html_content)
    .split('\n').filter((l) => l.trim()).slice(0, 40).join('\n');
  index.push({
    n, file, company: p.company_name, key: p.key, label: industryLabel(p.key),
    confident: p.confident, subject: p.subject, sentAt: String(p.sent_at).slice(0, 16),
    campaign: p.campaign, recs,
  });
  plain.push(
    `\n---\n\n## ${n} · ${p.company_name}　（${industryLabel(p.key)} \`${p.key}\`${p.confident ? '' : ' · 归类不置信'}）\n\n`
    + `**发送时间**：${String(p.sent_at).slice(0, 16)}　**活动**：${p.campaign || '-'}\n\n`
    + `**标题**：${p.subject}\n\n`
    + `**AI 推荐的系列**：${recs.join('、') || '（无）'}\n\n`
    + `**正文**：\n\n${body}\n`,
  );
});

const lines = [];
lines.push(`# ${TITLE}：${index.length} 封真实已发邮件`);
lines.push('');
lines.push(`- 导出时间：${new Date().toISOString().slice(0, 16).replace('T', ' ')}`);
lines.push(`- 挑选范围：${since ? `\`sent_at >= ${since}\`` : '全部已发送邮件'}，按行业分组各取最近一封`);
lines.push('- 来源：`marketing.sqlite`，**只读导出，未改动任何数据**');
lines.push('');
lines.push('| # | 文件 | 公司 | 行业 | 归类置信 | 发送时间 | 标题 | AI 推荐系列 |');
lines.push('|---:|---|---|---|---|---|---|---|');
for (const r of index) {
  lines.push(`| ${r.n} | [\`${r.file}\`](${encodeURIComponent(r.file)}) | ${r.company} | ${r.label} \`${r.key}\` | ${r.confident ? '是' : '否'} | ${r.sentAt} | ${r.subject} | ${r.recs.join('、') || '-'} |`);
}
lines.push('');
lines.push('> 直接双击 HTML 可用浏览器看真实版式（产品图为外链，需联网）。');
lines.push('> 想快速读文字对比，看同目录下的 `00-正文纯文本.md`。');
fs.writeFileSync(path.join(OUT, '00-索引.md'), lines.join('\n'));

const head = [];
head.push(`# ${TITLE} · 正文纯文本（${index.length} 封）`);
head.push('');
head.push(slot === 'after'
  ? '对照 `../before-restart/00-正文纯文本.md` 看，重点三处：**标题写法**、**AI 推荐的系列**、**正文切入角度**。'
  : '这份文件的用途：**重启后会导出同样格式的一份放在 `after-restart/`，两相对照就能看出改了什么**。');
head.push('');
head.push('关注三处变化：');
head.push('1. **标题** —— 约一半会换成"客户利益式"写法（B4 主题 A/B）');
head.push('2. **AI 推荐的系列** —— 是否从通用系列（LRS/RSP/HDR）变成行业对口系列（如照明类 HLG/XLG/ELG）');
head.push('3. **正文切入角度** —— 是否出现行业话术（如路灯讲"上杆维护成本"）');
fs.writeFileSync(path.join(OUT, '00-正文纯文本.md'), head.join('\n') + '\n' + plain.join(''));

console.log(`已导出 ${index.length} 封到 ${OUT}`);
for (const r of index) {
  console.log(`  ${r.n}  ${r.key.padEnd(30)} ${r.company.slice(0, 26).padEnd(28)} ${r.subject.slice(0, 46)}`);
}
