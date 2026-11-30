#!/usr/bin/env node
/**
 * F1 / P01 存量队列清理：用邮箱可投递性门槛审计 marketing_jobs 中 queued/retry 的任务。
 *
 * 默认 dry-run：只打印会被拦截的任务，不修改任何数据。
 * 加 --apply 才真正取消被拦截的任务（status=cancelled，可从事件日志追溯）。
 *
 * 用法：
 *   node scripts/sweep-queued-deliverability.mjs           # dry-run
 *   node scripts/sweep-queued-deliverability.mjs --apply   # 实际取消
 */
import { createConfig } from '../src/config.mjs';
import { DeliveryStore } from '../src/lib/delivery-store.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { EmailDeliverabilityGate } from '../src/lib/email-deliverability-gate.mjs';

const apply = process.argv.includes('--apply');

const config = createConfig();
const marketing = new MarketingStore({ databasePath: config.marketing.databasePath });
const delivery = new DeliveryStore({ databasePath: config.brevo.databasePath });

// 通过 DoH（DNS over HTTPS）解析 MX：走 443 端口，服务器与受限网络环境都可用。
const dohCache = new Map();
async function dohResolveMx(domain) {
  const cached = dohCache.get(domain);
  if (cached) return cached;
  const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Object.assign(new Error(`DoH HTTP ${response.status}`), { code: 'ENOTFOUND' });
  const payload = await response.json();
  const exchanges = (payload.Answer || []).filter((record) => record.type === 15).map((record) => ({
    exchange: String(record.data || '').replace(/\.$/, ''),
    priority: record.priority ?? 0,
  }));
  dohCache.set(domain, exchanges);
  return exchanges;
}

const gate = new EmailDeliverabilityGate({
  delivery,
  config: { ...(config.marketing.deliverabilityGate || {}), mxTimeoutMs: 12_000 },
  resolveMx: dohResolveMx,
});

const jobs = marketing.db.prepare(`
  SELECT id, email, company_name, contact_name, status, campaign, scheduled_at
  FROM marketing_jobs
  WHERE status IN ('queued', 'retry')
  ORDER BY scheduled_at ASC
`).all();

console.log(`待审计任务：${jobs.length} 条（queued/retry）｜模式：${apply ? 'APPLY（将取消被拦截任务）' : 'DRY-RUN（只看不改）'}`);
console.log('='.repeat(100));

const rejected = [];
const allowed = [];
const seenDomains = new Map();

for (const job of jobs) {
  const result = await gate.assess(job.email, { emailVerified: false });
  (result.allowed ? allowed : rejected).push({ job, result });
  if (!result.allowed) {
    const entry = seenDomains.get(result.domain) || { count: 0, reasons: new Set() };
    entry.count += 1;
    for (const reason of result.reasons) entry.reasons.add(reason);
    seenDomains.set(result.domain, entry);
  }
}

console.log(`\n通过：${allowed.length}｜拦截：${rejected.length}\n`);
if (seenDomains.size) {
  console.log('被拦截域名汇总：');
  for (const [domain, entry] of [...seenDomains.entries()].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`  ${domain.padEnd(36)} ${String(entry.count).padStart(4)} 封  ${[...entry.reasons].join(', ')}`);
  }
}
if (rejected.length) {
  console.log('\n被拦截任务明细（前 40 条）：');
  for (const { job, result } of rejected.slice(0, 40)) {
    console.log(`  #${job.id} ${String(job.email).padEnd(34)} ${String(job.company_name).slice(0, 28).padEnd(29)} ${result.reasons.join(',')}`);
  }
  if (rejected.length > 40) console.log(`  … 其余 ${rejected.length - 40} 条省略`);
}

if (apply) {
  console.log('\n开始取消被拦截任务…');
  let cancelled = 0;
  for (const { job, result } of rejected) {
    marketing.markCancelled(job.id, `邮箱可投递性门槛拦截：${result.reasons.join(',')}`);
    cancelled += 1;
  }
  console.log(`已取消 ${cancelled} 条任务。`);
} else {
  console.log('\n（dry-run 结束，未修改任何数据。确认无误后加 --apply 执行取消。）');
}

delivery.close();
marketing.close();
