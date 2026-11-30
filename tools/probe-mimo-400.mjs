// 复现 mimo 分类 HTTP 400：用真实误判邮件原文构造同样的请求，打印服务端原始报错体
// 只读探针：不写数据库、不改任何代码。用法: node tools/probe-mimo-400.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const env = {};
for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split('\n')) {
  const m = line.match(/^(MIMO_\w+)=(.*)$/);
  if (m) env[m[1]] = m[2];
}
if (!env.MIMO_BASE_URL || !env.MIMO_API_KEY) {
  console.error('缺少 MIMO_* 配置'); process.exit(1);
}

const INSTRUCTIONS = 'You classify inbound customer emails. Reply with JSON only: {"category": "...", "confidence": 0-1, "reason": "..."}';

const db = new DatabaseSync(path.join(root, '.data/inbox.sqlite'));
const rows = db.prepare(`
  select id, from_email, subject, coalesce(text_body,'') body, classification, coalesce(classification_error,'') err
  from inbox_messages
  where classification_source='fallback' and coalesce(classification_error,'') like '%400%'
`).all();

console.log(`待复现邮件 ${rows.length} 封\n`);

for (const row of rows) {
  const newestText = row.body.slice(0, 6000);
  const payload = {
    model: env.MIMO_MODEL,
    messages: [
      { role: 'system', content: INSTRUCTIONS },
      {
        role: 'user',
        content: JSON.stringify({
          matchedToMarketingEmail: false,
          companyName: '', contactName: '', outboundSubject: '',
          inboundSubject: row.subject || '',
          newestSenderText: newestText,
        }),
      },
    ],
    max_completion_tokens: 900,
    temperature: 0.1,
    stream: false,
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
  };

  for (const [label, body] of [
    ['带 response_format', payload],
    ['去掉 response_format（代码里的重试）', (({ response_format: _x, ...rest }) => rest)(payload)],
  ]) {
    try {
      const res = await fetch(`${env.MIMO_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'api-key': env.MIMO_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000),
      });
      const text = await res.text();
      console.log(`[${row.from_email.slice(0, 30)}] ${label} → HTTP ${res.status}`);
      console.log(`   响应: ${text.slice(0, 500)}\n`);
    } catch (e) {
      console.log(`[${row.from_email.slice(0, 30)}] ${label} → 异常: ${e.message}\n`);
    }
  }
}
